import { afterEach, describe, expect, it } from "vitest";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import {
  isOpenRouterModelPriced,
  normalizeOpenRouterPriceList,
  openRouterRate,
  resetOpenRouterPricesForTests,
  setOpenRouterPricesForTests,
} from "../services/openrouter-prices.js";
import { openRouterModelId, priceOpenRouterReceipt } from "../services/openrouter-pricing.js";

const NOW = new Date("2026-12-08T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;

/** Sonnet-like list prices: $2 / $10 per million, cache read $0.20, cache write $2.50. */
const PRICES = {
  "anthropic/claude-sonnet-5": ["0.000002", "0.00001", "0.0000002", "0.0000025"] as const,
  "liquid/lfm-3-1.7b:free": ["0", "0", "0", "0"] as const,
};

/** The receipt OpenCode writes for one OpenRouter run: 1,000 prompt tokens (200 cached), 500 completion. */
function openCodeReceipt(overrides: Partial<AdapterUsageCheckpoint> = {}): AdapterUsageCheckpoint {
  return {
    complete: true,
    usageBasis: "per_run",
    provider: "openrouter",
    biller: "openrouter",
    billingType: "metered_api",
    model: "openrouter/anthropic/claude-sonnet-5",
    usage: { inputTokens: 800, outputTokens: 500, cachedInputTokens: 200 },
    // OpenCode's own number: 0 for a model its catalog does not know (spike P1).
    costUsd: 0,
    ...overrides,
  };
}

afterEach(() => resetOpenRouterPricesForTests());

describe("normalizeOpenRouterPriceList", () => {
  const list = (pricing: Record<string, unknown>, id = "vendor/model") => ({ data: [{ id, pricing }] });

  it("reads prompt, completion and cache prices as USD per token", () => {
    const prices = normalizeOpenRouterPriceList(list({ prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002", input_cache_write: "0.0000025" }));
    expect(prices.get("vendor/model")).toEqual(["0.000002", "0.00001", "0.0000002", "0.0000025"]);
  });

  it("uses the prompt price when a cache price is missing", () => {
    expect(normalizeOpenRouterPriceList(list({ prompt: "0.000001", completion: "0.000004" })).get("vendor/model"))
      .toEqual(["0.000001", "0.000004", "0.000001", "0.000001"]);
  });

  it("leaves out variable prices and keeps free models at 0", () => {
    const prices = normalizeOpenRouterPriceList({ data: [
      { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
      { id: "liquid/free:free", pricing: { prompt: "0", completion: "0" } },
      { id: "broken/model", pricing: { prompt: "cheap", completion: "0.1" } },
      { id: "no/pricing" },
    ] });
    expect([...prices.keys()]).toEqual(["liquid/free:free"]);
    expect(prices.get("liquid/free:free")).toEqual(["0", "0", "0", "0"]);
  });

  it("keeps the highest price of each kind across tiers", () => {
    const prices = normalizeOpenRouterPriceList(list({
      prompt: "0.000008", completion: "0.00004", input_cache_read: "0.0000004",
      overrides: [{ min_prompt_tokens: 272000, prompt: "0.000016", completion: "0.00006", input_cache_read: "0.0000008" }],
    }));
    expect(prices.get("vendor/model")).toEqual(["0.000016", "0.00006", "0.0000008", "0.000008"]);
  });

  it("leaves out a model whose tier has a variable price", () => {
    expect(normalizeOpenRouterPriceList(list({ prompt: "0.1", completion: "0.1", overrides: [{ prompt: "-1" }] })).size).toBe(0);
  });

  it("refuses a response that is not a model list", () => {
    expect(() => normalizeOpenRouterPriceList({ error: "nope" })).toThrow("not an OpenRouter model list");
  });
});

describe("openRouterRate", () => {
  it("prices a model in a fresh list and gives the list's version", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: new Date(NOW.getTime() - HOUR), version: "openrouter-v1" });
    expect(openRouterRate("anthropic/claude-sonnet-5", NOW)).toEqual({ rate: PRICES["anthropic/claude-sonnet-5"], version: "openrouter-v1" });
    expect(openRouterRate("anthropic/claude-sonnet-5:nitro", NOW)).toBeNull();
  });

  it("still prices from a list that is due for a refresh", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: new Date(NOW.getTime() - 30 * HOUR) });
    expect(openRouterRate("anthropic/claude-sonnet-5", NOW)).not.toBeNull();
    expect(isOpenRouterModelPriced("anthropic/claude-sonnet-5", NOW)).toBe(true);
  });

  it("stops pricing from a list older than the stop age", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: new Date(NOW.getTime() - 169 * HOUR) });
    expect(openRouterRate("anthropic/claude-sonnet-5", NOW)).toBeNull();
    expect(isOpenRouterModelPriced("anthropic/claude-sonnet-5", NOW)).toBe(false);
  });

  it("prices nothing when pricing is off", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW, settings: { enabled: false } });
    expect(openRouterRate("anthropic/claude-sonnet-5", NOW)).toBeNull();
  });
});

describe("priceOpenRouterReceipt", () => {
  it("strips the OpenCode provider prefix from the model", () => {
    expect(openRouterModelId("openrouter/anthropic/claude-sonnet-5")).toBe("anthropic/claude-sonnet-5");
    expect(openRouterModelId("anthropic/claude-sonnet-5")).toBe("anthropic/claude-sonnet-5");
  });

  it("replaces OpenCode's zero cost with the list price, marked as estimated", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW, version: "openrouter-v1" });
    const priced = priceOpenRouterReceipt(openCodeReceipt(), NOW);
    // 800 × $2/M + 200 × $0.20/M + 500 × $10/M = $0.0016 + $0.00004 + $0.005.
    expect(priced.costUsdExact).toBe("0.006640000");
    expect(priced.costUsd).toBeNull();
    expect(priced.costStatus).toBe("estimated");
    expect(priced.pricingProvenance).toMatchObject({ source: "rate_card", version: "openrouter-v1" });
    expect(priced.pricingProvenance?.evidence).toMatch(/^openrouter_list_price: /);
    expect(priced.pricingProvenance?.evidence).toContain("the adapter reported $0");
  });

  it("replaces OpenCode's catalog price too", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW });
    const priced = priceOpenRouterReceipt(openCodeReceipt({ costUsd: 0.00996 }), NOW);
    expect(priced.costUsdExact).toBe("0.006640000");
    expect(priced.pricingProvenance?.evidence).toContain("the adapter reported $0.00996");
  });

  it("counts cache writes at the cache write price", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW });
    const priced = priceOpenRouterReceipt(openCodeReceipt({ usage: { inputTokens: 1000, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 400 } }), NOW);
    // 600 × $2/M + 400 × $2.50/M.
    expect(priced.costUsdExact).toBe("0.002200000");
  });

  it("prices a free model at 0", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW });
    const priced = priceOpenRouterReceipt(openCodeReceipt({ model: "openrouter/liquid/lfm-3-1.7b:free" }), NOW);
    expect(priced.costUsdExact).toBe("0.000000000");
    expect(priced.costStatus).toBe("estimated");
  });

  it("makes a model that is not in the list unpriced, not free", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW });
    const priced = priceOpenRouterReceipt(openCodeReceipt({ model: "openrouter/spike/uncatalogued-model" }), NOW);
    expect(priced.costStatus).toBe("unpriced");
    expect(priced.costUsd).toBeNull();
    expect(priced.costUsdExact).toBeNull();
  });

  it("makes usage unpriced when the list is stale", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: new Date(NOW.getTime() - 200 * HOUR) });
    expect(priceOpenRouterReceipt(openCodeReceipt(), NOW).costStatus).toBe("unpriced");
  });

  it("leaves the receipt as it is when pricing is off", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW, settings: { enabled: false } });
    const receipt = openCodeReceipt();
    expect(priceOpenRouterReceipt(receipt, NOW)).toBe(receipt);
  });

  it("leaves other billers, incomplete receipts and subscription use alone", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW });
    for (const receipt of [
      openCodeReceipt({ biller: "anthropic" }),
      openCodeReceipt({ complete: false }),
      openCodeReceipt({ billingType: "subscription" }),
    ]) expect(priceOpenRouterReceipt(receipt, NOW)).toBe(receipt);
  });

  it("keeps the version of a receipt it already priced", () => {
    setOpenRouterPricesForTests({ prices: PRICES, retrievedAt: NOW, version: "openrouter-v1" });
    const first = priceOpenRouterReceipt(openCodeReceipt(), NOW);
    setOpenRouterPricesForTests({ prices: { "anthropic/claude-sonnet-5": ["0.1", "0.1", "0.1", "0.1"] }, retrievedAt: NOW, version: "openrouter-v2" });
    expect(priceOpenRouterReceipt(first, NOW)).toBe(first);
  });
});
