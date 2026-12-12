import type {
  MissionModelPreference,
  MissionModelTier,
  MissionResolvedModel,
  MissionSettings,
  MissionSpendingClass,
  MissionToolRequirement,
} from "@paperclipai/shared";

/** One harness/model the company could run, as the capability inventory sees it. */
export interface ModelCandidate {
  adapterType: string;
  model: string;
  /** The harness is enabled and available to the company. */
  available: boolean;
  /** The harness can authenticate (connected provider or local login). */
  providerReady: boolean;
  /** The harness supports tool use (all local coding harnesses do). */
  toolUse: boolean;
  /** The harness can execute code and use git in a workspace. */
  coding: boolean;
  /** Tier from model metadata, when known. */
  catalogTier: MissionModelTier | null;
  spendingClass: MissionSpendingClass;
  /** Blended price per million tokens in cents, when priced. */
  pricePerMillionCents: number | null;
  /** M2: the existing agent this model was seen on; a hire copies its credential bindings. */
  sourceAgentId?: string;
  /** M5: a shared AI connection open to every agent; a hire binds it in place of copied keys. */
  connection?: ModelConnection;
}

export interface ModelConnection {
  connectionId: string;
  grantId: string;
  provider: string;
  method: "subscription" | "api_key";
  name: string;
}

export type ModelResolution =
  | { resolved: MissionResolvedModel; reason: null }
  | { resolved: null; reason: "no_eligible_model" };

const CODING_TOOLS: readonly MissionToolRequirement[] = ["code_execution", "git"];
const SPENDING_RANK: Record<MissionSpendingClass, number> = { live_priced: 0, end_priced: 0, subscription: 1, unpriced: 2 };

/**
 * Picks a model for a role deterministically. Filters: availability, provider
 * readiness, tool support, then pricing (unpriced excluded when required).
 * Ranking: position in the tier preference list (company list replaces the
 * instance list per tier, already merged into `settings`), exact tier match,
 * priced before subscription before unpriced, cheaper first, then name.
 */
export function resolveModelForRole(
  input: { tier: MissionModelTier; requiresTools: readonly MissionToolRequirement[] },
  candidates: readonly ModelCandidate[],
  settings: Pick<MissionSettings, "modelPreferences" | "requirePricedModelsForRoles">,
): ModelResolution {
  const needsCoding = input.requiresTools.some((tool) => CODING_TOOLS.includes(tool));
  const eligible = candidates.filter((candidate) =>
    candidate.available
    && candidate.providerReady
    && (input.requiresTools.length === 0 || candidate.toolUse)
    && (!needsCoding || candidate.coding)
    && !(settings.requirePricedModelsForRoles && candidate.spendingClass === "unpriced"));
  if (!eligible.length) return { resolved: null, reason: "no_eligible_model" };
  const preferences = settings.modelPreferences[input.tier] ?? [];
  const preferenceRank = (candidate: ModelCandidate) => {
    const index = preferences.findIndex((entry: MissionModelPreference) =>
      entry.adapterType === candidate.adapterType && entry.model === candidate.model);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  const sorted = [...eligible].sort((left, right) =>
    preferenceRank(left) - preferenceRank(right)
    || Number(left.catalogTier !== input.tier) - Number(right.catalogTier !== input.tier)
    || SPENDING_RANK[left.spendingClass] - SPENDING_RANK[right.spendingClass]
    || (left.pricePerMillionCents ?? Number.MAX_SAFE_INTEGER) - (right.pricePerMillionCents ?? Number.MAX_SAFE_INTEGER)
    || left.adapterType.localeCompare(right.adapterType)
    || left.model.localeCompare(right.model));
  const best = sorted[0]!;
  const connection = best.connection ? { connectionId: best.connection.connectionId, name: best.connection.name, provider: best.connection.provider } : undefined;
  return { resolved: { adapterType: best.adapterType, model: best.model, spendingClass: best.spendingClass, ...(connection ? { connection } : {}) }, reason: null };
}
