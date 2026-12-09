import { z } from "zod";

/**
 * Model prices read from OpenRouter's public model list
 * (doc/plans/2026-12-08-openrouter-pricing.md). The server stores each read as
 * a versioned snapshot and prices OpenRouter usage from the newest one.
 */

export const OPENROUTER_MODELS_URL_DEFAULT = "https://openrouter.ai/api/v1/models";

const httpsUrl = z.string().trim().url().refine((value) => value.startsWith("https://"), "Use an https URL");

/** Instance general setting `openRouterPricing`: every key optional. */
export const openRouterPricingSettingsOverrideSchema = z.object({
  /** Read OpenRouter's price list and price OpenRouter usage from it. */
  enabled: z.boolean().optional(),
  /** Where the price list is read; a deployment may point it at a mirror. */
  url: httpsUrl.optional(),
  /** Read the list again when the newest copy is older than this. */
  refreshAfterHours: z.number().int().min(1).max(24 * 30).optional(),
  /** Stop pricing OpenRouter usage when the newest copy is older than this. */
  stopPricingAfterHours: z.number().int().min(1).max(24 * 90).optional(),
}).strict();
export type OpenRouterPricingSettingsOverride = z.infer<typeof openRouterPricingSettingsOverrideSchema>;

export interface OpenRouterPricingSettings {
  enabled: boolean;
  url: string;
  refreshAfterHours: number;
  stopPricingAfterHours: number;
}

export const OPENROUTER_PRICING_DEFAULTS: OpenRouterPricingSettings = {
  enabled: true,
  url: OPENROUTER_MODELS_URL_DEFAULT,
  refreshAfterHours: 24,
  stopPricingAfterHours: 168,
};

export function resolveOpenRouterPricingSettings(override: OpenRouterPricingSettingsOverride | null | undefined): OpenRouterPricingSettings {
  const settings = { ...OPENROUTER_PRICING_DEFAULTS, ...(override ?? {}) };
  // Pricing must stop no earlier than the list is refreshed.
  return { ...settings, stopPricingAfterHours: Math.max(settings.stopPricingAfterHours, settings.refreshAfterHours) };
}

/**
 * - `fresh`: in use, not due for a refresh;
 * - `due`: in use, older than `refreshAfterHours`;
 * - `stale`: older than `stopPricingAfterHours`, so OpenRouter usage is unpriced;
 * - `missing`: no copy yet;
 * - `disabled`: the setting is off.
 */
export const MODEL_PRICE_LIST_STATES = ["fresh", "due", "stale", "missing", "disabled"] as const;
export type ModelPriceListState = (typeof MODEL_PRICE_LIST_STATES)[number];

export interface ModelPriceListStatus {
  source: "openrouter";
  state: ModelPriceListState;
  settings: OpenRouterPricingSettings;
  version: string | null;
  retrievedAt: string | null;
  modelCount: number;
  refreshing: boolean;
  /** The last failed read, if it came after the newest copy. Never contains secrets. */
  lastError: string | null;
  lastErrorAt: string | null;
}

/** Provenance label on a cost priced from the OpenRouter list. */
export const OPENROUTER_LIST_PRICE_PROVENANCE = "openrouter_list_price";
