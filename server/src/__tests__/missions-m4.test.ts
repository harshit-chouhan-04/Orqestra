import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import express from "express";
import request from "supertest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, approvals, assets, budgetPolicies, companies, costEvents, createDb, heartbeatRuns, issueAttachments, issues, missionNodes, missionRoles, missions, projects, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createMissions } from "../modules/missions/index.js";
import { approvalService } from "../services/approvals.js";
import { budgetService } from "../services/budgets.js";
import { issueRoutes } from "../routes/issues.js";
import { errorHandler } from "../middleware/index.js";
import { missionFixtures } from "./helpers/missions-fixtures.js";
import { MISSION_DRAFT_LIMIT, MISSION_SETTINGS_DEFAULTS } from "@paperclipai/shared";
import { createMissionUnitOfWork } from "../modules/missions/adapters/platform.js";

// Wakeups would start a real agent run; these tests do not need them.
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async () => null),
}));

const support = await getEmbeddedPostgresTestSupport();

/** Orqestra Missions M4 (doc/plans/2026-12-11-orqestra-missions-m4.md). */
(support.supported ? describe : describe.skip)("missions m4", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let fixtures: ReturnType<typeof missionFixtures>;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m4-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m4";
    database = await startEmbeddedPostgresTestDatabase("missions-m4-impl-");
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

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Missions M4", issuePrefix: `L${companyId.slice(0, 4).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false });
    return companyId;
  }

  async function createMission(companyId: string, prompt: string) {
    const missionsModule = createMissions(db);
    const { mission } = await missionsModule.create({ companyId, userId: "local-board", canProvisionAgents: true, body: {
      prompt, idempotencyKey: `mission-${randomUUID()}`, project: { mode: "create" },
    } });
    return mission;
  }

  async function spend(companyId: string, projectId: string, costCents: number) {
    const [agent] = await db.select({ id: agents.id }).from(agents).where(sql`${agents.companyId} = ${companyId}`).limit(1);
    await db.insert(costEvents).values({
      companyId, agentId: agent!.id, projectId, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
      model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents, occurredAt: new Date(),
    });
  }

  describe("list digest and paging (M4 slice 2)", () => {
    it("gives each list item the same digest as its full view, for a launched mission waiting on hires", async () => {
      const { companyId, missionsModule, mission } = await fixtures.approvedMission({ requireHireApproval: true });
      await missionsModule.launch(fixtures.launchInput(companyId, mission));
      await missionsModule.reconcile(mission.id);
      await missionsModule.reconcile(mission.id);
      await spend(companyId, mission.projectId, 37);

      const view = await missionsModule.get(companyId, mission.id);
      const page = await missionsModule.list(companyId, {});
      const item = page.items.find((entry) => entry.id === mission.id)!;
      expect(item.digest).toEqual(view.digest);
      expect(item.digest).toMatchObject({
        launched: true, terminal: false, openInteraction: null, budgetPaused: false,
        team: { total: 3, ready: 1, awaitingApproval: 2 },
        steps: { total: 3, withTask: 0, done: 0, active: 0, blocked: 0, activeTitle: null },
      });
      expect(Number(item.digest.spentCents)).toBe(Number(view.planning.spentCents) + Number(view.execution!.spentCents));
    });

    it("gives a planning mission an empty team and no steps", async () => {
      const companyId = await seedCompany();
      const mission = await createMission(companyId, "Write a pricing page");
      const page = await createMissions(db).list(companyId, {});
      expect(page.items).toHaveLength(1);
      expect(page.items[0]!.digest).toEqual((await createMissions(db).get(companyId, mission.id)).digest);
      expect(page.items[0]!.digest).toMatchObject({
        launched: false, team: { total: 0, ready: 0, awaitingApproval: 0 }, steps: { total: 0, withTask: 0, done: 0, active: 0, blocked: 0, activeTitle: null },
      });
    });

    it("pages newest first with a cursor, filters by state and title, and counts each state", async () => {
      const companyId = await seedCompany();
      const missionsModule = createMissions(db);
      const first = await createMission(companyId, "Write a pricing page");
      const second = await createMission(companyId, "Plan a launch email");
      const third = await createMission(companyId, "Draft the pricing FAQ");
      await missionsModule.cancel({ companyId, missionId: second.id, expectedPhaseVersion: second.phaseVersion, userId: "local-board" });

      const pageOne = await missionsModule.list(companyId, { limit: 2 });
      expect(pageOne.items.map((item) => item.id)).toEqual([third.id, second.id]);
      expect(pageOne.nextCursor).toEqual(expect.any(String));
      expect(pageOne.counts).toEqual({ active: 2, completed: 0, stopped: 1 });
      const pageTwo = await missionsModule.list(companyId, { limit: 2, cursor: pageOne.nextCursor! });
      expect(pageTwo.items.map((item) => item.id)).toEqual([first.id]);
      expect(pageTwo.nextCursor).toBeNull();

      expect((await missionsModule.list(companyId, { state: "stopped" })).items.map((item) => item.id)).toEqual([second.id]);
      expect((await missionsModule.list(companyId, { state: "active" })).items.map((item) => item.id)).toEqual([third.id, first.id]);
      expect((await missionsModule.list(companyId, { state: "completed" })).items).toEqual([]);

      const search = await missionsModule.list(companyId, { q: "PRICING" });
      expect(search.items.map((item) => item.id)).toEqual([third.id, first.id]);
      expect(search.counts).toEqual({ active: 2, completed: 0, stopped: 0 });
    });

    it("does not list another company's missions, even with its cursor", async () => {
      const companyId = await seedCompany();
      const otherId = await seedCompany();
      await createMission(companyId, "Write a pricing page");
      await createMission(companyId, "Plan a launch email");
      await createMission(otherId, "Someone else's request");
      const missionsModule = createMissions(db);
      const mine = await missionsModule.list(companyId, { limit: 1 });
      const theirs = await missionsModule.list(otherId, { limit: 1, cursor: mine.nextCursor! });
      expect(theirs.items).toEqual([]);
      expect(theirs.counts).toEqual({ active: 1, completed: 0, stopped: 0 });
    });

    it("refuses a malformed cursor", async () => {
      const companyId = await seedCompany();
      await expect(createMissions(db).list(companyId, { cursor: "not-a-cursor" })).rejects.toMatchObject({ code: "mission_list_cursor_invalid" });
    });
  });

  describe("drafts on the server (M4 slice 3)", () => {
    const draft = (companyId: string, userId: string, prompt: string, draftId = randomUUID(), parentMissionId: string | null = null) =>
      ({ companyId, userId, draftId, prompt, parentMissionId });

    it("keeps a person's drafts newest first, updates one in place, and shows them to no one else", async () => {
      const companyId = await seedCompany();
      const drafts = createMissions(db).drafts;
      const first = await drafts.save(draft(companyId, "ada", "Plan a launch email"));
      const second = await drafts.save(draft(companyId, "ada", "Write a pricing page"));
      expect((await drafts.list(companyId, "ada")).map((entry) => entry.id)).toEqual([second.id, first.id]);

      const edited = await drafts.save(draft(companyId, "ada", "Plan a launch email for spring", first.id));
      expect(edited).toMatchObject({ id: first.id, prompt: "Plan a launch email for spring", parentMissionId: null });
      expect((await drafts.list(companyId, "ada")).map((entry) => entry.id)).toEqual([first.id, second.id]);

      expect(await drafts.list(companyId, "grace")).toEqual([]);
      await expect(drafts.save(draft(companyId, "grace", "Not hers", first.id))).rejects.toMatchObject({ kind: "not_found", code: "mission_draft_not_found" });
      await expect(drafts.delete({ companyId, userId: "grace", draftId: first.id })).rejects.toMatchObject({ kind: "not_found" });
      expect((await drafts.list(companyId, "ada"))[0]!.prompt).toBe("Plan a launch email for spring");
    });

    it("keeps drafts inside their company", async () => {
      const companyId = await seedCompany();
      const otherId = await seedCompany();
      const drafts = createMissions(db).drafts;
      const saved = await drafts.save(draft(companyId, "ada", "Plan a launch email"));
      expect(await drafts.list(otherId, "ada")).toEqual([]);
      await expect(drafts.save(draft(otherId, "ada", "Moved", saved.id))).rejects.toMatchObject({ kind: "not_found" });
      await expect(drafts.delete({ companyId: otherId, userId: "ada", draftId: saved.id })).rejects.toMatchObject({ kind: "not_found" });
    });

    it("refuses a draft past the limit, but still updates one at the limit", async () => {
      const companyId = await seedCompany();
      const drafts = createMissions(db).drafts;
      let last = "";
      for (let index = 0; index < MISSION_DRAFT_LIMIT; index += 1) last = (await drafts.save(draft(companyId, "ada", `Draft number ${index}`))).id;
      await expect(drafts.save(draft(companyId, "ada", "One too many"))).rejects.toMatchObject({ kind: "conflict", code: "mission_draft_limit_reached" });
      await expect(drafts.save(draft(companyId, "ada", "Edited at the limit", last))).resolves.toMatchObject({ prompt: "Edited at the limit" });
      // Another person has their own limit.
      await expect(drafts.save(draft(companyId, "grace", "Hers"))).resolves.toMatchObject({ prompt: "Hers" });
    });

    it("logs a draft's creation and deletion, not each save", async () => {
      const companyId = await seedCompany();
      const drafts = createMissions(db).drafts;
      const saved = await drafts.save(draft(companyId, "ada", "Plan a launch email"));
      await drafts.save(draft(companyId, "ada", "Plan a launch email for spring", saved.id));
      await drafts.delete({ companyId, userId: "ada", draftId: saved.id });
      const entries = await db.select({ action: activityLog.action, entityId: activityLog.entityId, actorId: activityLog.actorId })
        .from(activityLog).where(and(eq(activityLog.companyId, companyId), sql`${activityLog.action} like 'mission.draft_%'`))
        .orderBy(activityLog.createdAt);
      expect(entries).toEqual([
        { action: "mission.draft_created", entityId: saved.id, actorId: "ada" },
        { action: "mission.draft_deleted", entityId: saved.id, actorId: "ada" },
      ]);
      expect(await drafts.list(companyId, "ada")).toEqual([]);
    });

    it("deletes the sender's draft with the request it became, and leaves anyone else's", async () => {
      const companyId = await seedCompany();
      const missionsModule = createMissions(db);
      const mine = await missionsModule.drafts.save(draft(companyId, "local-board", "Write a pricing page"));
      const theirs = await missionsModule.drafts.save(draft(companyId, "grace", "Plan a launch email"));
      await missionsModule.create({ companyId, userId: "local-board", canProvisionAgents: true, body: {
        prompt: "Write a pricing page", idempotencyKey: `mission-${randomUUID()}`, project: { mode: "create" }, draftId: mine.id,
      } });
      expect(await missionsModule.drafts.list(companyId, "local-board")).toEqual([]);
      await missionsModule.create({ companyId, userId: "local-board", canProvisionAgents: true, body: {
        prompt: "Plan a launch email", idempotencyKey: `mission-${randomUUID()}`, project: { mode: "create" }, draftId: theirs.id,
      } });
      expect((await missionsModule.drafts.list(companyId, "grace")).map((entry) => entry.id)).toEqual([theirs.id]);
    });
  });

  describe("one approval for the whole team (M4 slice 4)", () => {
    async function staffed() {
      const ready = await fixtures.approvedMission({ requireHireApproval: true });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      const hired = await db.select().from(agents).where(and(eq(agents.companyId, ready.companyId), sql`${agents.metadata} ->> 'missionId' = ${ready.mission.id}`));
      const companyApprovals = await db.select().from(approvals).where(eq(approvals.companyId, ready.companyId));
      const roles = await db.select().from(missionRoles).where(eq(missionRoles.missionId, ready.mission.id));
      return { ...ready, hired, companyApprovals, roles };
    }

    it("asks once for every role a staffing pass hires, and approving it activates them all", async () => {
      const { companyId, missionsModule, mission, hired, companyApprovals, roles } = await staffed();
      expect(hired.map((agent) => agent.status)).toEqual(["pending_approval", "pending_approval"]);
      expect(companyApprovals.map((approval) => approval.type)).toEqual(["hire_agents"]);
      const team = companyApprovals[0]!;
      const payload = team.payload as { missionId: string; agents: Array<Record<string, unknown>> };
      expect(payload.missionId).toBe(mission.id);
      expect(payload.agents.map((entry) => entry.agentId).sort()).toEqual(hired.map((agent) => agent.id).sort());
      expect(payload.agents.every((entry) => entry.budgetMonthlyCents === 5_000 && typeof entry.name === "string" && entry.adapterType === "claude_local")).toBe(true);
      // Every hired role waits on the same approval.
      expect(roles.filter((role) => role.mode !== "reuse").map((role) => [role.status, role.hireApprovalId]))
        .toEqual([["awaiting_approval", team.id], ["awaiting_approval", team.id]]);
      const view = await missionsModule.get(companyId, mission.id);
      expect(view.digest.team).toMatchObject({ awaitingApproval: 2 });

      await approvalService(db).approve(team.id, "local-board");
      const after = await db.select().from(agents).where(sql`${agents.id} in ${hired.map((agent) => agent.id)}`);
      expect(after.every((agent) => agent.status !== "pending_approval")).toBe(true);
      const policies = await db.select().from(budgetPolicies).where(and(eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, "agent")));
      expect(policies.filter((policy) => hired.some((agent) => agent.id === policy.scopeId)).map((policy) => policy.amount)).toEqual([5_000, 5_000]);
      for (const agent of hired) await fixtures.makeReady(agent.id);
      await missionsModule.reconcile(mission.id);
      expect((await missionsModule.get(companyId, mission.id)).phase).toBe("executing");
    });

    it("declines the whole team at once, stops the mission, and asks once again on retry", async () => {
      const { companyId, missionsModule, mission, hired, companyApprovals } = await staffed();
      await approvalService(db).reject(companyApprovals[0]!.id, "local-board", "Not this team");
      const rejected = await db.select({ lifecycleState: agents.lifecycleState }).from(agents).where(sql`${agents.id} in ${hired.map((agent) => agent.id)}`);
      expect(rejected.map((agent) => agent.lifecycleState)).toEqual(["rejected", "rejected"]);
      await missionsModule.reconcile(mission.id);
      const blocked = await missionsModule.get(companyId, mission.id);
      expect(blocked).toMatchObject({ phase: "blocked", stop: { code: "role_hire_rejected" } });

      const retried = await missionsModule.retry({ companyId, missionId: mission.id, expectedPhaseVersion: blocked.phaseVersion, userId: "local-board" });
      await missionsModule.reconcile(mission.id);
      expect(retried.phase).toBe("staffing");
      const open = await db.select().from(approvals).where(and(eq(approvals.companyId, companyId), eq(approvals.status, "pending")));
      expect(open.map((approval) => approval.type)).toEqual(["hire_agents"]);
      expect((open[0]!.payload as { agents: unknown[] }).agents).toHaveLength(2);
    });

    it("adopts a team approval a crash left before the roles recorded it, instead of asking twice", async () => {
      const { companyId, missionsModule, mission, companyApprovals, roles } = await staffed();
      await db.update(missionRoles).set({ hireApprovalId: null }).where(eq(missionRoles.missionId, mission.id));
      await missionsModule.reconcile(mission.id);
      expect(await db.select({ id: approvals.id }).from(approvals).where(eq(approvals.companyId, companyId))).toEqual([{ id: companyApprovals[0]!.id }]);
      const again = await db.select().from(missionRoles).where(eq(missionRoles.missionId, mission.id));
      expect(again.filter((role) => role.mode !== "reuse").map((role) => role.hireApprovalId)).toEqual([companyApprovals[0]!.id, companyApprovals[0]!.id]);
      expect(roles).toHaveLength(again.length);
    });

    it("withdraws the team approval when the mission is cancelled, and refuses a decision after that", async () => {
      const { companyId, missionsModule, mission, companyApprovals } = await staffed();
      const view = await missionsModule.get(companyId, mission.id);
      await missionsModule.cancel({ companyId, missionId: mission.id, expectedPhaseVersion: view.phaseVersion, userId: "local-board" });
      const [team] = await db.select().from(approvals).where(eq(approvals.id, companyApprovals[0]!.id));
      expect(team!.status).toBe("cancelled");
    });
  });

  describe("launching into an existing project (M4 slice 5)", () => {
    /** A mission planned in a shared project that already has a 10 dollar hard stop and 15 dollars of other work. */
    async function attached() {
      const ready = await fixtures.approvedMission({ requireHireApproval: false, attachProjectName: "Website" });
      const { companyId, leadId, mission } = ready;
      const budgets = budgetService(db, { cancelWorkForScope: vi.fn().mockResolvedValue(undefined) } as never);
      await budgets.upsertPolicy(companyId, { scopeType: "project", scopeId: mission.projectId, amount: 1_000 }, "owner");
      const [other] = await db.insert(issues).values({ companyId, projectId: mission.projectId, title: "Someone else's task", status: "todo" }).returning();
      await spend(companyId, leadId, mission.projectId, other!.id, 1_500);
      return { ...ready, otherIssueId: other!.id };
    }

    async function spend(companyId: string, agentId: string, projectId: string, issueId: string | null, costCents: number) {
      await db.insert(costEvents).values({ companyId, agentId, projectId, issueId, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
        model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents, occurredAt: new Date() });
    }

    async function executing() {
      const ready = await attached();
      const launched = await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      for (const agent of await db.select({ id: agents.id }).from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${ready.mission.id}`)) {
        await fixtures.makeReady(agent.id);
      }
      await ready.missionsModule.reconcile(ready.mission.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      const view = await ready.missionsModule.get(ready.companyId, ready.mission.id);
      expect(view.phase).toBe("executing");
      const nodes = await db.select({ nodeKey: missionNodes.nodeKey, issueId: missionNodes.issueId }).from(missionNodes).where(eq(missionNodes.missionId, ready.mission.id));
      return { ...ready, launched, nodeIssue: (key: string) => nodes.find((node) => node.nodeKey === key)!.issueId! };
    }

    it("launches with no blocker and adds the execution budget to the project's hard stop, past what the project already spent", async () => {
      const { companyId, mission, missionsModule } = await attached();
      expect(mission.launchBlockers).toEqual([]);
      await missionsModule.launch(fixtures.launchInput(companyId, mission));
      // max(10 dollar stop, 15 dollars spent) + 20 dollar execution budget, so the overspent project can run.
      const [policy] = await db.select().from(budgetPolicies).where(and(eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, mission.projectId)));
      expect(policy).toMatchObject({ amount: 3_500, hardStopEnabled: true });
      const [project] = await db.select({ pausedAt: projects.pausedAt }).from(projects).where(eq(projects.id, mission.projectId));
      expect(project!.pausedAt).toBeNull();
      // The change is logged on the project and names the mission.
      const [entry] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "mission.project_budget_raised")));
      expect(entry).toMatchObject({ entityType: "project", entityId: mission.projectId,
        details: { missionId: mission.id, fromCents: 1_000, toCents: 3_500, executionBudgetCents: 2_000 } });
      // The project's earlier work is not the mission's spend.
      const view = await missionsModule.get(companyId, mission.id);
      expect(view.execution).toMatchObject({ spentCents: "0" });
      expect(view.digest.spentCents).toBe("0");
    });

    it("counts only its own task tree, including a sub-task an agent placed at the top level", async () => {
      const { companyId, leadId, mission, missionsModule, otherIssueId, nodeIssue } = await executing();
      await spend(companyId, leadId, mission.projectId, nodeIssue("build"), 300);
      // A sub-task an agent asked for under a mission task lands at the top level, with its origin kept.
      const [flattened] = await db.insert(issues).values({ companyId, projectId: mission.projectId, title: "Draft the FAQ", status: "todo",
        originIssueId: nodeIssue("build") }).returning();
      await spend(companyId, leadId, mission.projectId, flattened!.id, 200);
      await spend(companyId, leadId, mission.projectId, otherIssueId, 400);
      await spend(companyId, leadId, mission.projectId, null, 50);
      const view = await missionsModule.get(companyId, mission.id);
      expect(view.execution).toMatchObject({ spentCents: "500" });
      const page = await missionsModule.list(companyId, {});
      expect(page.items.find((item) => item.id === mission.id)!.digest.spentCents).toBe("500");
    });

    it("stops itself at its own budget while the shared project keeps room, and resumes with a larger budget", async () => {
      const { companyId, leadId, mission, missionsModule, nodeIssue } = await executing();
      await spend(companyId, leadId, mission.projectId, nodeIssue("plan"), 2_000);
      await missionsModule.reconcile(mission.id);
      const stopped = await missionsModule.get(companyId, mission.id);
      expect(stopped).toMatchObject({ phase: "paused", stop: { code: "mission_budget_reached" }, resumePhase: "executing" });
      const [project] = await db.select({ pausedAt: projects.pausedAt }).from(projects).where(eq(projects.id, mission.projectId));
      expect(project!.pausedAt).toBeNull();

      const resume = (executionBudgetCents?: number) => missionsModule.resume({ companyId, missionId: mission.id, expectedPhaseVersion: stopped.phaseVersion,
        userId: "local-board", canManageBudgets: true, ...(executionBudgetCents !== undefined ? { executionBudgetCents } : {}) });
      await expect(resume()).rejects.toMatchObject({ code: "mission_budget_raise_needed" });
      await expect(resume(2_000)).rejects.toMatchObject({ code: "mission_budget_raise_needed" });
      const resumed = await resume(3_000);
      expect(resumed).toMatchObject({ phase: "executing", execution: { budgetCents: 3_000 } });
      // The project's stop grows by the raise, never shrinks.
      const [policy] = await db.select({ amount: budgetPolicies.amount }).from(budgetPolicies)
        .where(and(eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, mission.projectId)));
      expect(policy!.amount).toBe(4_500);
    });
  });

  describe("files on a request (M4 slice 6)", () => {
    async function createWithFiles(companyId: string) {
      const missionsModule = createMissions(db);
      const { mission } = await missionsModule.create({ companyId, userId: "local-board", canProvisionAgents: true, body: {
        prompt: "Write a press release from the attached brief", idempotencyKey: `mission-${randomUUID()}`, project: { mode: "create" },
        attachmentsPending: true,
      } });
      await fixtures.makeReady((await missionsModule.get(companyId, mission.id)).strategist.agentId!);
      return { missionsModule, mission };
    }

    /** What the upload route stores: an asset and an issue-level attachment on the root task. */
    async function attach(companyId: string, issueId: string, name: string, contentType = "application/pdf") {
      const [asset] = await db.insert(assets).values({ companyId, provider: "local_disk", objectKey: `issues/${issueId}/${randomUUID()}`, contentType,
        byteSize: 1_234, sha256: randomUUID(), originalFilename: name, createdByUserId: "local-board" }).returning();
      const [row] = await db.insert(issueAttachments).values({ companyId, issueId, assetId: asset!.id, issueLevel: true }).returning();
      return row!.id;
    }

    async function heldUntil(missionId: string) {
      const [row] = await db.select({ inputsHeldUntil: missions.inputsHeldUntil, nextCheckAt: missions.nextCheckAt }).from(missions).where(eq(missions.id, missionId));
      return row!;
    }

    it("holds planning while the files upload, starts it on inputs_ready, and shows the Strategist the files", async () => {
      const companyId = await seedCompany();
      const before = Date.now();
      const { missionsModule, mission } = await createWithFiles(companyId);
      const hold = await heldUntil(mission.id);
      expect(hold.inputsHeldUntil!.getTime()).toBeGreaterThanOrEqual(before + 30 * 60_000 - 1_000);
      await missionsModule.reconcile(mission.id);
      const held = await missionsModule.get(companyId, mission.id);
      expect(held.step.issueId).toBeNull();
      expect((await heldUntil(mission.id)).nextCheckAt!.getTime()).toBe(hold.inputsHeldUntil!.getTime());

      const fileId = await attach(companyId, mission.rootIssueId, "brief.pdf");
      const ready = await missionsModule.inputsReady({ companyId, missionId: mission.id, userId: "local-board" });
      expect(ready.phase).toBe(held.phase);
      expect((await heldUntil(mission.id)).inputsHeldUntil).toBeNull();
      // Twice is fine: the second changes nothing.
      await missionsModule.inputsReady({ companyId, missionId: mission.id, userId: "local-board" });
      const [logged] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, mission.id), eq(activityLog.action, "mission.inputs_ready")));
      expect(logged).toMatchObject({ details: { attachmentCount: 1 } });
      expect(await db.select().from(activityLog).where(and(eq(activityLog.entityId, mission.id), eq(activityLog.action, "mission.inputs_ready")))).toHaveLength(1);

      await missionsModule.reconcile(mission.id);
      const started = await missionsModule.get(companyId, mission.id);
      expect(started).toMatchObject({ phase: "understanding" });
      expect(started.step.issueId).toEqual(expect.any(String));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: started.strategist.agentId!, invocationSource: "assignment",
        status: "running", issueId: started.step.issueId!, contextSnapshot: { issueId: started.step.issueId! } });
      const context = await missionsModule.context({ companyId, agentId: started.strategist.agentId!, runId, source: "agent_jwt" }, mission.id);
      expect(context.attachments).toEqual([{ id: fileId, name: "brief.pdf", contentType: "application/pdf", byteSize: 1_234,
        contentPath: `/api/attachments/${fileId}/content` }]);

      // S18 over HTTP: the Strategist's run downloads the file through the real route and access check.
      // The route sends the stored size as Content-Length, so the stored object has that size.
      const body = Buffer.alloc(1_234, "a");
      const storage = { getObject: vi.fn(async () => ({ stream: Readable.from(body), contentLength: body.length })) };
      const app = (actor: Record<string, unknown>) => {
        const server = express();
        server.use((req, _res, next) => { (req as unknown as { actor: unknown }).actor = actor; next(); });
        server.use("/api", issueRoutes(db, storage as never));
        server.use(errorHandler);
        return server;
      };
      const strategistActor = { type: "agent", agentId: started.strategist.agentId!, companyId, runId, source: "agent_jwt" };
      const download = await request(app(strategistActor)).get(context.attachments[0]!.contentPath);
      expect(download.status).toBe(200);
      expect(download.headers["content-type"]).toContain("application/pdf");
      expect(storage.getObject).toHaveBeenCalledTimes(1);
      const other = await seedCompany();
      const stranger = await request(app({ type: "agent", agentId: randomUUID(), companyId: other, runId: randomUUID(), source: "agent_jwt" }))
        .get(context.attachments[0]!.contentPath);
      expect(stranger.status).toBeGreaterThanOrEqual(403);
    });

    it("ends the hold on its own after 30 minutes", async () => {
      const companyId = await seedCompany();
      const { missionsModule, mission } = await createWithFiles(companyId);
      await db.update(missions).set({ inputsHeldUntil: new Date(Date.now() - 1_000) }).where(eq(missions.id, mission.id));
      await missionsModule.reconcile(mission.id);
      expect((await missionsModule.get(companyId, mission.id)).step.issueId).toEqual(expect.any(String));
    });

    it("starts planning at once without the flag, and refuses inputs_ready for another company's mission", async () => {
      const companyId = await seedCompany();
      const mission = await createMission(companyId, "Plan a launch event for the spring collection");
      expect((await heldUntil(mission.id)).inputsHeldUntil).toBeNull();
      const other = await seedCompany();
      await expect(createMissions(db).inputsReady({ companyId: other, missionId: mission.id, userId: "local-board" }))
        .rejects.toMatchObject({ code: "mission_not_found" });
    });

    it("holds a change request's revision while its files upload", async () => {
      const { companyId, missionsModule, mission } = await fixtures.approvedMission({ requireHireApproval: false });
      await missionsModule.launch(fixtures.launchInput(companyId, mission));
      await missionsModule.reconcile(mission.id);
      for (const agent of await db.select({ id: agents.id }).from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${mission.id}`)) {
        await fixtures.makeReady(agent.id);
      }
      await fixtures.makeReady((await missionsModule.get(companyId, mission.id)).strategist.agentId!);
      await missionsModule.reconcile(mission.id);
      await missionsModule.reconcile(mission.id);
      const running = await missionsModule.get(companyId, mission.id);
      expect(running.phase).toBe("executing");
      await missionsModule.requestChanges({ companyId, missionId: mission.id, expectedPhaseVersion: running.phaseVersion,
        text: "Use the attached logo on the page", userId: "local-board", attachmentsPending: true });
      await missionsModule.reconcile(mission.id);
      const held = await missionsModule.get(companyId, mission.id);
      expect(held).toMatchObject({ phase: "replanning" });
      expect(held.step.issueId).toBeNull();
      await missionsModule.inputsReady({ companyId, missionId: mission.id, userId: "local-board" });
      await missionsModule.reconcile(mission.id);
      expect((await missionsModule.get(companyId, mission.id)).step).toMatchObject({ name: "replan", issueId: expect.any(String) });
    });
  });
  // A run on Orqestra's key is billed per call by the platform proxy. Found by
  // the M5 phase 0 spike S21.
  describe("agents on Orqestra's key", () => {
    async function platformAgent(companyId: string) {
      const id = randomUUID();
      await db.insert(agents).values({ id, companyId, name: "Writer source", role: "engineer", status: "idle", adapterType: "claude_local",
        adapterConfig: { model: "claude-sonnet-5-5" }, runtimeConfig: { platformInference: true } });
      return id;
    }

    it("predicts an agent on Orqestra's key as priced per call, not as a subscription", async () => {
      const companyId = await seedCompany();
      await platformAgent(companyId);
      const snapshot = await createMissionUnitOfWork(db).root.capabilitySnapshot(companyId, null, new Date());
      expect(snapshot.models).toEqual([expect.objectContaining({ model: "claude-sonnet-5-5", spendingClass: "live_priced" })]);
    });

    it("keeps Orqestra's key on a mission hire from an agent that uses it", async () => {
      const companyId = await seedCompany();
      const sourceAgentId = await platformAgent(companyId);
      const mission = await createMission(companyId, "Write a launch post");
      const hired = await createMissionUnitOfWork(db).root.hireMissionAgent({
        companyId, missionId: mission.id, roleKey: "writer", name: "Writer", title: "Writer", agentRole: "engineer",
        capabilities: "Writes copy", adapterType: "claude_local", model: "claude-sonnet-5-5", sourceAgentId,
        expectedSpendingClass: "live_priced", instructions: "Write the copy.", settings: MISSION_SETTINGS_DEFAULTS, requestedByUserId: "local-board",
      });
      expect(hired).toMatchObject({ ok: true });
      const [agent] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, (hired as { agentId: string }).agentId));
      expect(agent!.runtimeConfig).toMatchObject({ platformInference: true });
    });
  });
});
