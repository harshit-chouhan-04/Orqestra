import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, authUsers, companies, createDb, creditLedgerEntries } from "@paperclipai/db";
import { creditsToMicro, formatMicroCredits } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { creditRoutes } from "../routes/credits.js";
import { instanceWorkspaceRoutes } from "../routes/instance-workspaces.js";
import { creditBalanceMicro, creditsService, ensureSignupGrant, writeCreditEntry } from "../services/credits.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { personalWorkspaceService } from "../services/personal-workspace.js";

describe("credit amounts", () => {
  it("converts credits to exact micro-credits, rounding a finer remainder away from zero", () => {
    expect(creditsToMicro(100)).toBe(100_000_000n);
    expect(creditsToMicro(0.1)).toBe(100_000n);
    expect(creditsToMicro(-2.5)).toBe(-2_500_000n);
    expect(creditsToMicro(0.0000001)).toBe(1n);
    expect(creditsToMicro(-0.0000001)).toBe(-1n);
  });

  it("formats micro-credits without trailing zeros", () => {
    expect(formatMicroCredits(100_000_000n)).toBe("100");
    expect(formatMicroCredits("12500000")).toBe("12.5");
    expect(formatMicroCredits(-1n)).toBe("-0.000001");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("credits ledger", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-credits-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await instanceSettingsService(db).updateGeneral({ credits: { enabled: true, signupGrantCredits: 100 } });
  });

  async function newCompany() {
    const prefix = `C${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const [row] = await db.insert(companies).values({ name: "Credits test", issuePrefix: prefix }).returning({ id: companies.id });
    return row!.id;
  }

  it("sums the balance and ignores a repeated idempotency key", async () => {
    const companyId = await newCompany();
    const entry = { companyId, kind: "grant" as const, amountMicro: 5_000_000n, idempotencyKey: "test-grant" };
    expect(await writeCreditEntry(db, entry)).toBe(true);
    expect(await writeCreditEntry(db, { ...entry, amountMicro: 9_000_000n })).toBe(false);
    await writeCreditEntry(db, { companyId, kind: "usage", amountMicro: -7_000_000n, idempotencyKey: "test-usage" });

    // The balance may go below zero: admitted work finishes even when it costs more.
    expect(await creditBalanceMicro(db, companyId)).toBe(-2_000_000n);
  });

  it("is append-only, but a deleted company still takes its entries with it", async () => {
    const companyId = await newCompany();
    await writeCreditEntry(db, { companyId, kind: "grant", amountMicro: 1n, idempotencyKey: "k" });

    const failure = (promise: Promise<unknown>) => promise.then(
      () => "succeeded",
      (error: Error & { cause?: Error }) => String(error.cause?.message ?? error.message),
    );
    expect(await failure(db.update(creditLedgerEntries).set({ amountMicro: 2n }).where(eq(creditLedgerEntries.companyId, companyId))))
      .toMatch(/append-only/);
    expect(await failure(db.delete(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId))))
      .toMatch(/append-only/);

    await db.delete(companies).where(eq(companies.id, companyId));
    expect(await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId))).toEqual([]);
  });

  it("grants starting credits once, and not at all when credits are off", async () => {
    const svc = creditsService(db);
    const on = await svc.settings();
    const companyId = await newCompany();
    expect(await ensureSignupGrant(db, companyId, on)).toBe(true);
    expect(await ensureSignupGrant(db, companyId, on)).toBe(false);
    expect(await creditBalanceMicro(db, companyId)).toBe(100_000_000n);

    const other = await newCompany();
    expect(await ensureSignupGrant(db, other, { ...on, enabled: false })).toBe(false);
    expect(await creditBalanceMicro(db, other)).toBe(0n);
  });

  it("gives a personal workspace its starting credits once", async () => {
    const userId = `user-${randomUUID()}`;
    const workspaces = personalWorkspaceService(db);
    const { companyId } = await workspaces.ensure({ userId, userName: "Ada", userEmail: null });
    await workspaces.ensure({ userId, userName: "Ada", userEmail: null });

    const entries = await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId));
    expect(entries).toEqual([expect.objectContaining({ kind: "grant", amountMicro: 100_000_000n, idempotencyKey: "signup-grant" })]);
  });

  it("pages the history newest first without gaps or repeats", async () => {
    const companyId = await newCompany();
    for (let i = 0; i < 5; i += 1) {
      await writeCreditEntry(db, { companyId, kind: "grant", amountMicro: BigInt(i + 1), idempotencyKey: `page-${i}` });
    }
    const svc = creditsService(db);
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page = await svc.ledger(companyId, { cursor, limit: 2 });
      seen.push(...page.entries.map((entry) => entry.amountMicro));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(["5", "4", "3", "2", "1"]);
  });

  describe("routes", () => {
    function appAs(actor: Express.Request["actor"]) {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => {
        req.actor = actor;
        next();
      });
      app.use("/api", creditRoutes(db));
      app.use("/api", instanceWorkspaceRoutes(db));
      app.use(errorHandler);
      return app;
    }

    const member = (companyId: string, isInstanceAdmin = false): Express.Request["actor"] => ({
      type: "board",
      userId: `user-${randomUUID()}`,
      source: "session",
      isInstanceAdmin,
      companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
    });

    it("shows a member the balance and history, and refuses other workspaces", async () => {
      const companyId = await newCompany();
      await writeCreditEntry(db, { companyId, kind: "grant", amountMicro: 3_000_000n, idempotencyKey: "seed", note: "Starting credits" });

      const summary = await request(appAs(member(companyId))).get(`/api/companies/${companyId}/credits`);
      expect(summary.status).toBe(200);
      expect(summary.body).toMatchObject({ enabled: true, balanceMicro: "3000000", creditValueUsdCents: 1 });

      const ledger = await request(appAs(member(companyId))).get(`/api/companies/${companyId}/credits/ledger`);
      expect(ledger.body.entries).toEqual([expect.objectContaining({ kind: "grant", amountMicro: "3000000", note: "Starting credits" })]);

      const outsider = await request(appAs(member(await newCompany()))).get(`/api/companies/${companyId}/credits`);
      expect(outsider.status).toBe(403);

      const badCursor = await request(appAs(member(companyId))).get(`/api/companies/${companyId}/credits/ledger?cursor=nope`);
      expect(badCursor.status).toBe(400);
    });

    it("shows a member the workspace's model key state, and refuses other workspaces", async () => {
      const companyId = await newCompany();
      const key = await request(appAs(member(companyId))).get(`/api/companies/${companyId}/model-key`);
      expect(key.status).toBe(200);
      expect(key.body).toEqual({ key: null, runFeeCredits: 2, creditsEnabled: true });
      const outsider = await request(appAs(member(await newCompany()))).get(`/api/companies/${companyId}/model-key`);
      expect(outsider.status).toBe(403);
    });

    it("lists every workspace with its owner, balance and requests for instance admins only", async () => {
      const ownerId = `user-${randomUUID()}`;
      const email = `${ownerId}@example.com`;
      await db.insert(authUsers).values({ id: ownerId, name: "Ada", email, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
      const personal = await newCompany();
      await db.update(companies).set({ personalOwnerUserId: ownerId }).where(eq(companies.id, personal));
      await writeCreditEntry(db, { companyId: personal, kind: "grant", amountMicro: 7_000_000n, idempotencyKey: "seed" });
      const team = await newCompany();

      const refused = await request(appAs(member(personal))).get("/api/instance/workspaces");
      expect(refused.status).toBe(403);
      const listed = await request(appAs(member(personal, true))).get("/api/instance/workspaces");
      expect(listed.status).toBe(200);
      const rows = listed.body as Array<Record<string, unknown>>;
      expect(rows.find((row) => row.companyId === personal)).toMatchObject({
        kind: "personal", owner: { name: "Ada", email }, balanceMicro: "7000000", requestCount: 0,
      });
      expect(rows.find((row) => row.companyId === team)).toMatchObject({ kind: "company", owner: null, balanceMicro: "0", memberCount: 0 });
      expect(rows.find((row) => row.companyId === personal)).toMatchObject({ memberCount: 0 });
    });

    it("lets only instance admins adjust credits, and logs each adjustment", async () => {
      const companyId = await newCompany();
      const path = `/api/companies/${companyId}/credits/adjustments`;

      const refused = await request(appAs(member(companyId))).post(path).send({ amountCredits: 50, note: "Thanks" });
      expect(refused.status).toBe(403);

      const invalid = await request(appAs(member(companyId, true))).post(path).send({ amountCredits: 0, note: "" });
      expect(invalid.status).toBe(400);

      const added = await request(appAs(member(companyId, true))).post(path).send({ amountCredits: 50, note: "Thanks" });
      expect(added.status).toBe(201);
      const removed = await request(appAs(member(companyId, true))).post(path).send({ amountCredits: -20.5, note: "Correction" });
      expect(removed.body).toEqual({ balanceMicro: "29500000" });

      const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
      expect(activity.filter((row) => row.action === "company.credits.adjusted")).toHaveLength(2);

      const missing = await request(appAs(member(companyId, true))).post(`/api/companies/${randomUUID()}/credits/adjustments`)
        .send({ amountCredits: 1, note: "x" });
      expect(missing.status).toBe(404);
    });
  });
});
