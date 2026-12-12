import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, approvals, budgetPolicies, createDb, heartbeatRuns, issueComments, issues, missionNodes, missionRoles, missions, projects, type Db } from "@paperclipai/db";
import { readPaperclipSkillSyncPreference, writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { MODEL, missionFixtures, node } from "./helpers/missions-fixtures.js";
import { issueService } from "../services/issues.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { approvalService } from "../services/approvals.js";
import { companyPortabilityService } from "../services/company-portability.js";
import { createMissions } from "../modules/missions/index.js";
import { agentService } from "../services/agents.js";

// Wakeups would start a real agent run; these tests do not need them.
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async () => null),
}));

const support = await getEmbeddedPostgresTestSupport();

/** Orqestra Missions M6 (doc/plans/2026-12-12-orqestra-missions-m6.md). */
(support.supported ? describe : describe.skip)("missions m6", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let fixtures: ReturnType<typeof missionFixtures>;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m6-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m6";
    database = await startEmbeddedPostgresTestDatabase("missions-m6-impl-");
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

  /** A launched mission at work: a reused lead, and a hired dev and qa, all ready. */
  async function executing() {
    const ready = await fixtures.approvedMission({ requireHireApproval: false });
    await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
    await ready.missionsModule.reconcile(ready.mission.id);
    const roles = await db.select().from(missionRoles).where(eq(missionRoles.missionId, ready.mission.id));
    for (const role of roles) if (role.agentId && role.mode === "hire") await fixtures.makeReady(role.agentId);
    await ready.missionsModule.reconcile(ready.mission.id);
    const mission = await ready.missionsModule.get(ready.companyId, ready.mission.id);
    expect(mission.phase).toBe("executing");
    const agentOf = (roleKey: string) => roles.find((role) => role.roleKey === roleKey)!.agentId!;
    return { ...ready, mission, agentOf };
  }
  const boardEdit = { recordRevision: { source: "board" } } as never;
  const view = (m: Awaited<ReturnType<typeof executing>>) => m.missionsModule.get(m.companyId, m.mission.id);

  describe("edits to a hired agent (M6 slice 2)", () => {
    it("records each staffed role's agent once the mission runs", async () => {
      const m = await executing();
      const rows = await db.select({ roleKey: missionRoles.roleKey, fingerprint: missionRoles.agentBillingFingerprint, revisionId: missionRoles.agentConfigRevisionId })
        .from(missionRoles).where(eq(missionRoles.missionId, m.mission.id));
      for (const row of rows) expect(row.fingerprint, row.roleKey).toBeTruthy();
      expect(rows.find((row) => row.roleKey === "dev")!.revisionId).toBeTruthy();
    });

    it("keeps working through a rename, and through a model edit in the same spending class", async () => {
      const m = await executing();
      await agentService(db).update(m.agentOf("dev"), { name: "Dev (renamed)" } as never, boardEdit);
      await m.missionsModule.reconcile(m.mission.id);
      expect((await view(m)).phase).toBe("executing");
      await agentService(db).update(m.agentOf("dev"), { adapterConfig: { model: "claude-opus-5-5" } } as never, boardEdit);
      await m.missionsModule.reconcile(m.mission.id);
      expect((await view(m)).phase).toBe("executing");
      const edits = await db.select().from(activityLog).where(and(eq(activityLog.entityId, m.mission.id), eq(activityLog.action, "mission.role_agent_edited")));
      expect(edits).toHaveLength(1);
      expect(edits[0]!.details).toMatchObject({ roleKey: "dev", spendingClass: "subscription" });
    });

    it("pauses when an edit changes how the role's agent is billed, and names the change", async () => {
      const m = await executing();
      await agentService(db).update(m.agentOf("dev"), { runtimeConfig: { platformInference: true } } as never, boardEdit);
      await m.missionsModule.reconcile(m.mission.id);
      const paused = await view(m);
      expect(paused).toMatchObject({ phase: "paused", stop: { code: "role_agent_changed" } });
      expect(paused.agentChanges).toEqual([{ roleKey: "dev", agentId: m.agentOf("dev"), fromClass: "subscription", toClass: "live_priced", canUndo: true }]);
    });

    it("resumes on Accept with the new class, which needs budget permission when it is priced", async () => {
      const m = await executing();
      await agentService(db).update(m.agentOf("dev"), { runtimeConfig: { platformInference: true } } as never, boardEdit);
      await m.missionsModule.reconcile(m.mission.id);
      const paused = await view(m);
      const accept = (canManageBudgets: boolean) => m.missionsModule.resume({ companyId: m.companyId, missionId: m.mission.id,
        expectedPhaseVersion: paused.phaseVersion, userId: "local-board", canManageBudgets });
      await expect(accept(false)).rejects.toMatchObject({ code: "mission_budget_permission" });
      expect((await accept(true)).phase).toBe("executing");
      const [dev] = await db.select().from(missionRoles).where(and(eq(missionRoles.missionId, m.mission.id), eq(missionRoles.roleKey, "dev")));
      expect(dev!.expectedSpendingClass).toBe("live_priced");
      await m.missionsModule.reconcile(m.mission.id);
      expect(await view(m)).toMatchObject({ phase: "executing", agentChanges: [] });
    });

    it("restores the agent on Undo and resumes", async () => {
      const m = await executing();
      await agentService(db).update(m.agentOf("dev"), { runtimeConfig: { platformInference: true } } as never, boardEdit);
      await m.missionsModule.reconcile(m.mission.id);
      const paused = await view(m);
      const resumed = await m.missionsModule.undoAgentChange({ companyId: m.companyId, missionId: m.mission.id,
        expectedPhaseVersion: paused.phaseVersion, roleKey: "dev", userId: "local-board" });
      expect(resumed.phase).toBe("executing");
      const [agent] = await db.select({ runtimeConfig: agents.runtimeConfig, adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, m.agentOf("dev")));
      expect(agent!.runtimeConfig).not.toHaveProperty("platformInference");
      expect(agent!.adapterConfig).toMatchObject({ model: MODEL });
      await m.missionsModule.reconcile(m.mission.id);
      expect((await view(m)).phase).toBe("executing");
    });

    it("offers no Undo for a reused agent; the mission does not change agents it did not hire", async () => {
      const m = await executing();
      await agentService(db).update(m.leadId, { runtimeConfig: { platformInference: true } } as never, boardEdit);
      await m.missionsModule.reconcile(m.mission.id);
      const paused = await view(m);
      expect(paused.agentChanges).toEqual([{ roleKey: "lead", agentId: m.leadId, fromClass: "subscription", toClass: "live_priced", canUndo: false }]);
      await expect(m.missionsModule.undoAgentChange({ companyId: m.companyId, missionId: m.mission.id,
        expectedPhaseVersion: paused.phaseVersion, roleKey: "lead", userId: "local-board" })).rejects.toMatchObject({ code: "mission_agent_change_not_undoable" });
    });
  });

  describe("changing a role from the mission (M6 slice 3)", () => {
    const OPUS = "claude-opus-5-5";
    const HAIKU = "claude-haiku-5-5";
    const TASK_PLANNING = "paperclipai:bundled:paperclip-operations:task-planning";
    /** A running mission, and two more agents whose models the snapshot offers: one on a subscription, one on Orqestra's key. */
    async function withCandidates() {
      const m = await executing();
      await db.insert(agents).values([
        { id: randomUUID(), companyId: m.companyId, name: "Opus", role: "general", status: "idle", lifecycleState: "ready", adapterType: "claude_local", adapterConfig: { model: OPUS } },
        { id: randomUUID(), companyId: m.companyId, name: "Keyed", role: "general", status: "idle", lifecycleState: "ready", adapterType: "claude_local",
          adapterConfig: { model: HAIKU }, runtimeConfig: { platformInference: true } },
      ]);
      return m;
    }
    const change = (m: Awaited<ReturnType<typeof executing>>, phaseVersion: number, model: string, extra: Record<string, unknown> = {}) =>
      m.missionsModule.changeRole({ companyId: m.companyId, missionId: m.mission.id, roleKey: "dev", expectedPhaseVersion: phaseVersion,
        adapterType: "claude_local", model, connectionId: null, skills: [], userId: "local-board", canManageBudgets: true, ...extra } as never);
    const desired = async (agentId: string) => {
      const [agent] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, agentId));
      return readPaperclipSkillSyncPreference((agent!.adapterConfig ?? {}) as Record<string, unknown>).desiredSkills;
    };

    it("lists the models and catalog skills a hired role can change to, and refuses a reused role", async () => {
      const m = await withCandidates();
      const options = await m.missionsModule.roleOptions(m.companyId, m.mission.id, "dev");
      expect(options).toMatchObject({ roleKey: "dev", canChange: true, current: { model: MODEL, skills: [] } });
      expect(options.models.map((model) => model.model)).toEqual(expect.arrayContaining([MODEL, OPUS, HAIKU]));
      expect(options.catalogSkills.map((skill) => skill.id)).toContain(TASK_PLANNING);
      const lead = await m.missionsModule.roleOptions(m.companyId, m.mission.id, "lead");
      expect(lead).toMatchObject({ canChange: false, reason: "This agent was not hired by the mission; change it on its own page" });
      expect((await view(m)).team.map((role) => [role.roleKey, role.canChange])).toEqual(expect.arrayContaining([["lead", false], ["dev", true]]));
      await expect(m.missionsModule.changeRole({ companyId: m.companyId, missionId: m.mission.id, roleKey: "lead", expectedPhaseVersion: m.mission.phaseVersion,
        adapterType: "claude_local", model: OPUS, connectionId: null, skills: [], userId: "local-board", canManageBudgets: true }))
        .rejects.toMatchObject({ code: "mission_role_not_changeable" });
    });

    it("moves a role to another model in the same class, and the mission keeps working", async () => {
      const m = await withCandidates();
      const changed = await change(m, m.mission.phaseVersion, OPUS);
      expect(changed.phase).toBe("executing");
      const [agent] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, m.agentOf("dev")));
      expect(agent!.adapterConfig).toMatchObject({ model: OPUS });
      await m.missionsModule.reconcile(m.mission.id);
      const after = await view(m);
      expect(after.phase).toBe("executing");
      expect(after.plan?.roles.find((role) => role.roleKey === "dev")?.resolvedModel).toMatchObject({ model: OPUS, spendingClass: "subscription" });
      const logged = await db.select().from(activityLog).where(and(eq(activityLog.entityId, m.mission.id), eq(activityLog.action, "mission.role_changed")));
      expect(logged[0]!.details).toMatchObject({ roleKey: "dev", model: OPUS, spendingClass: "subscription" });
    });

    it("needs budget permission to move a role to a model billed per use, and takes the key with it", async () => {
      const m = await withCandidates();
      const options = await m.missionsModule.roleOptions(m.companyId, m.mission.id, "dev");
      const keyed = options.models.find((model) => model.model === HAIKU)!;
      expect(keyed.spendingClass).not.toBe("subscription");
      await expect(change(m, m.mission.phaseVersion, HAIKU, { canManageBudgets: false })).rejects.toMatchObject({ code: "mission_budget_permission" });
      await change(m, m.mission.phaseVersion, HAIKU);
      const [agent] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, m.agentOf("dev")));
      expect(agent!.runtimeConfig).toMatchObject({ platformInference: true });
      const [dev] = await db.select().from(missionRoles).where(and(eq(missionRoles.missionId, m.mission.id), eq(missionRoles.roleKey, "dev")));
      expect(dev!.expectedSpendingClass).toBe(keyed.spendingClass);
      await m.missionsModule.reconcile(m.mission.id);
      expect((await view(m)).phase).toBe("executing");
    });

    it("adds catalog skills, and removes only the ones the mission added", async () => {
      const m = await withCandidates();
      const own = "company/own-skill";
      const [agent] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, m.agentOf("dev")));
      await db.update(agents).set({ adapterConfig: writePaperclipSkillSyncPreference((agent!.adapterConfig ?? {}) as Record<string, unknown>, [{ key: own, versionId: null }]) })
        .where(eq(agents.id, m.agentOf("dev")));
      const first = await change(m, m.mission.phaseVersion, MODEL, { skills: [TASK_PLANNING] });
      expect(await desired(m.agentOf("dev"))).toEqual(expect.arrayContaining([own, "paperclipai/bundled/paperclip-operations/task-planning"]));
      expect((await view(m)).team.find((role) => role.roleKey === "dev")?.skills).toEqual([TASK_PLANNING]);
      await change(m, first.phaseVersion, MODEL, { skills: [] });
      expect(await desired(m.agentOf("dev"))).toEqual([own]);
      await expect(change(m, (await view(m)).phaseVersion, MODEL, { skills: ["made-up"] })).rejects.toMatchObject({ code: "mission_skill_unknown" });
    });

    it("waits for the agent's run to end", async () => {
      const m = await withCandidates();
      await db.insert(heartbeatRuns).values({ companyId: m.companyId, agentId: m.agentOf("dev"), status: "running", invocationSource: "assignment" } as never);
      await expect(change(m, m.mission.phaseVersion, OPUS)).rejects.toMatchObject({ code: "mission_role_agent_running" });
    });

    it("refuses a change whose rest of the work would not fit the execution budget", async () => {
      const m = await withCandidates();
      await db.update(missions).set({ executionBudgetCents: 1 }).where(eq(missions.id, m.mission.id));
      await expect(change(m, m.mission.phaseVersion, HAIKU)).rejects.toMatchObject({ code: "mission_budget_raise_needed" });
    });
  });

  describe("part of a team (M6 slice 4)", () => {
    async function staffed() {
      const ready = await fixtures.approvedMission({ requireHireApproval: true });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      const roles = await db.select().from(missionRoles).where(eq(missionRoles.missionId, ready.mission.id));
      const [team] = await db.select().from(approvals).where(and(eq(approvals.companyId, ready.companyId), eq(approvals.type, "hire_agents")));
      const agentOf = (roleKey: string) => roles.find((role) => role.roleKey === roleKey)!.agentId!;
      return { ...ready, roles, team: team!, agentOf };
    }

    it("activates the approved agents and leaves a declined one inactive, then revises the plan", async () => {
      const m = await staffed();
      await approvalService(db).approve(m.team.id, "local-board", null, { [m.agentOf("qa")]: "declined" });
      const states = await db.select({ id: agents.id, lifecycleState: agents.lifecycleState }).from(agents)
        .where(sql`${agents.id} in ${[m.agentOf("dev"), m.agentOf("qa")]}`);
      expect(Object.fromEntries(states.map((agent) => [agent.id, agent.lifecycleState]))[m.agentOf("qa")]).toBe("rejected");
      expect(Object.fromEntries(states.map((agent) => [agent.id, agent.lifecycleState]))[m.agentOf("dev")]).not.toBe("rejected");
      const budgets = await db.select({ scopeId: budgetPolicies.scopeId }).from(budgetPolicies)
        .where(and(eq(budgetPolicies.companyId, m.companyId), eq(budgetPolicies.scopeType, "agent")));
      expect(budgets.map((policy) => policy.scopeId)).toContain(m.agentOf("dev"));
      expect(budgets.map((policy) => policy.scopeId)).not.toContain(m.agentOf("qa"));

      await fixtures.makeReady(m.agentOf("dev"));
      await m.missionsModule.reconcile(m.mission.id);
      const [qa] = await db.select().from(missionRoles).where(and(eq(missionRoles.missionId, m.mission.id), eq(missionRoles.roleKey, "qa")));
      expect(qa).toMatchObject({ status: "failed", failureCode: "role_hire_rejected" });
      const [mission] = await db.select().from(missions).where(eq(missions.id, m.mission.id));
      expect(mission).toMatchObject({ phase: "replanning", replanCount: 1 });
      expect(mission!.changeRequest).toContain("The board declined these roles: qa.");
    });

    it("stops as before when every agent is declined", async () => {
      const m = await staffed();
      await approvalService(db).approve(m.team.id, "local-board", null, { [m.agentOf("qa")]: "declined", [m.agentOf("dev")]: "declined" });
      await m.missionsModule.reconcile(m.mission.id);
      // The reused lead stays, but no hired role is left to keep: the mission stops as in M4.
      expect(await view(m as never)).toMatchObject({ phase: "blocked", stop: { code: "role_hire_rejected" } });
    });

    it("refuses a decision per agent on any other approval", async () => {
      const m = await staffed();
      const [other] = await db.insert(approvals).values({ companyId: m.companyId, type: "hire_agent", status: "pending", payload: {} } as never).returning();
      await expect(approvalService(db).approve(other!.id, "local-board", null, { [m.agentOf("qa")]: "declined" }))
        .rejects.toMatchObject({ status: 422 });
    });
  });

  describe("rework that reaches later work (M6 slice 5)", () => {
    it("sends back done work that used the reworked work now, and started work once it is done", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false, nodes: [
        node("check", "qa", { kind: "verification", dependsOn: ["build"], verifiesNodeKeys: ["build"], acceptanceCriteriaKeys: ["works"] }),
        node("plan", "lead", { kind: "coordination" }),
        node("build", "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"], acceptanceCriteriaKeys: ["works"] }),
        node("announce", "dev", { dependsOn: ["build"] }),
        node("followup", "dev", { dependsOn: ["announce"] }),
      ] });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      for (const agent of await db.select().from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${ready.mission.id}`)) await fixtures.makeReady(agent.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      const ids = Object.fromEntries((await fixtures.nodeIssues(ready.mission.id)).map((row) => [row.nodeKey, row.issueId!]));
      const svc = issueService(db);
      for (const key of ["plan", "build", "announce"]) await svc.update(ids[key]!, { status: "done" });
      await db.update(issues).set({ status: "in_progress", startedAt: new Date() }).where(eq(issues.id, ids.followup!));
      const startedAt = new Date();
      await db.update(issues).set({ status: "blocked", startedAt }).where(eq(issues.id, ids.check!));
      const status = async (key: string) => (await db.select({ status: issues.status }).from(issues).where(eq(issues.id, ids[key]!)))[0]!.status;

      await ready.missionsModule.reconcile(ready.mission.id);
      expect((await ready.missionsModule.get(ready.companyId, ready.mission.id)).phase).toBe("executing");
      expect(await status("build")).toBe("todo");
      expect(await status("announce")).not.toBe("done");
      expect(await status("followup")).toBe("in_progress");
      const announceNote = (await db.select({ body: issueComments.body }).from(issueComments).where(eq(issueComments.issueId, ids.announce!))).at(-1)!.body;
      expect(announceNote).toContain("did not pass");
      expect(announceNote).toContain("rework round 1 of 2");
      const [followup] = await db.select().from(missionNodes).where(and(eq(missionNodes.missionId, ready.mission.id), eq(missionNodes.nodeKey, "followup")));
      expect(followup).toMatchObject({ reworkPendingRound: 1, reworkPendingCheckKey: "check" });

      // The started work finishes: it goes back now, and the mission does not complete around it.
      await svc.update(ids.followup!, { status: "done" });
      await ready.missionsModule.reconcile(ready.mission.id);
      expect(await status("followup")).not.toBe("done");
      const [after] = await db.select().from(missionNodes).where(eq(missionNodes.id, followup!.id));
      expect(after!.reworkPendingRound).toBeNull();
      const reached = await db.select().from(activityLog).where(and(eq(activityLog.entityId, ready.mission.id), eq(activityLog.action, "mission.rework_reached_dependent")));
      expect(reached.map((row) => row.details)).toEqual([expect.objectContaining({ nodeKey: "followup", checkNodeKey: "check", round: 1 })]);
    });
  });

  describe("moving a mission (M6 slice 6)", () => {
    const move = (m: Awaited<ReturnType<typeof executing>>, phaseVersion: number, projectId: string, canManageBudgets = true) =>
      m.missionsModule.move({ companyId: m.companyId, missionId: m.mission.id, expectedPhaseVersion: phaseVersion, projectId, userId: "local-board", canManageBudgets });
    const block = async (m: Awaited<ReturnType<typeof executing>>) => {
      await db.update(missions).set({ phase: "blocked", stopCode: "stalled", resumePhase: "executing" }).where(eq(missions.id, m.mission.id));
      return (await view(m)).phaseVersion;
    };

    it("moves a stopped mission's tasks to the new project, keeps what it spent, and gives the new project room", async () => {
      const m = await executing();
      const [target] = await db.insert(projects).values({ companyId: m.companyId, name: "Elsewhere", visibility: "private" }).returning();
      const spentBefore = (await view(m)).digest.spentCents;
      const sourceId = m.mission.projectId;
      const moved = await move(m, await block(m), target!.id);
      expect(moved).toMatchObject({ phase: "blocked", projectId: target!.id });
      const [row] = await db.select().from(missions).where(eq(missions.id, m.mission.id));
      expect(row).toMatchObject({ projectId: target!.id, projectMode: "attached" });
      const tasks = await db.select({ projectId: issues.projectId, projectWorkspaceId: issues.projectWorkspaceId }).from(issues)
        .where(sql`${issues.id} = ${m.mission.rootIssueId} or ${issues.parentId} = ${m.mission.rootIssueId}`);
      expect(tasks.length).toBeGreaterThan(1);
      expect(tasks.every((task) => task.projectId === target!.id && task.projectWorkspaceId === null)).toBe(true);
      expect((await view(m)).digest.spentCents).toBe(spentBefore);
      const [policy] = await db.select().from(budgetPolicies).where(and(eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, target!.id)));
      expect(policy!.amount).toBeGreaterThan(0);
      const logged = await db.select({ action: activityLog.action, entityId: activityLog.entityId }).from(activityLog)
        .where(sql`${activityLog.action} in ('mission.moved', 'mission.moved_in', 'mission.moved_out')`);
      expect(logged).toEqual(expect.arrayContaining([
        { action: "mission.moved", entityId: m.mission.id },
        { action: "mission.moved_out", entityId: sourceId },
        { action: "mission.moved_in", entityId: target!.id },
      ]));
      // It goes on in the new project.
      await m.missionsModule.retry({ companyId: m.companyId, missionId: m.mission.id, expectedPhaseVersion: moved.phaseVersion, userId: "local-board" });
      await m.missionsModule.reconcile(m.mission.id);
      expect((await view(m)).phase).toBe("executing");
    });

    it("refuses a running mission, an archived project, and a launched mission without budget permission", async () => {
      const m = await executing();
      const [target] = await db.insert(projects).values({ companyId: m.companyId, name: "Elsewhere" }).returning();
      const [archived] = await db.insert(projects).values({ companyId: m.companyId, name: "Old", archivedAt: new Date() } as never).returning();
      await expect(move(m, m.mission.phaseVersion, target!.id)).rejects.toMatchObject({ code: "mission_not_movable" });
      const version = await block(m);
      await expect(move(m, version, archived!.id)).rejects.toMatchObject({ code: "mission_project_archived" });
      await expect(move(m, version, target!.id, false)).rejects.toMatchObject({ code: "mission_budget_permission" });
      await expect(move(m, version, m.mission.projectId)).rejects.toMatchObject({ code: "mission_move_same_project" });
    });
  });

  describe("continuing an imported mission (M6 slice 7)", () => {
    it("makes a round with the imported plan that takes the done work as done, and closes the old open tasks", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      for (const agent of await db.select().from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${ready.mission.id}`)) await fixtures.makeReady(agent.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      const source = Object.fromEntries((await fixtures.nodeIssues(ready.mission.id)).map((row) => [row.nodeKey, row.issueId!]));
      await issueService(db).update(source.plan!, { status: "done" });

      const portability = companyPortabilityService(db);
      const include = { company: true, agents: true, projects: true, issues: true, skills: false };
      const exported = await portability.exportBundle(ready.companyId, { include });
      const result = await portability.importBundle({
        source: { type: "inline", rootPath: exported.rootPath, files: exported.files }, include,
        target: { mode: "new_company", newCompanyName: `Imported ${randomUUID()}` }, collisionStrategy: "rename",
      } as never, "board-user");
      const companyId = result.company.id;
      const [imported] = await db.select().from(missions).where(eq(missions.companyId, companyId));
      const missionsModule = createMissions(db);

      const round = await missionsModule.continueImported({ companyId, missionId: imported!.id, userId: "local-board" });
      expect(round).toMatchObject({ phase: "awaiting_approval" });
      const [row] = await db.select().from(missions).where(eq(missions.id, round.id));
      expect(row).toMatchObject({ parentMissionId: imported!.id, round: imported!.round + 1, roundKind: "continue" });
      expect(row!.planRevisionId).not.toBeNull();
      expect(round.plan?.nodeCount).toBe(3);
      // Asking again gives back the same round.
      expect((await missionsModule.continueImported({ companyId, missionId: imported!.id, userId: "local-board" })).id).toBe(round.id);
      // The imported mission stays as it was.
      expect((await db.select({ phase: missions.phase }).from(missions).where(eq(missions.id, imported!.id)))[0]!.phase).toBe("cancelled");

      // The board approves the plan, as any plan, then launches the round.
      await db.update(missions).set({ phase: "approved", approvedAt: new Date(), approvedByUserId: "local-board" }).where(eq(missions.id, round.id));
      const approved = await missionsModule.get(companyId, round.id);
      await missionsModule.launch(fixtures.launchInput(companyId, approved));
      await missionsModule.reconcile(round.id);
      for (const agent of await db.select().from(agents).where(eq(agents.companyId, companyId))) {
        if (agent.status === "pending_approval") await fixtures.makeReady(agent.id);
      }
      await missionsModule.reconcile(round.id);
      await missionsModule.reconcile(round.id);
      const importedNodes = Object.fromEntries((await fixtures.nodeIssues(imported!.id)).map((node) => [node.nodeKey, node.issueId]));
      const roundNodes = Object.fromEntries((await fixtures.nodeIssues(round.id)).map((node) => [node.nodeKey, node.issueId]));
      // The done task is now the round's: a task belongs to one node.
      expect(roundNodes.plan).toBeTruthy();
      expect(importedNodes.plan).toBeNull();
      expect((await db.select({ status: issues.status }).from(issues).where(eq(issues.id, roundNodes.plan!)))[0]!.status).toBe("done");
      expect(roundNodes.build).toBeTruthy();
      expect(roundNodes.build).not.toBe(importedNodes.build);
      const [oldBuild] = await db.select({ status: issues.status }).from(issues).where(eq(issues.id, importedNodes.build!));
      expect(oldBuild!.status).toBe("cancelled");
      const note = (await db.select({ body: issueComments.body }).from(issueComments).where(eq(issueComments.issueId, importedNodes.build!))).at(-1)!.body;
      expect(note).toContain(`goes on in round ${row!.round}`);
    });

    it("refuses a mission that was not imported while it ran", async () => {
      const m = await executing();
      await expect(m.missionsModule.continueImported({ companyId: m.companyId, missionId: m.mission.id, userId: "local-board" }))
        .rejects.toMatchObject({ code: "mission_not_imported" });
    });
  });
});

