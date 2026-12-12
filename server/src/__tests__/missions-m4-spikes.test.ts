import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents, approvals, budgetPolicies, companies, costEvents, createDb, heartbeatRuns, issues, missionNodes, missionRoles, missions, projects, type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAgentLifecycle } from "../services/agent-lifecycle.js";
import { approvalService } from "../services/approvals.js";
import { assertAssignableAgent } from "../services/agent-assignability.js";
import { accessService } from "../services/access.js";
import { issueService } from "../services/issues.js";
import { costService } from "../services/costs.js";
import { budgetService, flushBudgetEvaluationWork } from "../services/budgets.js";
import { resolveLedgerScopeForRun } from "../services/heartbeat/run-state.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createMissions } from "../modules/missions/index.js";
import { missionFixtures } from "./helpers/missions-fixtures.js";

// Wakeups would start a real agent run; these spikes do not need them.
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async () => null),
}));

const support = await getEmbeddedPostgresTestSupport();

/**
 * Orqestra Missions M4, phase 0 (doc/plans/2026-12-11-orqestra-missions-m4.md).
 * These spikes pin the platform facts M4 would build on: one approval for
 * several hires (S15), a mission's spend by its task tree (S16), adding to a
 * project budget (S17), the Strategist reading the root task's files (S18),
 * when planning starts after create (S19) and the cost of the list (S20).
 * They add no mission behavior.
 */
(support.supported ? describe : describe.skip)("missions m4 phase 0", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let fixtures: ReturnType<typeof missionFixtures>;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m4-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m4-spikes";
    database = await startEmbeddedPostgresTestDatabase("missions-m4-");
    db = createDb(database.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableMissions: true });
    fixtures = missionFixtures(db);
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

  async function seedCompany(requireApproval = false) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Missions M4", issuePrefix: `M${companyId.slice(0, 4).toUpperCase()}`, requireBoardApprovalForNewAgents: requireApproval,
    });
    return companyId;
  }

  async function seedAgent(companyId: string, name: string) {
    const id = randomUUID();
    await db.insert(agents).values({ id, companyId, name, role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: {} });
    return id;
  }

  async function seedProject(companyId: string) {
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Shared project", status: "in_progress" });
    return projectId;
  }

  async function createMission(companyId: string, project: { mode: "create" } | { mode: "attach"; projectId: string } = { mode: "create" }) {
    const missionsModule = createMissions(db);
    const { mission } = await missionsModule.create({ companyId, userId: "local-board", canProvisionAgents: true, body: {
      prompt: "Write a pricing page with yearly and monthly prices",
      idempotencyKey: `mission-${randomUUID()}`,
      project,
    } });
    return { missionsModule, mission };
  }

  /** A pending mission hire, as `hireMissionAgent` requests it. */
  async function pendingHire(companyId: string, missionId: string, roleKey: string) {
    return createAgentLifecycle(db).requestHire(companyId, {
      name: `Mission ${roleKey}`, role: "engineer", title: `Mission ${roleKey}`, status: "pending_approval",
      adapterType: "claude_local", adapterConfig: { model: "claude-sonnet-5-5" },
      metadata: { missionId, missionRoleKey: roleKey },
    } as never, { createdByUserId: "board-user" });
  }

  // S15: a team approval must activate several pending agents. In Phase 0 only
  // `hire_agent` had decision effects; slice 4 gives `hire_agents` its own.
  describe("S15: one approval for several hires", () => {
    it("activates every listed agent of the company when a hire_agents approval is approved (slice 4), and no other company's", async () => {
      const companyId = await seedCompany(true);
      const missionId = randomUUID();
      const writer = await pendingHire(companyId, missionId, "writer");
      const designer = await pendingHire(companyId, missionId, "designer");
      const stranger = await pendingHire(await seedCompany(true), missionId, "stranger");
      const approval = await approvalService(db).create(companyId, {
        type: "hire_agents", requestedByAgentId: null, requestedByUserId: "board-user", status: "pending",
        payload: { missionId, agents: [{ agentId: writer.id }, { agentId: designer.id }, { agentId: stranger.id }] },
        decisionNote: null, decidedByUserId: null, decidedAt: null, updatedAt: new Date(),
      });

      await approvalService(db).approve(approval.id, "board-user");
      const [decided] = await db.select().from(approvals).where(eq(approvals.id, approval.id));
      expect(decided!.status).toBe("approved");
      for (const agent of [writer, designer]) {
        await expect(assertAssignableAgent(db, companyId, agent.id, { kind: "work" })).resolves.toBeUndefined();
      }
      // A listed agent of another company is left as it is.
      const [other] = await db.select({ status: agents.status }).from(agents).where(eq(agents.id, stranger.id));
      expect(other!.status).toBe("pending_approval");
    });

    it("activates each agent through the per-agent hire decision, which takes its own transaction", async () => {
      const companyId = await seedCompany(true);
      const missionId = randomUUID();
      const writer = await pendingHire(companyId, missionId, "writer");
      const designer = await pendingHire(companyId, missionId, "designer");
      // With no open hire_agent approval, the lifecycle decides the agent directly.
      for (const agent of [writer, designer]) await createAgentLifecycle(db).approveHire(agent.id, "board-user");
      for (const agent of [writer, designer]) {
        await expect(assertAssignableAgent(db, companyId, agent.id, { kind: "work" })).resolves.toBeUndefined();
      }
    });

    it("leaves every agent unassignable after a decline of each", async () => {
      const companyId = await seedCompany(true);
      const missionId = randomUUID();
      const writer = await pendingHire(companyId, missionId, "writer");
      const designer = await pendingHire(companyId, missionId, "designer");
      for (const agent of [writer, designer]) await createAgentLifecycle(db).rejectHire(agent.id, "board-user");
      for (const agent of [writer, designer]) {
        await expect(assertAssignableAgent(db, companyId, agent.id, { kind: "work" })).rejects.toMatchObject({ status: 409 });
      }
    });
  });

  // S16: in a shared project, a mission counts only the spend of its own task
  // tree. A run's cost event takes its task from the run's context.
  describe("S16: spend by task tree", () => {
    it("tags a run's cost with its task, and sums the mission's tree without the project's other work", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const agentId = await seedAgent(companyId, "Writer");
      const { mission } = await createMission(companyId, { mode: "attach", projectId });
      const svc = issueService(db);
      // Mission steps and node tasks are direct children of the root task (reconcile.ts).
      const step = await svc.create(companyId, { title: "Brief step", status: "todo", projectId, parentId: mission.rootIssueId });
      const task = await svc.create(companyId, { title: "Write copy", status: "todo", projectId, parentId: mission.rootIssueId });
      const unrelated = await svc.create(companyId, { title: "Someone else's task", status: "todo", projectId });

      // The cost scope of a run comes from its context's task.
      const [run] = await db.insert(heartbeatRuns).values({
        id: randomUUID(), companyId, agentId, invocationSource: "assignment", status: "running", issueId: task.id,
        contextSnapshot: { issueId: task.id },
      }).returning();
      expect(await resolveLedgerScopeForRun(db, companyId, run!)).toMatchObject({ issueId: task.id, projectId });

      const spend = (issueId: string | null, costCents: number) => db.insert(costEvents).values({
        companyId, agentId, projectId, issueId, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
        model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents, occurredAt: new Date(),
      });
      await spend(step.id, 30);
      await spend(task.id, 45);
      await spend(unrelated.id, 500);
      await spend(null, 7); // a project run with no task is not the mission's

      const tree = await costService(db).issueTreeSummary(companyId, mission.rootIssueId);
      expect(tree.costCents).toBe(75);
      expect(tree.issueCount).toBe(3);
    });

    it("moves a sub-task an agent asks to nest under a mission task to the top level, out of the tree", async () => {
      const companyId = await seedCompany();
      const projectId = await seedProject(companyId);
      const { mission } = await createMission(companyId, { mode: "attach", projectId });
      const svc = issueService(db);
      const task = await svc.create(companyId, { title: "Write copy", status: "todo", projectId, parentId: mission.rootIssueId });
      // Agents may nest two levels (MAX_AGENT_TASK_HIERARCHY_DEPTH). With no
      // expectedParentId, a deeper request is placed at the top level.
      const sub = await svc.create(companyId, { title: "Draft the FAQ", status: "todo", projectId, parentId: task.id });
      expect((await db.select({ parentId: issues.parentId }).from(issues).where(eq(issues.id, sub.id)))[0]!.parentId).toBeNull();
      // A board-user nest keeps it in the tree.
      const nested = await svc.create(companyId, { title: "Draft the FAQ", status: "todo", projectId, parentId: task.id, parentDepthPolicy: "allow_nested" });
      expect((await db.select({ parentId: issues.parentId }).from(issues).where(eq(issues.id, nested.id)))[0]!.parentId).toBe(task.id);
    });
  });

  // S17: launch into an existing project adds the mission's budget to the
  // project's hard stop instead of replacing it.
  describe("S17: adding to a project budget", () => {
    async function pausedProject(spentCents: number, amount: number) {
      const companyId = await seedCompany();
      const agentId = await seedAgent(companyId, "Writer");
      const projectId = await seedProject(companyId);
      await db.insert(budgetPolicies).values({
        companyId, scopeType: "project", scopeId: projectId, metric: "billed_cents", windowKind: "lifetime",
        amount, hardStopEnabled: true, notifyEnabled: true, isActive: true,
      });
      const service = budgetService(db, { cancelWorkForScope: vi.fn().mockResolvedValue(undefined) });
      const spend = async (costCents: number) => {
        const [event] = await db.insert(costEvents).values({
          companyId, agentId, projectId, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
          model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents, occurredAt: new Date(),
        }).returning();
        await service.evaluateCostEvent(event!);
        await flushBudgetEvaluationWork(db, { companyId });
      };
      await spend(spentCents);
      const pauseReason = async () => (await db.select({ pauseReason: projects.pauseReason }).from(projects).where(eq(projects.id, projectId)))[0]!.pauseReason;
      const policy = async () => (await db.select().from(budgetPolicies).where(eq(budgetPolicies.scopeId, projectId)))[0]!;
      return { companyId, projectId, service, spend, pauseReason, policy };
    }

    it("resumes a paused project when the added amount puts the stop above spend", async () => {
      const project = await pausedProject(120, 100);
      expect(await project.pauseReason()).toBe("budget");
      const current = await project.policy();
      await project.service.upsertPolicy(project.companyId, { scopeType: "project", scopeId: project.projectId, amount: current.amount + 50 }, "board-user");
      expect(await project.pauseReason()).toBeNull();
      await project.spend(40);
      expect(await project.pauseReason()).toBe("budget");
    });

    it("keeps an overspent project paused when only the budget is added to the old amount", async () => {
      const project = await pausedProject(200, 100);
      const current = await project.policy();
      // current + budget = 150, below the 200 already spent: the mission could not start.
      await project.service.upsertPolicy(project.companyId, { scopeType: "project", scopeId: project.projectId, amount: current.amount + 50 }, "board-user");
      expect(await project.pauseReason()).toBe("budget");
      // max(current, spend) + budget gives the mission its whole budget.
      await project.service.upsertPolicy(project.companyId, { scopeType: "project", scopeId: project.projectId, amount: Math.max(current.amount, 200) + 50 }, "board-user");
      expect(await project.pauseReason()).toBeNull();
    });

    it("records the person who changed the amount, but writes no activity entry itself", async () => {
      const project = await pausedProject(10, 100);
      await project.service.upsertPolicy(project.companyId, { scopeType: "project", scopeId: project.projectId, amount: 150 }, "board-user");
      expect(await project.policy()).toMatchObject({ amount: 150, updatedByUserId: "board-user" });
    });
  });

  // S18: the Strategist plans from a step task under the root task. It must be
  // able to read files attached to the root task.
  describe("S18: the Strategist reads the root task", () => {
    it("lets the mission's Strategist read the root task", async () => {
      const companyId = await seedCompany();
      const { missionsModule, mission } = await createMission(companyId);
      const strategistId = (await missionsModule.get(companyId, mission.id)).strategist.agentId!;
      await fixtures.makeReady(strategistId);
      await missionsModule.reconcile(mission.id);
      const [root] = await db.select().from(issues).where(eq(issues.id, mission.rootIssueId));
      const decision = await accessService(db).decide({
        actor: { type: "agent", agentId: strategistId, companyId, source: "agent_jwt" } as never,
        action: "issue:read",
        resource: {
          type: "issue", companyId, issueId: root!.id, projectId: root!.projectId, parentIssueId: root!.parentId,
          assigneeAgentId: root!.assigneeAgentId, assigneeUserId: root!.assigneeUserId, status: root!.status,
        },
        scope: {
          issueId: root!.id, projectId: root!.projectId, parentIssueId: root!.parentId,
          assigneeAgentId: root!.assigneeAgentId, assigneeUserId: root!.assigneeUserId,
        },
      } as never);
      expect(decision).toMatchObject({ allowed: true });
    });
  });

  // S19: files uploaded after create must be there before the brief step.
  describe("S19: when planning starts", () => {
    it("starts the brief step on the first reconcile after create, with no wait for inputs", async () => {
      const companyId = await seedCompany();
      const { missionsModule, mission } = await createMission(companyId);
      expect((await missionsModule.get(companyId, mission.id)).step.issueId).toBeNull();
      await fixtures.makeReady((await missionsModule.get(companyId, mission.id)).strategist.agentId!);
      await missionsModule.reconcile(mission.id);
      expect((await missionsModule.get(companyId, mission.id)).step.issueId).toEqual(expect.any(String));
    });
  });

  // S20: the list needs a digest per mission. Today a card costs one full view.
  describe("S20: the cost of the list", () => {
    it("builds the digest inputs for a page of missions with a fixed number of grouped queries", async () => {
      const companyId = await seedCompany();
      const missionsModule = createMissions(db);
      const created: string[] = [];
      for (let index = 0; index < 10; index += 1) created.push((await createMission(companyId)).mission.id);

      const viewsStarted = performance.now();
      for (const id of created) await missionsModule.get(companyId, id);
      const viewsMs = performance.now() - viewsStarted;

      const digestStarted = performance.now();
      const page = await db.select({ id: missions.id, projectId: missions.projectId }).from(missions)
        .where(eq(missions.companyId, companyId)).orderBy(sql`${missions.createdAt} desc`).limit(50);
      const ids = page.map((row) => row.id);
      const projectIds = [...new Set(page.map((row) => row.projectId).filter((id): id is string => Boolean(id)))];
      const [nodeCounts, waitingHires, spend] = await Promise.all([
        db.select({ missionId: missionNodes.missionId, status: issues.status, count: sql<number>`count(*)::int` })
          .from(missionNodes).leftJoin(issues, eq(issues.id, missionNodes.issueId))
          .where(and(eq(missionNodes.companyId, companyId), inArray(missionNodes.missionId, ids)))
          .groupBy(missionNodes.missionId, issues.status),
        db.select({ missionId: missionRoles.missionId, count: sql<number>`count(*)::int` })
          .from(missionRoles)
          .where(and(eq(missionRoles.companyId, companyId), inArray(missionRoles.missionId, ids), eq(missionRoles.status, "awaiting_approval")))
          .groupBy(missionRoles.missionId),
        db.select({ projectId: costEvents.projectId, cents: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text` })
          .from(costEvents)
          .where(and(eq(costEvents.companyId, companyId), inArray(costEvents.projectId, projectIds.length ? projectIds : [randomUUID()])))
          .groupBy(costEvents.projectId),
      ]);
      const digestMs = performance.now() - digestStarted;

      expect(ids).toHaveLength(10);
      expect(nodeCounts).toEqual([]);
      expect(waitingHires).toEqual([]);
      expect(spend).toEqual([]);
      console.info(`[S20] 10 full views: ${viewsMs.toFixed(0)} ms; page digest (4 queries): ${digestMs.toFixed(0)} ms`);
      expect(digestMs).toBeLessThan(viewsMs);
    });
  });
});
