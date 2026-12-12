import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, budgetPolicies, costEvents, createDb, goals, heartbeatRuns, issueComments, issues, missionNodes, missions, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { createMissionSchema } from "@paperclipai/shared";
import { missionFixtures, node, role, type PlanNode } from "./helpers/missions-fixtures.js";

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

/**
 * Orqestra Missions M3 (doc/plans/2026-12-08-orqestra-missions-m3.md): a
 * failed check sends its work back for rework, a limited number of times.
 */
(support.supported ? describe : describe.skip)("missions m3", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let fixtures: ReturnType<typeof missionFixtures>;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m3-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m3";
    database = await startEmbeddedPostgresTestDatabase("missions-m3-impl-");
    db = createDb(database.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableMissions: true });
    fixtures = missionFixtures(db);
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

  async function executingMission(nodes?: PlanNode[]) {
    const setup = await fixtures.approvedMission({ requireHireApproval: false, ...(nodes ? { nodes } : {}) });
    await setup.missionsModule.launch(fixtures.launchInput(setup.companyId, setup.mission));
    await setup.missionsModule.reconcile(setup.mission.id);
    for (const agent of await db.select().from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${setup.mission.id}`)) {
      await fixtures.makeReady(agent.id);
    }
    await setup.missionsModule.reconcile(setup.mission.id);
    await setup.missionsModule.reconcile(setup.mission.id);
    expect((await setup.missionsModule.get(setup.companyId, setup.mission.id)).phase).toBe("executing");
    const ids = Object.fromEntries((await fixtures.nodeIssues(setup.mission.id)).map((row) => [row.nodeKey, row.issueId!]));
    return { ...setup, ids };
  }

  async function issueRow(id: string) {
    const [row] = await db.select().from(issues).where(eq(issues.id, id));
    return row!;
  }

  /** The check's agent starts it, writes why it fails, and blocks it. */
  async function failCheck(companyId: string, checkId: string, reason: string) {
    const startedAt = new Date();
    await db.update(issues).set({ status: "blocked", startedAt }).where(eq(issues.id, checkId));
    const check = await issueRow(checkId);
    await db.insert(issueComments).values({ companyId, issueId: checkId, authorAgentId: check.assigneeAgentId, authorType: "agent", body: reason });
  }

  async function commentsOn(issueId: string) {
    return (await db.select({ body: issueComments.body, authorType: issueComments.authorType }).from(issueComments)
      .where(eq(issueComments.issueId, issueId)).orderBy(issueComments.createdAt)).map((row) => row);
  }

  async function reworkRound(missionId: string, nodeKey: string) {
    const [row] = await db.select({ reworkRound: missionNodes.reworkRound }).from(missionNodes)
      .where(and(eq(missionNodes.missionId, missionId), eq(missionNodes.nodeKey, nodeKey)));
    return row!.reworkRound;
  }

  it("reopens the checked work with the check's reason, wakes its agent, and completes when the recheck passes", async () => {
    const { companyId, missionsModule, mission, ids } = await executingMission();
    const svc = issueService(db);
    await svc.update(ids.plan!, { status: "done" });
    await svc.update(ids.build!, { status: "done" });
    await failCheck(companyId, ids.check!, "The signup form does not store the email.\nSubmitting shows an error.");
    wakeups.calls.length = 0;

    await missionsModule.reconcile(mission.id);
    expect((await missionsModule.get(companyId, mission.id)).phase).toBe("executing");
    expect(await issueRow(ids.build!)).toMatchObject({ status: "todo", completedAt: null });
    expect(await issueRow(ids.check!)).toMatchObject({ status: "blocked" });
    expect(await reworkRound(mission.id, "check")).toBe(1);
    // The view marks the check and the work it sent back with the round, and gives the limit.
    const reworking = await missionsModule.get(companyId, mission.id);
    expect(reworking.rework).toEqual({ max: 2 });
    expect(reworking.nodes.map((entry) => [entry.nodeKey, entry.reworkRound])).toEqual(expect.arrayContaining([["build", 1], ["check", 1], ["plan", 0]]));

    const buildComments = await commentsOn(ids.build!);
    expect(buildComments.at(-1)).toMatchObject({ authorType: "system" });
    expect(buildComments.at(-1)!.body).toContain("rework round 1 of 2");
    expect(buildComments.at(-1)!.body).toContain("> The signup form does not store the email.\n> Submitting shows an error.");
    expect((await commentsOn(ids.check!)).at(-1)).toMatchObject({ authorType: "system", body: "Recheck after rework, round 1 of 2." });

    const buildAgent = (await issueRow(ids.build!)).assigneeAgentId;
    expect(wakeups.calls).toEqual([{ issueId: ids.build!, agentId: buildAgent }]);
    const [activity] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "mission.rework_started")));
    expect(activity).toMatchObject({ entityType: "mission", entityId: mission.id, details: expect.objectContaining({ checkNodeKey: "check", nodeKeys: ["build"], round: 1 }) });

    // A second pass does nothing more: the work is open, so the check is waiting.
    await missionsModule.reconcile(mission.id);
    expect(await reworkRound(mission.id, "check")).toBe(1);
    expect((await commentsOn(ids.build!)).filter((comment) => comment.authorType === "system")).toHaveLength(1);

    // The reworked work is done. Until the verifier picks the check up again,
    // the still-blocked check is waiting, not failed again.
    await svc.update(ids.build!, { status: "done" });
    await missionsModule.reconcile(mission.id);
    expect((await missionsModule.get(companyId, mission.id)).phase).toBe("executing");
    expect(await reworkRound(mission.id, "check")).toBe(1);
    expect((await issueRow(ids.build!)).status).toBe("done");
    await svc.update(ids.check!, { status: "done" });
    await missionsModule.reconcile(mission.id);
    expect((await missionsModule.get(companyId, mission.id)).phase).toBe("completed");
  });

  it("stops for a person when the rounds are used up", async () => {
    const { companyId, missionsModule, mission, ids } = await executingMission();
    const svc = issueService(db);
    await svc.update(ids.plan!, { status: "done" });
    for (const round of [1, 2]) {
      await svc.update(ids.build!, { status: "done" });
      await failCheck(companyId, ids.check!, `Still broken, round ${round}`);
      await missionsModule.reconcile(mission.id);
      expect(await reworkRound(mission.id, "check")).toBe(round);
      expect((await issueRow(ids.build!)).status).toBe("todo");
    }
    await svc.update(ids.build!, { status: "done" });
    await failCheck(companyId, ids.check!, "Still broken, round 3");
    await missionsModule.reconcile(mission.id);
    expect(await missionsModule.get(companyId, mission.id)).toMatchObject({ phase: "blocked", stop: { code: "rework_limit_reached" } });
    expect((await issueRow(ids.build!)).status).toBe("done");
  });

  it("stops for a person instead of reworking work that later work already used", async () => {
    const { companyId, missionsModule, mission, ids } = await executingMission([
      node("check", "qa", { kind: "verification", dependsOn: ["build"], verifiesNodeKeys: ["build"], acceptanceCriteriaKeys: ["works"] }),
      node("plan", "lead", { kind: "coordination" }),
      node("build", "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"], acceptanceCriteriaKeys: ["works"] }),
      node("announce", "dev", { dependsOn: ["build"] }),
    ]);
    const svc = issueService(db);
    await svc.update(ids.plan!, { status: "done" });
    await svc.update(ids.build!, { status: "done" });
    await db.update(issues).set({ status: "in_progress", startedAt: new Date() }).where(eq(issues.id, ids.announce!));
    await failCheck(companyId, ids.check!, "The form is broken");
    await missionsModule.reconcile(mission.id);
    expect(await missionsModule.get(companyId, mission.id)).toMatchObject({ phase: "blocked", stop: { code: "rework_used_downstream" } });
    expect((await issueRow(ids.build!)).status).toBe("done");
    expect(await reworkRound(mission.id, "check")).toBe(0);
  });

  describe("change requests (M3 slice 3)", () => {
    // plan -> build -> extra, check(build): a revision may keep, change, remove and add nodes.
    const GRAPH = () => [
      node("plan", "lead", { kind: "coordination" }),
      node("build", "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"], acceptanceCriteriaKeys: ["works"] }),
      node("extra", "dev", { dependsOn: ["plan"], producesDeliverableKeys: ["site"] }),
      node("check", "qa", { kind: "verification", dependsOn: ["build"], verifiesNodeKeys: ["build"], acceptanceCriteriaKeys: ["works"] }),
    ];
    const workforce = (leadId: string, extra: ReturnType<typeof role>[] = []) => ({ version: 1, roles: [
      role("lead", "lead", null, { mode: "reuse", agentId: leadId, rationale: "Already here" }),
      role("dev", "producer", "lead", { mode: "hire", rationale: "Builds the page" }),
      role("qa", "verifier", "lead", { mode: "hire", rationale: "Checks the page" }),
      ...extra,
    ] });

    async function viewOf(setup: Pick<Awaited<ReturnType<typeof executingMission>>, "companyId" | "missionsModule" | "mission">) {
      return setup.missionsModule.get(setup.companyId, setup.mission.id);
    }

    /** Asks for changes and lets the Strategist's replan run submit `graph`. */
    async function revise(setup: Awaited<ReturnType<typeof executingMission>>, graph: PlanNode[], roles: ReturnType<typeof workforce>) {
      await setup.missionsModule.reconcile(setup.mission.id);
      const view = await viewOf(setup);
      expect(view).toMatchObject({ phase: "replanning", step: { name: "replan" } });
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId: setup.companyId, agentId: view.strategist.agentId!, invocationSource: "assignment",
        status: "running", issueId: view.step.issueId!, contextSnapshot: { issueId: view.step.issueId! } });
      const actor = { companyId: setup.companyId, agentId: view.strategist.agentId!, runId, source: "agent_jwt" };
      return { actor, view, submit: () => setup.missionsModule.submitPlan(actor, setup.mission.id, { stepSequence: view.step.sequence, workforce: roles, graph: { version: 1, nodes: graph } }) };
    }

    async function approveRevision(setup: Awaited<ReturnType<typeof executingMission>>) {
      await setup.missionsModule.reconcile(setup.mission.id);
      const waiting = await viewOf(setup);
      expect(waiting).toMatchObject({ phase: "awaiting_approval", openInteraction: { kind: "request_confirmation" } });
      const [root] = await db.select().from(issues).where(eq(issues.id, waiting.rootIssueId));
      await issueThreadInteractionService(db).acceptInteraction(root as never, waiting.openInteraction!.id, {}, { userId: "local-board" });
      await setup.missionsModule.reconcile(setup.mission.id);
      return viewOf(setup);
    }

    it("revises a running plan: keeps done work, changes and removes open work, adds a step and hires its role", async () => {
      const setup = await executingMission(GRAPH());
      const { companyId, missionsModule, mission, ids, leadId } = setup;
      const svc = issueService(db);
      await svc.update(ids.plan!, { status: "done" });
      const executing = await viewOf(setup);
      const buildStatus = (await issueRow(ids.build!)).status;
      // Not before launch, and not with a stale version.
      await expect(missionsModule.requestChanges({ companyId, missionId: mission.id, expectedPhaseVersion: executing.phaseVersion - 1, text: "x", userId: "local-board" }))
        .rejects.toMatchObject({ code: "mission_version_conflict" });

      expect(executing).toMatchObject({ canRequestChanges: true, revision: null });
      const asked = await missionsModule.requestChanges({ companyId, missionId: mission.id, expectedPhaseVersion: executing.phaseVersion,
        text: "Add a docs page and drop the extra step", userId: "local-board" });
      expect(asked).toMatchObject({ phase: "replanning", changeRequest: "Add a docs page and drop the extra step", replans: { count: 1, max: 3 } });
      // Running work is not stopped.
      expect((await issueRow(ids.build!)).status).toBe(buildStatus);

      const next = GRAPH().filter((entry) => entry.key !== "extra");
      next[1] = { ...next[1]!, description: "Build the page with a waitlist" };
      next.splice(2, 0, node("docs", "writer", { dependsOn: ["build"], producesDeliverableKeys: ["site"] }));
      const roles = workforce(leadId, [role("writer", "producer", "lead", { mode: "hire", rationale: "Writes the docs" })]);
      const { actor, submit } = await revise(setup, next, roles);

      const context = await missionsModule.context(actor, mission.id);
      expect(context.revision).toMatchObject({ changeRequest: "Add a docs page and drop the extra step", staffedRoleKeys: expect.arrayContaining(["lead", "dev", "qa"]) });
      expect(context.revision!.nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ nodeKey: "plan", frozen: true }), expect.objectContaining({ nodeKey: "build", frozen: false }),
      ]));

      // A revision that changes done work is refused (F1).
      const changedFrozen = next.map((entry) => entry.key === "plan" ? { ...entry, title: "Plan it again" } : entry);
      await expect(missionsModule.submitPlan(actor, mission.id, { stepSequence: context.stepSequence, workforce: roles, graph: { version: 1, nodes: changedFrozen } }))
        .resolves.toMatchObject({ status: "rejected", issues: [expect.objectContaining({ code: "F1" })] });
      expect(await submit()).toMatchObject({ status: "accepted" });

      const approved = await approveRevision(setup);
      expect(approved).toMatchObject({ phase: "approved", revisionPending: true, launchBlockers: [], canRequestChanges: false });
      // The board sees what the revision changes.
      expect(approved.revision).toMatchObject({
        keptCount: 2,
        changed: [{ nodeKey: "build", title: expect.any(String) }],
        added: [{ nodeKey: "docs", title: expect.any(String) }],
        removed: [{ nodeKey: "extra", title: expect.any(String) }],
        newRoles: [{ roleKey: "writer", title: expect.any(String) }],
        droppedRoles: [],
        // The fixture's estimates are partial: the extra cost is unknown.
        extraCents: null,
      });
      // With complete estimates, the extra cost is the revised plan's minus the running plan's.
      const [row] = await db.select({ estimate: missions.estimate }).from(missions).where(eq(missions.id, mission.id));
      const storedEstimate = row!.estimate as Record<string, unknown> & { running: unknown };
      expect(storedEstimate.running).toMatchObject({ completeness: "partial" });
      await db.update(missions).set({ estimate: { ...storedEstimate, completeness: "complete", pricedPortion: { lowCents: 300, expectedCents: 500, highCents: 900 },
        running: { completeness: "complete", pricedPortion: { lowCents: 100, expectedCents: 200, highCents: 400 } } } }).where(eq(missions.id, mission.id));
      expect((await viewOf(setup)).revision!.extraCents).toEqual({ lowCents: 200, expectedCents: 300, highCents: 500 });
      await db.update(missions).set({ estimate: storedEstimate }).where(eq(missions.id, mission.id));
      // Approving spends nothing and changes no task.
      expect((await issueRow(ids.extra!)).status).not.toBe("cancelled");

      const applied = await missionsModule.launch(fixtures.launchInput(companyId, approved, { executionBudgetCents: 3_000 }));
      expect(applied).toMatchObject({ phase: "staffing", revisionPending: false, changeRequest: null, revision: null });
      expect((await issueRow(ids.extra!)).status).toBe("cancelled");
      expect((await issueRow(ids.build!)).description).toContain("Build the page with a waitlist");
      const rows = await db.select().from(missionNodes).where(eq(missionNodes.missionId, mission.id));
      expect(rows.find((row) => row.nodeKey === "extra")!.retiredAt).not.toBeNull();
      expect(rows.find((row) => row.nodeKey === "docs")).toMatchObject({ issueId: null, retiredAt: null });
      const [policy] = await db.select().from(budgetPolicies).where(eq(budgetPolicies.scopeId, mission.projectId));
      const [stored] = await db.select().from(missions).where(eq(missions.id, mission.id));
      expect(policy!.amount).toBe(Math.ceil(Number(stored!.launchSpendBaselineCents ?? "0")) + 3_000);
      const [activity] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, mission.id), eq(activityLog.action, "mission.revision_applied")));
      expect(activity!.details).toMatchObject({ kept: ["plan", "check"], changed: ["build"], removed: ["extra"], added: ["docs"], newRoles: ["writer"] });

      // The new role is hired, then the new step's task is created behind the work it needs.
      await missionsModule.reconcile(mission.id);
      for (const agent of await db.select().from(agents).where(sql`${agents.metadata} ->> 'missionRoleKey' = 'writer'`)) await fixtures.makeReady(agent.id);
      await missionsModule.reconcile(mission.id);
      await missionsModule.reconcile(mission.id);
      const working = await missionsModule.get(companyId, mission.id);
      expect(working.phase).toBe("executing");
      const docs = (await fixtures.nodeIssues(mission.id)).find((row) => row.nodeKey === "docs")!;
      expect(docs).toMatchObject({ status: "blocked", issueId: expect.any(String) });
      expect(working.nodes.map((entry) => entry.nodeKey)).not.toContain("extra");
    });

    it("goes back to replanning when a step the revision changes started before it was applied", async () => {
      const setup = await executingMission(GRAPH());
      const { companyId, missionsModule, mission, ids, leadId } = setup;
      await issueService(db).update(ids.plan!, { status: "done" });
      await missionsModule.requestChanges({ companyId, missionId: mission.id, expectedPhaseVersion: (await viewOf(setup)).phaseVersion,
        text: "Mention the waitlist", userId: "local-board" });
      const next = GRAPH();
      next[1] = { ...next[1]!, description: "Build the page with a waitlist" };
      expect(await (await revise(setup, next, workforce(leadId))).submit()).toMatchObject({ status: "accepted" });
      const approved = await approveRevision(setup);

      // The build agent checks its task out while the revision waits.
      await db.update(issues).set({ status: "in_progress", startedAt: new Date() }).where(eq(issues.id, ids.build!));
      await expect(missionsModule.launch(fixtures.launchInput(companyId, approved)))
        .rejects.toMatchObject({ kind: "conflict", code: "mission_revision_stale", details: expect.objectContaining({ nodeKeys: ["build"] }) });
      expect(await missionsModule.get(companyId, mission.id)).toMatchObject({ phase: "replanning", replans: { count: 2 }, changeRequest: "Mention the waitlist" });
      expect((await issueRow(ids.build!)).description).not.toContain("waitlist");
    });

    it("refuses a change request before launch, and past the revision limit", async () => {
      const setup = await fixtures.approvedMission({ requireHireApproval: false, settings: { maxReplans: 0 } });
      await expect(setup.missionsModule.requestChanges({ companyId: setup.companyId, missionId: setup.mission.id,
        expectedPhaseVersion: setup.mission.phaseVersion, text: "More", userId: "local-board" })).rejects.toMatchObject({ code: "mission_changes_unavailable" });
      const launched = await setup.missionsModule.launch(fixtures.launchInput(setup.companyId, setup.mission));
      await db.update(missions).set({ phase: "executing" }).where(eq(missions.id, setup.mission.id));
      await expect(setup.missionsModule.requestChanges({ companyId: setup.companyId, missionId: setup.mission.id,
        expectedPhaseVersion: launched.phaseVersion, text: "More", userId: "local-board" })).rejects.toMatchObject({ code: "mission_replan_limit" });
    });
  });

  describe("follow-up rounds (M3 slice 4)", () => {
    async function completedMission() {
      const setup = await executingMission();
      const svc = issueService(db);
      for (const key of ["plan", "build", "check"]) await svc.update(setup.ids[key]!, { status: "done" });
      await setup.missionsModule.reconcile(setup.mission.id);
      const done = await setup.missionsModule.get(setup.companyId, setup.mission.id);
      expect(done.phase).toBe("completed");
      return { ...setup, mission: done };
    }

    async function spend(companyId: string, projectId: string, costCents: number) {
      const [agent] = await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId)).limit(1);
      await db.insert(costEvents).values({ companyId, agentId: agent!.id, projectId, provider: "anthropic", biller: "anthropic",
        billingType: "metered_api", model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents, occurredAt: new Date() });
    }

    const followUp = (companyId: string, parentMissionId: string, prompt = "Add a pricing section to the landing page") => ({
      companyId, userId: "local-board", canProvisionAgents: true,
      body: { prompt, idempotencyKey: `follow-${randomUUID()}`, parentMissionId, planningBudgetCents: 300 },
    });

    it("needs either a project or a parent", () => {
      const base = { prompt: "Add a pricing section", idempotencyKey: "follow-up-key" };
      expect(createMissionSchema.safeParse({ ...base, parentMissionId: randomUUID() }).success).toBe(true);
      expect(createMissionSchema.safeParse({ ...base, project: { mode: "create" } }).success).toBe(true);
      expect(createMissionSchema.safeParse(base).success).toBe(false);
      expect(createMissionSchema.safeParse({ ...base, project: { mode: "create" }, parentMissionId: randomUUID() }).success).toBe(false);
    });

    it("continues a completed mission's project with its own planning budget, and launches with the parent's agents", async () => {
      const parent = await completedMission();
      const { companyId, missionsModule, leadId } = parent;
      await spend(companyId, parent.mission.projectId, 150);

      const { mission: round2 } = await missionsModule.create(followUp(companyId, parent.mission.id));
      expect(round2).toMatchObject({ parentMissionId: parent.mission.id, round: 2, projectMode: "continued",
        projectId: parent.mission.projectId, goalId: parent.mission.goalId, planning: { budgetCents: 300, spentCents: "0" } });
      expect(round2.rounds.map((entry) => [entry.id, entry.round])).toEqual([[parent.mission.id, 1], [round2.id, 2]]);
      expect((await missionsModule.get(companyId, parent.mission.id)).rounds.map((entry) => entry.round)).toEqual([1, 2]);
      expect(await db.select().from(goals).where(eq(goals.companyId, companyId))).toHaveLength(1);
      // The project hard stop is the spend so far plus this round's planning budget.
      const [policy] = await db.select().from(budgetPolicies).where(eq(budgetPolicies.scopeId, parent.mission.projectId));
      expect(policy!.amount).toBe(150 + 300);

      // One open follow-up at a time.
      await expect(missionsModule.create(followUp(companyId, parent.mission.id, "Another follow-up round please")))
        .rejects.toMatchObject({ code: "mission_followup_open" });

      // Planning spend counts from this round's start.
      await spend(companyId, parent.mission.projectId, 40);
      expect((await missionsModule.get(companyId, round2.id)).planning.spentCents).toBe("40");

      // The plan reuses the agents the parent hired; Launch accepts the continued project.
      const team = Object.fromEntries((await db.select().from(agents)
        .where(sql`${agents.metadata} ->> 'missionId' = ${parent.mission.id}`)).map((agent) => [(agent.metadata as { missionRoleKey: string }).missionRoleKey, agent.id]));
      const approved = await fixtures.approvePlan({ companyId, missionId: round2.id, rootIssueId: round2.rootIssueId, leadId,
        reuse: { dev: team.dev!, qa: team.qa! } });
      const launched = await missionsModule.launch(fixtures.launchInput(companyId, approved, { executionBudgetCents: 1_000 }));
      expect(launched.phase).toBe("staffing");
      await missionsModule.reconcile(round2.id);
      await missionsModule.reconcile(round2.id);
      const working = await missionsModule.get(companyId, round2.id);
      expect(working.phase).toBe("executing");
      const agentsBefore = await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId));
      expect(working.team.map((member) => [member.roleKey, member.agentId])).toEqual(expect.arrayContaining([["dev", team.dev], ["qa", team.qa]]));
      expect(agentsBefore).toHaveLength((await db.select({ id: agents.id }).from(agents).where(eq(agents.companyId, companyId))).length);
      const build = (await fixtures.nodeIssues(round2.id)).find((row) => row.nodeKey === "build")!;
      expect(build.assigneeAgentId).toBe(team.dev);

      // Execution spend is this round's only, and its planning spend stops at launch.
      await spend(companyId, parent.mission.projectId, 25);
      expect(await missionsModule.get(companyId, round2.id)).toMatchObject({ execution: { spentCents: "25" }, planning: { spentCents: "40" } });
      const [raised] = await db.select().from(budgetPolicies).where(eq(budgetPolicies.scopeId, parent.mission.projectId));
      expect(raised!.amount).toBe(190 + 1_000);
    });

    it("shows the Strategist the earlier round's results", async () => {
      const parent = await completedMission();
      const { companyId, missionsModule } = parent;
      const { mission: round2 } = await missionsModule.create(followUp(companyId, parent.mission.id));
      // The lifecycle driver does not run in tests: the Strategist is set up by hand.
      await fixtures.makeReady((await missionsModule.get(companyId, round2.id)).strategist.agentId!);
      await missionsModule.reconcile(round2.id);
      const started = await missionsModule.get(companyId, round2.id);
      expect(started.step.issueId).toEqual(expect.any(String));
      const runId = randomUUID();
      await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId: started.strategist.agentId!, invocationSource: "assignment",
        status: "running", issueId: started.step.issueId!, contextSnapshot: { issueId: started.step.issueId! } });
      const context = await missionsModule.context({ companyId, agentId: started.strategist.agentId!, runId, source: "agent_jwt" }, round2.id);
      expect(context.parent).toMatchObject({
        missionId: parent.mission.id, round: 1, prompt: parent.mission.prompt, brief: expect.objectContaining({ objective: expect.any(String) }),
        plan: { graph: { nodes: expect.arrayContaining([expect.objectContaining({ key: "build" })]) } },
        report: expect.stringContaining("Mission"),
        agents: expect.arrayContaining([expect.objectContaining({ roleKey: "dev", agentId: expect.any(String) })]),
      });
    });

    it("follows up only a completed mission of the same company", async () => {
      const setup = await executingMission();
      await expect(setup.missionsModule.create(followUp(setup.companyId, setup.mission.id))).rejects.toMatchObject({ code: "mission_parent_not_completed" });
      await expect(setup.missionsModule.create(followUp(setup.companyId, randomUUID()))).rejects.toMatchObject({ code: "mission_parent_not_found" });
      const other = await completedMission();
      await expect(setup.missionsModule.create(followUp(setup.companyId, other.mission.id))).rejects.toMatchObject({ code: "mission_parent_not_found" });
    });
  });

});
