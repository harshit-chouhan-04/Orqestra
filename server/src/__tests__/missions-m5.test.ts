import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, costEvents, createDb, heartbeatRuns, missionNodes, missionRoles, missionRunChecks, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { missionFixtures } from "./helpers/missions-fixtures.js";

// Wakeups would start a real agent run; these tests do not need them.
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async () => null),
}));

const support = await getEmbeddedPostgresTestSupport();

/** Orqestra Missions M5 (doc/plans/2026-12-12-orqestra-missions-m5.md). */
(support.supported ? describe : describe.skip)("missions m5", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let fixtures: ReturnType<typeof missionFixtures>;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m5-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m5";
    database = await startEmbeddedPostgresTestDatabase("missions-m5-impl-");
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

  describe("the billing check after each run (M5 slice 2)", () => {
    /** A launched mission at work; every role's approved class is "subscription". */
    async function executing() {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      for (const agent of await db.select({ id: agents.id }).from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${ready.mission.id}`)) {
        await fixtures.makeReady(agent.id);
      }
      await ready.missionsModule.reconcile(ready.mission.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      expect((await ready.missionsModule.get(ready.companyId, ready.mission.id)).phase).toBe("executing");
      const nodes = await db.select({ nodeKey: missionNodes.nodeKey, issueId: missionNodes.issueId }).from(missionNodes).where(eq(missionNodes.missionId, ready.mission.id));
      const [dev] = await db.select({ agentId: missionRoles.agentId }).from(missionRoles).where(and(eq(missionRoles.missionId, ready.mission.id), eq(missionRoles.roleKey, "dev")));
      return { ...ready, devAgentId: dev!.agentId!, nodeIssue: (key: string) => nodes.find((row) => row.nodeKey === key)!.issueId! };
    }

    /** A finished run on a task, and the cost its accounting recorded. */
    async function settledRun(companyId: string, agentId: string, issueId: string, billing: { billingType: string; costStatus: string },
      options: { accounted?: boolean } = {}) {
      const accounted = options.accounted ?? true;
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", status: "succeeded", issueId, contextSnapshot: { issueId },
        finishedAt: new Date(), costAccountingPending: !accounted, costAccountedAt: accounted ? new Date() : null,
      }).returning();
      await db.insert(costEvents).values({
        companyId, agentId, issueId, heartbeatRunId: run!.id, provider: "anthropic", biller: "anthropic", ...billing,
        model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents: 4, occurredAt: new Date(),
      });
      return run!.id;
    }

    it("pauses the mission when a run is billed in a way its approved class did not predict, and logs why", async () => {
      const m = await executing();
      const runId = await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "metered_api", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      const view = await m.missionsModule.get(m.companyId, m.mission.id);
      expect(view).toMatchObject({ phase: "paused", stop: { code: "run_billing_unexpected" } });
      expect(view.billingMismatch).toMatchObject({ runId, agentId: m.devAgentId, roleKey: "dev", expectedClass: "subscription", observed: { pricedMeteredEvents: 1 } });
      const logged = await db.select({ details: activityLog.details }).from(activityLog)
        .where(and(eq(activityLog.entityId, m.mission.id), eq(activityLog.action, "mission.run_billing_unexpected")));
      expect(logged).toEqual([{ details: expect.objectContaining({ runId, agentId: m.devAgentId, expectedClass: "subscription" }) }]);
    });

    it("records each settled run once, and keeps going when the billing matches", async () => {
      const m = await executing();
      const runId = await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "subscription_included", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      await m.missionsModule.reconcile(m.mission.id);
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).phase).toBe("executing");
      expect(await db.select({ runId: missionRunChecks.runId, contradicts: missionRunChecks.contradicts }).from(missionRunChecks)
        .where(eq(missionRunChecks.missionId, m.mission.id))).toEqual([{ runId, contradicts: false }]);
    });

    it("waits for a run's accounting to settle before checking it", async () => {
      const m = await executing();
      await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "metered_api", costStatus: "reported" }, { accounted: false });
      await m.missionsModule.reconcile(m.mission.id);
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).phase).toBe("executing");
      expect(await db.select().from(missionRunChecks).where(eq(missionRunChecks.missionId, m.mission.id))).toEqual([]);
    });

    it("ignores runs on tasks outside the mission", async () => {
      const m = await executing();
      const [other] = await db.execute<{ id: string }>(sql`insert into issues (company_id, title, status) values (${m.companyId}, 'Other work', 'todo') returning id`);
      await settledRun(m.companyId, m.devAgentId, other!.id, { billingType: "metered_api", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).phase).toBe("executing");
    });

    it("accepts the agent's billing when the person resumes, so its later runs do not pause the mission again", async () => {
      const m = await executing();
      await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "metered_api", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      const paused = await m.missionsModule.get(m.companyId, m.mission.id);
      await m.missionsModule.resume({ companyId: m.companyId, missionId: m.mission.id, expectedPhaseVersion: paused.phaseVersion,
        userId: "local-board", canManageBudgets: true } as never);
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).phase).toBe("executing");
      await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "metered_api", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      const view = await m.missionsModule.get(m.companyId, m.mission.id);
      expect(view.phase).toBe("executing");
      expect(view.billingMismatch).toBeNull();
    });
  });

});
