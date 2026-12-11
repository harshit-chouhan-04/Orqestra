import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, approvals, budgetPolicies, companies, costEvents, createDb, missionRoles, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createMissions } from "../modules/missions/index.js";
import { approvalService } from "../services/approvals.js";
import { missionFixtures } from "./helpers/missions-fixtures.js";
import { MISSION_DRAFT_LIMIT } from "@paperclipai/shared";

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
});
