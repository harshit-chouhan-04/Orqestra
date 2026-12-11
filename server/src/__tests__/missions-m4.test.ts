import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, costEvents, createDb, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createMissions } from "../modules/missions/index.js";
import { missionFixtures } from "./helpers/missions-fixtures.js";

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
});
