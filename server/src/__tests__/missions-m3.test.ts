import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, createDb, issueComments, issues, missionNodes, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import { missionFixtures, node, type PlanNode } from "./helpers/missions-fixtures.js";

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
});
