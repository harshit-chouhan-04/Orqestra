import { recordInstanceAuditEvent, type InstanceAuditContext } from "./instance-audit.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  authUsers, companies, companyMemberships, creditPlanCharges, creditSubscriptions, paymentEvents, paymentOrders, type Db,
} from "@paperclipai/db";
import {
  FLAGGED_PAYMENT_OUTCOMES,
  MICRO_PER_CREDIT,
  resolveBillingSettings,
  type BillingCurrency,
  type CreditOrderCheckout,
  type CreditOrderView,
  type CreditPacksResponse,
  type CreditRefundRequest,
  type FlaggedPaymentOutcome,
  type InstancePaymentEventRow,
  type CreditSubscriptionCheckout,
  type CreditSubscriptionStatus,
  type CreditSubscriptionView,
  type InstanceCreditSubscriptionRow,
  type InstanceCreditOrderRow,
  type PaymentOrderStatus,
} from "@paperclipai/shared";
import { badRequest, conflict, forbidden, HttpError, notFound } from "../errors.js";
import { logActivity } from "./activity-log.js";
import { writeCreditEntry, loadCreditsSettings } from "./credits.js";
import { instanceSettingsService } from "./instance-settings.js";
import { PaymentProviderError, type PaymentEvent, type PaymentProvider } from "./payments/index.js";

/**
 * Buying credits (doc/plans/2026-12-10-orqestra-saas-step4-payments.md).
 * Starting checkout only creates an order. Credits change only when the
 * provider's signed webhook arrives: `purchase` for a payment, `refund` for a
 * refund, each written once.
 */

type OrderRow = typeof paymentOrders.$inferSelect;
type SubscriptionRow = typeof creditSubscriptions.$inferSelect;

/** A plan in these states still renews or is retrying a charge, so a second one can't start. */
const LIVE_PLAN_STATUSES = ["active", "halted"] as const;

function subscriptionView(row: SubscriptionRow): CreditSubscriptionView {
  return {
    subscriptionId: row.id,
    status: row.status as CreditSubscriptionStatus,
    planId: row.planId,
    planName: row.planName,
    credits: row.credits,
    amountMinor: row.amountMinor,
    currency: row.currency as BillingCurrency,
    currentPeriodEnd: row.currentPeriodEnd?.toISOString() ?? null,
    cancelAtPeriodEnd: row.cancelAtPeriodEnd,
    createdAt: row.createdAt.toISOString(),
  };
}

function view(row: OrderRow): CreditOrderView {
  return {
    orderId: row.id,
    status: row.status as PaymentOrderStatus,
    packId: row.packId,
    packName: row.packName,
    credits: row.credits,
    amountMinor: row.amountMinor,
    currency: row.currency as BillingCurrency,
    createdAt: row.createdAt.toISOString(),
    paidAt: row.paidAt?.toISOString() ?? null,
  };
}

function providerUnavailable(): HttpError {
  return new HttpError(503, "Buying credits isn't available right now.", { code: "payments_unavailable" });
}

export type WebhookOutcome =
  | "credited" | "refunded" | "failed" | "ignored" | "no_order" | "no_subscription" | "updated" | "amount_mismatch" | "duplicate"
  | "unmatched_refund" | "refund_failed";

export function billingService(db: Db, provider: PaymentProvider | null) {
  async function settings() {
    const general = await instanceSettingsService(db).getGeneral();
    return resolveBillingSettings(general.billing);
  }

  /**
   * Who may buy for a workspace: the owner of a personal workspace, or an
   * owner or admin of a team. Any other company, or someone not in it, gets 404.
   */
  async function buyer(companyId: string, userId: string): Promise<{ canBuy: boolean }> {
    const [row] = await db
      .select({
        personalOwner: companies.personalOwnerUserId, teamCreator: companies.teamCreatorUserId,
        status: companies.status, role: companyMemberships.membershipRole,
      })
      .from(companies)
      .innerJoin(companyMemberships, and(
        eq(companyMemberships.companyId, companies.id), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId), eq(companyMemberships.status, "active")))
      .where(eq(companies.id, companyId));
    if (!row || row.status === "archived" || (!row.personalOwner && !row.teamCreator)) throw notFound("Workspace not found");
    if (row.personalOwner) return { canBuy: row.personalOwner === userId };
    return { canBuy: row.role === "owner" || row.role === "admin" };
  }

  async function available(): Promise<boolean> {
    return Boolean(provider) && (await loadCreditsSettings(db)).enabled;
  }

  async function livePlan(companyId: string): Promise<SubscriptionRow | null> {
    const [row] = await db.select().from(creditSubscriptions)
      .where(and(eq(creditSubscriptions.companyId, companyId), inArray(creditSubscriptions.status, [...LIVE_PLAN_STATUSES])))
      .orderBy(desc(creditSubscriptions.createdAt)).limit(1);
    return row ?? null;
  }

  async function packs(companyId: string, userId: string): Promise<CreditPacksResponse> {
    const { canBuy } = await buyer(companyId, userId);
    const billing = await settings();
    const live = await livePlan(companyId);
    return {
      available: (await available()) && (billing.packs.length > 0 || billing.plans.length > 0),
      canBuy, currency: billing.currency, packs: billing.packs, plans: billing.plans,
      subscription: live ? subscriptionView(live) : null,
    };
  }

  function providerFailure(error: unknown): never {
    if (error instanceof PaymentProviderError) throw new HttpError(502, error.message, { code: "provider_error" });
    throw error;
  }

  /** Start a monthly plan. Like an order, this adds nothing until the provider's charge webhook. */
  async function createSubscription(companyId: string, userId: string, planId: string): Promise<CreditSubscriptionCheckout> {
    const { canBuy } = await buyer(companyId, userId);
    if (!canBuy) throw forbidden("Only a team owner or admin can start a plan for the team", { code: "team_role_required" });
    if (!provider || !(await available())) throw providerUnavailable();
    const billing = await settings();
    const plan = billing.plans.find((item) => item.id === planId);
    if (!plan) throw badRequest("That plan isn't offered", { code: "unknown_plan" });
    if (await livePlan(companyId)) throw conflict("This workspace already has a monthly plan", { code: "plan_active" });
    const subscriptionId = randomUUID();
    let providerSubscriptionId: string;
    try {
      ({ providerSubscriptionId } = await provider.createSubscription({
        providerPlanId: plan.providerPlanId, notes: { subscriptionId, companyId, planId: plan.id },
      }));
    } catch (error) {
      providerFailure(error);
    }
    await db.insert(creditSubscriptions).values({
      id: subscriptionId, companyId, createdByUserId: userId, planId: plan.id, planName: plan.name, credits: plan.credits,
      amountMinor: plan.priceMinor, currency: billing.currency, provider: provider.name, providerPlanId: plan.providerPlanId,
      providerSubscriptionId,
    });
    await logActivity(db, {
      companyId, actorType: "user", actorId: userId, action: "company.credits.plan_started", entityType: "credit_subscription",
      entityId: subscriptionId, details: { planId: plan.id, credits: plan.credits, amountMinor: plan.priceMinor, currency: billing.currency },
    });
    return {
      subscriptionId, provider: provider.name, providerSubscriptionId, publicKey: provider.publicKey,
      amountMinor: plan.priceMinor, currency: billing.currency, credits: plan.credits, planName: plan.name,
    };
  }

  async function subscriptionRow(companyId: string, subscriptionId: string): Promise<SubscriptionRow> {
    const [row] = await db.select().from(creditSubscriptions)
      .where(and(eq(creditSubscriptions.id, subscriptionId), eq(creditSubscriptions.companyId, companyId)));
    if (!row) throw notFound("Plan not found");
    return row;
  }

  /** One plan, for the page waiting on its first charge. Anyone in the workspace may read it. */
  async function subscription(companyId: string, userId: string, subscriptionId: string): Promise<CreditSubscriptionView> {
    await buyer(companyId, userId);
    return subscriptionView(await subscriptionRow(companyId, subscriptionId));
  }

  /** Stop renewing at the end of the current month. Credits already added stay. */
  async function cancelSubscription(companyId: string, userId: string, subscriptionId: string): Promise<CreditSubscriptionView> {
    const { canBuy } = await buyer(companyId, userId);
    if (!canBuy) throw forbidden("Only a team owner or admin can cancel the team's plan", { code: "team_role_required" });
    if (!provider) throw providerUnavailable();
    const row = await subscriptionRow(companyId, subscriptionId);
    if (!(LIVE_PLAN_STATUSES as readonly string[]).includes(row.status)) {
      throw conflict("This plan isn't running", { code: "plan_not_active" });
    }
    if (row.cancelAtPeriodEnd) return subscriptionView(row);
    try {
      await provider.cancelSubscription(row.providerSubscriptionId);
    } catch (error) {
      providerFailure(error);
    }
    const [updated] = await db.update(creditSubscriptions).set({ cancelAtPeriodEnd: true, updatedAt: new Date() })
      .where(eq(creditSubscriptions.id, row.id)).returning();
    await logActivity(db, {
      companyId, actorType: "user", actorId: userId, action: "company.credits.plan_cancelled", entityType: "credit_subscription",
      entityId: row.id, details: { planId: row.planId, endsAt: row.currentPeriodEnd?.toISOString() ?? null },
    });
    return subscriptionView(updated!);
  }

  async function createOrder(companyId: string, userId: string, packId: string): Promise<CreditOrderCheckout> {
    const { canBuy } = await buyer(companyId, userId);
    if (!canBuy) throw forbidden("Only a team owner or admin can buy credits for the team", { code: "team_role_required" });
    if (!provider || !(await available())) throw providerUnavailable();
    const billing = await settings();
    const pack = billing.packs.find((item) => item.id === packId);
    if (!pack) throw badRequest("That credit pack isn't offered", { code: "unknown_pack" });
    const orderId = randomUUID();
    let providerOrderId: string;
    try {
      ({ providerOrderId } = await provider.createOrder({
        amountMinor: pack.priceMinor, currency: billing.currency, receipt: orderId,
        notes: { orderId, companyId, packId: pack.id },
      }));
    } catch (error) {
      providerFailure(error);
    }
    await db.insert(paymentOrders).values({
      id: orderId, companyId, createdByUserId: userId, packId: pack.id, packName: pack.name, credits: pack.credits,
      amountMinor: pack.priceMinor, currency: billing.currency, provider: provider.name, providerOrderId,
    });
    await logActivity(db, {
      companyId, actorType: "user", actorId: userId, action: "company.credits.order_created", entityType: "payment_order", entityId: orderId,
      details: { packId: pack.id, credits: pack.credits, amountMinor: pack.priceMinor, currency: billing.currency },
    });
    return {
      orderId, provider: provider.name, providerOrderId, publicKey: provider.publicKey,
      amountMinor: pack.priceMinor, currency: billing.currency, credits: pack.credits, packName: pack.name,
    };
  }

  /** One order, for the page waiting on its webhook. Anyone in the workspace may read it. */
  async function order(companyId: string, userId: string, orderId: string): Promise<CreditOrderView> {
    await buyer(companyId, userId);
    const [row] = await db.select().from(paymentOrders).where(and(eq(paymentOrders.id, orderId), eq(paymentOrders.companyId, companyId)));
    if (!row) throw notFound("Order not found");
    return view(row);
  }

  async function orders(companyId: string, userId: string): Promise<CreditOrderView[]> {
    await buyer(companyId, userId);
    const rows = await db.select().from(paymentOrders).where(eq(paymentOrders.companyId, companyId))
      .orderBy(desc(paymentOrders.createdAt)).limit(50);
    return rows.map(view);
  }

  interface SystemLog {
    companyId: string;
    action: string;
    entityType: "payment_order" | "credit_subscription";
    entityId: string;
    details: Record<string, unknown>;
  }

  async function logSystem(log: SystemLog) {
    await logActivity(db, { ...log, actorType: "system", actorId: "payments" });
  }

  /**
   * A provider webhook. Answers 401 for a bad signature. A verified event is
   * stored once by its id; a replay is a no-op. Each event that changes credits
   * does so in the same transaction that records it.
   */
  async function handleWebhook(providerName: string, rawBody: Buffer | undefined, headers: Record<string, string | string[] | undefined>): Promise<WebhookOutcome> {
    if (!provider || provider.name !== providerName) throw notFound("Unknown payment provider");
    if (!rawBody || !provider.verifyWebhook(rawBody, headers)) {
      throw new HttpError(401, "Invalid webhook signature", { code: "invalid_signature" });
    }
    let event: PaymentEvent;
    try {
      event = provider.parseWebhook(rawBody, headers);
    } catch {
      throw badRequest("Unreadable webhook body");
    }
    const payload = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;

    const result = await db.transaction(async (tx) => {
      const [stored] = await tx.insert(paymentEvents).values({
        provider: provider.name, providerEventId: event.eventId,
        type: event.kind === "ignored" ? event.type : event.kind, outcome: "ignored", payload,
      }).onConflictDoNothing({ target: [paymentEvents.provider, paymentEvents.providerEventId] }).returning({ id: paymentEvents.id });
      if (!stored) return { outcome: "duplicate" as const, log: null };

      const finish = async (outcome: WebhookOutcome, row: OrderRow | null, plan: SubscriptionRow | null = null) => {
        await tx.update(paymentEvents).set({
          outcome, companyId: row?.companyId ?? plan?.companyId ?? null, orderId: row?.id ?? null, subscriptionId: plan?.id ?? null,
        }).where(eq(paymentEvents.id, stored.id));
        return outcome;
      };
      const orderLog = (row: OrderRow, action: string, details: Record<string, unknown>): SystemLog =>
        ({ companyId: row.companyId, action, entityType: "payment_order", entityId: row.id, details });
      const planLog = (row: SubscriptionRow, action: string, details: Record<string, unknown>): SystemLog =>
        ({ companyId: row.companyId, action, entityType: "credit_subscription", entityId: row.id, details });

      if (event.kind === "subscription.charged" || event.kind === "subscription.updated") {
        const [plan] = await tx.select().from(creditSubscriptions)
          .where(and(eq(creditSubscriptions.provider, provider.name), eq(creditSubscriptions.providerSubscriptionId, event.providerSubscriptionId)))
          .for("update");
        if (!plan) return { outcome: await finish("no_subscription", null), log: null };
        const ended = plan.status === "cancelled" || plan.status === "completed";

        if (event.kind === "subscription.updated") {
          // An ended plan stays ended; a late "activated" must not revive it.
          if (ended || plan.status === event.status) {
            if (event.currentPeriodEnd && !ended) {
              await tx.update(creditSubscriptions).set({ currentPeriodEnd: event.currentPeriodEnd, updatedAt: new Date() })
                .where(eq(creditSubscriptions.id, plan.id));
            }
            return { outcome: await finish("ignored", null, plan), log: null };
          }
          await tx.update(creditSubscriptions).set({
            status: event.status, currentPeriodEnd: event.currentPeriodEnd ?? plan.currentPeriodEnd, updatedAt: new Date(),
          }).where(eq(creditSubscriptions.id, plan.id));
          return { outcome: await finish("updated", null, plan), log: event.status === "active" ? null
            : planLog(plan, `company.credits.plan_${event.status}`, { planId: plan.planId }) };
        }

        if (event.amountMinor !== plan.amountMinor || event.currency !== plan.currency) {
          return { outcome: await finish("amount_mismatch", null, plan), log: planLog(plan, "company.credits.payment_mismatch", {
            expectedMinor: plan.amountMinor, paidMinor: event.amountMinor, expectedCurrency: plan.currency, paidCurrency: event.currency,
          }) };
        }
        const added = await writeCreditEntry(tx, {
          companyId: plan.companyId, kind: "plan_refill", amountMicro: BigInt(plan.credits) * MICRO_PER_CREDIT,
          idempotencyKey: `plan_refill:${event.providerPaymentId}`, createdByUserId: plan.createdByUserId,
          note: `Monthly ${plan.planName} plan`,
        });
        if (added) {
          await tx.insert(creditPlanCharges).values({
            companyId: plan.companyId, subscriptionId: plan.id, planName: plan.planName, provider: provider.name,
            providerPaymentId: event.providerPaymentId, amountMinor: event.amountMinor, credits: plan.credits,
          }).onConflictDoNothing();
        }
        if (!ended) {
          await tx.update(creditSubscriptions).set({
            status: "active", currentPeriodEnd: event.currentPeriodEnd ?? plan.currentPeriodEnd, updatedAt: new Date(),
          }).where(eq(creditSubscriptions.id, plan.id));
        }
        if (!added) return { outcome: await finish("ignored", null, plan), log: null };
        return { outcome: await finish("credited", null, plan), log: planLog(plan, "company.credits.plan_refilled", {
          credits: plan.credits, amountMinor: plan.amountMinor, currency: plan.currency, providerPaymentId: event.providerPaymentId,
        }) };
      }

      if (event.kind === "ignored") return { outcome: await finish("ignored", null), log: null };

      if (event.kind === "payment.succeeded" || event.kind === "payment.failed") {
        const [row] = await tx.select().from(paymentOrders)
          .where(and(eq(paymentOrders.provider, provider.name), eq(paymentOrders.providerOrderId, event.providerOrderId)))
          .for("update");
        if (!row) return { outcome: await finish("no_order", null), log: null };
        if (event.kind === "payment.failed") {
          if (row.status !== "created") return { outcome: await finish("ignored", row), log: null };
          await tx.update(paymentOrders).set({ status: "failed", providerPaymentId: event.providerPaymentId, updatedAt: new Date() })
            .where(eq(paymentOrders.id, row.id));
          return { outcome: await finish("failed", row), log: null };
        }
        if (event.amountMinor !== row.amountMinor || event.currency !== row.currency) {
          return { outcome: await finish("amount_mismatch", row), log: orderLog(row, "company.credits.payment_mismatch", {
            expectedMinor: row.amountMinor, paidMinor: event.amountMinor, expectedCurrency: row.currency, paidCurrency: event.currency,
          }) };
        }
        // A failed attempt may be followed by a successful retry of the same order.
        if (row.status !== "created" && row.status !== "failed") return { outcome: await finish("ignored", row), log: null };
        await tx.update(paymentOrders).set({
          status: "paid", providerPaymentId: event.providerPaymentId, paidAt: new Date(), updatedAt: new Date(),
        }).where(eq(paymentOrders.id, row.id));
        await writeCreditEntry(tx, {
          companyId: row.companyId, kind: "purchase", amountMicro: BigInt(row.credits) * MICRO_PER_CREDIT,
          idempotencyKey: `purchase:${row.id}`, createdByUserId: row.createdByUserId, note: `Bought ${row.packName}`,
        });
        return { outcome: await finish("credited", row), log: orderLog(row, "company.credits.purchased", {
          credits: row.credits, amountMinor: row.amountMinor, currency: row.currency,
        }) };
      }

      if (event.kind === "refund.failed") {
        const [row] = await tx.select().from(paymentOrders)
          .where(and(eq(paymentOrders.provider, provider.name), eq(paymentOrders.providerPaymentId, event.providerPaymentId)))
          .for("update");
        if (row?.status === "refund_pending") {
          await tx.update(paymentOrders).set({ status: row.refundedMinor > 0 ? "partly_refunded" : "paid", updatedAt: new Date() })
            .where(eq(paymentOrders.id, row.id));
        }
        return { outcome: await finish("refund_failed", row ?? null), log: row
          ? orderLog(row, "company.credits.refund_failed", { providerRefundId: event.providerRefundId })
          : null };
      }

      // refund.succeeded: of a one-off order, or of one monthly payment of a plan.
      const [row] = await tx.select().from(paymentOrders)
        .where(and(eq(paymentOrders.provider, provider.name), eq(paymentOrders.providerPaymentId, event.providerPaymentId)))
        .for("update");
      const [charge] = row ? [] : await tx.select().from(creditPlanCharges)
        .where(and(eq(creditPlanCharges.provider, provider.name), eq(creditPlanCharges.providerPaymentId, event.providerPaymentId)))
        .for("update");
      if (!row && !charge) return { outcome: await finish("unmatched_refund", null), log: null };
      const [plan] = charge ? await tx.select().from(creditSubscriptions).where(eq(creditSubscriptions.id, charge.subscriptionId)) : [];
      const paid = row
        ? { amountMinor: row.amountMinor, refundedMinor: row.refundedMinor, credits: row.credits, settled: row.paidAt !== null, label: row.packName }
        : { amountMinor: charge!.amountMinor, refundedMinor: charge!.refundedMinor, credits: charge!.credits, settled: true, label: `${charge!.planName} plan` };
      const logFor = (action: string, details: Record<string, unknown>) => (row ? orderLog(row, action, details) : planLog(plan!, action, details));
      const refundable = paid.amountMinor - paid.refundedMinor;
      if (!paid.settled || event.amountMinor <= 0 || event.amountMinor > refundable) {
        return { outcome: await finish("amount_mismatch", row ?? null, plan ?? null), log: logFor("company.credits.payment_mismatch", {
          refundMinor: event.amountMinor, refundableMinor: refundable,
        }) };
      }
      // The refunded share of the payment's credits, rounded up so a full refund removes them all.
      const totalMicro = BigInt(paid.credits) * MICRO_PER_CREDIT;
      const refundMicro = (totalMicro * BigInt(event.amountMinor) + BigInt(paid.amountMinor) - 1n) / BigInt(paid.amountMinor);
      // The ledger key is the refund id, so the same refund under another event id changes nothing, totals included.
      const added = await writeCreditEntry(tx, {
        companyId: row?.companyId ?? charge!.companyId, kind: "refund", amountMicro: -refundMicro,
        idempotencyKey: `refund:${event.providerRefundId}`, createdByUserId: null, note: `Refund for ${paid.label}`,
      });
      if (!added) return { outcome: await finish("ignored", row ?? null, plan ?? null), log: null };
      const refundedMinor = paid.refundedMinor + event.amountMinor;
      if (row) {
        await tx.update(paymentOrders).set({
          refundedMinor, status: refundedMinor >= row.amountMinor ? "refunded" : "partly_refunded", updatedAt: new Date(),
        }).where(eq(paymentOrders.id, row.id));
      } else {
        await tx.update(creditPlanCharges).set({ refundedMinor }).where(eq(creditPlanCharges.id, charge!.id));
      }
      return { outcome: await finish("refunded", row ?? null, plan ?? null), log: logFor("company.credits.refunded", {
        refundMinor: event.amountMinor, creditsMicro: refundMicro.toString(), providerRefundId: event.providerRefundId,
        ...(charge ? { providerPaymentId: charge.providerPaymentId } : {}),
      }) };
    });

    if (result.log) await logSystem(result.log);
    return result.outcome;
  }

  /**
   * Instance admins: ask the provider to refund all or part of a paid order.
   * This alone changes no credits; the order waits as `refund_pending` until the
   * refund webhook. The row stays locked during the provider call, so a webhook
   * that arrives at once waits and then sees the pending order.
   */
  async function requestRefund(
    orderId: string,
    actor: Pick<Parameters<typeof logActivity>[1], "actorType" | "actorId" | "agentId" | "runId">,
    input: CreditRefundRequest,
    auditContext?: InstanceAuditContext,
  ): Promise<CreditOrderView> {
    if (!provider) throw providerUnavailable();
    const { row, amountMinor } = await db.transaction(async (tx) => {
      const [row] = await tx.select().from(paymentOrders).where(eq(paymentOrders.id, orderId)).for("update");
      if (!row) throw notFound("Order not found");
      if (row.status === "refund_pending") throw conflict("A refund for this order is already on its way", { code: "refund_pending" });
      if ((row.status !== "paid" && row.status !== "partly_refunded") || !row.providerPaymentId) {
        throw conflict("Only a paid order can be refunded", { code: "not_paid" });
      }
      const left = row.amountMinor - row.refundedMinor;
      const amountMinor = input.amountMinor ?? left;
      if (amountMinor > left) throw badRequest("That's more than is left to refund on this order", { code: "refund_too_large" });
      if (row.provider !== provider.name) throw providerUnavailable();
      try {
        await provider.refund({ providerPaymentId: row.providerPaymentId, amountMinor, notes: { orderId: row.id } });
      } catch (error) {
        providerFailure(error);
      }
      await tx.update(paymentOrders).set({ status: "refund_pending", updatedAt: new Date() }).where(eq(paymentOrders.id, row.id));
      return { row: { ...row, status: "refund_pending" }, amountMinor };
    });
    await logActivity(db, {
      ...actor, companyId: row.companyId, action: "company.credits.refund_requested",
      entityType: "payment_order", entityId: row.id, details: { amountMinor, currency: row.currency, note: input.note },
    });
    if (auditContext) {
      await recordInstanceAuditEvent(db, {
        ...auditContext, action: "billing.order.refund_requested", targetType: "payment_order", targetId: row.id,
        companyId: row.companyId, metadata: { amountMinor, currency: row.currency, note: input.note },
      });
    }
    return view(row);
  }

  /** Instance admins: provider events whose money and credits may not agree, newest first. */
  async function flaggedEvents(limit = 100): Promise<InstancePaymentEventRow[]> {
    const rows = await db
      .select({ event: paymentEvents, companyName: companies.name })
      .from(paymentEvents)
      .leftJoin(companies, eq(companies.id, paymentEvents.companyId))
      .where(inArray(paymentEvents.outcome, [...FLAGGED_PAYMENT_OUTCOMES]))
      .orderBy(desc(paymentEvents.receivedAt))
      .limit(limit);
    return rows.map(({ event, companyName }) => ({
      id: event.id, provider: event.provider, providerEventId: event.providerEventId, type: event.type,
      outcome: event.outcome as FlaggedPaymentOutcome, companyId: event.companyId, companyName: companyName ?? null,
      orderId: event.orderId, subscriptionId: event.subscriptionId, receivedAt: event.receivedAt.toISOString(),
    }));
  }

  /** Instance admins: the newest orders across every workspace. */
  async function instanceOrders(limit = 200): Promise<InstanceCreditOrderRow[]> {
    const rows = await db
      .select({ order: paymentOrders, companyName: companies.name, buyerEmail: authUsers.email })
      .from(paymentOrders)
      .innerJoin(companies, eq(companies.id, paymentOrders.companyId))
      .leftJoin(authUsers, eq(authUsers.id, paymentOrders.createdByUserId))
      .orderBy(desc(paymentOrders.createdAt))
      .limit(limit);
    return rows.map((row) => ({
      ...view(row.order), companyId: row.order.companyId, companyName: row.companyName,
      buyerEmail: row.buyerEmail ?? null, refundedMinor: row.order.refundedMinor,
    }));
  }

  /** Instance admins: the newest monthly plans across every workspace. */
  async function instanceSubscriptions(limit = 200): Promise<InstanceCreditSubscriptionRow[]> {
    const rows = await db
      .select({ plan: creditSubscriptions, companyName: companies.name, buyerEmail: authUsers.email })
      .from(creditSubscriptions)
      .innerJoin(companies, eq(companies.id, creditSubscriptions.companyId))
      .leftJoin(authUsers, eq(authUsers.id, creditSubscriptions.createdByUserId))
      .orderBy(desc(creditSubscriptions.createdAt))
      .limit(limit);
    return rows.map((row) => ({
      ...subscriptionView(row.plan), companyId: row.plan.companyId, companyName: row.companyName, buyerEmail: row.buyerEmail ?? null,
    }));
  }

  return {
    packs, createOrder, order, orders, createSubscription, subscription, cancelSubscription, handleWebhook,
    instanceOrders, instanceSubscriptions, requestRefund, flaggedEvents, providerName: () => provider?.name ?? null,
  };
}
