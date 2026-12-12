import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, authUsers, companies, companyMemberships, costEvents, createDb, heartbeatRuns, issueThreadInteractions, issueWorkProducts, missions, type Db,
} from "@paperclipai/db";
import { MISSION_SETTINGS_DEFAULTS, type MissionSpendingClass } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import { issueService } from "../services/issues.js";
import { documentService } from "../services/documents.js";
import { workProductService } from "../services/work-products.js";
import { companyPortabilityService } from "../services/company-portability.js";
import { companySkillService } from "../services/company-skills.js";
import { builtInAgentService } from "../services/built-in-agents.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createMissions } from "../modules/missions/index.js";
import { createMissionUnitOfWork } from "../modules/missions/adapters/platform.js";
import { observedBillingContradicts, predictSpendingClass, type ObservedRunBilling } from "../modules/missions/domain/spending-class.js";
import { readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";

// Wakeups would start a real agent run; these spikes do not need them.
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async () => null),
}));

const support = await getEmbeddedPostgresTestSupport();
const MODEL = "claude-sonnet-5-5";

/**
 * Orqestra Missions M5, phase 0 (doc/plans/2026-12-12-orqestra-missions-m5.md).
 * These spikes pin the platform facts M5 would build on: what a run's billing
 * shows and how missions predict it (S21), hires through AI connections
 * (S22), linking outputs to deliverables (S23), where a publish confirmation
 * lands (S24), what export does with missions (S25) and skills for the
 * Strategist and hired roles (S26). They add no mission behavior.
 */
(support.supported ? describe : describe.skip)("missions m5 phase 0", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m5-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m5-spikes";
    database = await startEmbeddedPostgresTestDatabase("missions-m5-");
    db = createDb(database.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableMissions: true });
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

  async function seedCompany(ownerUserId?: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Missions M5", issuePrefix: `M${companyId.slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, ...(ownerUserId ? { defaultResponsibleUserId: ownerUserId } : {}),
    });
    return companyId;
  }

  async function seedAgent(companyId: string, values: { runtimeConfig?: Record<string, unknown>; adapterConfig?: Record<string, unknown> } = {}) {
    const id = randomUUID();
    await db.insert(agents).values({
      id, companyId, name: `Agent ${id.slice(0, 4)}`, role: "engineer", status: "idle", adapterType: "claude_local",
      adapterConfig: values.adapterConfig ?? { model: MODEL }, runtimeConfig: values.runtimeConfig ?? {},
    });
    return id;
  }

  async function createMission(companyId: string) {
    const missionsModule = createMissions(db);
    const { mission } = await missionsModule.create({ companyId, userId: "local-board", canProvisionAgents: true, body: {
      prompt: "Write a launch post and publish it to our blog", idempotencyKey: `mission-${randomUUID()}`, project: { mode: "create" },
    } });
    return { missionsModule, mission };
  }

  /** The billing a run's cost events show, as the reconciler would read it. */
  async function observedBilling(runId: string): Promise<ObservedRunBilling> {
    const rows = await db.select({ billingType: costEvents.billingType, costStatus: costEvents.costStatus })
      .from(costEvents).where(eq(costEvents.heartbeatRunId, runId));
    const metered = rows.filter((row) => row.billingType === "metered_api");
    return {
      unpricedMeteredEvents: metered.filter((row) => row.costStatus === "unpriced").length,
      pricedMeteredEvents: metered.filter((row) => row.costStatus !== "unpriced").length,
      subscriptionEvents: rows.filter((row) => row.billingType.startsWith("subscription")).length,
    };
  }

  // S21: the check after each run compares the run's billing with the class
  // the estimate predicted. On Orqestra, agents run on Orqestra's key.
  describe("S21: run billing", () => {
    // The spike found this predicted as a subscription; fixed in harshit-chouhan-04/Orqestra#15.
    it("predicts an agent on Orqestra's key as priced per call", async () => {
      const companyId = await seedCompany();
      await seedAgent(companyId, { runtimeConfig: { platformInference: true } });
      const snapshot = await createMissionUnitOfWork(db).root.capabilitySnapshot(companyId, null, new Date());
      expect(snapshot.models).toEqual([expect.objectContaining({ adapterType: "claude_local", model: MODEL, spendingClass: "live_priced" })]);
    });

    it("finds that a run on Orqestra's key settles as priced metered usage, which contradicts that prediction", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, { runtimeConfig: { platformInference: true } });
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", status: "succeeded", contextSnapshot: { paidBy: "platform" },
      }).returning();
      // readPlatformRunUsage settles every platform run as OpenRouter metered usage.
      await db.insert(costEvents).values({
        companyId, agentId, heartbeatRunId: run!.id, provider: "openrouter", biller: "openrouter", billingType: "metered_api",
        costStatus: "reported", model: `openrouter/anthropic/${MODEL}`, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20,
        costCents: 3, occurredAt: new Date(),
      });
      const observed = await observedBilling(run!.id);
      expect(observed).toEqual({ unpricedMeteredEvents: 0, pricedMeteredEvents: 1, subscriptionEvents: 0 });
      expect(observedBillingContradicts("subscription", observed)).toBe(true);
      expect(observedBillingContradicts("live_priced", observed)).toBe(false);
    });

    // The spike found the hire dropped the key; fixed in harshit-chouhan-04/Orqestra#15.
    it("keeps Orqestra's key on a mission hire", async () => {
      const companyId = await seedCompany();
      const sourceAgentId = await seedAgent(companyId, { runtimeConfig: { platformInference: true } });
      const { mission } = await createMission(companyId);
      const hired = await createMissionUnitOfWork(db).root.hireMissionAgent({
        companyId, missionId: mission.id, roleKey: "writer", name: "Writer", title: "Writer", agentRole: "engineer",
        capabilities: "Writes copy", adapterType: "claude_local", model: MODEL, sourceAgentId,
        expectedSpendingClass: "live_priced" satisfies MissionSpendingClass, instructions: "Write the copy.",
        settings: MISSION_SETTINGS_DEFAULTS, requestedByUserId: "local-board",
      });
      expect(hired).toMatchObject({ ok: true });
      const [agent] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, (hired as { agentId: string }).agentId));
      expect((agent!.runtimeConfig as Record<string, unknown>).platformInference).toBe(true);
    });

    it("can tell a settled run from one whose accounting is still pending", async () => {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId);
      const [pending] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", status: "succeeded", costAccountingPending: true,
      }).returning();
      const [settled] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", status: "succeeded", costAccountingPending: false, costAccountedAt: new Date(),
      }).returning();
      const rows = await db.select({ id: heartbeatRuns.id, pending: heartbeatRuns.costAccountingPending, accountedAt: heartbeatRuns.costAccountedAt })
        .from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
      const byId = new Map(rows.map((row) => [row.id, row]));
      expect(byId.get(pending!.id)).toMatchObject({ pending: true, accountedAt: null });
      expect(byId.get(settled!.id)).toMatchObject({ pending: false, accountedAt: expect.any(Date) });
    });
  });

  // S22: a hire bound to a company AI connection, with no env key.
  describe("S22: AI connection hire", () => {
    async function sharedConnection(allAgents: boolean) {
      const userId = `owner-${randomUUID()}`;
      await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      const companyId = await seedCompany(userId);
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
      const account = await aiConnectionService(db).save(companyId, userId, {
        provider: "anthropic", method: "api_key", name: "Shared Claude", ownership: "shared", apiKey: "fixture-key", agentIds: [], allAgents,
      } as never, "fixture-key");
      const binding = { provider: "anthropic", method: "api_key", mode: "shared", ...account } as const;
      return { userId, companyId, binding };
    }

    async function hireWith(companyId: string, binding: unknown) {
      return createAgentLifecycle(db).requestHire(companyId, {
        name: "Mission writer", role: "engineer", title: "Writer", status: "idle", adapterType: "claude_local", runner: "legacy",
        adapterConfig: { model: MODEL }, runtimeConfig: { aiConnection: binding }, metadata: { missionId: randomUUID(), missionRoleKey: "writer" },
      } as never, { createdByUserId: "local-board" } as never) as Promise<{ id: string; adapterConfig: Record<string, unknown> }>;
    }

    it("runs a hire bound to a shared connection open to every agent, with no env key", async () => {
      const { userId, companyId, binding } = await sharedConnection(true);
      const agent = await hireWith(companyId, binding);
      const runtime = await prepareManagedAiRuntime(db, {
        companyId, agentId: agent.id, responsibleUserId: userId, adapterType: "claude_local", binding, config: agent.adapterConfig,
      });
      try {
        expect(runtime.attribution).toMatchObject({ connectionId: binding.connectionId, grantId: binding.grantId, method: "api_key" });
      } finally { await runtime.cleanup(); }
    });

    it("refuses a run for a hire bound to a connection that is not open to it", async () => {
      const { userId, companyId, binding } = await sharedConnection(false);
      const agent = await hireWith(companyId, binding);
      await expect(prepareManagedAiRuntime(db, {
        companyId, agentId: agent.id, responsibleUserId: userId, adapterType: "claude_local", binding, config: agent.adapterConfig,
      })).rejects.toThrow("This connection is not permitted for this agent");
    });

    // The spike found the snapshot passed no connection method; fixed in M5 slice 3.
    it("predicts a hire bound to an API key connection as priced, in the predictor and the snapshot", async () => {
      const { companyId, binding } = await sharedConnection(true);
      await hireWith(companyId, binding);
      const priced = () => true;
      expect(predictSpendingClass({ adapterType: "claude_local", adapterConfig: { model: MODEL }, connectionMethod: "api_key" }, priced)).toBe("live_priced");
      const snapshot = await createMissionUnitOfWork(db).root.capabilitySnapshot(companyId, null, new Date());
      expect(snapshot.models).toEqual([expect.objectContaining({ model: MODEL, spendingClass: "live_priced" })]);
    });
  });

  // S23: a deliverable key on the outputs of a node task, with no new column.
  describe("S23: deliverable key", () => {
    it("stores a document under the deliverable key, and a work product with the key in its metadata", async () => {
      const companyId = await seedCompany();
      const { mission } = await createMission(companyId);
      const node = await issueService(db).create(companyId, { title: "Write the launch post", status: "todo", parentId: mission.rootIssueId });
      // Deliverable keys and document keys allow the same characters and length.
      const document = await documentService(db).upsertIssueDocument({
        issueId: node.id, key: "launch-post", title: "Launch post", format: "markdown", body: "# Spring launch", createdByUserId: "local-board",
      });
      expect(document).toMatchObject({ document: expect.objectContaining({ key: "launch-post" }) });
      const product = await workProductService(db).createForIssue(node.id, companyId, {
        type: "artifact", provider: "paperclip", title: "Launch image", status: "active", metadata: { deliverableKey: "launch-image" },
      });
      const [stored] = await db.select({ metadata: issueWorkProducts.metadata }).from(issueWorkProducts).where(eq(issueWorkProducts.id, product!.id));
      expect(stored!.metadata).toMatchObject({ deliverableKey: "launch-image" });
    });
  });

  // S24: a gated tool call posts its confirmation on the run's task
  // (tool-gateway-action-approvals.test.ts). For a publish step that is a node task.
  describe("S24: where a publish confirmation lands", () => {
    // The spike found the view did not show it; M5 slice 5 adds pendingConfirmations.
    it("does not show a node task's pending confirmation as the mission's own interaction", async () => {
      const companyId = await seedCompany();
      const { missionsModule, mission } = await createMission(companyId);
      const node = await issueService(db).create(companyId, { title: "Publish the post", status: "todo", parentId: mission.rootIssueId });
      await db.insert(issueThreadInteractions).values({
        companyId, issueId: node.id, kind: "request_confirmation", status: "pending",
        payload: { version: 1, prompt: "Publish the launch post to the blog?" } as never,
      });
      const view = await missionsModule.get(companyId, mission.id);
      expect(view.openInteraction ?? null).toBeNull();
    });
  });

  // S25: company export today, with a mission in the company.
  describe("S25: export", () => {
    // The spike found export skipped them; M5 slice 6 exports the tasks and a missions section.
    it("exports the mission's tasks and the mission, and a mission row needs a goal, carried as its title", async () => {
      const companyId = await seedCompany();
      const { mission } = await createMission(companyId);
      await issueService(db).create(companyId, { title: "Ordinary task", status: "todo" });
      const exported = await companyPortabilityService(db).exportBundle(companyId, {
        include: { company: true, agents: false, projects: true, issues: true, skills: false },
      });
      expect(exported.manifest.issues.map((issue) => issue.title)).toContain("Ordinary task");
      expect(exported.manifest.issues.length).toBeGreaterThan(1);
      expect(exported.warnings.some((warning) => /Skipped \d+ mission tasks? from export/.test(warning))).toBe(false);
      expect(exported.manifest.missions?.map((entry) => entry.title)).toEqual([mission.title]);
      const [row] = await db.select({ goalId: missions.goalId }).from(missions).where(eq(missions.id, mission.id));
      expect(row!.goalId).toEqual(expect.any(String));
      expect(missions.goalId.notNull).toBe(true);
    });
  });

  // S26: the Strategist has no skill today; a catalog skill can be installed
  // and attached to a hired agent.
  describe("S26: skills", () => {
    it("gives the Strategist no skill today", async () => {
      const companyId = await seedCompany();
      const strategist = await builtInAgentService(db).ensure(companyId, "strategist");
      const desired = readPaperclipSkillSyncPreference((strategist.agent!.adapterConfig ?? {}) as Record<string, unknown>).desiredSkills;
      expect(desired).toEqual([]);
    });

    it("installs a catalog skill into the company by its catalog id", async () => {
      const companyId = await seedCompany();
      const result = await companySkillService(db).installFromCatalog(companyId, { catalogSkillId: "paperclipai:bundled:paperclip-operations:task-planning" });
      expect(result.skill.key).toContain("task-planning");
    });
  });
});
