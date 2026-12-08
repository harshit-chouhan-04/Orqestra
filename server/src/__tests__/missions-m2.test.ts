import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  approvals,
  budgetPolicies,
  companies,
  createDb,
  issueRelations,
  issues,
  missionNodes,
  missionProposals,
  missionRoles,
  missions,
  projects,
  type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { approvalService } from "../services/approvals.js";
import { documentService } from "../services/documents.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import { secretService } from "../services/secrets.js";
import { createMissions } from "../modules/missions/index.js";

// Wakeups would start a real agent run; these tests assert the wake request only.
const wakeups = vi.hoisted(() => ({ calls: [] as Array<{ issueId: string; agentId: string | null }> }));
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async (input: { issue: { id: string; assigneeAgentId: string | null } }) => {
    wakeups.calls.push({ issueId: input.issue.id, agentId: input.issue.assigneeAgentId });
    return null;
  }),
}));

const support = await getEmbeddedPostgresTestSupport();

const MODEL = "claude-sonnet-5-5";
const BRIEF = {
  version: 1,
  objective: "Build a landing page for the spring launch",
  outcomeSummary: "A deployed landing page with a signup form",
  workType: "software",
  secondaryWorkTypes: [],
  complexityTier: "M",
  complexityRationale: "Two deliverables, one integration",
  deliverables: [{ key: "site", title: "Site", kind: "deployed_app", description: "The page", required: true }],
  requirements: [],
  constraints: [],
  acceptanceCriteria: [{ key: "works", text: "Signup stores an email", deliverableKeys: ["site"], verification: "independent_review", method: "Submit the form" }],
  assumptions: [],
  ambiguities: [],
  outOfScope: [],
};
const role = (roleKey: string, kind: string, reportsToRoleKey: string | null, staffing: Record<string, unknown>) => ({
  roleKey, title: `Mission ${roleKey}`, kind, responsibilities: ["Do the work"], capabilities: ["web"], modelTier: "strong",
  requiresTools: [], reportsToRoleKey, staffing,
});
const node = (key: string, ownerRoleKey: string, extra: Record<string, unknown> = {}) => ({
  key, title: `Task ${key}`, description: `Do ${key}`, kind: "production", ownerRoleKey, workstream: "main", effort: "M",
  dependsOn: [], producesDeliverableKeys: [], verifiesNodeKeys: [], acceptanceCriteriaKeys: [], ...extra,
});

/**
 * Orqestra Missions M2: launch an approved plan, staff its roles through the
 * normal hire path, create its tasks with their dependencies, follow their
 * progress and report. Planning is covered by missions-m1.test.ts; these
 * tests start from an approved plan.
 */
(support.supported ? describe : describe.skip)("missions m2", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m2-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m2";
    database = await startEmbeddedPostgresTestDatabase("missions-m2-impl-");
    db = createDb(database.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableMissions: true });
  }, 60_000);
  afterEach(async () => {
    wakeups.calls.length = 0;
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

  /** The lifecycle driver does not run in tests; this is what it does once an agent is set up. */
  async function makeReady(agentId: string) {
    await db.update(agents).set({ status: "idle", lifecycleState: "ready" }).where(eq(agents.id, agentId));
  }

  /**
   * A mission whose plan the board approved: a reused lead (also the agent the
   * model was seen on), a hired producer and a hired verifier, and three tasks
   * plan -> build -> check.
   */
  async function approvedMission(options: { requireHireApproval: boolean; capCents?: number | null; completeness?: "complete" | "partial" }) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Missions M2", issuePrefix: `X${companyId.slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false });
    const leadId = randomUUID();
    await db.insert(agents).values({ id: leadId, companyId, name: "Lead", role: "pm", status: "idle", lifecycleState: "ready",
      adapterType: "claude_local", adapterConfig: { model: MODEL } });
    const missionsModule = createMissions(db);
    const { mission } = await missionsModule.create({ companyId, userId: "local-board", canProvisionAgents: true, body: {
      prompt: "Build a landing page for the spring launch with a signup form",
      idempotencyKey: `mission-${randomUUID()}`,
      project: { mode: "create" },
      ...(options.capCents ? { executionBudgetCapCents: options.capCents } : {}),
    } });
    if (options.requireHireApproval) {
      await db.update(companies).set({ requireBoardApprovalForNewAgents: true }).where(eq(companies.id, companyId));
    }

    const workforce = { version: 1, roles: [
      role("lead", "lead", null, { mode: "reuse", agentId: leadId, rationale: "Already here" }),
      role("dev", "producer", "lead", { mode: "hire", rationale: "Builds the page" }),
      role("qa", "verifier", "lead", { mode: "hire", rationale: "Checks the page" }),
    ] };
    const graph = { version: 1, nodes: [
      node("check", "qa", { kind: "verification", dependsOn: ["build"], verifiesNodeKeys: ["build"], acceptanceCriteriaKeys: ["works"] }),
      node("plan", "lead", { kind: "coordination" }),
      node("build", "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"], acceptanceCriteriaKeys: ["works"] }),
    ] };
    const plan = await documentService(db).upsertIssueDocument({
      issueId: mission.rootIssueId, key: "plan", title: "Mission plan", format: "markdown", body: "# Plan", createdByUserId: null,
    } as never);
    const revisionId = plan.document.latestRevisionId!;
    const proposal = (step: string, stepSequence: number, payload: Record<string, unknown>, documentRevisionId: string | null) => ({
      companyId, missionId: mission.id, step, stepSequence, runId: randomUUID(), agentId: randomUUID(), status: "accepted",
      payloadSha256: randomUUID(), payload, validationIssues: [], documentRevisionId,
    });
    await db.insert(missionProposals).values([
      proposal("brief", 1, { brief: BRIEF }, null),
      proposal("plan", 2, { workforce, graph, narrativeMarkdown: "" }, revisionId),
    ]);
    const resolved = { adapterType: "claude_local", model: MODEL, spendingClass: "subscription" };
    const planRole = (roleKey: string, staffing: "reuse" | "hire") => ({
      roleKey, title: `Mission ${roleKey}`, kind: "producer", staffing, agentId: staffing === "reuse" ? leadId : null,
      modelTier: "strong", resolvedModel: resolved, unresolvedReason: null, nodeCount: 1,
    });
    const completeness = options.completeness ?? "partial";
    await db.update(missions).set({
      phase: "approved",
      planRevisionId: revisionId,
      approvedAt: new Date(),
      approvedByUserId: "local-board",
      capabilitySnapshot: { takenAt: new Date().toISOString(), agents: [], models: [{
        adapterType: "claude_local", model: MODEL, available: true, providerReady: true, toolUse: true, coding: true,
        catalogTier: null, spendingClass: "subscription", pricePerMillionCents: null, sourceAgentId: leadId,
      }] },
      estimate: {
        currency: "USD", estimatorVersion: "token-profile-1", completeness, pricedNodeCount: completeness === "complete" ? 3 : 0, totalNodeCount: 3,
        pricedPortion: completeness === "complete" ? { lowCents: 100, expectedCents: 200, highCents: 400 } : null,
        exclusions: [], capCheck: null,
        planRoles: [planRole("lead", "reuse"), planRole("dev", "hire"), planRole("qa", "hire")],
        planStats: { nodeCount: 3, depth: 3, criticalPathEffort: 9, maxParallel: 1, nodesPerRole: { lead: 1, dev: 1, qa: 1 } },
      },
    }).where(eq(missions.id, mission.id));
    const approved = await missionsModule.get(companyId, mission.id);
    expect(approved).toMatchObject({ phase: "approved", launchBlockers: [] });
    return { companyId, leadId, missionsModule, mission: approved };
  }

  const launchInput = (companyId: string, mission: { id: string; phaseVersion: number }, extra: Record<string, unknown> = {}) => ({
    companyId, missionId: mission.id, expectedPhaseVersion: mission.phaseVersion, executionBudgetCents: 2_000,
    acknowledgeUnpricedWork: true, userId: "local-board", canManageBudgets: true, ...extra,
  });

  async function nodeIssues(missionId: string) {
    return db.select({ nodeKey: missionNodes.nodeKey, position: missionNodes.position, issueId: missionNodes.issueId,
      status: issues.status, assigneeAgentId: issues.assigneeAgentId, originKind: issues.originKind, projectId: issues.projectId,
      parentId: issues.parentId, hiddenAt: issues.hiddenAt })
      .from(missionNodes).leftJoin(issues, eq(issues.id, missionNodes.issueId))
      .where(eq(missionNodes.missionId, missionId)).orderBy(missionNodes.position);
  }

  it("refuses a launch without budget permission, with a stale version, over the cap, or without acknowledging unpriced work", async () => {
    const { companyId, missionsModule, mission } = await approvedMission({ requireHireApproval: false, capCents: 1_000 });
    await expect(missionsModule.launch(launchInput(companyId, mission, { canManageBudgets: false }))).rejects.toMatchObject({ kind: "forbidden" });
    await expect(missionsModule.launch(launchInput(companyId, mission, { expectedPhaseVersion: mission.phaseVersion - 1 })))
      .rejects.toMatchObject({ code: "mission_version_conflict" });
    await expect(missionsModule.launch(launchInput(companyId, mission, { executionBudgetCents: 1_001 })))
      .rejects.toMatchObject({ code: "execution_budget_exceeds_cap" });
    await expect(missionsModule.launch(launchInput(companyId, mission, { executionBudgetCents: 1_000, acknowledgeUnpricedWork: false })))
      .rejects.toMatchObject({ code: "mission_unpriced_work_unacknowledged" });
    expect(await db.select().from(missionRoles).where(eq(missionRoles.missionId, mission.id))).toEqual([]);
    expect((await missionsModule.get(companyId, mission.id)).phase).toBe("approved");
  });

  it("launches, hires each role once through its approval, creates the tasks in dependency order, and completes with a report", async () => {
    const { companyId, leadId, missionsModule, mission } = await approvedMission({ requireHireApproval: true });
    const launched = await missionsModule.launch(launchInput(companyId, mission));
    expect(launched).toMatchObject({ phase: "staffing", execution: { budgetCents: 2_000 } });

    // Launch raises the project hard stop to planning spend plus the execution budget.
    const [policy] = await db.select().from(budgetPolicies).where(and(
      eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, mission.projectId)));
    expect(policy).toMatchObject({ amount: 2_000, hardStopEnabled: true, windowKind: "lifetime" });

    await missionsModule.reconcile(mission.id);
    await missionsModule.reconcile(mission.id);
    const staffing = await missionsModule.get(companyId, mission.id);
    expect(staffing.phase).toBe("staffing");
    expect(staffing.team.map((entry) => [entry.roleKey, entry.status])).toEqual([["lead", "ready"], ["dev", "awaiting_approval"], ["qa", "awaiting_approval"]]);

    // One pending agent and one hire approval per hired role, tagged with the mission and role, even after two passes.
    const hired = await db.select().from(agents).where(and(eq(agents.companyId, companyId), sql`${agents.metadata} ->> 'missionId' = ${mission.id}`));
    expect(hired.map((agent) => [agent.metadata?.missionRoleKey, agent.status]).sort()).toEqual([["dev", "pending_approval"], ["qa", "pending_approval"]]);
    // The hire keeps the harness and model the estimate priced, with the Strategist's run limits.
    for (const agent of hired) {
      expect(agent.adapterType).toBe("claude_local");
      expect(agent.adapterConfig).toMatchObject({ model: MODEL, timeoutSec: 900, maxTurnsPerRun: 40 });
      expect(agent.runtimeConfig).toMatchObject({ heartbeat: { maxDailyCostCents: 1_000, maxConcurrentRuns: 2 } });
    }
    expect(hired.every((agent) => (agent.adapterConfig as Record<string, unknown>).instructionsBundleMode === "managed")).toBe(true);
    const hireApprovals = await db.select().from(approvals).where(and(eq(approvals.companyId, companyId), eq(approvals.type, "hire_agent")));
    expect(hireApprovals).toHaveLength(2);
    expect(hireApprovals.every((approval) => (approval.payload as Record<string, unknown>).budgetMonthlyCents === 5_000)).toBe(true);
    expect(await db.select().from(missionNodes).where(sql`${missionNodes.missionId} = ${mission.id} and ${missionNodes.issueId} is not null`)).toEqual([]);

    for (const approval of hireApprovals) await approvalService(db).approve(approval.id, "local-board");
    for (const agent of hired) await makeReady(agent.id);
    // The approved hire carries its monthly hard stop.
    const agentPolicies = await db.select().from(budgetPolicies).where(and(eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, "agent")));
    expect(agentPolicies.filter((entry) => hired.some((agent) => agent.id === entry.scopeId)).map((entry) => entry.amount)).toEqual([5_000, 5_000]);

    await missionsModule.reconcile(mission.id);
    const executing = await missionsModule.get(companyId, mission.id);
    expect(executing.phase).toBe("executing");
    const devId = hired.find((agent) => agent.metadata?.missionRoleKey === "dev")!.id;
    const qaId = hired.find((agent) => agent.metadata?.missionRoleKey === "qa")!.id;
    const created = await nodeIssues(mission.id);
    expect(created.map((row) => [row.nodeKey, row.status, row.assigneeAgentId])).toEqual([
      ["plan", "todo", leadId], ["build", "blocked", devId], ["check", "blocked", qaId],
    ]);
    expect(created.every((row) => row.originKind === "mission_node" && row.projectId === mission.projectId
      && row.parentId === mission.rootIssueId && row.hiddenAt === null)).toBe(true);
    const ids = Object.fromEntries(created.map((row) => [row.nodeKey, row.issueId!]));
    const edges = await db.select({ blocker: issueRelations.issueId, blocked: issueRelations.relatedIssueId }).from(issueRelations)
      .where(eq(issueRelations.companyId, companyId));
    expect(edges).toEqual(expect.arrayContaining([{ blocker: ids.plan, blocked: ids.build }, { blocker: ids.build, blocked: ids.check }]));
    expect(edges).toHaveLength(2);
    // Only the task that can start now is woken; the dependency path wakes the rest.
    expect(wakeups.calls).toEqual([{ issueId: ids.plan, agentId: leadId }]);

    // Reconciling again creates nothing more.
    await missionsModule.reconcile(mission.id);
    expect(await db.select().from(issues).where(eq(issues.originKind, "mission_node"))).toHaveLength(3);

    const svc = issueService(db);
    for (const key of ["plan", "build", "check"]) await svc.update(ids[key]!, { status: "done" });
    await missionsModule.reconcile(mission.id);
    const completed = await missionsModule.get(companyId, mission.id);
    expect(completed).toMatchObject({ phase: "completed", report: { documentKey: "report", issueId: mission.rootIssueId } });
    expect(completed.execution?.completedAt).toBeTruthy();
    const report = await documentService(db).getIssueDocumentByKey(mission.rootIssueId, "report");
    expect(report?.body).toContain("Every task of the approved plan is done.");
    expect(report?.body).toContain("**Site** (deployed_app)");
    const [root] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, mission.rootIssueId));
    expect(root!.status).toBe("done");
    // Hired agents stay, idle.
    const after = await db.select({ status: agents.status }).from(agents).where(sql`${agents.id} in (${devId}, ${qaId})`);
    expect(after.map((agent) => agent.status)).toEqual(["idle", "idle"]);
  });

  it("hires directly when the company does not require approval, and adopts an agent left by a crashed hire", async () => {
    const { companyId, missionsModule, mission } = await approvedMission({ requireHireApproval: false });
    await missionsModule.launch(launchInput(companyId, mission));
    // Simulate a crash after the dev hire: the tagged agent exists, the role row still says hiring.
    const [devRole] = await db.select().from(missionRoles).where(and(eq(missionRoles.missionId, mission.id), eq(missionRoles.roleKey, "dev")));
    const orphanId = randomUUID();
    await db.insert(agents).values({ id: orphanId, companyId, name: "Orphan dev", role: "general", status: "idle", lifecycleState: "ready",
      adapterType: "claude_local", adapterConfig: { model: MODEL }, metadata: { missionId: mission.id, missionRoleKey: "dev" } });
    await db.update(missionRoles).set({ status: "hiring" }).where(eq(missionRoles.id, devRole!.id));

    await missionsModule.reconcile(mission.id);
    const roles = await db.select().from(missionRoles).where(eq(missionRoles.missionId, mission.id));
    expect(roles.find((entry) => entry.roleKey === "dev")).toMatchObject({ agentId: orphanId, status: "ready" });
    const qa = roles.find((entry) => entry.roleKey === "qa")!;
    expect(qa).toMatchObject({ status: "ready", hireApprovalId: null });
    expect(await db.select().from(approvals).where(eq(approvals.companyId, companyId))).toEqual([]);
    const tagged = await db.select({ id: agents.id }).from(agents).where(sql`${agents.metadata} ->> 'missionRoleKey' = 'dev'`);
    expect(tagged).toEqual([{ id: orphanId }]);
  });

  it("stops on a rejected hire and hires again on retry", async () => {
    const { companyId, missionsModule, mission } = await approvedMission({ requireHireApproval: true });
    await missionsModule.launch(launchInput(companyId, mission));
    await missionsModule.reconcile(mission.id);
    const [devRole] = await db.select().from(missionRoles).where(and(eq(missionRoles.missionId, mission.id), eq(missionRoles.roleKey, "dev")));
    await approvalService(db).reject(devRole!.hireApprovalId!, "local-board", "Not this one");
    await missionsModule.reconcile(mission.id);
    const blocked = await missionsModule.get(companyId, mission.id);
    expect(blocked).toMatchObject({ phase: "blocked", stop: { code: "role_hire_rejected" }, resumePhase: "staffing" });

    const retried = await missionsModule.retry({ companyId, missionId: mission.id, expectedPhaseVersion: blocked.phaseVersion, userId: "local-board" });
    expect(retried.phase).toBe("staffing");
    await missionsModule.reconcile(mission.id);
    const [again] = await db.select().from(missionRoles).where(eq(missionRoles.id, devRole!.id));
    expect(again).toMatchObject({ status: "awaiting_approval" });
    expect(again!.hireApprovalId).not.toBe(devRole!.hireApprovalId);
  });

  it("copies a company secret reference to the hire, which the hire path accepts, and keeps the priced class", async () => {
    const { companyId, leadId, missionsModule, mission } = await approvedMission({ requireHireApproval: false, completeness: "complete" });
    const secret = await secretService(db).create(companyId, { name: "anthropic", provider: "local_encrypted", value: "sk-ant-test-value" } as never) as { id: string };
    const env = { ANTHROPIC_API_KEY: { type: "secret_ref", secretId: secret.id, version: "latest" } };
    await db.update(agents).set({ adapterConfig: { model: MODEL, env } }).where(eq(agents.id, leadId));
    // The estimate recorded the class the source agent has now.
    const lead = await missionsModule.get(companyId, mission.id);
    const [row] = await db.select({ estimate: missions.estimate }).from(missions).where(eq(missions.id, mission.id));
    const { predictSpendingClass } = await import("../modules/missions/domain/spending-class.js");
    const { isModelPriced } = await import("../modules/missions/adapters/pricing.js");
    const expected = predictSpendingClass({ adapterType: "claude_local", adapterConfig: { model: MODEL, env }, connectionMethod: null }, isModelPriced);
    const estimate = row!.estimate as { planRoles: Array<{ resolvedModel: { spendingClass: string } }> };
    for (const entry of estimate.planRoles) entry.resolvedModel.spendingClass = expected;
    await db.update(missions).set({ estimate: estimate as never }).where(eq(missions.id, mission.id));

    await missionsModule.launch(launchInput(companyId, lead));
    await missionsModule.reconcile(mission.id);
    const hired = await db.select().from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${mission.id}`);
    expect(hired).toHaveLength(2);
    for (const agent of hired) {
      expect((agent.adapterConfig as { env?: Record<string, unknown> }).env?.ANTHROPIC_API_KEY).toMatchObject({ type: "secret_ref", secretId: secret.id });
    }
    expect((await missionsModule.get(companyId, mission.id)).team.every((entry) => entry.status === "ready")).toBe(true);
  });

  it("refuses a hire whose spending class would differ from the approved estimate", async () => {
    const { companyId, missionsModule, mission } = await approvedMission({ requireHireApproval: false });
    // The estimate said subscription; a person's own key on the source agent is never copied.
    const [row] = await db.select({ estimate: missions.estimate }).from(missions).where(eq(missions.id, mission.id));
    const leadId = (row!.estimate as { planRoles: Array<{ agentId: string | null }> }).planRoles[0]!.agentId!;
    await db.update(agents).set({ adapterConfig: { model: MODEL, env: { ANTHROPIC_API_KEY: { type: "user_secret_ref", key: "mine" } } } })
      .where(eq(agents.id, leadId));
    await missionsModule.launch(launchInput(companyId, mission));
    await missionsModule.reconcile(mission.id);
    await missionsModule.reconcile(mission.id);
    const blocked = await missionsModule.get(companyId, mission.id);
    expect(blocked).toMatchObject({ phase: "blocked", stop: { code: "role_spending_class_changed" } });
    expect(await db.select().from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${mission.id}`)).toEqual([]);
  });

  describe("while executing", () => {
    async function executingMission() {
      const setup = await approvedMission({ requireHireApproval: false });
      await setup.missionsModule.launch(launchInput(setup.companyId, setup.mission));
      await setup.missionsModule.reconcile(setup.mission.id);
      for (const agent of await db.select().from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${setup.mission.id}`)) await makeReady(agent.id);
      await setup.missionsModule.reconcile(setup.mission.id);
      await setup.missionsModule.reconcile(setup.mission.id);
      const view = await setup.missionsModule.get(setup.companyId, setup.mission.id);
      expect(view.phase).toBe("executing");
      const ids = Object.fromEntries((await nodeIssues(setup.mission.id)).map((row) => [row.nodeKey, row.issueId!]));
      return { ...setup, ids };
    }

    it("stops for a person when the verifier blocks its task after the work is done", async () => {
      const { companyId, missionsModule, mission, ids } = await executingMission();
      const svc = issueService(db);
      await svc.update(ids.plan!, { status: "done" });
      await svc.update(ids.build!, { status: "done" });
      // Blocked only by finished inputs and never started: still waiting for the verifier.
      await missionsModule.reconcile(mission.id);
      expect((await missionsModule.get(companyId, mission.id)).phase).toBe("executing");
      await db.update(issues).set({ startedAt: new Date() }).where(eq(issues.id, ids.check!));
      await missionsModule.reconcile(mission.id);
      expect(await missionsModule.get(companyId, mission.id)).toMatchObject({ phase: "blocked", stop: { code: "verification_failed" } });
    });

    it("pauses at the execution budget and resumes only through the budget incident", async () => {
      const { companyId, missionsModule, mission } = await executingMission();
      await db.update(projects).set({ pauseReason: "budget", pausedAt: new Date() }).where(eq(projects.id, mission.projectId));
      await missionsModule.reconcile(mission.id);
      const paused = await missionsModule.get(companyId, mission.id);
      expect(paused).toMatchObject({ phase: "paused", stop: { code: "execution_budget_reached" }, execution: { budgetPaused: true } });
      await expect(missionsModule.resume({ companyId, missionId: mission.id, expectedPhaseVersion: paused.phaseVersion, userId: "local-board", canManageBudgets: true }))
        .rejects.toMatchObject({ code: "mission_resume_via_budget_incident" });
      await db.update(projects).set({ pauseReason: null, pausedAt: null }).where(eq(projects.id, mission.projectId));
      await missionsModule.reconcile(mission.id);
      expect((await missionsModule.get(companyId, mission.id)).phase).toBe("executing");
    });

    it("stops when a person cancels a mission task", async () => {
      const { companyId, missionsModule, mission, ids } = await executingMission();
      await issueService(db).update(ids.build!, { status: "cancelled" });
      await missionsModule.reconcile(mission.id);
      expect(await missionsModule.get(companyId, mission.id)).toMatchObject({ phase: "blocked", stop: { code: "node_cancelled" }, resumePhase: "executing" });
    });

    it("cancels the open tasks but keeps the hired agents", async () => {
      const { companyId, missionsModule, mission, ids } = await executingMission();
      await issueService(db).update(ids.plan!, { status: "done" });
      const current = await missionsModule.get(companyId, mission.id);
      await missionsModule.cancel({ companyId, missionId: mission.id, expectedPhaseVersion: current.phaseVersion, userId: "local-board" });
      const rows = await nodeIssues(mission.id);
      expect(rows.map((row) => [row.nodeKey, row.status])).toEqual([["plan", "done"], ["build", "cancelled"], ["check", "cancelled"]]);
      const hired = await db.select({ status: agents.status }).from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${mission.id}`);
      expect(hired.map((agent) => agent.status)).toEqual(["idle", "idle"]);
    });
  });

  it("withdraws open hire approvals when a staffing mission is cancelled", async () => {
    const { companyId, missionsModule, mission } = await approvedMission({ requireHireApproval: true });
    await missionsModule.launch(launchInput(companyId, mission));
    await missionsModule.reconcile(mission.id);
    const current = await missionsModule.get(companyId, mission.id);
    await missionsModule.cancel({ companyId, missionId: mission.id, expectedPhaseVersion: current.phaseVersion, userId: "local-board" });
    const rows = await db.select({ status: approvals.status }).from(approvals).where(and(eq(approvals.companyId, companyId), eq(approvals.type, "hire_agent")));
    expect(rows.map((row) => row.status)).toEqual(["cancelled", "cancelled"]);
  });
});
