import { centsToNumber, usdToCents, type MissionResolvedModel } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { priceAnthropicReceipt } from "../../../services/anthropic-pricing.js";
import { priceCodexReceipt } from "../../../services/codex-pricing.js";
import { openRouterRate } from "../../../services/openrouter-prices.js";
import { openRouterModelId, priceOpenRouterReceipt } from "../../../services/openrouter-pricing.js";
import type { ModelPricingLookup } from "../domain/spending-class.js";
import type { NodeTokenProfile, TokenPricer } from "../domain/estimator.js";

type PricedProvider = "anthropic" | "openai" | "openrouter";

/** The rate card that prices an agent's usage, if any. */
function providerFor(adapterType: string, model: string | null): PricedProvider | null {
  if (adapterType === "claude_local") return "anthropic";
  if (adapterType === "codex_local") return "openai";
  if (adapterType === "opencode_local" && model?.startsWith("openrouter/")) return "openrouter";
  return null;
}

/**
 * Prices synthetic usage through the same reviewed rate cards that price real
 * run receipts, so an estimate and the spend it predicts never use different
 * rates. Returns null when the rate card does not cover the model.
 */
export function priceSyntheticUsage(provider: PricedProvider, model: string | null, usage: NodeTokenProfile): number | null {
  const receipt: AdapterUsageCheckpoint = {
    complete: true,
    usageBasis: "per_run",
    provider,
    biller: provider,
    billingType: provider === "openrouter" ? "metered_api" : "api",
    model,
    usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: 0, cacheWriteTokens: 0 },
  };
  const priced = provider === "anthropic" ? priceAnthropicReceipt(receipt)
    : provider === "openai" ? priceCodexReceipt(receipt)
    : priceOpenRouterReceipt(receipt);
  if (priced.costUsdExact == null) return null;
  return Math.ceil(centsToNumber(usdToCents(priced.costUsdExact)));
}

const PROBE: NodeTokenProfile = { inputTokens: 1_000, outputTokens: 1_000 };

export const isModelPriced: ModelPricingLookup = (provider, model) => {
  if (model === null) return false;
  // A missing or old OpenRouter list is read again; the new list wakes the missions.
  if (provider === "openrouter") return openRouterRate(openRouterModelId(model) ?? "") !== null;
  return priceSyntheticUsage(provider, model, PROBE) !== null;
};

export const priceResolvedModel: TokenPricer = (resolved: MissionResolvedModel, usage) => {
  const provider = providerFor(resolved.adapterType, resolved.model);
  if (!provider) return null;
  return priceSyntheticUsage(provider, resolved.model, usage);
};
