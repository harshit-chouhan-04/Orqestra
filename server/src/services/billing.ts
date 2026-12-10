import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { authUsers, companies, companyMemberships, paymentEvents, paymentOrders, type Db } from "@paperclipai/db";
import {
  MICRO_PER_CREDIT,
  resolveBillingSettings,
  type BillingCurrency,
  type CreditOrderCheckout,
  type CreditOrderView,
  type CreditPacksResponse,
  type InstanceCreditOrderRow,
  type PaymentOrderStatus,
} from "@paperclipai/shared";
import { badRequest, forbidden, HttpError, notFound } from "../errors.js";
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

export type WebhookOutcome = "credited" | "refunded" | "failed" | "ignored" | "no_order" | "amount_mismatch" | "duplicate";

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

  async function packs(companyId: string, userId: string): Promise<CreditPacksResponse> {
    const { canBuy } = await buyer(companyId, userId);
    const billing = await settings();
    return { available: (await available()) && billing.packs.length > 0, canBuy, currency: billing.currency, packs: billing.packs };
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
      if (error instanceof PaymentProviderError) throw new HttpError(502, error.message, { code: "provider_error" });
      throw error;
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

  async function logSystem(companyId: string, action: string, orderId: string, details: Record<string, unknown>) {
    await logActivity(db, {
      companyId, actorType: "system", actorId: "payments", action, entityType: "payment_order", entityId: orderId, details,
    });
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

      const finish = async (outcome: WebhookOutcome, row: OrderRow | null) => {
        await tx.update(paymentEvents).set({ outcome, companyId: row?.companyId ?? null, orderId: row?.id ?? null })
          .where(eq(paymentEvents.id, stored.id));
        return outcome;
      };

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
          return { outcome: await finish("amount_mismatch", row), log: { row, action: "company.credits.payment_mismatch", details: {
            expectedMinor: row.amountMinor, paidMinor: event.amountMinor, expectedCurrency: row.currency, paidCurrency: event.currency,
          } } };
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
        return { outcome: await finish("credited", row), log: { row, action: "company.credits.purchased", details: {
          credits: row.credits, amountMinor: row.amountMinor, currency: row.currency,
        } } };
      }

      // refund.succeeded
      const [row] = await tx.select().from(paymentOrders)
        .where(and(eq(paymentOrders.provider, provider.name), eq(paymentOrders.providerPaymentId, event.providerPaymentId)))
        .for("update");
      if (!row) return { outcome: await finish("no_order", null), log: null };
      const refundable = row.amountMinor - row.refundedMinor;
      if (row.paidAt === null || event.amountMinor <= 0 || event.amountMinor > refundable) {
        return { outcome: await finish("amount_mismatch", row), log: { row, action: "company.credits.payment_mismatch", details: {
          refundMinor: event.amountMinor, refundableMinor: refundable,
        } } };
      }
      // The refunded share of the order's credits, rounded up so a full refund removes them all.
      const totalMicro = BigInt(row.credits) * MICRO_PER_CREDIT;
      const amount = BigInt(event.amountMinor);
      const orderAmount = BigInt(row.amountMinor);
      const refundMicro = (totalMicro * amount + orderAmount - 1n) / orderAmount;
      const refundedMinor = row.refundedMinor + event.amountMinor;
      await tx.update(paymentOrders).set({
        refundedMinor, status: refundedMinor >= row.amountMinor ? "refunded" : "partly_refunded", updatedAt: new Date(),
      }).where(eq(paymentOrders.id, row.id));
      await writeCreditEntry(tx, {
        companyId: row.companyId, kind: "refund", amountMicro: -refundMicro, idempotencyKey: `refund:${event.providerRefundId}`,
        createdByUserId: null, note: `Refund for ${row.packName}`,
      });
      return { outcome: await finish("refunded", row), log: { row, action: "company.credits.refunded", details: {
        refundMinor: event.amountMinor, creditsMicro: refundMicro.toString(), providerRefundId: event.providerRefundId,
      } } };
    });

    if (result.log) await logSystem(result.log.row.companyId, result.log.action, result.log.row.id, result.log.details);
    return result.outcome;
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

  return { packs, createOrder, order, orders, handleWebhook, instanceOrders, providerName: () => provider?.name ?? null };
}
