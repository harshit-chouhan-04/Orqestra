import type { MissionSpendingClass } from "@paperclipai/shared";

/** Whether the server's reviewed rate cards can price this provider/model. */
export type ModelPricingLookup = (provider: "anthropic" | "openai" | "openrouter", model: string | null) => boolean;

export interface SpendingClassInput {
  adapterType: string;
  adapterConfig: Record<string, unknown>;
  /** How a bound AI connection authenticates, when the agent uses one. */
  connectionMethod: "subscription" | "api_key" | null;
  /**
   * The agent runs on Orqestra's own key (`runtimeConfig.platformInference`).
   * The platform proxy records and prices each call, whatever the env says.
   */
  platformKey?: boolean;
}

/**
 * Predicts how a run's spend can be bounded, before the run, by applying the
 * same rules each adapter applies at execution time:
 * - claude_local: Bedrock -> metered, priced only at run end; ANTHROPIC_API_KEY
 *   -> priced per message; otherwise a subscription login.
 * - codex_local: OPENAI_API_KEY -> priced at turn end, but only when the biller
 *   is OpenAI itself (OpenRouter, a proxy or any other base URL is unpriced);
 *   otherwise a ChatGPT login.
 * - gemini_local: GEMINI_API_KEY / GOOGLE_API_KEY -> no rate card; otherwise a login.
 * - opencode_local: an `openrouter/<id>` model with OPENROUTER_API_KEY is priced
 *   from OpenRouter's list when the run ends, if the list has the model;
 *   anything else is unpriced, because OpenCode reports its own catalog's
 *   price, or 0 for a model it does not know.
 * - Orqestra's own key: the platform proxy prices each call as it is made.
 * Anything unrecognised is unpriced, so the Strategist refuses it.
 */
export function predictSpendingClass(input: SpendingClassInput, isPriced: ModelPricingLookup): MissionSpendingClass {
  if (input.platformKey) return "live_priced";
  const env = readEnvPresence(input.adapterConfig.env);
  const model = typeof input.adapterConfig.model === "string" && input.adapterConfig.model.trim()
    ? input.adapterConfig.model.trim()
    : null;
  const apiKey = (keys: string[]) => input.connectionMethod === "api_key" || keys.some((key) => env.has(key));
  switch (input.adapterType) {
    case "claude_local": {
      if (env.get("CLAUDE_CODE_USE_BEDROCK") === "1" || env.get("CLAUDE_CODE_USE_BEDROCK") === "true"
        || env.has("ANTHROPIC_BEDROCK_BASE_URL")) return "end_priced";
      if (apiKey(["ANTHROPIC_API_KEY"])) return isPriced("anthropic", model) ? "live_priced" : "unpriced";
      return "subscription";
    }
    case "codex_local": {
      const biller = openAiCompatibleBiller(env);
      if (biller === "openrouter") return "unpriced";
      if (apiKey(["OPENAI_API_KEY"]) && biller !== "openai") return "unpriced";
      if (apiKey(["OPENAI_API_KEY"])) return isPriced("openai", model) ? "end_priced" : "unpriced";
      return "subscription";
    }
    case "opencode_local":
      return model?.startsWith("openrouter/") && env.has("OPENROUTER_API_KEY") && isPriced("openrouter", model)
        ? "end_priced"
        : "unpriced";
    case "gemini_local":
      return apiKey(["GEMINI_API_KEY", "GOOGLE_API_KEY"]) ? "unpriced" : "subscription";
    default:
      return "unpriced";
  }
}

/**
 * Mirrors `inferOpenAiCompatibleBiller` in adapter-utils (kept pure here; the
 * parity test pins the two together). A base URL held in a secret cannot be
 * read before the run, so it counts as an unknown endpoint.
 */
function openAiCompatibleBiller(env: Map<string, string | true>): "openai" | "openrouter" | "unknown" {
  if (env.has("OPENROUTER_API_KEY")) return "openrouter";
  const base = env.get("OPENAI_BASE_URL") ?? env.get("OPENAI_API_BASE") ?? env.get("OPENAI_API_BASE_URL");
  if (base === undefined) return "openai";
  if (base === true) return "unknown";
  try {
    const url = new URL(base);
    if (url.protocol === "https:" && url.hostname === "openrouter.ai") return "openrouter";
    return url.protocol === "https:" && url.hostname === "api.openai.com" ? "openai" : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Which env keys are set. A plain value keeps its text (for flags such as
 * CLAUDE_CODE_USE_BEDROCK); a secret reference counts as set without a value.
 */
export function readEnvPresence(raw: unknown): Map<string, string | true> {
  const result = new Map<string, string | true>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return result;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === "string") {
      if (value.trim()) result.set(key, value.trim());
    } else if (value && typeof value === "object") {
      const entry = value as Record<string, unknown>;
      if (entry.type === "plain") {
        if (typeof entry.value === "string" && entry.value.trim()) result.set(key, entry.value.trim());
      } else if (typeof entry.type === "string") {
        result.set(key, true);
      }
    }
  }
  return result;
}

/** What a finished run's cost events show about how it was billed. */
export interface ObservedRunBilling {
  unpricedMeteredEvents: number;
  pricedMeteredEvents: number;
  subscriptionEvents: number;
}

/** A run that recorded unpriced metered usage disproves any priced prediction. */
export function observedBillingContradicts(predicted: MissionSpendingClass, observed: ObservedRunBilling): boolean {
  if (observed.unpricedMeteredEvents > 0) return predicted !== "unpriced";
  if (predicted === "subscription") return observed.pricedMeteredEvents > 0;
  return false;
}
