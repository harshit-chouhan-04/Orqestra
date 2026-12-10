import { and, asc, eq, sql } from "drizzle-orm";
import { heartbeatRuns, platformInferenceCalls, type Db } from "@paperclipai/db";
import { addCents, centsToUsd, normalizeCents, usdToCents, OPENROUTER_LIST_PRICE_PROVENANCE } from "@paperclipai/shared";
import { priceOpenRouterReceipt, openRouterModelId } from "./openrouter-pricing.js";
import { withOperationAccountingTransaction } from "./accounting-transaction.js";
import { createCostEventInTransaction } from "./costs.js";

/**
 * The meter for runs on Orqestra's own key
 * (doc/plans/2026-12-09-orqestra-saas-step2-credits.md, section 3).
 *
 * The platform inference proxy records every call it forwards. When a run is
 * settled, its cost comes from these calls and not from the agent process: an
 * agent could misreport its own usage, but it cannot bypass the proxy.
 */

export const PLATFORM_PROXY_EVIDENCE = "Metered by the Orqestra platform inference proxy";

export interface PlatformCallUsage {
  model: string;
  providerRequestId: string | null;
  /** Prompt tokens that were not cache reads. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** What OpenRouter said the call cost, in USD, when it said. */
  reportedCostUsd: number | null;
}

export interface PricedPlatformCall {
  costCents: string;
  costStatus: "reported" | "estimated" | "unpriced";
  pricingProvenance: Record<string, unknown>;
}

const safeCount = (value: number) => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

/** The list price first; OpenRouter's own reported cost when the list has no price. */
export function pricePlatformCall(call: PlatformCallUsage, now = new Date()): PricedPlatformCall {
  const reportedExact = call.reportedCostUsd !== null && Number.isFinite(call.reportedCostUsd) && call.reportedCostUsd >= 0
    ? call.reportedCostUsd.toFixed(9) : null;
  const priced = priceOpenRouterReceipt({
    complete: true,
    biller: "openrouter",
    billingType: "metered_api",
    usageBasis: "per_run",
    model: call.model,
    usage: {
      // Receipts count input without cache reads (the exclusive-input contract).
      inputTokens: safeCount(call.inputTokens),
      cachedInputTokens: safeCount(call.cachedInputTokens),
      outputTokens: safeCount(call.outputTokens),
    },
    costUsdExact: reportedExact,
  }, now);
  if (priced.costStatus !== "unpriced" && priced.costUsdExact && priced.pricingProvenance?.source === "rate_card") {
    return {
      costCents: usdToCents(priced.costUsdExact),
      costStatus: "estimated",
      pricingProvenance: { ...priced.pricingProvenance, evidence: `${PLATFORM_PROXY_EVIDENCE}; ${priced.pricingProvenance.evidence ?? ""}`.slice(0, 1000) },
    };
  }
  if (reportedExact !== null) {
    return {
      costCents: usdToCents(reportedExact),
      costStatus: "reported",
      pricingProvenance: {
        source: "provider_reported",
        evidence: `${PLATFORM_PROXY_EVIDENCE}; OpenRouter reported the cost${priced.costStatus === "unpriced" ? `; ${OPENROUTER_LIST_PRICE_PROVENANCE} had no price` : ""}`,
      },
    };
  }
  return {
    costCents: "0",
    costStatus: "unpriced",
    pricingProvenance: { source: "unknown", evidence: `${PLATFORM_PROXY_EVIDENCE}; no usage or cost was reported for this call` },
  };
}

/**
 * Records one forwarded call. A call that finishes after its run was settled
 * is charged on its own, so nothing the proxy forwarded goes uncounted.
 */
export async function recordPlatformCall(db: Db, input: {
  companyId: string; agentId: string; runId: string; usage: PlatformCallUsage; now?: Date;
}): Promise<void> {
  const priced = pricePlatformCall(input.usage, input.now);
  await withOperationAccountingTransaction(db, input.companyId, async (tx, publications) => {
    // Serializes with settlement, which locks the run first.
    const [run] = await tx.select({ accountedAt: heartbeatRuns.costAccountedAt, usageJson: heartbeatRuns.usageJson })
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)))
      .for("update");
    if (!run) return;
    const [call] = await tx.insert(platformInferenceCalls).values({
      companyId: input.companyId, runId: input.runId, agentId: input.agentId,
      model: input.usage.model, providerRequestId: input.usage.providerRequestId,
      inputTokens: safeCount(input.usage.inputTokens), cachedInputTokens: safeCount(input.usage.cachedInputTokens),
      outputTokens: safeCount(input.usage.outputTokens),
      costCents: sql`${normalizeCents(priced.costCents)}::numeric`, costStatus: priced.costStatus,
      pricingProvenance: priced.pricingProvenance,
    }).onConflictDoNothing().returning({ id: platformInferenceCalls.id });
    if (!call || !run.accountedAt) return;
    const scope = (run.usageJson?.ledgerScope ?? {}) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === "string" && value ? value : null);
    const event = await createCostEventInTransaction(tx, input.companyId, {
      idempotencyKey: `platform-call:${call.id}`, agentId: input.agentId, heartbeatRunId: input.runId,
      issueId: text(scope.issueId), projectId: text(scope.projectId), billingCode: text(scope.billingCode),
      provider: "openrouter", biller: "openrouter", billingType: "metered_api", costStatus: priced.costStatus,
      model: input.usage.model, providerRequestId: input.usage.providerRequestId,
      inputTokens: safeCount(input.usage.inputTokens), cachedInputTokens: safeCount(input.usage.cachedInputTokens),
      outputTokens: safeCount(input.usage.outputTokens), costCents: priced.costCents,
      pricingProvenance: priced.pricingProvenance as never, occurredAt: input.now ?? new Date(),
    }, publications, undefined, { paidBy: "platform" });
    await tx.update(platformInferenceCalls).set({ costEventId: event.id }).where(eq(platformInferenceCalls.id, call.id));
  });
}

/** Cost so far of a run's calls on our key, in cents. */
export async function platformRunSpentCents(db: Pick<Db, "select">, companyId: string, runId: string): Promise<string> {
  const [row] = await db.select({ total: sql<string>`coalesce(sum(${platformInferenceCalls.costCents}), 0)::text` })
    .from(platformInferenceCalls)
    .where(and(eq(platformInferenceCalls.companyId, companyId), eq(platformInferenceCalls.runId, runId)));
  return normalizeCents(row?.total ?? "0");
}

export interface PlatformRunUsage {
  calls: number;
  /** Fields that replace the agent's reported usage when the run is settled. */
  usage: Record<string, unknown>;
}

/** A settled platform run's usage, from the proxy's calls only. */
export async function readPlatformRunUsage(db: Pick<Db, "select">, companyId: string, runId: string): Promise<PlatformRunUsage> {
  const calls = await db.select({
    model: platformInferenceCalls.model,
    inputTokens: platformInferenceCalls.inputTokens,
    cachedInputTokens: platformInferenceCalls.cachedInputTokens,
    outputTokens: platformInferenceCalls.outputTokens,
    costCents: sql<string>`${platformInferenceCalls.costCents}::text`,
    costStatus: platformInferenceCalls.costStatus,
    source: sql<string | null>`${platformInferenceCalls.pricingProvenance}->>'source'`,
  }).from(platformInferenceCalls)
    .where(and(eq(platformInferenceCalls.companyId, companyId), eq(platformInferenceCalls.runId, runId)))
    .orderBy(asc(platformInferenceCalls.createdAt), asc(platformInferenceCalls.id));
  let costCents = "0";
  let inputTokens = 0, cachedInputTokens = 0, outputTokens = 0;
  const models = new Map<string, number>();
  for (const call of calls) {
    costCents = addCents(costCents, call.costCents);
    inputTokens += call.inputTokens;
    cachedInputTokens += call.cachedInputTokens;
    outputTokens += call.outputTokens;
    models.set(call.model, (models.get(call.model) ?? 0) + 1);
  }
  const costStatus = calls.some((call) => call.costStatus === "unpriced") ? "unpriced"
    : calls.some((call) => call.costStatus === "estimated") ? "estimated" : "reported";
  const source = calls.some((call) => call.source === "rate_card") ? "rate_card"
    : calls.some((call) => call.source === "provider_reported") ? "provider_reported" : "unknown";
  const model = [...models.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "unknown";
  return {
    calls: calls.length,
    usage: {
      provider: "openrouter", biller: "openrouter", billingType: "metered_api",
      model: openRouterModelId(model) ? `openrouter/${openRouterModelId(model)}` : model,
      inputTokens, cachedInputTokens, outputTokens,
      costUsd: null, cacheAdjustedCostUsd: null,
      costUsdExact: costStatus === "unpriced" && calls.every((call) => call.costStatus === "unpriced") ? null : centsToUsd(costCents),
      usageByModel: null, providerRequestId: null, costStatus,
      pricingProvenance: { source, evidence: `${PLATFORM_PROXY_EVIDENCE}: ${calls.length} call${calls.length === 1 ? "" : "s"}` },
      accountingReceiptReady: true, accountingCaptureFailed: false, accountingReceiptUnavailable: false,
    },
  };
}
