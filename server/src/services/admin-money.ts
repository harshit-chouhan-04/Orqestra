import { statSync } from "node:fs";
import { and, asc, desc, eq, gte, inArray, lt, lte, or, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  costEvents,
  creditLedgerEntries,
  creditPlanCharges,
  creditSubscriptions,
  modelPriceSnapshots,
  paymentEvents,
  paymentOrders,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  ADMIN_ORDER_STATUSES,
  ADMIN_USAGE_PAID_BY,
  FLAGGED_PAYMENT_OUTCOMES,
  formatMicroCredits,
  type AdminLedgerEntryRow,
  type AdminModelPrice,
  type AdminModelsOverview,
  type AdminMoneyTotals,
  type AdminOrderDetail,
  type AdminOrderListQuery,
  type AdminOrderPage,
  type AdminOrderRow,
  type AdminOrderStatus,
  type AdminOrderSummary,
  type AdminPaymentEventRow,
  type AdminSubscriptionDetail,
  type AdminUsageFigures,
  type AdminUsageGroup,
  type AdminUsagePaidBy,
  type AdminUsageQuery,
  type AdminUsageReport,
  type AdminUsageRow,
  type ModelPriceListStatus,
} from "@paperclipai/shared";
import { redactSensitiveText } from "../redaction.js";
import { escapeLikePattern } from "./admin-people.js";
import { decodeWorkCursor, InvalidWorkCursorError, isUuid } from "./admin-work.js";
import { loadCreditsSettings } from "./credits.js";
import { openRouterModelId } from "./openrouter-pricing.js";

/**
 * Read models for the Admin Console's money and models pages
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5 phase 4, §6). Every
 * figure is a SQL aggregate of recorded rows: orders, plan charges, cost
 * events, ledger entries and the stored price list. Never returned: provider
 * webhook payloads, provider keys or credentials (only whether one is set),
 * card or bank details, prompts or model output. Instance-wide by nature; see
 * rules/company-scope-exceptions.mdc.
 */

const DAY_MS = 86_400_000;
export const ADMIN_MONEY_DEFAULT_RANGE_DAYS = 30;
export const ADMIN_MONEY_MAX_RANGE_DAYS = 366;
const DETAIL_ROW_LIMIT = 500;
const TOP_MODEL_LIMIT = 20;
const PRICE_ERROR_MAX_CHARS = 300;
const OPENROUTER_PRICE_SOURCE = "openrouter";

/** A from/to pair the money routes refuse with 400. */
export class InvalidMoneyRangeError extends Error {}

const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);
const num = (value: string | number | null | undefined) => Number(value ?? 0);

/**
 * The range [from, to): `to` defaults to now and `from` to 30 days before `to`.
 * Refused when from is not before to or the range spans more than 366 days.
 */
export function resolveMoneyRange(input: { from?: string; to?: string }, now = new Date()): { from: Date; to: Date } {
  const to = input.to ? new Date(input.to) : now;
  const from = input.from ? new Date(input.from) : new Date(to.getTime() - ADMIN_MONEY_DEFAULT_RANGE_DAYS * DAY_MS);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) throw new InvalidMoneyRangeError("Invalid date");
  if (from.getTime() >= to.getTime()) throw new InvalidMoneyRangeError("from must be before to");
  if (to.getTime() - from.getTime() > ADMIN_MONEY_MAX_RANGE_DAYS * DAY_MS) {
    throw new InvalidMoneyRangeError(`The range may span at most ${ADMIN_MONEY_MAX_RANGE_DAYS} days`);
  }
  return { from, to };
}

/** The range of equal length just before this one. */
export function previousRange(range: { from: Date; to: Date }) {
  const length = range.to.getTime() - range.from.getTime();
  return { from: new Date(range.from.getTime() - length), to: range.from };
}

function encodeCursor(createdAt: string, id: string) {
  return Buffer.from(JSON.stringify([createdAt, id]), "utf8").toString("base64url");
}

/** USD per token (a decimal string from the price list) as USD per million tokens. */
export function perMillionUsd(rate: unknown): number | null {
  if (typeof rate !== "string" || !/^\d+(\.\d+)?$/.test(rate.trim())) return null;
  // Shift the exponent in the decimal string rather than multiplying a float.
  const value = Number(`${rate.trim()}e6`);
  return Number.isFinite(value) ? value : null;
}

/**
 * Whether the deployment set the platform OpenRouter key, by the same
 * variables `readPlatformOpenRouterKey` reads. The key is never read: a set
 * direct variable counts, and for the _FILE variant a non-empty file at the
 * configured path counts.
 */
export function platformKeyConfigured(env: Record<string, string | undefined>): boolean {
  if (env.PAPERCLIP_PLATFORM_OPENROUTER_API_KEY?.trim()) return true;
  const file = env.PAPERCLIP_PLATFORM_OPENROUTER_API_KEY_FILE?.trim();
  if (!file) return false;
  try {
    const stat = statSync(file);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

/** The price list's status as the models page shows it: the error redacted and cut to 300 characters. */
export function adminPriceListView(status: ModelPriceListStatus): AdminModelsOverview["priceList"] {
  const error = status.lastError ? redactSensitiveText(status.lastError).slice(0, PRICE_ERROR_MAX_CHARS) : null;
  return {
    state: status.state,
    version: status.version,
    modelCount: status.modelCount,
    retrievedAt: status.retrievedAt,
    lastError: error || null,
  };
}

/** The model as an OpenRouter id: `openrouter/<vendor>/<model>` and `<vendor>/<model>` both become `<vendor>/<model>`. */
const normalizedModelSql = sql<string>`case when ${costEvents.model} like 'openrouter/%' then substr(${costEvents.model}, 12) else ${costEvents.model} end`;

/** The usage figures of a set of cost rows, as SQL select fields. */
const figureColumns = {
  costCents: sql<string | null>`sum(${costEvents.costCents})`,
  inputTokens: sql<string | null>`sum(${costEvents.inputTokens})`,
  cachedInputTokens: sql<string | null>`sum(${costEvents.cachedInputTokens})`,
  outputTokens: sql<string | null>`sum(${costEvents.outputTokens})`,
  events: sql<number>`count(*)::int`,
  runs: sql<number>`count(distinct ${costEvents.heartbeatRunId})::int`,
};
type FigureSource = {
  costCents: string | null; inputTokens: string | null; cachedInputTokens: string | null; outputTokens: string | null;
  events: number; runs: number;
};
const costOrderSql = sql`sum(${costEvents.costCents}) desc`;

function toFigures(row: FigureSource | undefined): AdminUsageFigures {
  return {
    costCents: num(row?.costCents),
    inputTokens: num(row?.inputTokens),
    cachedInputTokens: num(row?.cachedInputTokens),
    outputTokens: num(row?.outputTokens),
    events: row?.events ?? 0,
    runs: row?.runs ?? 0,
  };
}

function emptyStatusCounts(): Record<AdminOrderStatus, number> {
  return Object.fromEntries(ADMIN_ORDER_STATUSES.map((status) => [status, 0])) as Record<AdminOrderStatus, number>;
}

export function adminMoneyService(db: Db) {
  /* ---------------- Orders ---------------- */

  /** Paid one-time orders (by paid_at) plus plan charges (by charged_at) in the range, per currency. */
  async function moneyTotals(range: { from: Date; to: Date }): Promise<AdminMoneyTotals[]> {
    const [orders, charges] = await Promise.all([
      db.select({
        currency: paymentOrders.currency,
        gross: sql<string | null>`sum(${paymentOrders.amountMinor})`,
        refunded: sql<string | null>`sum(${paymentOrders.refundedMinor})`,
        count: sql<number>`count(*)::int`,
      }).from(paymentOrders)
        .where(and(gte(paymentOrders.paidAt, range.from), lt(paymentOrders.paidAt, range.to)))
        .groupBy(paymentOrders.currency),
      // A plan charge has no currency of its own: the webhook only accepts a charge in the plan's currency.
      db.select({
        currency: creditSubscriptions.currency,
        gross: sql<string | null>`sum(${creditPlanCharges.amountMinor})`,
        refunded: sql<string | null>`sum(${creditPlanCharges.refundedMinor})`,
        count: sql<number>`count(*)::int`,
      }).from(creditPlanCharges)
        .innerJoin(creditSubscriptions, eq(creditSubscriptions.id, creditPlanCharges.subscriptionId))
        .where(and(gte(creditPlanCharges.chargedAt, range.from), lt(creditPlanCharges.chargedAt, range.to)))
        .groupBy(creditSubscriptions.currency),
    ]);
    const byCurrency = new Map<string, AdminMoneyTotals>();
    const entry = (currency: string) => {
      let totals = byCurrency.get(currency);
      if (!totals) {
        totals = { currency, grossMinor: 0, refundedMinor: 0, netMinor: 0, paidOrders: 0, planCharges: 0 };
        byCurrency.set(currency, totals);
      }
      return totals;
    };
    for (const row of orders) {
      const totals = entry(row.currency);
      totals.grossMinor += num(row.gross);
      totals.refundedMinor += num(row.refunded);
      totals.paidOrders += row.count;
    }
    for (const row of charges) {
      const totals = entry(row.currency);
      totals.grossMinor += num(row.gross);
      totals.refundedMinor += num(row.refunded);
      totals.planCharges += row.count;
    }
    return [...byCurrency.values()]
      .map((totals) => ({ ...totals, netMinor: totals.grossMinor - totals.refundedMinor }))
      .sort((a, b) => a.currency.localeCompare(b.currency));
  }

  /** Payment events whose money and credits may not agree: the same rule as billingService.flaggedEvents(). */
  async function flaggedEventCount(): Promise<number> {
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(paymentEvents)
      .where(inArray(paymentEvents.outcome, [...FLAGGED_PAYMENT_OUTCOMES]));
    return row?.count ?? 0;
  }

  async function orderSummary(input: { from?: string; to?: string }, now = new Date()): Promise<AdminOrderSummary> {
    const range = resolveMoneyRange(input, now);
    const [statuses, totals, previousTotals, [plans], flaggedEvents] = await Promise.all([
      db.select({ status: paymentOrders.status, count: sql<number>`count(*)::int` }).from(paymentOrders)
        .where(and(gte(paymentOrders.createdAt, range.from), lt(paymentOrders.createdAt, range.to)))
        .groupBy(paymentOrders.status),
      moneyTotals(range),
      moneyTotals(previousRange(range)),
      db.select({ count: sql<number>`count(*)::int` }).from(creditSubscriptions).where(eq(creditSubscriptions.status, "active")),
      flaggedEventCount(),
    ]);
    const byStatus = emptyStatusCounts();
    for (const row of statuses) {
      if ((ADMIN_ORDER_STATUSES as readonly string[]).includes(row.status)) byStatus[row.status as AdminOrderStatus] = row.count;
    }
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      byStatus,
      totals,
      previousTotals,
      activePlans: plans?.count ?? 0,
      flaggedEvents,
    };
  }

  // Explicit columns: never the provider order or payment id.
  const orderColumns = {
    id: paymentOrders.id,
    companyId: paymentOrders.companyId,
    companyName: companies.name,
    buyerUserId: paymentOrders.createdByUserId,
    buyerName: authUsers.name,
    buyerEmail: authUsers.email,
    packId: paymentOrders.packId,
    packName: paymentOrders.packName,
    credits: paymentOrders.credits,
    amountMinor: paymentOrders.amountMinor,
    refundedMinor: paymentOrders.refundedMinor,
    currency: paymentOrders.currency,
    status: paymentOrders.status,
    provider: paymentOrders.provider,
    createdAt: paymentOrders.createdAt,
    cursorAt: sql<string>`${paymentOrders.createdAt}::text`,
    paidAt: paymentOrders.paidAt,
  };
  type OrderRowSource = {
    id: string; companyId: string; companyName: string; buyerUserId: string; buyerName: string | null; buyerEmail: string | null;
    packId: string; packName: string; credits: number; amountMinor: number; refundedMinor: number; currency: string;
    status: string; provider: string; createdAt: Date; paidAt: Date | null;
  };

  function toOrderRow(row: OrderRowSource): AdminOrderRow {
    return {
      id: row.id,
      companyId: row.companyId,
      companyName: row.companyName,
      buyer: { userId: row.buyerUserId, name: row.buyerName ?? null, email: row.buyerEmail ?? null },
      packId: row.packId,
      packName: row.packName,
      credits: row.credits,
      amountMinor: row.amountMinor,
      refundedMinor: row.refundedMinor,
      currency: row.currency,
      status: row.status as AdminOrderStatus,
      provider: row.provider,
      createdAt: row.createdAt.toISOString(),
      paidAt: iso(row.paidAt),
    };
  }

  async function listOrders(query: AdminOrderListQuery): Promise<AdminOrderPage> {
    const conditions: SQL[] = [];
    const search = query.query?.trim();
    if (search) {
      const pattern = `%${escapeLikePattern(search)}%`;
      conditions.push(or(
        sql`${companies.name} ilike ${pattern} escape '\\'`,
        sql`${paymentOrders.packName} ilike ${pattern} escape '\\'`,
        sql`${paymentOrders.id}::text ilike ${pattern} escape '\\'`,
      )!);
    }
    if (query.status) conditions.push(eq(paymentOrders.status, query.status));
    if (query.companyId) conditions.push(eq(paymentOrders.companyId, query.companyId));
    if (query.from) conditions.push(gte(paymentOrders.createdAt, new Date(query.from)));
    if (query.to) conditions.push(lte(paymentOrders.createdAt, new Date(query.to)));
    if (query.cursor) {
      const cursor = decodeWorkCursor(query.cursor);
      if (!cursor) throw new InvalidWorkCursorError("Invalid cursor");
      conditions.push(sql`(${paymentOrders.createdAt}, ${paymentOrders.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    }
    const limit = query.limit ?? 50;
    const rows = await db.select(orderColumns)
      .from(paymentOrders)
      .innerJoin(companies, eq(companies.id, paymentOrders.companyId))
      .leftJoin(authUsers, eq(authUsers.id, paymentOrders.createdByUserId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(paymentOrders.createdAt), desc(paymentOrders.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map(toOrderRow),
      nextCursor: rows.length > limit && last ? encodeCursor(last.cursorAt, last.id) : null,
    };
  }

  // Metadata only: never the payload.
  const eventColumns = {
    id: paymentEvents.id,
    provider: paymentEvents.provider,
    providerEventId: paymentEvents.providerEventId,
    type: paymentEvents.type,
    outcome: paymentEvents.outcome,
    receivedAt: paymentEvents.receivedAt,
  };
  function toEventRow(row: { id: string; provider: string; providerEventId: string; type: string; outcome: string; receivedAt: Date }): AdminPaymentEventRow {
    return { ...row, receivedAt: row.receivedAt.toISOString() };
  }

  /**
   * The ledger entries an order caused, matched by exact idempotency key, the
   * way billingService writes them: `purchase:<orderId>` when it was paid, and
   * `refund:<providerRefundId>` for each refund. A refund key names the
   * provider's refund, not the order, so the refund ids come from the order's
   * own `company.credits.refunded` activity rows, which billing writes with
   * the refund id. Both are scoped to the order's company.
   */
  async function orderLedger(order: { id: string; companyId: string }): Promise<AdminLedgerEntryRow[]> {
    const refundKeys = db.select({ key: sql<string>`'refund:' || (${activityLog.details}->>'providerRefundId')` })
      .from(activityLog)
      .where(and(
        eq(activityLog.companyId, order.companyId),
        eq(activityLog.entityType, "payment_order"),
        eq(activityLog.entityId, order.id),
        eq(activityLog.action, "company.credits.refunded"),
        sql`${activityLog.details}->>'providerRefundId' is not null`,
      ));
    const rows = await db.select({
      id: creditLedgerEntries.id,
      kind: creditLedgerEntries.kind,
      amountMicro: sql<string>`${creditLedgerEntries.amountMicro}::text`,
      note: creditLedgerEntries.note,
      createdAt: creditLedgerEntries.createdAt,
    }).from(creditLedgerEntries)
      .where(and(
        eq(creditLedgerEntries.companyId, order.companyId),
        or(
          and(eq(creditLedgerEntries.kind, "purchase"), eq(creditLedgerEntries.idempotencyKey, `purchase:${order.id}`)),
          and(eq(creditLedgerEntries.kind, "refund"), inArray(creditLedgerEntries.idempotencyKey, refundKeys)),
        ),
      ))
      .orderBy(asc(creditLedgerEntries.createdAt), asc(creditLedgerEntries.id))
      .limit(DETAIL_ROW_LIMIT);
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      credits: formatMicroCredits(row.amountMicro),
      note: row.note,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  /**
   * One order with its provider events (metadata) and ledger entries.
   * `canRefund` follows billingService.requestRefund's own checks, and is
   * false unless the caller says the viewer holds admin.billing.refund.
   */
  async function getOrderDetail(orderId: string, opts: { viewerCanRefund: boolean }): Promise<AdminOrderDetail | null> {
    if (!isUuid(orderId)) return null;
    const [row] = await db.select({ ...orderColumns, providerPaymentSet: sql<boolean>`${paymentOrders.providerPaymentId} is not null` })
      .from(paymentOrders)
      .innerJoin(companies, eq(companies.id, paymentOrders.companyId))
      .leftJoin(authUsers, eq(authUsers.id, paymentOrders.createdByUserId))
      .where(eq(paymentOrders.id, orderId));
    if (!row) return null;
    const [events, ledger] = await Promise.all([
      db.select(eventColumns).from(paymentEvents)
        .where(eq(paymentEvents.orderId, row.id))
        .orderBy(asc(paymentEvents.receivedAt), asc(paymentEvents.id))
        .limit(DETAIL_ROW_LIMIT),
      orderLedger(row),
    ]);
    const refundable = (row.status === "paid" || row.status === "partly_refunded")
      && row.amountMinor - row.refundedMinor > 0
      && row.providerPaymentSet;
    return {
      ...toOrderRow(row),
      events: events.map(toEventRow),
      ledger,
      canRefund: opts.viewerCanRefund && refundable,
    };
  }

  async function getSubscriptionDetail(subscriptionId: string): Promise<AdminSubscriptionDetail | null> {
    if (!isUuid(subscriptionId)) return null;
    const [row] = await db.select({
      id: creditSubscriptions.id,
      companyId: creditSubscriptions.companyId,
      companyName: companies.name,
      buyerUserId: creditSubscriptions.createdByUserId,
      buyerName: authUsers.name,
      buyerEmail: authUsers.email,
      planId: creditSubscriptions.planId,
      planName: creditSubscriptions.planName,
      credits: creditSubscriptions.credits,
      amountMinor: creditSubscriptions.amountMinor,
      currency: creditSubscriptions.currency,
      provider: creditSubscriptions.provider,
      status: creditSubscriptions.status,
      currentPeriodEnd: creditSubscriptions.currentPeriodEnd,
      cancelAtPeriodEnd: creditSubscriptions.cancelAtPeriodEnd,
      createdAt: creditSubscriptions.createdAt,
    }).from(creditSubscriptions)
      .innerJoin(companies, eq(companies.id, creditSubscriptions.companyId))
      .leftJoin(authUsers, eq(authUsers.id, creditSubscriptions.createdByUserId))
      .where(eq(creditSubscriptions.id, subscriptionId));
    if (!row) return null;
    const [charges, events] = await Promise.all([
      db.select({
        id: creditPlanCharges.id,
        amountMinor: creditPlanCharges.amountMinor,
        refundedMinor: creditPlanCharges.refundedMinor,
        credits: creditPlanCharges.credits,
        chargedAt: creditPlanCharges.chargedAt,
      }).from(creditPlanCharges)
        .where(and(eq(creditPlanCharges.companyId, row.companyId), eq(creditPlanCharges.subscriptionId, row.id)))
        .orderBy(desc(creditPlanCharges.chargedAt), desc(creditPlanCharges.id))
        .limit(DETAIL_ROW_LIMIT),
      db.select(eventColumns).from(paymentEvents)
        .where(eq(paymentEvents.subscriptionId, row.id))
        .orderBy(asc(paymentEvents.receivedAt), asc(paymentEvents.id))
        .limit(DETAIL_ROW_LIMIT),
    ]);
    return {
      id: row.id,
      companyId: row.companyId,
      companyName: row.companyName,
      buyer: { userId: row.buyerUserId, name: row.buyerName ?? null, email: row.buyerEmail ?? null },
      planId: row.planId,
      planName: row.planName,
      credits: row.credits,
      amountMinor: row.amountMinor,
      currency: row.currency,
      provider: row.provider,
      status: row.status,
      currentPeriodEnd: iso(row.currentPeriodEnd),
      cancelAtPeriodEnd: row.cancelAtPeriodEnd,
      createdAt: row.createdAt.toISOString(),
      charges: charges.map((charge) => ({ ...charge, chargedAt: charge.chargedAt.toISOString() })),
      events: events.map(toEventRow),
    };
  }

  /* ---------------- Usage ---------------- */

  function costFilter(range: { from: Date; to: Date }, filters: { companyId?: string; paidBy?: AdminUsagePaidBy }) {
    const conditions: SQL[] = [gte(costEvents.occurredAt, range.from), lt(costEvents.occurredAt, range.to)];
    if (filters.companyId) conditions.push(eq(costEvents.companyId, filters.companyId));
    if (filters.paidBy) conditions.push(eq(costEvents.paidBy, filters.paidBy));
    return and(...conditions)!;
  }

  async function usageTotals(where: SQL): Promise<AdminUsageFigures> {
    const [row] = await db.select(figureColumns).from(costEvents).where(where);
    return toFigures(row);
  }

  /** The workspace a group of cost rows belongs to, when there is exactly one. */
  const singleCompanySql = sql<string | null>`case when count(distinct ${costEvents.companyId}) = 1 then min(${costEvents.companyId}::text) end`;

  async function usageRows(groupBy: AdminUsageGroup, where: SQL, limit: number) {
    const take = limit + 1;
    type Grouped = FigureSource & { key: string | null; label: string | null; companyId: string | null };
    let rows: Grouped[];
    switch (groupBy) {
      case "day": {
        const key = sql<string>`to_char(${costEvents.occurredAt} at time zone 'UTC', 'YYYY-MM-DD')`;
        rows = (await db.select({ key, ...figureColumns }).from(costEvents).where(where)
          .groupBy(key).orderBy(asc(key)).limit(take))
          .map((row) => ({ ...row, label: row.key, companyId: null }));
        break;
      }
      case "workspace": {
        rows = (await db.select({ key: sql<string>`${costEvents.companyId}::text`, label: companies.name, ...figureColumns })
          .from(costEvents)
          .innerJoin(companies, eq(companies.id, costEvents.companyId))
          .where(where)
          .groupBy(costEvents.companyId, companies.name)
          .orderBy(costOrderSql, asc(costEvents.companyId)).limit(take))
          .map((row) => ({ ...row, companyId: row.key }));
        break;
      }
      case "user": {
        rows = await db.select({ key: costEvents.responsibleUserId, label: authUsers.name, companyId: singleCompanySql, ...figureColumns })
          .from(costEvents)
          .leftJoin(authUsers, eq(authUsers.id, costEvents.responsibleUserId))
          .where(where)
          .groupBy(costEvents.responsibleUserId, authUsers.name)
          .orderBy(costOrderSql, sql`${costEvents.responsibleUserId} asc nulls last`).limit(take);
        break;
      }
      case "project": {
        rows = await db.select({ key: sql<string | null>`${costEvents.projectId}::text`, label: projects.name, companyId: singleCompanySql, ...figureColumns })
          .from(costEvents)
          .leftJoin(projects, eq(projects.id, costEvents.projectId))
          .where(where)
          .groupBy(costEvents.projectId, projects.name)
          .orderBy(costOrderSql, sql`${costEvents.projectId} asc nulls last`).limit(take);
        break;
      }
      case "agent": {
        rows = await db.select({ key: sql<string | null>`${costEvents.agentId}::text`, label: agents.name, companyId: singleCompanySql, ...figureColumns })
          .from(costEvents)
          .leftJoin(agents, eq(agents.id, costEvents.agentId))
          .where(where)
          .groupBy(costEvents.agentId, agents.name)
          .orderBy(costOrderSql, sql`${costEvents.agentId} asc nulls last`).limit(take);
        break;
      }
      case "model":
      case "provider": {
        const column = groupBy === "model" ? costEvents.model : costEvents.provider;
        rows = (await db.select({ key: column, ...figureColumns }).from(costEvents).where(where)
          .groupBy(column).orderBy(costOrderSql, asc(column)).limit(take))
          .map((row) => ({ ...row, label: row.key, companyId: null }));
        break;
      }
    }
    const page = rows.slice(0, limit);
    const companyIds = [...new Set(page.map((row) => row.companyId).filter((id): id is string => Boolean(id)))];
    const names = companyIds.length
      ? new Map((await db.select({ id: companies.id, name: companies.name }).from(companies).where(inArray(companies.id, companyIds)))
        .map((row) => [row.id, row.name]))
      : new Map<string, string>();
    return {
      rows: page.map((row): AdminUsageRow => ({
        key: row.key ?? null,
        label: row.label ?? null,
        companyId: row.companyId ?? null,
        companyName: row.companyId ? names.get(row.companyId) ?? null : null,
        ...toFigures(row),
      })),
      truncated: rows.length > limit,
    };
  }

  /** Credits charged in the range (usage and fee ledger entries), as a positive decimal string. Exact: summed as bigint in SQL. */
  async function creditsCharged(range: { from: Date; to: Date }, companyId?: string): Promise<string> {
    const conditions: SQL[] = [
      inArray(creditLedgerEntries.kind, ["usage", "fee"]),
      gte(creditLedgerEntries.createdAt, range.from),
      lt(creditLedgerEntries.createdAt, range.to),
    ];
    if (companyId) conditions.push(eq(creditLedgerEntries.companyId, companyId));
    // Charges are negative entries; the report shows them as a positive amount.
    const [row] = await db.select({ micro: sql<string>`coalesce(-sum(${creditLedgerEntries.amountMicro}), 0)::text` })
      .from(creditLedgerEntries).where(and(...conditions));
    return formatMicroCredits(row?.micro ?? "0");
  }

  async function usageReport(query: AdminUsageQuery, now = new Date()): Promise<AdminUsageReport> {
    const range = resolveMoneyRange(query, now);
    const filters = { companyId: query.companyId, paidBy: query.paidBy };
    const where = costFilter(range, filters);
    const previous = previousRange(range);
    const [totals, previousTotals, paidBy, charged, previousCharged, grouped] = await Promise.all([
      usageTotals(where),
      usageTotals(costFilter(previous, filters)),
      db.select({ paidBy: costEvents.paidBy, total: sql<string | null>`sum(${costEvents.costCents})` })
        .from(costEvents).where(where).groupBy(costEvents.paidBy),
      creditsCharged(range, query.companyId),
      creditsCharged(previous, query.companyId),
      usageRows(query.groupBy, where, query.limit ?? 100),
    ]);
    const byPaidBy = Object.fromEntries(ADMIN_USAGE_PAID_BY.map((key) => [key, 0])) as Record<AdminUsagePaidBy, number>;
    for (const row of paidBy) {
      if ((ADMIN_USAGE_PAID_BY as readonly string[]).includes(row.paidBy)) byPaidBy[row.paidBy as AdminUsagePaidBy] = num(row.total);
    }
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      groupBy: query.groupBy,
      totals,
      previousTotals,
      byPaidBy,
      creditsCharged: charged,
      previousCreditsCharged: previousCharged,
      rows: grouped.rows,
      truncated: grouped.truncated,
    };
  }

  /* ---------------- Models ---------------- */

  /** Prompt and completion prices of the given OpenRouter ids from the newest stored snapshot; only those keys are read. */
  async function latestPrices(ids: string[]): Promise<Map<string, AdminModelPrice>> {
    if (ids.length === 0) return new Map();
    const idArray = sql`array[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]`;
    const [row] = await db.select({
      prices: sql<string | null>`(select coalesce(jsonb_object_agg(p.k, p.v), '{}'::jsonb)::text
        from (select k, ${modelPriceSnapshots.prices} -> k as v from unnest(${idArray}) as k) p where p.v is not null)`,
    }).from(modelPriceSnapshots)
      .where(eq(modelPriceSnapshots.source, OPENROUTER_PRICE_SOURCE))
      .orderBy(desc(modelPriceSnapshots.retrievedAt))
      .limit(1);
    const parsed = row?.prices ? (JSON.parse(row.prices) as Record<string, unknown>) : {};
    const prices = new Map<string, AdminModelPrice>();
    for (const [id, value] of Object.entries(parsed)) {
      if (!Array.isArray(value)) continue;
      // `[prompt, completion, cacheRead, cacheWrite]`, USD per token (OpenRouterRate in openrouter-prices.ts).
      prices.set(id, { inputPerMillionUsd: perMillionUsd(value[0]), outputPerMillionUsd: perMillionUsd(value[1]) });
    }
    return prices;
  }

  async function modelsOverview(
    input: { from?: string; to?: string },
    deps: { env: Record<string, string | undefined>; paymentProvider: string | null; priceStatus: ModelPriceListStatus },
    now = new Date(),
  ): Promise<AdminModelsOverview> {
    const range = resolveMoneyRange(input, now);
    const settings = await loadCreditsSettings(db);
    const platform = settings.platformModels.map((model) => ({ model, id: openRouterModelId(model) }));
    const ids = [...new Set(platform.map((entry) => entry.id).filter((id): id is string => Boolean(id)))];
    const where = costFilter(range, {});
    const [prices, platformUsage, top, providers] = await Promise.all([
      latestPrices(ids),
      ids.length
        ? db.select({ id: normalizedModelSql, ...figureColumns }).from(costEvents)
          .where(and(where, inArray(normalizedModelSql, ids)))
          .groupBy(normalizedModelSql)
        : Promise.resolve([]),
      db.select({ model: costEvents.model, provider: costEvents.provider, ...figureColumns }).from(costEvents)
        .where(where)
        .groupBy(costEvents.model, costEvents.provider)
        .orderBy(costOrderSql, asc(costEvents.model), asc(costEvents.provider))
        .limit(TOP_MODEL_LIMIT),
      db.select({
        provider: costEvents.provider,
        models: sql<number>`count(distinct ${costEvents.model})::int`,
        lastUsedAt: sql<string | null>`max(${costEvents.occurredAt})::text`,
        ...figureColumns,
      }).from(costEvents)
        .where(where)
        .groupBy(costEvents.provider)
        .orderBy(costOrderSql, asc(costEvents.provider)),
    ]);
    const usageById = new Map(platformUsage.map((row) => [row.id, toFigures(row)]));
    const platformIds = new Set(ids);
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      credits: {
        enabled: settings.enabled,
        markup: settings.markup,
        creditValueUsdCents: settings.creditValueUsdCents,
        runCeilingCredits: settings.runCeilingCredits,
      },
      platformKeyConfigured: platformKeyConfigured(deps.env),
      paymentProvider: deps.paymentProvider,
      priceList: adminPriceListView(deps.priceStatus),
      platformModels: platform.map(({ model, id }) => ({
        model,
        price: id ? prices.get(id) ?? null : null,
        usage: id ? usageById.get(id) ?? toFigures(undefined) : toFigures(undefined),
      })),
      topModels: top.map((row) => {
        const id = openRouterModelId(row.model);
        return { model: row.model, provider: row.provider, usage: toFigures(row), onPlatformList: id !== null && platformIds.has(id) };
      }),
      providers: providers.map((row) => ({
        provider: row.provider,
        usage: toFigures(row),
        models: row.models,
        lastUsedAt: iso(row.lastUsedAt),
      })),
    };
  }

  return {
    moneyTotals,
    flaggedEventCount,
    orderSummary,
    listOrders,
    getOrderDetail,
    getSubscriptionDetail,
    usageReport,
    modelsOverview,
  };
}
