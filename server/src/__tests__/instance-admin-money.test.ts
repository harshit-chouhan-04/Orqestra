import { randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  authUsers,
  companies,
  costEvents,
  createDb,
  creditLedgerEntries,
  creditPlanCharges,
  creditSubscriptions,
  instanceAuditEvents,
  instanceUserRoles,
  modelPriceSnapshots,
  paymentEvents,
  paymentOrders,
  projects,
} from "@paperclipai/db";
import type { InstanceAdminRole, ModelPriceListStatus } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { instanceAdminMoneyRoutes } from "../routes/instance-admin-money.js";
import { logActivity } from "../services/activity-log.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const PAYLOAD_SECRET = "PAYLOAD-SECRET-card-4111111111111111";
const PLATFORM_KEY = "sk-or-PLATFORM-KEY-do-not-leak";
const DAY_MS = 86_400_000;

describeEmbeddedPostgres("Admin Console money and models", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-instance-admin-money-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function priceStatus(overrides: Partial<ModelPriceListStatus> = {}): ModelPriceListStatus {
    return {
      source: "openrouter", state: "fresh", settings: { enabled: true } as never, version: "v-1", retrievedAt: new Date().toISOString(),
      modelCount: 2, refreshing: false, lastError: null, lastErrorAt: null, ...overrides,
    };
  }

  /** The price service is a fake: the real one reads OpenRouter over the network. */
  const prices = {
    status: vi.fn(async () => priceStatus()),
    refresh: vi.fn(async () => priceStatus({ version: "v-2", modelCount: 3 })),
  };

  beforeEach(async () => {
    await db.delete(instanceAuditEvents);
    await db.delete(instanceUserRoles);
    prices.status.mockClear();
    prices.refresh.mockClear();
    prices.status.mockImplementation(async () => priceStatus());
    prices.refresh.mockImplementation(async () => priceStatus({ version: "v-2", modelCount: 3 }));
  });

  async function newUser(roles: InstanceAdminRole[] = [], name = "Person") {
    const id = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id, name, email: `${id}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    if (roles.length) await db.insert(instanceUserRoles).values(roles.map((role) => ({ userId: id, role })));
    return id;
  }

  function sessionActor(userId: string, roles: InstanceAdminRole[]): Express.Request["actor"] {
    return {
      type: "board", userId, source: "session", userName: "Admin", userEmail: null,
      isInstanceAdmin: roles.includes("instance_admin"), instanceRoles: [...roles], companyIds: [], memberships: [],
    };
  }

  function appAs(actor: Express.Request["actor"], opts: { env?: Record<string, string | undefined>; paymentProvider?: string | null } = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", instanceAdminMoneyRoutes(db, { prices, env: opts.env ?? {}, paymentProvider: opts.paymentProvider ?? null }));
    app.use(errorHandler);
    return app;
  }

  async function adminApp(role: InstanceAdminRole = "instance_admin", opts: Parameters<typeof appAs>[1] = {}) {
    const userId = await newUser([role]);
    return { userId, app: appAs(sessionActor(userId, [role]), opts) };
  }

  async function auditRows(action: string) {
    return (await db.select().from(instanceAuditEvents)).filter((row) => row.action === action);
  }

  async function newCompany(name = `W ${randomUUID().slice(0, 4)}`) {
    const [company] = await db.insert(companies).values({
      name,
      issuePrefix: `M${randomUUID().slice(0, 6).toUpperCase().replace(/-/g, "X")}`,
    }).returning();
    return company!;
  }

  async function addOrder(companyId: string, buyer: string, values: Partial<typeof paymentOrders.$inferInsert> = {}) {
    const [order] = await db.insert(paymentOrders).values({
      companyId, createdByUserId: buyer, packId: "starter", packName: "Starter pack", credits: 100, amountMinor: 50_000,
      currency: "INR", provider: "razorpay", providerOrderId: `order_${randomUUID()}`, ...values,
    }).returning();
    return order!;
  }

  async function addPlan(companyId: string, buyer: string, values: Partial<typeof creditSubscriptions.$inferInsert> = {}) {
    const [plan] = await db.insert(creditSubscriptions).values({
      companyId, createdByUserId: buyer, planId: "monthly", planName: "Monthly", credits: 500, amountMinor: 2_000, currency: "USD",
      provider: "razorpay", providerPlanId: "plan_x", providerSubscriptionId: `sub_${randomUUID()}`, status: "active", ...values,
    }).returning();
    return plan!;
  }

  async function addCost(companyId: string, values: Partial<typeof costEvents.$inferInsert>) {
    await db.insert(costEvents).values({
      companyId, provider: "openrouter", model: "vendor/model", costCents: 0, occurredAt: new Date(), usageKind: "chat", ...values,
    });
  }

  describe("permissions", () => {
    const reads: Array<[string, string]> = [
      ["orders/summary", "admin.billing.read"],
      ["orders", "admin.billing.read"],
      [`orders/${randomUUID()}`, "admin.billing.read"],
      [`subscriptions/${randomUUID()}`, "admin.billing.read"],
      ["usage", "admin.analytics.read"],
      ["models", "admin.models.manage"],
    ];

    it("refuses a signed-out caller with 401 and a person with no admin role with 403 on every route", async () => {
      const signedOut = appAs({ type: "none", source: "none" } as Express.Request["actor"]);
      const plain = appAs(sessionActor(await newUser(), []));
      for (const [route, permission] of reads) {
        expect((await request(signedOut).get(`/api/instance/admin/${route}`)).status, route).toBe(401);
        const res = await request(plain).get(`/api/instance/admin/${route}`);
        expect(res.status, route).toBe(403);
        expect(res.body).toMatchObject({ details: { code: "instance_permission_required", permission } });
      }
      expect((await request(signedOut).post("/api/instance/admin/models/prices/refresh").send({ reason: "new prices" })).status).toBe(401);
      const refused = await request(plain).post("/api/instance/admin/models/prices/refresh").send({ reason: "new prices" });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ details: { permission: "admin.models.manage" } });
      expect(prices.refresh).not.toHaveBeenCalled();
      expect(await auditRows("admin.model_prices.refresh")).toHaveLength(0);
    });

    it("lets a Finance Admin read orders and usage but not the models page", async () => {
      const { app } = await adminApp("finance_admin");
      for (const route of ["orders/summary", "orders", "usage"]) {
        expect((await request(app).get(`/api/instance/admin/${route}`)).status, route).toBe(200);
      }
      expect((await request(app).get("/api/instance/admin/models")).status).toBe(403);
      expect((await request(app).post("/api/instance/admin/models/prices/refresh").send({ reason: "new prices" })).status).toBe(403);
      expect(prices.refresh).not.toHaveBeenCalled();
    });

    it("lets an Analyst read usage and orders but not models", async () => {
      const { app } = await adminApp("analyst");
      expect((await request(app).get("/api/instance/admin/usage")).status).toBe(200);
      expect((await request(app).get("/api/instance/admin/orders")).status).toBe(200);
      expect((await request(app).get("/api/instance/admin/models")).status).toBe(403);
    });
  });

  describe("orders", () => {
    it("sums paid orders and plan charges per currency, with refunds and the previous period", async () => {
      // A window of its own, far from other tests' rows.
      const from = new Date("2021-03-01T00:00:00.000Z");
      const to = new Date("2021-03-11T00:00:00.000Z");
      const inside = new Date("2021-03-05T00:00:00.000Z");
      const before = new Date("2021-02-25T00:00:00.000Z"); // in the previous 10 days
      const company = await newCompany();
      const buyer = await newUser([], "Buyer");
      await addOrder(company.id, buyer, { status: "paid", amountMinor: 50_000, currency: "INR", paidAt: inside, createdAt: inside });
      await addOrder(company.id, buyer, {
        status: "partly_refunded", amountMinor: 30_000, refundedMinor: 10_000, currency: "INR", paidAt: inside, createdAt: inside,
      });
      await addOrder(company.id, buyer, { status: "paid", amountMinor: 1_500, currency: "USD", paidAt: inside, createdAt: inside });
      await addOrder(company.id, buyer, { status: "created", amountMinor: 99_999, currency: "USD", createdAt: inside });
      await addOrder(company.id, buyer, { status: "failed", amountMinor: 99_999, currency: "USD", createdAt: inside });
      // Paid outside the range: not counted, though created inside.
      await addOrder(company.id, buyer, { status: "paid", amountMinor: 77_777, currency: "USD", paidAt: new Date("2021-03-12T00:00:00Z"), createdAt: inside });
      await addOrder(company.id, buyer, { status: "paid", amountMinor: 4_000, currency: "INR", paidAt: before, createdAt: before });
      const plan = await addPlan(company.id, buyer, { currency: "USD", status: "cancelled" });
      await db.insert(creditPlanCharges).values([
        { companyId: company.id, subscriptionId: plan.id, planName: "Monthly", provider: "razorpay", providerPaymentId: `pay_${randomUUID()}`, amountMinor: 2_000, refundedMinor: 500, credits: 500, chargedAt: inside },
        { companyId: company.id, subscriptionId: plan.id, planName: "Monthly", provider: "razorpay", providerPaymentId: `pay_${randomUUID()}`, amountMinor: 2_000, credits: 500, chargedAt: before },
      ]);
      const { app } = await adminApp("finance_admin");
      const baseline = await request(app).get("/api/instance/admin/orders/summary");
      await db.insert(paymentEvents).values([
        { provider: "razorpay", providerEventId: `evt_${randomUUID()}`, type: "payment.succeeded", outcome: "amount_mismatch", payload: {} },
        { provider: "razorpay", providerEventId: `evt_${randomUUID()}`, type: "refund.succeeded", outcome: "credited", payload: {} },
      ]);
      await addPlan(company.id, buyer, { status: "active" });

      const res = await request(app).get("/api/instance/admin/orders/summary").query({ from: from.toISOString(), to: to.toISOString() });
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.body).toMatchObject({ from: from.toISOString(), to: to.toISOString() });
      expect(res.body.byStatus).toEqual({ created: 1, paid: 3, failed: 1, refund_pending: 0, refunded: 0, partly_refunded: 1 });
      expect(res.body.totals).toEqual([
        { currency: "INR", grossMinor: 80_000, refundedMinor: 10_000, netMinor: 70_000, paidOrders: 2, planCharges: 0 },
        { currency: "USD", grossMinor: 3_500, refundedMinor: 500, netMinor: 3_000, paidOrders: 1, planCharges: 1 },
      ]);
      expect(res.body.previousTotals).toEqual([
        { currency: "INR", grossMinor: 4_000, refundedMinor: 0, netMinor: 4_000, paidOrders: 1, planCharges: 0 },
        { currency: "USD", grossMinor: 2_000, refundedMinor: 0, netMinor: 2_000, paidOrders: 0, planCharges: 1 },
      ]);
      expect(res.body.flaggedEvents).toBe(baseline.body.flaggedEvents + 1);
      expect(res.body.activePlans).toBe(baseline.body.activePlans + 1);

      expect((await request(app).get("/api/instance/admin/orders/summary").query({ from: to.toISOString(), to: from.toISOString() })).status).toBe(400);
      expect((await request(app).get("/api/instance/admin/orders/summary").query({ from: "yesterday" })).status).toBe(400);
    });

    it("pages newest first and filters by search, status, workspace and date", async () => {
      const tag = randomUUID().slice(0, 8);
      const company = await newCompany(`Acme ${tag}`);
      const other = await newCompany(`Other ${tag}`);
      const buyer = await newUser([], "Riya");
      const base = Date.now() - 60_000;
      const a = await addOrder(company.id, buyer, { status: "paid", paidAt: new Date(base + 1), createdAt: new Date(base + 1), packName: `Pro ${tag}` });
      const b = await addOrder(company.id, buyer, { status: "created", createdAt: new Date(base + 2) });
      const c = await addOrder(other.id, buyer, { status: "failed", createdAt: new Date(base + 3) });
      const { app } = await adminApp("analyst");

      const all = await request(app).get("/api/instance/admin/orders").query({ query: tag });
      expect(all.status).toBe(200);
      expect(all.body.items.map((row: { id: string }) => row.id)).toEqual([c.id, b.id, a.id]);
      expect(all.body.items[2]).toEqual({
        id: a.id, companyId: company.id, companyName: `Acme ${tag}`,
        buyer: { userId: buyer, name: "Riya", email: `${buyer}@example.com` },
        packId: "starter", packName: `Pro ${tag}`, credits: 100, amountMinor: 50_000, refundedMinor: 0, currency: "INR",
        status: "paid", provider: "razorpay", createdAt: new Date(base + 1).toISOString(), paidAt: new Date(base + 1).toISOString(),
      });
      expect(JSON.stringify(all.body)).not.toContain("order_");

      const byPack = await request(app).get("/api/instance/admin/orders").query({ query: `Pro ${tag}` });
      expect(byPack.body.items.map((row: { id: string }) => row.id)).toEqual([a.id]);
      const byId = await request(app).get("/api/instance/admin/orders").query({ query: b.id });
      expect(byId.body.items.map((row: { id: string }) => row.id)).toEqual([b.id]);
      const byStatus = await request(app).get("/api/instance/admin/orders").query({ query: tag, status: "failed" });
      expect(byStatus.body.items.map((row: { id: string }) => row.id)).toEqual([c.id]);
      const byCompany = await request(app).get("/api/instance/admin/orders").query({ companyId: company.id });
      expect(byCompany.body.items.map((row: { id: string }) => row.id)).toEqual([b.id, a.id]);
      const byDate = await request(app).get("/api/instance/admin/orders")
        .query({ companyId: company.id, from: new Date(base + 2).toISOString() });
      expect(byDate.body.items.map((row: { id: string }) => row.id)).toEqual([b.id]);

      const page1 = await request(app).get("/api/instance/admin/orders").query({ query: tag, limit: 2 });
      expect(page1.body.items.map((row: { id: string }) => row.id)).toEqual([c.id, b.id]);
      const page2 = await request(app).get("/api/instance/admin/orders").query({ query: tag, limit: 2, cursor: page1.body.nextCursor });
      expect(page2.body.items.map((row: { id: string }) => row.id)).toEqual([a.id]);
      expect(page2.body.nextCursor).toBeNull();

      expect((await request(app).get("/api/instance/admin/orders").query({ cursor: "nope" })).status).toBe(400);
      expect((await request(app).get("/api/instance/admin/orders").query({ status: "bogus" })).status).toBe(400);
      expect((await request(app).get("/api/instance/admin/orders").query({ bogus: "1" })).status).toBe(400);
    });

    it("returns a detail with event metadata, only this order's ledger entries, and canRefund by permission", async () => {
      const company = await newCompany();
      const buyer = await newUser([], "Buyer");
      const order = await addOrder(company.id, buyer, {
        status: "partly_refunded", amountMinor: 50_000, refundedMinor: 10_000, paidAt: new Date(), providerPaymentId: "pay_a",
      });
      const second = await addOrder(company.id, buyer, { status: "paid", paidAt: new Date(), providerPaymentId: "pay_b" });
      await db.insert(paymentEvents).values([
        { provider: "razorpay", providerEventId: `evt_${randomUUID()}`, type: "payment.succeeded", outcome: "credited", companyId: company.id, orderId: order.id, payload: { card: PAYLOAD_SECRET }, receivedAt: new Date(Date.now() - 2000) },
        { provider: "razorpay", providerEventId: `evt_${randomUUID()}`, type: "refund.succeeded", outcome: "refunded", companyId: company.id, orderId: order.id, payload: { card: PAYLOAD_SECRET }, receivedAt: new Date(Date.now() - 1000) },
        { provider: "razorpay", providerEventId: `evt_${randomUUID()}`, type: "payment.succeeded", outcome: "credited", companyId: company.id, orderId: second.id, payload: {} },
      ]);
      // As billingService writes them: purchase:<orderId>, and refund:<refundId> with the refund id on the order's activity.
      await db.insert(creditLedgerEntries).values([
        { companyId: company.id, kind: "purchase", amountMicro: 100_000_000n, idempotencyKey: `purchase:${order.id}`, note: "Bought Starter pack" },
        { companyId: company.id, kind: "refund", amountMicro: -20_000_001n, idempotencyKey: "refund:rfnd_a", note: "Refund for Starter pack" },
        { companyId: company.id, kind: "purchase", amountMicro: 100_000_000n, idempotencyKey: `purchase:${second.id}`, note: "Bought Starter pack" },
        { companyId: company.id, kind: "refund", amountMicro: -5_000_000n, idempotencyKey: "refund:rfnd_b", note: "Refund for Starter pack" },
      ]);
      for (const [orderId, refundId] of [[order.id, "rfnd_a"], [second.id, "rfnd_b"]] as const) {
        await logActivity(db, {
          companyId: company.id, actorType: "system", actorId: "payments", action: "company.credits.refunded",
          entityType: "payment_order", entityId: orderId, details: { refundMinor: 10_000, providerRefundId: refundId },
        });
      }

      const finance = (await adminApp("finance_admin")).app;
      const res = await request(finance).get(`/api/instance/admin/orders/${order.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: order.id, status: "partly_refunded", refundedMinor: 10_000, canRefund: true });
      expect(res.body.events.map((event: { type: string; outcome: string }) => `${event.type}/${event.outcome}`))
        .toEqual(["payment.succeeded/credited", "refund.succeeded/refunded"]);
      expect(Object.keys(res.body.events[0]).sort()).toEqual(["id", "outcome", "provider", "providerEventId", "receivedAt", "type"]);
      expect(res.body.ledger.map((entry: { kind: string; credits: string }) => `${entry.kind}/${entry.credits}`).sort())
        .toEqual(["purchase/100", "refund/-20.000001"]);
      const body = JSON.stringify(res.body);
      expect(body).not.toContain(PAYLOAD_SECRET);
      expect(body).not.toContain("payload");
      expect(body).not.toContain("pay_a");

      for (const role of ["analyst", "support_admin"] as const) {
        const viewer = (await adminApp(role)).app;
        const view = await request(viewer).get(`/api/instance/admin/orders/${order.id}`);
        expect(view.status, role).toBe(200);
        expect(view.body.canRefund, role).toBe(false);
      }

      const unpaid = await addOrder(company.id, buyer, { status: "created" });
      expect((await request(finance).get(`/api/instance/admin/orders/${unpaid.id}`)).body.canRefund).toBe(false);
      const fullyRefunded = await addOrder(company.id, buyer, { status: "partly_refunded", amountMinor: 100, refundedMinor: 100, providerPaymentId: "pay_c", paidAt: new Date() });
      expect((await request(finance).get(`/api/instance/admin/orders/${fullyRefunded.id}`)).body.canRefund).toBe(false);

      expect((await request(finance).get(`/api/instance/admin/orders/${randomUUID()}`)).status).toBe(404);
      expect((await request(finance).get("/api/instance/admin/orders/not-a-uuid")).status).toBe(404);
    });

    it("returns a plan with its charges and event metadata", async () => {
      const company = await newCompany();
      const buyer = await newUser([], "Planner");
      const plan = await addPlan(company.id, buyer);
      const older = new Date(Date.now() - 31 * DAY_MS);
      await db.insert(creditPlanCharges).values([
        { companyId: company.id, subscriptionId: plan.id, planName: "Monthly", provider: "razorpay", providerPaymentId: `pay_${randomUUID()}`, amountMinor: 2_000, credits: 500, chargedAt: older },
        { companyId: company.id, subscriptionId: plan.id, planName: "Monthly", provider: "razorpay", providerPaymentId: `pay_${randomUUID()}`, amountMinor: 2_000, refundedMinor: 1_000, credits: 500 },
      ]);
      await db.insert(paymentEvents).values({
        provider: "razorpay", providerEventId: `evt_${randomUUID()}`, type: "subscription.charged", outcome: "credited",
        companyId: company.id, subscriptionId: plan.id, payload: { card: PAYLOAD_SECRET },
      });
      const { app } = await adminApp("support_admin");
      const res = await request(app).get(`/api/instance/admin/subscriptions/${plan.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: plan.id, companyId: company.id, buyer: { userId: buyer, name: "Planner" }, planName: "Monthly", status: "active",
        amountMinor: 2_000, currency: "USD", cancelAtPeriodEnd: false,
      });
      expect(res.body.charges.map((charge: { refundedMinor: number }) => charge.refundedMinor)).toEqual([1_000, 0]);
      expect(res.body.events).toHaveLength(1);
      expect(JSON.stringify(res.body)).not.toContain(PAYLOAD_SECRET);
      expect(JSON.stringify(res.body)).not.toContain("sub_");
      expect((await request(app).get(`/api/instance/admin/subscriptions/${randomUUID()}`)).status).toBe(404);
      expect((await request(app).get("/api/instance/admin/subscriptions/nope")).status).toBe(404);
    });
  });

  describe("usage", () => {
    it("groups cost by every dimension, keeps no-person rows, and charges credits exactly", async () => {
      const company = await newCompany("Usage Co");
      const person = await newUser([], "Asha");
      const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Writer" }).returning();
      const projectId = randomUUID();
      await db.insert(projects).values({ id: projectId, companyId: company.id, name: "Launch", status: "in_progress" });
      const day1 = new Date("2022-06-01T10:00:00.000Z");
      const day2 = new Date("2022-06-02T23:30:00.000Z");
      await addCost(company.id, {
        agentId: agent!.id, usageKind: "agent", projectId, responsibleUserId: person, model: "openrouter/vendor/a", provider: "openrouter",
        paidBy: "platform", costCents: 100.25, inputTokens: 1000, cachedInputTokens: 10, outputTokens: 200, occurredAt: day1,
      });
      await addCost(company.id, {
        agentId: agent!.id, usageKind: "agent", projectId, responsibleUserId: person, model: "openrouter/vendor/a", provider: "openrouter",
        paidBy: "platform", costCents: 50, inputTokens: 500, outputTokens: 100, occurredAt: day2,
      });
      await addCost(company.id, {
        responsibleUserId: null, model: "claude-x", provider: "anthropic", paidBy: "workspace", costCents: 300, inputTokens: 1,
        outputTokens: 2, occurredAt: day2,
      });
      // Outside the range, and the previous period.
      await addCost(company.id, { model: "claude-x", provider: "anthropic", paidBy: "workspace", costCents: 999, occurredAt: new Date("2022-06-10T00:00:00Z") });
      await addCost(company.id, { model: "claude-x", provider: "anthropic", paidBy: "workspace", costCents: 7, occurredAt: new Date("2022-05-25T00:00:00Z") });
      await db.insert(creditLedgerEntries).values([
        { companyId: company.id, kind: "usage", amountMicro: -1_234_567n, idempotencyKey: `u:${randomUUID()}`, createdAt: day1 },
        { companyId: company.id, kind: "fee", amountMicro: -1n, idempotencyKey: `f:${randomUUID()}`, createdAt: day2 },
        { companyId: company.id, kind: "purchase", amountMicro: 5_000_000n, idempotencyKey: `p:${randomUUID()}`, createdAt: day2 },
        { companyId: company.id, kind: "usage", amountMicro: -9_000_000n, idempotencyKey: `u:${randomUUID()}`, createdAt: new Date("2022-06-10T00:00:00Z") },
        { companyId: company.id, kind: "fee", amountMicro: -2_500_000n, idempotencyKey: `f:${randomUUID()}`, createdAt: new Date("2022-05-25T00:00:00Z") },
      ]);
      const { app } = await adminApp("analyst");
      const range = { from: "2022-05-29T00:00:00.000Z", to: "2022-06-05T00:00:00.000Z", companyId: company.id };
      const get = (groupBy: string, extra: Record<string, string | number> = {}) =>
        request(app).get("/api/instance/admin/usage").query({ ...range, groupBy, ...extra });

      const byDay = await get("day");
      expect(byDay.status).toBe(200);
      expect(byDay.body).toMatchObject({
        from: range.from, to: range.to, groupBy: "day", creditsCharged: "1.234568", previousCreditsCharged: "2.5", truncated: false,
        totals: { costCents: 450.25, inputTokens: 1501, cachedInputTokens: 10, outputTokens: 302, events: 3, runs: 0 },
        previousTotals: { costCents: 7, events: 1 },
        byPaidBy: { platform: 150.25, workspace: 300, subscription: 0, unknown: 0 },
      });
      expect(byDay.body.rows.map((row: { key: string; costCents: number }) => [row.key, row.costCents]))
        .toEqual([["2022-06-01", 100.25], ["2022-06-02", 350]]);

      const byWorkspace = await get("workspace");
      expect(byWorkspace.body.rows).toEqual([expect.objectContaining({
        key: company.id, label: "Usage Co", companyId: company.id, companyName: "Usage Co", costCents: 450.25, events: 3,
      })]);

      const byUser = await get("user");
      expect(byUser.body.rows).toEqual([
        expect.objectContaining({ key: null, label: null, costCents: 300, companyId: company.id, companyName: "Usage Co" }),
        expect.objectContaining({ key: person, label: "Asha", costCents: 150.25, inputTokens: 1500, events: 2 }),
      ]);

      const byProject = await get("project");
      expect(byProject.body.rows.map((row: { key: string | null; label: string | null; costCents: number }) => [row.key, row.label, row.costCents]))
        .toEqual([[null, null, 300], [projectId, "Launch", 150.25]]);

      const byAgent = await get("agent");
      expect(byAgent.body.rows.map((row: { key: string | null; label: string | null }) => [row.key, row.label]))
        .toEqual([[null, null], [agent!.id, "Writer"]]);

      const byModel = await get("model");
      expect(byModel.body.rows.map((row: { key: string; costCents: number }) => [row.key, row.costCents]))
        .toEqual([["claude-x", 300], ["openrouter/vendor/a", 150.25]]);

      const byProvider = await get("provider", { limit: 1 });
      expect(byProvider.body.rows.map((row: { key: string }) => row.key)).toEqual(["anthropic"]);
      expect(byProvider.body.truncated).toBe(true);

      const platformOnly = await get("provider", { paidBy: "platform" });
      expect(platformOnly.body.totals.costCents).toBe(150.25);
      expect(platformOnly.body.rows.map((row: { key: string }) => row.key)).toEqual(["openrouter"]);
    });

    it("refuses an inverted, over-long or malformed range", async () => {
      const { app } = await adminApp("analyst");
      const usage = (query: Record<string, string>) => request(app).get("/api/instance/admin/usage").query(query);
      expect((await usage({ from: "2022-06-05T00:00:00Z", to: "2022-06-01T00:00:00Z" })).status).toBe(400);
      expect((await usage({ from: "2022-06-01T00:00:00Z", to: "2022-06-01T00:00:00Z" })).status).toBe(400);
      expect((await usage({ from: "2021-01-01T00:00:00Z", to: "2022-06-01T00:00:00Z" })).status).toBe(400);
      expect((await usage({ from: "2021-06-01T00:00:00Z", to: "2022-06-01T00:00:00Z" })).status).toBe(200);
      expect((await usage({ groupBy: "planet" })).status).toBe(400);
      expect((await usage({ limit: "500" })).status).toBe(400);
      const res = await usage({});
      expect(res.status).toBe(200);
      expect(Date.parse(res.body.to) - Date.parse(res.body.from)).toBe(30 * DAY_MS);
    });
  });

  describe("models", () => {
    it("shows settings, key presence, prices per million and usage of platform models, never the key", async () => {
      await instanceSettingsService(db).updateGeneral({
        credits: { enabled: true, markup: 1.5, creditValueUsdCents: 2, runCeilingCredits: 40, platformModels: ["openrouter/vendor/priced", "openrouter/vendor/unpriced"] },
      } as never);
      await db.insert(modelPriceSnapshots).values([
        { source: "openrouter", version: "old", retrievedAt: new Date("2020-01-01T00:00:00Z"), modelCount: 1, prices: { "vendor/priced": ["1", "1", "1", "1"] } },
        { source: "openrouter", version: "new", retrievedAt: new Date(), modelCount: 2, prices: {
          "vendor/priced": ["0.000003", "0.000015", "0.0000003", "0.00000375"],
          "vendor/other": ["0.1", "0.2", "0.1", "0.1"],
        } },
      ]);
      const company = await newCompany();
      const now = Date.now();
      // The platform proxy records OpenRouter's bare id; OpenCode receipts record `openrouter/<id>`. Both count.
      await addCost(company.id, { model: "vendor/priced", provider: "openrouter", paidBy: "platform", costCents: 10, inputTokens: 100, occurredAt: new Date(now - 1000) });
      await addCost(company.id, { model: "openrouter/vendor/priced", provider: "openrouter", paidBy: "workspace", costCents: 5, inputTokens: 50, occurredAt: new Date(now - 2000) });
      await addCost(company.id, { model: "vendor/priced-v2", provider: "openrouter", costCents: 1000, occurredAt: new Date(now - 3000) });
      await addCost(company.id, { model: "claude-x", provider: "anthropic", costCents: 2000, occurredAt: new Date(now - 4000) });

      const keyDir = mkdtempSync(path.join(tmpdir(), "money-key-"));
      const keyFile = path.join(keyDir, "key");
      writeFileSync(keyFile, PLATFORM_KEY);
      const cases: Array<[Record<string, string>, boolean]> = [
        [{ PAPERCLIP_PLATFORM_OPENROUTER_API_KEY: PLATFORM_KEY }, true],
        [{ PAPERCLIP_PLATFORM_OPENROUTER_API_KEY_FILE: keyFile }, true],
        [{ PAPERCLIP_PLATFORM_OPENROUTER_API_KEY_FILE: path.join(keyDir, "missing") }, false],
        [{ PAPERCLIP_PLATFORM_OPENROUTER_API_KEY: "  " }, false],
        [{}, false],
      ];
      for (const [env, configured] of cases) {
        const { app } = await adminApp("platform_admin", { env, paymentProvider: "razorpay" });
        const res = await request(app).get("/api/instance/admin/models");
        expect(res.status).toBe(200);
        expect(res.body.platformKeyConfigured, JSON.stringify(env)).toBe(configured);
        expect(JSON.stringify(res.body)).not.toContain(PLATFORM_KEY);
        expect(JSON.stringify(res.body)).not.toContain(keyFile);
      }

      const { app } = await adminApp("instance_admin", { env: {}, paymentProvider: "razorpay" });
      const res = await request(app).get("/api/instance/admin/models");
      expect(res.body).toMatchObject({
        credits: { enabled: true, markup: 1.5, creditValueUsdCents: 2, runCeilingCredits: 40 },
        paymentProvider: "razorpay",
        priceList: { state: "fresh", version: "v-1", modelCount: 2, lastError: null },
      });
      expect(res.body.platformModels).toEqual([
        {
          model: "openrouter/vendor/priced",
          price: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
          usage: { costCents: 15, inputTokens: 150, cachedInputTokens: 0, outputTokens: 0, events: 2, runs: 0 },
        },
        {
          model: "openrouter/vendor/unpriced",
          price: null,
          usage: { costCents: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, events: 0, runs: 0 },
        },
      ]);
      const top = res.body.topModels.map((row: { model: string; provider: string; onPlatformList: boolean }) => [row.model, row.provider, row.onPlatformList]);
      expect(top.slice(0, 2)).toEqual([["claude-x", "anthropic", false], ["vendor/priced-v2", "openrouter", false]]);
      expect(top).toEqual(expect.arrayContaining([["vendor/priced", "openrouter", true], ["openrouter/vendor/priced", "openrouter", true]]));
      const openrouter = res.body.providers.find((row: { provider: string }) => row.provider === "openrouter");
      expect(openrouter).toMatchObject({ models: 3, usage: { costCents: 1015, events: 3 } });
      expect(Date.parse(openrouter.lastUsedAt)).toBe(new Date(now - 1000).getTime());
      expect(res.body.providers[0].provider).toBe("anthropic");
    });

    it("redacts and cuts the price list error", async () => {
      prices.status.mockImplementation(async () => priceStatus({ state: "stale", lastError: `Bearer ${PLATFORM_KEY} ${"x".repeat(1000)}` }));
      const { app } = await adminApp();
      const res = await request(app).get("/api/instance/admin/models");
      expect(res.status).toBe(200);
      expect(res.body.priceList.state).toBe("stale");
      expect(res.body.priceList.lastError.length).toBeLessThanOrEqual(300);
      expect(res.body.priceList.lastError).not.toContain(PLATFORM_KEY);
    });

    it("refreshes the price list and writes exactly one audit row with the outcome", async () => {
      const { app, userId } = await adminApp("platform_admin");
      const ok = await request(app).post("/api/instance/admin/models/prices/refresh").send({ reason: "prices changed" });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ state: "fresh", version: "v-2", modelCount: 3, retrievedAt: expect.any(String), lastError: null });
      expect(prices.refresh).toHaveBeenCalledTimes(1);
      let rows = await auditRows("admin.model_prices.refresh");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorId: userId, targetType: "model_price_list", targetId: "openrouter", outcome: "succeeded",
        metadata: { reason: "prices changed", state: "fresh", version: "v-2", modelCount: 3 },
      });

      await db.delete(instanceAuditEvents);
      prices.refresh.mockImplementation(async () => priceStatus({ state: "stale", version: "v-1", lastError: "The price list answered with status 503" }));
      const failed = await request(app).post("/api/instance/admin/models/prices/refresh").send({ reason: "try again" });
      expect(failed.status).toBe(200);
      expect(failed.body).toMatchObject({ state: "stale", lastError: "The price list answered with status 503" });
      rows = await auditRows("admin.model_prices.refresh");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ outcome: "failed", metadata: { reason: "try again", state: "stale", version: "v-1" } });

      await db.delete(instanceAuditEvents);
      expect((await request(app).post("/api/instance/admin/models/prices/refresh").send({})).status).toBe(400);
      expect((await request(app).post("/api/instance/admin/models/prices/refresh").send({ reason: "x" })).status).toBe(400);
      expect(await auditRows("admin.model_prices.refresh")).toHaveLength(0);
    });
  });
});
