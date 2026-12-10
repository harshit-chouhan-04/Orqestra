import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, approvals, budgetIncidents, budgetPolicies, companies, costEvents, createDb, issueRelations, issues, projects, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { approvalService } from "../services/approvals.js";
import { agentService } from "../services/agents.js";
import { assertAssignableAgent } from "../services/agent-assignability.js";
import { agentInstructionsService } from "../services/agent-instructions.js";
import { issueService } from "../services/issues.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { recoveryService } from "../services/recovery/service.js";
import { budgetService, deliverBudgetEnforcement, flushBudgetEvaluationWork } from "../services/budgets.js";
import { predictSpendingClass, type ModelPricingLookup } from "../modules/missions/domain/spending-class.js";
import { resolveModelForRole, type ModelCandidate } from "../modules/missions/domain/model-resolver.js";

const support = await getEmbeddedPostgresTestSupport();

/**
 * Orqestra Missions M2, phase 0. These spikes pin the platform facts M2 would
 * build on: hiring without a request context (S6), dependency wakeups (S7),
 * a project hard stop across several agents (S8) and the spending class of a
 * hired role (S9). They add no mission behavior.
 */
(support.supported ? describe : describe.skip)("missions m2 phase 0", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m2-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m2-spikes";
    database = await startEmbeddedPostgresTestDatabase("missions-m2-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterEach(async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL client_min_messages = warning`);
      await tx.execute(sql`TRUNCATE companies CASCADE`);
    });
  });
  afterAll(async () => {
    await database?.cleanup();
    await rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = originalHome;
    if (originalInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = originalInstance;
  });

  async function seedCompany(requireBoardApprovalForNewAgents: boolean) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Missions M2", issuePrefix: `N${companyId.slice(0, 4).toUpperCase()}`, requireBoardApprovalForNewAgents,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string, adapterConfig: Record<string, unknown> = {}) {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig });
    return id;
  }

  /** The hire a mission role would request: one agent per (mission, role), tagged in metadata. */
  function roleHire(missionId: string, roleKey: string, status: "pending_approval" | "idle") {
    return {
      name: `Writer ${roleKey}`,
      role: "engineer",
      title: "Mission writer",
      capabilities: "Writes the landing page copy",
      adapterType: "claude_local",
      adapterConfig: { model: "claude-sonnet-5-5" },
      status,
      metadata: { missionId, missionRoleKey: roleKey },
      runtimeConfig: {},
      permissions: {},
      budgetMonthlyCents: 0,
      spentMonthlyCents: 0,
      lastHeartbeatAt: null,
    };
  }

  // S6: a server-side caller hires a mission role through the same lifecycle
  // and `hire_agent` approval as the board, with no HTTP request, and the
  // agent can be assigned work only after the approval.
  describe("S6: hiring without a request context", () => {
    it("hires a pending agent, gates assignment on the hire approval, and finds the hire again by mission and role", async () => {
      const companyId = await seedCompany(true);
      const missionId = randomUUID();
      const pending = await createAgentLifecycle(db).requestHire(companyId, roleHire(missionId, "writer", "pending_approval") as never, {
        createdByUserId: "board-user",
      });
      expect(pending.status).toBe("pending_approval");

      const approval = await approvalService(db).create(companyId, {
        type: "hire_agent", requestedByAgentId: null, requestedByUserId: "board-user", status: "pending",
        payload: { name: pending.name, role: pending.role, adapterType: pending.adapterType, adapterConfig: pending.adapterConfig,
          metadata: pending.metadata, agentId: pending.id },
        decisionNote: null, decidedByUserId: null, decidedAt: null, updatedAt: new Date(),
      });

      await expect(assertAssignableAgent(db, companyId, pending.id, { kind: "work" }))
        .rejects.toMatchObject({ status: 409, details: expect.objectContaining({ reason: "pending_approval" }) });

      // The role's instructions are written through the same service the route uses.
      const instructions = await agentInstructionsService(db).materializeManagedBundle(
        pending, { "AGENTS.md": "# Mission writer\n\nWrite the landing page copy.\n" }, { entryFile: "AGENTS.md", replaceExisting: false },
      );
      const withInstructions = await agentService(db).update(pending.id, { adapterConfig: instructions.adapterConfig }, {
        allowPendingApprovalConfigUpdate: true,
      });
      expect(withInstructions?.adapterConfig).toMatchObject({ instructionsBundleMode: "managed", model: "claude-sonnet-5-5" });

      await approvalService(db).approve(approval.id, "board-user");
      const [approved] = await db.select().from(agents).where(eq(agents.id, pending.id));
      expect(approved!.status).not.toBe("pending_approval");
      await expect(assertAssignableAgent(db, companyId, pending.id, { kind: "work" })).resolves.toBeUndefined();

      // A second decision is a no-op, and the (mission, role) tag finds exactly this agent.
      await approvalService(db).approve(approval.id, "board-user").catch(() => undefined);
      const tagged = await db.select({ id: agents.id }).from(agents).where(and(
        eq(agents.companyId, companyId),
        sql`${agents.metadata} ->> 'missionId' = ${missionId}`,
        sql`${agents.metadata} ->> 'missionRoleKey' = 'writer'`,
      ));
      expect(tagged).toEqual([{ id: pending.id }]);
    });

    it("creates an assignable agent at once when the company does not require hire approval", async () => {
      const companyId = await seedCompany(false);
      const agent = await createAgentLifecycle(db).requestHire(companyId, roleHire(randomUUID(), "writer", "idle") as never, {
        createdByUserId: "board-user",
      });
      await expect(assertAssignableAgent(db, companyId, agent.id, { kind: "work" })).resolves.toBeUndefined();
      expect(await db.select().from(approvals).where(eq(approvals.companyId, companyId))).toEqual([]);
    });

    it("creates a second agent for a repeated hire of the same mission role, so M2 must own idempotency", async () => {
      const companyId = await seedCompany(false);
      const missionId = randomUUID();
      const lifecycle = createAgentLifecycle(db);
      const first = await lifecycle.requestHire(companyId, roleHire(missionId, "writer", "idle") as never, { createdByUserId: "board-user" });
      const second = await lifecycle.requestHire(companyId, roleHire(missionId, "writer", "idle") as never, { createdByUserId: "board-user" });
      expect(second.id).not.toBe(first.id);
    });
  });

  // S7: tasks created with blockers wake their assignee when the blockers are
  // done, through the live path and through the backstop.
  describe("S7: dependency wakeups", () => {
    async function seedGraph() {
      const companyId = await seedCompany(false);
      const agentId = await seedAgent(companyId, "Producer");
      const verifierId = await seedAgent(companyId, "Verifier");
      const projectId = randomUUID();
      await db.insert(projects).values({ id: projectId, companyId, name: "Mission project", status: "in_progress" });
      const svc = issueService(db);
      const root = await svc.create(companyId, { title: "Mission root", status: "todo", projectId });
      const producer = await svc.create(companyId, { title: "Write copy", status: "todo", projectId, parentId: root.id, assigneeAgentId: agentId });
      const verifier = await svc.create(companyId, {
        title: "Review copy", status: "blocked", projectId, parentId: root.id, assigneeAgentId: verifierId, blockedByIssueIds: [producer.id],
      });
      return { companyId, agentId, verifierId, producer, verifier, svc };
    }

    it("stores the dependency at create time and refuses a cycle", async () => {
      const { companyId, producer, verifier, svc } = await seedGraph();
      const edges = await db.select().from(issueRelations).where(eq(issueRelations.companyId, companyId));
      expect(edges).toEqual([expect.objectContaining({ type: "blocks", issueId: producer.id, relatedIssueId: verifier.id })]);
      await expect(svc.update(producer.id, { blockedByIssueIds: [verifier.id] })).rejects.toThrow();
    });

    it("wakes the verifier when the producer is done through a service update, via the backstop", async () => {
      const { companyId, verifierId, producer, verifier, svc } = await seedGraph();
      expect(await svc.listWakeableBlockedDependents(producer.id)).toEqual([]);
      const hinted = new Set<string>();
      const offs = [DELIVERY_QUEUES.resolvedDependencies, DELIVERY_QUEUES.missions]
        .map((queue) => subscribeDeliveryWork(db, queue, () => { hinted.add(queue); }));
      await svc.update(producer.id, { status: "done" });
      await vi.waitFor(() => expect([...hinted].sort()).toEqual([DELIVERY_QUEUES.missions, DELIVERY_QUEUES.resolvedDependencies].sort()));
      offs.forEach((off) => off());
      const wakeable = await svc.listWakeableBlockedDependents(producer.id);
      expect(wakeable.map((row: { id: string }) => row.id)).toEqual([verifier.id]);

      // A queued wake returns its run; null means deferred.
      const enqueueWakeup = vi.fn(async () => ({ id: randomUUID() }));
      const result = await recoveryService(db, { enqueueWakeup } as never).reconcileResolvedDependencyWakeBackstop({ companyId });
      expect(result.issueIds).toContain(verifier.id);
      expect(enqueueWakeup).toHaveBeenCalledWith(verifierId, expect.objectContaining({
        reason: "issue_blockers_resolved",
        payload: expect.objectContaining({ issueId: verifier.id }),
      }));
    });

    it("does not wake a dependent whose blocker was cancelled", async () => {
      const { companyId, producer, svc } = await seedGraph();
      await svc.update(producer.id, { status: "cancelled" });
      expect(await svc.listWakeableBlockedDependents(producer.id)).toEqual([]);
      const enqueueWakeup = vi.fn(async () => null);
      await recoveryService(db, { enqueueWakeup } as never).reconcileResolvedDependencyWakeBackstop({ companyId });
      expect(enqueueWakeup).not.toHaveBeenCalled();
    });
  });

  // S8: one lifetime project hard stop caps the summed spend of every agent
  // working on the project, pauses the project and cancels its work.
  describe("S8: project hard stop across agents", () => {
    async function seedSpend() {
      const companyId = await seedCompany(false);
      const writer = await seedAgent(companyId, "Writer");
      const reviewer = await seedAgent(companyId, "Reviewer");
      const projectId = randomUUID();
      const otherProjectId = randomUUID();
      await db.insert(projects).values([
        { id: projectId, companyId, name: "Mission project", status: "in_progress" },
        { id: otherProjectId, companyId, name: "Other project", status: "in_progress" },
      ]);
      await db.insert(budgetPolicies).values({
        companyId, scopeType: "project", scopeId: projectId, metric: "billed_cents", windowKind: "lifetime",
        amount: 100, hardStopEnabled: true, notifyEnabled: true, isActive: true,
      });
      const cancelWorkForScope = vi.fn().mockResolvedValue(undefined);
      const service = budgetService(db, { cancelWorkForScope });
      for (const agentId of [writer, reviewer]) {
        const [event] = await db.insert(costEvents).values({
          companyId, agentId, projectId, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
          model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents: 60, occurredAt: new Date(),
        }).returning();
        await service.evaluateCostEvent(event!);
      }
      await flushBudgetEvaluationWork(db, { companyId });
      return { companyId, writer, reviewer, projectId, otherProjectId, service, cancelWorkForScope };
    }

    it("pauses the project when two agents together pass the cap, and blocks only that project's work", async () => {
      const { companyId, writer, reviewer, projectId, otherProjectId, service, cancelWorkForScope } = await seedSpend();
      const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
      expect(project!.pauseReason).toBe("budget");
      for (const agentId of [writer, reviewer]) {
        expect(await service.getInvocationBlock(companyId, agentId, { projectId })).toMatchObject({ scopeType: "project", scopeId: projectId });
        expect(await service.getInvocationBlock(companyId, agentId, { projectId: otherProjectId })).toBeNull();
      }
      await deliverBudgetEnforcement(db, { cancelWorkForScope }, companyId);
      expect(cancelWorkForScope).toHaveBeenCalledWith(expect.objectContaining({ scopeType: "project", scopeId: projectId }));
      const [agentRow] = await db.select().from(agents).where(eq(agents.id, writer));
      expect(agentRow!.status).toBe("idle");
    });

    it("resumes the project through the budget incident when the board raises the cap", async () => {
      const { companyId, writer, projectId, service } = await seedSpend();
      const [incident] = await db.select().from(budgetIncidents).where(and(
        eq(budgetIncidents.companyId, companyId), eq(budgetIncidents.thresholdType, "hard")));
      await service.resolveIncident(companyId, incident!.id, { action: "raise_budget_and_resume", amount: 300 }, "board-user");
      const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
      expect(project!.pauseReason).toBeNull();
      expect(await service.getInvocationBlock(companyId, writer, { projectId })).toBeNull();
    });

    it("clears an earlier hard-stop pause when the policy is raised directly, as launch would", async () => {
      const { companyId, writer, projectId, service } = await seedSpend();
      await service.upsertPolicy(companyId, { scopeType: "project", scopeId: projectId, amount: 300 }, "board-user");
      const [project] = await db.select().from(projects).where(eq(projects.id, projectId));
      const block = await service.getInvocationBlock(companyId, writer, { projectId });
      expect(project!.pauseReason).toBeNull();
      expect(block).toBeNull();
    });
  });

  // S9: a hired role's spending class equals the candidate's only when the hire
  // carries the source agent's credential bindings, not just adapter and model.
  describe("S9: spending class of a hired role", () => {
    const priced: ModelPricingLookup = (_provider, model) => model === "claude-sonnet-5-5" || model === "gpt-6";
    const secretRef = { type: "secret_ref", secretId: randomUUID() };
    const sources = [
      { name: "anthropic key", adapterType: "claude_local", config: { model: "claude-sonnet-5-5", env: { ANTHROPIC_API_KEY: secretRef } } },
      { name: "openai key", adapterType: "codex_local", config: { model: "gpt-6", env: { OPENAI_API_KEY: secretRef } } },
      { name: "bedrock", adapterType: "claude_local", config: { model: "claude-sonnet-5-5", env: { CLAUDE_CODE_USE_BEDROCK: "1" } } },
      { name: "local login", adapterType: "claude_local", config: { model: "claude-sonnet-5-5" } },
    ] as const;

    it.each(sources)("keeps the candidate's class for a hire that copies the credential bindings ($name)", ({ adapterType, config }) => {
      const candidate = predictSpendingClass({ adapterType, adapterConfig: { ...config }, connectionMethod: null }, priced);
      const hire = { model: config.model, ...("env" in config ? { env: { ...config.env } } : {}) };
      expect(predictSpendingClass({ adapterType, adapterConfig: hire, connectionMethod: null }, priced)).toBe(candidate);
    });

    it("changes class when a hire copies only the adapter and model", () => {
      const results = sources.map(({ name, adapterType, config }) => ({
        name,
        candidate: predictSpendingClass({ adapterType, adapterConfig: { ...config }, connectionMethod: null }, priced),
        modelOnly: predictSpendingClass({ adapterType, adapterConfig: { model: config.model }, connectionMethod: null }, priced),
      }));
      expect(results.filter((row) => row.candidate !== row.modelOnly).map((row) => row.name)).toEqual(["anthropic key", "openai key", "bedrock"]);
    });

    it("picks a role model from the tier preference and refuses unpriced candidates when the setting requires priced models", () => {
      const candidate = (overrides: Partial<ModelCandidate>): ModelCandidate => ({
        adapterType: "claude_local", model: "claude-sonnet-5-5", available: true, providerReady: true, toolUse: true, coding: true,
        catalogTier: null, spendingClass: "live_priced", pricePerMillionCents: 100, ...overrides,
      });
      const none = { frontier: [], strong: [], fast: [] };
      const preferences = { ...none, strong: [{ adapterType: "codex_local", model: "gpt-6" }] };
      const candidates = [candidate({}), candidate({ adapterType: "codex_local", model: "gpt-6", spendingClass: "end_priced" })];
      expect(resolveModelForRole({ tier: "strong", requiresTools: [] }, candidates, { modelPreferences: preferences, requirePricedModelsForRoles: true }).resolved)
        .toMatchObject({ adapterType: "codex_local", model: "gpt-6" });
      expect(resolveModelForRole({ tier: "strong", requiresTools: [] }, [candidate({ spendingClass: "unpriced" })],
        { modelPreferences: none, requirePricedModelsForRoles: true })).toEqual({ resolved: null, reason: "no_eligible_model" });
      expect(resolveModelForRole({ tier: "strong", requiresTools: [] }, [candidate({ spendingClass: "unpriced" })],
        { modelPreferences: none, requirePricedModelsForRoles: false }).resolved).toMatchObject({ spendingClass: "unpriced" });
    });
  });
});
