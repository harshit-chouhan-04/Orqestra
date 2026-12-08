import { centsToUsd, OPENROUTER_LIST_PRICE_PROVENANCE, unitsToCents, usdToUnits } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { isOpenRouterPricingEnabled, openRouterRate } from "./openrouter-prices.js";

const PREFIX = "openrouter/";

/** The OpenRouter model id of a receipt's model: OpenCode writes `openrouter/<id>`. */
export function openRouterModelId(model: string | null | undefined): string | null {
  const value = model?.trim();
  if (!value) return null;
  return value.startsWith(PREFIX) ? value.slice(PREFIX.length) : value;
}

/** USD per token as nanodollar units per million tokens, exactly. */
function perMillionUnits(rate: string): bigint {
  return usdToUnits(`${rate}e6`);
}

/**
 * Prices an OpenRouter receipt from OpenRouter's list price
 * (doc/plans/2026-12-08-openrouter-pricing.md, decisions 5–7).
 *
 * Unlike the other rate cards it also prices a receipt that already has a
 * cost, because OpenCode reports its own catalog's price, or 0 for a model it
 * does not know. That number is kept in the evidence. When pricing is on but
 * the model cannot be priced, the receipt becomes unpriced rather than keeping
 * a number that may be 0. When pricing is off, the receipt is not changed.
 */
export function priceOpenRouterReceipt(receipt: AdapterUsageCheckpoint, now = new Date()): AdapterUsageCheckpoint {
  if (
    !receipt.complete
    || receipt.biller !== "openrouter"
    || !["api", "metered_api"].includes(receipt.billingType ?? "")
    || receipt.usageBasis !== "per_run"
    || !receipt.usage
    || receipt.usageByModel?.length
  ) return receipt;
  // Already priced by this card: keep its version.
  if (receipt.pricingProvenance?.evidence?.startsWith(OPENROUTER_LIST_PRICE_PROVENANCE)) return receipt;
  const modelId = openRouterModelId(receipt.model);
  const usage = receipt.usage;
  const counts = [
    usage.inputTokens - (usage.cacheWriteTokens ?? 0),
    usage.cachedInputTokens ?? 0,
    usage.cacheWriteTokens ?? 0,
    usage.outputTokens,
  ];
  const reported = receipt.costUsdExact ?? (receipt.costUsd != null ? String(receipt.costUsd) : null);
  const reportedNote = reported !== null ? `; the adapter reported $${reported}` : "";
  const found = modelId && counts.every((count) => Number.isSafeInteger(count) && count >= 0) ? openRouterRate(modelId, now) : null;
  if (!found) {
    return !isOpenRouterPricingEnabled() ? receipt : {
      ...receipt,
      costUsd: null,
      costUsdExact: null,
      cacheAdjustedCostUsd: null,
      costStatus: "unpriced",
      pricingProvenance: {
        source: "unknown",
        evidence: `${OPENROUTER_LIST_PRICE_PROVENANCE}: no current list price for ${modelId ?? "an unnamed model"}${reportedNote}`,
      },
    };
  }
  const [prompt, completion, cacheRead, cacheWrite] = found.rate;
  const rates = [prompt, cacheRead, cacheWrite, completion].map(perMillionUnits);
  const units = counts.reduce((total, count, index) => total + BigInt(count) * rates[index]!, 0n);
  const costCents = unitsToCents((units + 500_000n) / 1_000_000n);
  return {
    ...receipt,
    costUsd: null,
    cacheAdjustedCostUsd: null,
    costUsdExact: centsToUsd(costCents),
    costStatus: "estimated",
    pricingProvenance: {
      source: "rate_card",
      version: found.version,
      evidence: `${OPENROUTER_LIST_PRICE_PROVENANCE}: https://openrouter.ai/api/v1/models; highest tier price where tiers exist; `
        + `per-request and feature prices (web search, images, audio) not counted${reportedNote}`,
      inputCentsPerMillion: unitsToCents(rates[0]!),
      cachedInputCentsPerMillion: unitsToCents(rates[1]!),
      cacheWriteCentsPerMillion: unitsToCents(rates[2]!),
      outputCentsPerMillion: unitsToCents(rates[3]!),
    },
  };
}
