import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, createDb, missionRoles, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { MODEL, missionFixtures } from "./helpers/missions-fixtures.js";
import { instanceSettingsService } from "../services/instance-settings.js";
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
});
