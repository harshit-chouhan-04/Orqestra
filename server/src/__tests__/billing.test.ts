import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, createDb, creditLedgerEntries, creditPlanCharges, paymentEvents, paymentOrders } from "@paperclipai/db";
import { billingSettingsOverrideSchema, resolveBillingSettings } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { billingRoutes } from "../routes/billing.js";
import { meWorkspaceRoutes } from "../routes/me-workspace.js";
import { accessService } from "../services/access.js";
import { creditsService } from "../services/credits.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { paymentProviderFromEnv } from "../services/payments/index.js";
import { razorpayProvider, razorpaySignature } from "../services/payments/razorpay.js";
import { personalWorkspaceService } from "../services/personal-workspace.js";

const WEBHOOK_SECRET = "test-webhook-secret";
const PACKS = [
  { id: "starter", name: "Starter", priceMinor: 49_900, credits: 500 },
  { id: "big", name: "Big", priceMinor: 199_900, credits: 2_500 },
];
const PLANS = [{ id: "monthly", name: "Monthly", priceMinor: 99_900, credits: 1_200, providerPlanId: "plan_monthly" }];

describe("billing settings", () => {
  it("default to INR with no packs, and refuse two packs with one id", () => {
    expect(resolveBillingSettings(undefined)).toEqual({ currency: "INR", packs: [], plans: [] });
    expect(billingSettingsOverrideSchema.safeParse({ plans: PLANS }).success).toBe(true);
    expect(billingSettingsOverrideSchema.safeParse({ plans: [{ ...PLANS[0], providerPlanId: "plan monthly" }] }).success).toBe(false);
    expect(billingSettingsOverrideSchema.safeParse({ packs: [PACKS[0], PACKS[0]] }).success).toBe(false);
    expect(billingSettingsOverrideSchema.safeParse({ currency: "USD" }).success).toBe(false);
  });

  it("pick a provider only when the deployment names one and gives all its keys", () => {
    expect(paymentProviderFromEnv({})).toBeNull();
    expect(paymentProviderFromEnv({ PAPERCLIP_PAYMENTS_PROVIDER: "razorpay", PAPERCLIP_RAZORPAY_KEY_ID: "rzp_test_x" })).toBeNull();
    expect(paymentProviderFromEnv({
      PAPERCLIP_PAYMENTS_PROVIDER: "razorpay", PAPERCLIP_RAZORPAY_KEY_ID: "rzp_test_x",
      PAPERCLIP_RAZORPAY_KEY_SECRET: "s", PAPERCLIP_RAZORPAY_WEBHOOK_SECRET: "w",
    })?.name).toBe("razorpay");
  });
});

describe("the Razorpay adapter", () => {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: "order_123" }), { status: 200 }));
  const provider = razorpayProvider({ keyId: "rzp_test_x", keySecret: "secret", webhookSecret: WEBHOOK_SECRET, baseUrl: "https://stub.test/v1", fetchImpl });

  it("creates an order with basic auth and the amount in paise", async () => {
    await expect(provider.createOrder({ amountMinor: 49_900, currency: "INR", receipt: "o1", notes: {} })).resolves.toEqual({ providerOrderId: "order_123" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://stub.test/v1/orders");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Basic ${Buffer.from("rzp_test_x:secret").toString("base64")}`);
    expect(JSON.parse(init.body as string)).toMatchObject({ amount: 49_900, currency: "INR", receipt: "o1" });
  });

  it("starts a monthly subscription and reads its charge and state events", async () => {
    fetchImpl.mockImplementationOnce(async () => new Response(JSON.stringify({ id: "sub_123" }), { status: 200 }));
    await expect(provider.createSubscription({ providerPlanId: "plan_monthly", notes: { subscriptionId: "s1" } }))
      .resolves.toEqual({ providerSubscriptionId: "sub_123" });
    const [url, init] = fetchImpl.mock.calls.at(-1) as unknown as [string, RequestInit];
    expect(url).toBe("https://stub.test/v1/subscriptions");
    expect(JSON.parse(init.body as string)).toMatchObject({ plan_id: "plan_monthly", total_count: 120 });

    const charged = Buffer.from(JSON.stringify({
      event: "subscription.charged",
      payload: {
        subscription: { entity: { id: "sub_123", status: "active", current_end: 1_800_000_000 } },
        payment: { entity: { id: "pay_9", order_id: "order_9", amount: 99_900, currency: "INR" } },
      },
    }));
    expect(provider.parseWebhook(charged, { "x-razorpay-event-id": "e1" })).toEqual({
      kind: "subscription.charged", eventId: "e1", providerSubscriptionId: "sub_123", providerPaymentId: "pay_9",
      amountMinor: 99_900, currency: "INR", currentPeriodEnd: new Date(1_800_000_000_000),
    });
    const failed = Buffer.from(JSON.stringify({ event: "refund.failed", payload: { refund: { entity: { id: "rfnd_1", payment_id: "pay_9" } } } }));
    expect(provider.parseWebhook(failed, { "x-razorpay-event-id": "e3" }))
      .toEqual({ kind: "refund.failed", eventId: "e3", providerPaymentId: "pay_9", providerRefundId: "rfnd_1" });
    const halted = Buffer.from(JSON.stringify({ event: "subscription.halted", payload: { subscription: { entity: { id: "sub_123" } } } }));
    expect(provider.parseWebhook(halted, { "x-razorpay-event-id": "e2" }))
      .toEqual({ kind: "subscription.updated", eventId: "e2", providerSubscriptionId: "sub_123", status: "halted", currentPeriodEnd: null });
  });

  it("accepts only a body signed with the webhook secret", () => {
    const body = Buffer.from(JSON.stringify({ event: "payment.captured" }));
    expect(provider.verifyWebhook(body, { "x-razorpay-signature": razorpaySignature(body, WEBHOOK_SECRET) })).toBe(true);
    expect(provider.verifyWebhook(body, { "x-razorpay-signature": razorpaySignature(body, "other") })).toBe(false);
    expect(provider.verifyWebhook(Buffer.from(`${body} `), { "x-razorpay-signature": razorpaySignature(body, WEBHOOK_SECRET) })).toBe(false);
    expect(provider.verifyWebhook(body, {})).toBe(false);
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("buying credits", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let orderCounter = 0;
  const refunds: Array<{ providerPaymentId: string; amountMinor: number }> = [];
  let subscriptionCounter = 0;
  const cancelled: string[] = [];
  const provider = razorpayProvider({
    keyId: "rzp_test_x", keySecret: "secret", webhookSecret: WEBHOOK_SECRET, baseUrl: "https://stub.test/v1",
    fetchImpl: (async (url: string, init: RequestInit) => {
      if (url.endsWith("/orders")) return new Response(JSON.stringify({ id: `order_${++orderCounter}` }), { status: 200 });
      if (url.endsWith("/subscriptions")) return new Response(JSON.stringify({ id: `sub_${++subscriptionCounter}` }), { status: 200 });
      const cancel = /\/subscriptions\/([^/]+)\/cancel$/.exec(url);
      if (cancel) {
        cancelled.push(cancel[1]!);
        return new Response(JSON.stringify({ id: cancel[1], status: "active" }), { status: 200 });
      }
      const match = /\/payments\/([^/]+)\/refund$/.exec(url);
      if (match) {
        refunds.push({ providerPaymentId: match[1]!, amountMinor: JSON.parse(init.body as string).amount });
        return new Response(JSON.stringify({ id: `rfnd_${refunds.length}` }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch,
  });

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-billing-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await instanceSettingsService(db).updateGeneral({
      signup: { workspace: "personal", teams: true, maxTeamsPerUser: 5 },
      credits: { enabled: true, signupGrantCredits: 0 },
      billing: { packs: PACKS, plans: PLANS },
    });
  });

  function appAs(actor: Express.Request["actor"], withProvider = true) {
    const app = express();
    app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", meWorkspaceRoutes(db));
    app.use("/api", billingRoutes(db, { provider: withProvider ? provider : null }));
    app.use(errorHandler);
    return app;
  }

  const signedIn = (userId: string, companyIds: string[] = []): Express.Request["actor"] => ({
    type: "board", userId, userName: "Ada", userEmail: "ada@example.com", source: "session", isInstanceAdmin: false,
    companyIds, memberships: companyIds.map((companyId) => ({ companyId, membershipRole: "owner", status: "active" })),
  });
  const nobody: Express.Request["actor"] = { type: "none", source: "none" } as Express.Request["actor"];

  function webhook(event: Record<string, unknown>, eventId = `evt_${randomUUID()}`, secret = WEBHOOK_SECRET) {
    const body = JSON.stringify(event);
    return request(appAs(nobody)).post("/api/payments/webhooks/razorpay")
      .set("Content-Type", "application/json")
      .set("X-Razorpay-Signature", razorpaySignature(body, secret))
      .set("X-Razorpay-Event-Id", eventId)
      .send(body);
  }
  const captured = (orderId: string, amount: number, paymentId = `pay_${randomUUID()}`) => ({
    event: "payment.captured",
    payload: { payment: { entity: { id: paymentId, order_id: orderId, amount, currency: "INR", status: "captured" } } },
  });

  async function personalOf(userId: string) {
    const workspace = await personalWorkspaceService(db).ensure({ userId });
    return { companyId: workspace.companyId, app: appAs(signedIn(userId, [workspace.companyId])) };
  }

  it("credits a paid order once, however often the webhook arrives", async () => {
    const userId = `user-${randomUUID()}`;
    const { companyId, app } = await personalOf(userId);

    const packs = await request(app).get(`/api/companies/${companyId}/credits/packs`);
    expect(packs.body).toMatchObject({ available: true, canBuy: true, currency: "INR", packs: PACKS });

    const checkout = await request(app).post(`/api/companies/${companyId}/credits/orders`).send({ packId: "starter" });
    expect(checkout.status).toBe(201);
    expect(checkout.body).toMatchObject({ provider: "razorpay", publicKey: "rzp_test_x", amountMinor: 49_900, currency: "INR", credits: 500 });
    expect(JSON.stringify(checkout.body)).not.toContain("secret");
    const { orderId, providerOrderId } = checkout.body as { orderId: string; providerOrderId: string };

    // Starting checkout adds nothing.
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("0");
    expect((await request(app).get(`/api/companies/${companyId}/credits/orders/${orderId}`)).body.status).toBe("created");

    const event = captured(providerOrderId, 49_900);
    const first = await webhook(event, "evt_paid_1");
    expect(first.body).toEqual({ received: true, outcome: "credited" });
    expect((await webhook(event, "evt_paid_1")).body.outcome).toBe("duplicate");
    // order.paid for the same payment under another event id adds nothing more.
    expect((await webhook({ ...event, event: "order.paid" }, "evt_paid_2")).body.outcome).toBe("ignored");

    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("500000000");
    const entries = await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId));
    expect(entries.map((entry) => [entry.kind, entry.idempotencyKey])).toEqual([["purchase", `purchase:${orderId}`]]);
    expect((await request(app).get(`/api/companies/${companyId}/credits/orders/${orderId}`)).body).toMatchObject({ status: "paid" });
    const logged = await db.select({ action: activityLog.action }).from(activityLog).where(eq(activityLog.companyId, companyId));
    expect(logged.map((row) => row.action)).toEqual(expect.arrayContaining(["company.credits.order_created", "company.credits.purchased"]));
  });

  it("refuses a bad signature, a wrong amount and an unknown order, and adds nothing", async () => {
    const { companyId, app } = await personalOf(`user-${randomUUID()}`);
    const checkout = await request(app).post(`/api/companies/${companyId}/credits/orders`).send({ packId: "starter" });
    const { providerOrderId } = checkout.body as { providerOrderId: string };

    const forged = await webhook(captured(providerOrderId, 49_900), `evt_${randomUUID()}`, "not-the-secret");
    expect(forged.status).toBe(401);
    expect((await webhook(captured(providerOrderId, 100))).body.outcome).toBe("amount_mismatch");
    expect((await webhook(captured("order_unknown", 49_900))).body.outcome).toBe("no_order");
    expect((await webhook({ event: "subscription.charged", payload: {} })).body.outcome).toBe("ignored");
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("0");

    const stored = await db.select({ outcome: paymentEvents.outcome, companyId: paymentEvents.companyId }).from(paymentEvents);
    expect(stored.filter((row) => row.companyId === companyId).map((row) => row.outcome)).toEqual(["amount_mismatch"]);
  });

  it("lets a team's owners and admins buy, not its members, and no one buy for another workspace", async () => {
    const ownerId = `user-${randomUUID()}`;
    await personalWorkspaceService(db).ensure({ userId: ownerId });
    const team = await request(appAs(signedIn(ownerId))).post("/api/me/workspaces/teams").send({ name: "Bakery team" });
    const teamId = team.body.companyId as string;
    const adminId = `user-${randomUUID()}`;
    const memberId = `user-${randomUUID()}`;
    await accessService(db).ensureMembership(teamId, "user", adminId, "admin", "active");
    await accessService(db).ensureMembership(teamId, "user", memberId, "operator", "active");

    expect((await request(appAs(signedIn(adminId, [teamId]))).post(`/api/companies/${teamId}/credits/orders`).send({ packId: "big" })).status).toBe(201);
    const member = appAs(signedIn(memberId, [teamId]));
    expect((await request(member).get(`/api/companies/${teamId}/credits/packs`)).body).toMatchObject({ canBuy: false });
    const refused = await request(member).post(`/api/companies/${teamId}/credits/orders`).send({ packId: "big" });
    expect(refused.status).toBe(403);
    expect(refused.body).toMatchObject({ details: { code: "team_role_required" } });

    // Someone with access to a company but no membership in it learns nothing.
    const stranger = appAs(signedIn(`user-${randomUUID()}`, [teamId]));
    expect((await request(stranger).get(`/api/companies/${teamId}/credits/packs`)).status).toBe(404);
  });

  it("says buying is unavailable without a provider or with credits off, and refuses unknown packs", async () => {
    const userId = `user-${randomUUID()}`;
    const { companyId } = await personalOf(userId);
    const without = appAs(signedIn(userId, [companyId]), false);
    expect((await request(without).get(`/api/companies/${companyId}/credits/packs`)).body.available).toBe(false);
    expect((await request(without).post(`/api/companies/${companyId}/credits/orders`).send({ packId: "starter" })).status).toBe(503);

    const app = appAs(signedIn(userId, [companyId]));
    expect((await request(app).post(`/api/companies/${companyId}/credits/orders`).send({ packId: "nope" })).status).toBe(400);
    await instanceSettingsService(db).updateGeneral({ credits: { enabled: false } });
    expect((await request(app).get(`/api/companies/${companyId}/credits/packs`)).body.available).toBe(false);
  });

  it("removes the refunded share of credits when the refund webhook arrives", async () => {
    const { companyId, app } = await personalOf(`user-${randomUUID()}`);
    const checkout = await request(app).post(`/api/companies/${companyId}/credits/orders`).send({ packId: "starter" });
    const { orderId, providerOrderId } = checkout.body as { orderId: string; providerOrderId: string };
    await webhook(captured(providerOrderId, 49_900, "pay_refund_me"));

    const refund = (id: string, amount: number) => ({
      event: "refund.processed", payload: { refund: { entity: { id, payment_id: "pay_refund_me", amount } } },
    });
    expect((await webhook(refund("rfnd_a", 9_980))).body.outcome).toBe("refunded");
    // The same refund under another event id changes neither the credits nor the refunded total.
    expect((await webhook(refund("rfnd_a", 9_980))).body.outcome).toBe("ignored");
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("400000000");
    const [partly] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, orderId));
    expect(partly).toMatchObject({ status: "partly_refunded", refundedMinor: 9_980 });

    // More than what is left to refund changes nothing.
    expect((await webhook(refund("rfnd_b", 49_900))).body.outcome).toBe("amount_mismatch");
    expect((await webhook(refund("rfnd_c", 39_920))).body.outcome).toBe("refunded");
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("0");
    const [done] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, orderId));
    expect(done!.status).toBe("refunded");
  });

  it("shows instance admins the provider and every workspace's orders, and no one else", async () => {
    const { companyId, app } = await personalOf(`user-${randomUUID()}`);
    await request(app).post(`/api/companies/${companyId}/credits/orders`).send({ packId: "big" });
    const admin = appAs({ ...signedIn(`user-${randomUUID()}`), isInstanceAdmin: true } as Express.Request["actor"]);
    expect((await request(admin).get("/api/instance/billing")).body).toEqual({ provider: "razorpay" });
    const orders = await request(admin).get("/api/instance/credit-orders");
    expect(orders.body.orders.find((row: { companyId: string }) => row.companyId === companyId))
      .toMatchObject({ packName: "Big", amountMinor: 199_900, status: "created", refundedMinor: 0 });
    expect((await request(app).get("/api/instance/billing")).status).toBe(403);
    expect((await request(app).get("/api/instance/credit-orders")).status).toBe(403);
    expect((await request(appAs(signedIn("admin"), false)).get("/api/instance/billing")).status).toBe(403);
  });

  const subscriptionEvent = (event: string, providerSubscriptionId: string, payment?: { id: string; amount: number }) => ({
    event,
    payload: {
      subscription: { entity: { id: providerSubscriptionId, current_end: 1_800_000_000 } },
      ...(payment ? { payment: { entity: { ...payment, currency: "INR" } } } : {}),
    },
  });

  it("adds a plan's credits once per monthly charge, and stops at the end of the month after a cancel", async () => {
    const { companyId, app } = await personalOf(`user-${randomUUID()}`);
    const started = await request(app).post(`/api/companies/${companyId}/credits/subscriptions`).send({ planId: "monthly" });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ provider: "razorpay", publicKey: "rzp_test_x", amountMinor: 99_900, credits: 1_200, planName: "Monthly" });
    const { subscriptionId, providerSubscriptionId } = started.body as { subscriptionId: string; providerSubscriptionId: string };
    // Starting adds nothing, and an unpaid plan doesn't count as running.
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("0");
    expect((await request(app).get(`/api/companies/${companyId}/credits/packs`)).body).toMatchObject({ plans: PLANS, subscription: null });

    expect((await webhook(subscriptionEvent("subscription.activated", providerSubscriptionId))).body.outcome).toBe("updated");
    const month1 = subscriptionEvent("subscription.charged", providerSubscriptionId, { id: "pay_m1", amount: 99_900 });
    expect((await webhook(month1)).body.outcome).toBe("credited");
    // The same charge under another event id adds nothing more.
    expect((await webhook(month1)).body.outcome).toBe("ignored");
    expect((await webhook(subscriptionEvent("subscription.charged", providerSubscriptionId, { id: "pay_m2", amount: 99_900 }))).body.outcome)
      .toBe("credited");
    expect((await webhook(subscriptionEvent("subscription.charged", providerSubscriptionId, { id: "pay_m3", amount: 100 }))).body.outcome)
      .toBe("amount_mismatch");
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("2400000000");
    const entries = await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId));
    expect(entries.map((entry) => [entry.kind, entry.idempotencyKey]).sort())
      .toEqual([["plan_refill", "plan_refill:pay_m1"], ["plan_refill", "plan_refill:pay_m2"]]);

    const packs = await request(app).get(`/api/companies/${companyId}/credits/packs`);
    expect(packs.body.subscription).toMatchObject({ subscriptionId, status: "active", cancelAtPeriodEnd: false, currentPeriodEnd: new Date(1_800_000_000_000).toISOString() });
    const second = await request(app).post(`/api/companies/${companyId}/credits/subscriptions`).send({ planId: "monthly" });
    expect([second.status, second.body.details?.code]).toEqual([409, "plan_active"]);

    const cancel = await request(app).post(`/api/companies/${companyId}/credits/subscriptions/${subscriptionId}/cancel`);
    expect(cancel.body).toMatchObject({ status: "active", cancelAtPeriodEnd: true });
    expect(cancelled).toContain(providerSubscriptionId);
    expect((await webhook(subscriptionEvent("subscription.cancelled", providerSubscriptionId))).body.outcome).toBe("updated");
    // A late activation must not revive an ended plan.
    expect((await webhook(subscriptionEvent("subscription.activated", providerSubscriptionId))).body.outcome).toBe("ignored");
    expect((await request(app).get(`/api/companies/${companyId}/credits/subscriptions/${subscriptionId}`)).body.status).toBe("cancelled");
    expect((await request(app).get(`/api/companies/${companyId}/credits/packs`)).body.subscription).toBeNull();
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("2400000000");

    const logged = await db.select({ action: activityLog.action }).from(activityLog).where(eq(activityLog.companyId, companyId));
    expect(logged.map((row) => row.action)).toEqual(expect.arrayContaining([
      "company.credits.plan_started", "company.credits.plan_refilled", "company.credits.plan_cancelled", "company.credits.plan_cancelled",
    ]));
    const events = await db.select({ subscriptionId: paymentEvents.subscriptionId }).from(paymentEvents)
      .where(eq(paymentEvents.companyId, companyId));
    expect(events.every((row) => row.subscriptionId === subscriptionId)).toBe(true);

    const admin = appAs({ ...signedIn(`user-${randomUUID()}`), isInstanceAdmin: true } as Express.Request["actor"]);
    const listed = await request(admin).get("/api/instance/credit-subscriptions");
    expect(listed.body.subscriptions.find((row: { companyId: string }) => row.companyId === companyId)).toMatchObject({ status: "cancelled", planName: "Monthly" });
    expect((await request(app).get("/api/instance/credit-subscriptions")).status).toBe(403);
  });

  it("lets only a team's owners and admins start or cancel its plan, and ignores charges for unknown plans", async () => {
    const owner = `user-${randomUUID()}`;
    await personalWorkspaceService(db).ensure({ userId: owner });
    const team = await request(appAs(signedIn(owner))).post("/api/me/workspaces/teams").send({ name: "Plan team" });
    const teamId = team.body.companyId as string;
    const memberId = `user-${randomUUID()}`;
    await accessService(db).ensureMembership(teamId, "user", memberId, "operator", "active");
    const member = appAs(signedIn(memberId, [teamId]));
    const refused = await request(member).post(`/api/companies/${teamId}/credits/subscriptions`).send({ planId: "monthly" });
    expect([refused.status, refused.body.details?.code]).toEqual([403, "team_role_required"]);

    const ownerOfTeam = appAs(signedIn(owner, [teamId]));
    const started = await request(ownerOfTeam).post(`/api/companies/${teamId}/credits/subscriptions`).send({ planId: "monthly" });
    expect(started.status).toBe(201);
    expect((await request(ownerOfTeam).post(`/api/companies/${teamId}/credits/subscriptions`).send({ planId: "nope" })).body.details?.code)
      .toBe("unknown_plan");
    // An unpaid plan can't be cancelled; a member can't cancel either way.
    const notRunning = await request(ownerOfTeam).post(`/api/companies/${teamId}/credits/subscriptions/${started.body.subscriptionId}/cancel`);
    expect([notRunning.status, notRunning.body.details?.code]).toEqual([409, "plan_not_active"]);
    expect((await request(member).post(`/api/companies/${teamId}/credits/subscriptions/${started.body.subscriptionId}/cancel`)).status).toBe(403);

    expect((await webhook(subscriptionEvent("subscription.charged", "sub_unknown", { id: "pay_x", amount: 99_900 }))).body.outcome)
      .toBe("no_subscription");
  });

  const refundEvent = (event: "refund.processed" | "refund.failed", id: string, paymentId: string, amount: number) => ({
    event, payload: { refund: { entity: { id, payment_id: paymentId, amount } } },
  });
  const adminApp = () => appAs({ ...signedIn(`user-${randomUUID()}`), isInstanceAdmin: true } as Express.Request["actor"]);

  it("lets an instance admin refund a paid order; credits change only when the refund lands", async () => {
    const { companyId, app } = await personalOf(`user-${randomUUID()}`);
    const checkout = await request(app).post(`/api/companies/${companyId}/credits/orders`).send({ packId: "starter" });
    const { orderId, providerOrderId } = checkout.body as { orderId: string; providerOrderId: string };
    const admin = adminApp();

    const unpaid = await request(admin).post(`/api/instance/credit-orders/${orderId}/refund`).send({ note: "Too early" });
    expect([unpaid.status, unpaid.body.details?.code]).toEqual([409, "not_paid"]);
    await webhook(captured(providerOrderId, 49_900, "pay_admin_refund"));

    expect((await request(app).post(`/api/instance/credit-orders/${orderId}/refund`).send({ note: "Me" })).status).toBe(403);
    const tooMuch = await request(admin).post(`/api/instance/credit-orders/${orderId}/refund`).send({ amountMinor: 50_000, note: "x" });
    expect([tooMuch.status, tooMuch.body.details?.code]).toEqual([400, "refund_too_large"]);
    expect((await request(admin).post(`/api/instance/credit-orders/${orderId}/refund`).send({ amountMinor: 100 })).status).toBe(400);

    const asked = await request(admin).post(`/api/instance/credit-orders/${orderId}/refund`).send({ amountMinor: 9_980, note: "Didn't need them" });
    expect(asked.status).toBe(200);
    expect(asked.body).toMatchObject({ orderId, status: "refund_pending" });
    expect(refunds.at(-1)).toEqual({ providerPaymentId: "pay_admin_refund", amountMinor: 9_980 });
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("500000000");
    const again = await request(admin).post(`/api/instance/credit-orders/${orderId}/refund`).send({ note: "Twice" });
    expect([again.status, again.body.details?.code]).toEqual([409, "refund_pending"]);

    expect((await webhook(refundEvent("refund.processed", "rfnd_admin_1", "pay_admin_refund", 9_980))).body.outcome).toBe("refunded");
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("400000000");
    const [partly] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, orderId));
    expect(partly).toMatchObject({ status: "partly_refunded", refundedMinor: 9_980 });

    // A refund the provider couldn't make puts the order back and is flagged for an admin.
    await request(admin).post(`/api/instance/credit-orders/${orderId}/refund`).send({ note: "The rest" });
    expect(refunds.at(-1)).toEqual({ providerPaymentId: "pay_admin_refund", amountMinor: 39_920 });
    expect((await webhook(refundEvent("refund.failed", "rfnd_admin_2", "pay_admin_refund", 39_920))).body.outcome).toBe("refund_failed");
    const [back] = await db.select().from(paymentOrders).where(eq(paymentOrders.id, orderId));
    expect(back).toMatchObject({ status: "partly_refunded", refundedMinor: 9_980 });
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("400000000");

    const flagged = await request(admin).get("/api/instance/payment-events/flagged");
    expect(flagged.body.events.find((row: { orderId: string | null }) => row.orderId === orderId))
      .toMatchObject({ outcome: "refund_failed", companyId, type: "refund.failed" });
    expect((await request(app).get("/api/instance/payment-events/flagged")).status).toBe(403);
    const logged = await db.select({ action: activityLog.action, details: activityLog.details }).from(activityLog)
      .where(eq(activityLog.companyId, companyId));
    expect(logged.find((row) => row.action === "company.credits.refund_requested")?.details).toMatchObject({ amountMinor: 9_980, note: "Didn't need them" });
    expect(logged.map((row) => row.action)).toContain("company.credits.refund_failed");
  });

  it("records refunds of a plan's monthly payment, and flags a refund it can't match", async () => {
    const { companyId, app } = await personalOf(`user-${randomUUID()}`);
    const started = await request(app).post(`/api/companies/${companyId}/credits/subscriptions`).send({ planId: "monthly" });
    const { providerSubscriptionId, subscriptionId } = started.body as { providerSubscriptionId: string; subscriptionId: string };
    await webhook(subscriptionEvent("subscription.charged", providerSubscriptionId, { id: "pay_plan_r1", amount: 99_900 }));
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("1200000000");
    const [charge] = await db.select().from(creditPlanCharges).where(eq(creditPlanCharges.providerPaymentId, "pay_plan_r1"));
    expect(charge).toMatchObject({ companyId, subscriptionId, amountMinor: 99_900, credits: 1_200, refundedMinor: 0 });

    expect((await webhook(refundEvent("refund.processed", "rfnd_plan_1", "pay_plan_r1", 49_950))).body.outcome).toBe("refunded");
    expect((await creditsService(db).summary(companyId)).balanceMicro).toBe("600000000");
    expect((await webhook(refundEvent("refund.processed", "rfnd_plan_2", "pay_plan_r1", 60_000))).body.outcome).toBe("amount_mismatch");
    const [after] = await db.select().from(creditPlanCharges).where(eq(creditPlanCharges.id, charge!.id));
    expect(after!.refundedMinor).toBe(49_950);
    const entries = await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId));
    expect(entries.find((entry) => entry.kind === "refund")).toMatchObject({ idempotencyKey: "refund:rfnd_plan_1", note: "Refund for Monthly plan" });

    expect((await webhook(refundEvent("refund.processed", "rfnd_lost", "pay_nobody", 100))).body.outcome).toBe("unmatched_refund");
    const flagged = await request(adminApp()).get("/api/instance/payment-events/flagged");
    const outcomes = (flagged.body.events as Array<{ outcome: string; subscriptionId: string | null }>);
    expect(outcomes.some((row) => row.outcome === "unmatched_refund")).toBe(true);
    expect(outcomes.some((row) => row.outcome === "amount_mismatch" && row.subscriptionId === subscriptionId)).toBe(true);
  });
});
