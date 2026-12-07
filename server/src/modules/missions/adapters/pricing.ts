import { centsToNumber, usdToCents, type MissionResolvedModel } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { priceAnthropicReceipt } from "../../../services/anthropic-pricing.js";
import { priceCodexReceipt } from "../../../services/codex-pricing.js";
import type { ModelPricingLookup } from "../domain/spending-class.js";
import type { NodeTokenProfile, TokenPricer } from "../domain/estimator.js";

type PricedProvider = "anthropic" | "openai";

const PROVIDER_BY_ADAPTER: Record<string, PricedProvider> = {
  claude_local: "anthropic",
  codex_local: "openai",
};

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
    billingType: "api",
    model,
    usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: 0, cacheWriteTokens: 0 },
  };
  const priced = provider === "anthropic" ? priceAnthropicReceipt(receipt) : priceCodexReceipt(receipt);
  if (priced.costUsdExact == null) return null;
  return Math.ceil(centsToNumber(usdToCents(priced.costUsdExact)));
}

const PROBE: NodeTokenProfile = { inputTokens: 1_000, outputTokens: 1_000 };

export const isModelPriced: ModelPricingLookup = (provider, model) =>
  model !== null && priceSyntheticUsage(provider, model, PROBE) !== null;

export const priceResolvedModel: TokenPricer = (resolved: MissionResolvedModel, usage) => {
  const provider = PROVIDER_BY_ADAPTER[resolved.adapterType];
  if (!provider) return null;
  return priceSyntheticUsage(provider, resolved.model, usage);
};
