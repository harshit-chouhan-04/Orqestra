import type {
  MissionEffortSize,
  MissionEstimate,
  MissionEstimateExclusionReason,
  MissionGraph,
  MissionNodeKind,
  MissionResolvedModel,
  MissionWorkforceProposal,
} from "@paperclipai/shared";

export const MISSION_ESTIMATOR_VERSION = "token-profile-1";

/** Tokens one run of a node is expected to use, by effort (production work). */
const EFFORT_TOKENS: Record<MissionEffortSize, { input: number; output: number }> = {
  XS: { input: 40_000, output: 4_000 },
  S: { input: 120_000, output: 10_000 },
  M: { input: 300_000, output: 25_000 },
  L: { input: 700_000, output: 50_000 },
  XL: { input: 1_500_000, output: 100_000 },
};
// A publish node reads one deliverable and makes one tool call.
const KIND_FACTOR: Record<MissionNodeKind, number> = { production: 1, verification: 0.6, coordination: 0.4, publish: 0.3 };
/** Review rounds and retries: a node rarely finishes in one run. */
const RUN_MULTIPLIER = 1.5;
const CONTINGENCY = 1.2;
const LOW_FACTOR = 0.6;
const HIGH_FACTOR = 1.8;

export interface NodeTokenProfile { inputTokens: number; outputTokens: number }

export function nodeTokenProfile(kind: MissionNodeKind, effort: MissionEffortSize): NodeTokenProfile {
  const base = EFFORT_TOKENS[effort];
  const factor = KIND_FACTOR[kind] * RUN_MULTIPLIER;
  return { inputTokens: Math.round(base.input * factor), outputTokens: Math.round(base.output * factor) };
}

/** Prices synthetic usage on a resolved model; null when no rate card applies. */
export type TokenPricer = (model: MissionResolvedModel, usage: NodeTokenProfile) => number | null;

export interface RoleResolution {
  roleKey: string;
  resolved: MissionResolvedModel | null;
}

/**
 * Estimates execution cost in USD cents. A node is priced only when its owner
 * resolves to a metered model with a rate card; every other node is listed as
 * an exclusion, and the result is `partial` or `unavailable`, never a total.
 */
export function estimateMission(input: {
  workforce: MissionWorkforceProposal;
  graph: MissionGraph;
  roles: readonly RoleResolution[];
  price: TokenPricer;
  executionBudgetCapCents: number | null;
}): MissionEstimate {
  const resolution = new Map(input.roles.map((role) => [role.roleKey, role.resolved]));
  let expected = 0;
  let pricedNodeCount = 0;
  const exclusions = new Map<string, { roleKey: string; reason: MissionEstimateExclusionReason; nodeKeys: string[]; model: string | null }>();
  for (const node of input.graph.nodes) {
    const model = resolution.get(node.ownerRoleKey) ?? null;
    let reason: MissionEstimateExclusionReason | null = null;
    let cents: number | null = null;
    if (!model) reason = "no_eligible_model";
    else if (model.spendingClass === "subscription") reason = "subscription";
    else if (model.spendingClass === "unpriced") reason = "unpriced";
    else {
      cents = input.price(model, nodeTokenProfile(node.kind, node.effort));
      if (cents === null) reason = "unpriced";
    }
    if (reason) {
      const key = `${node.ownerRoleKey}:${reason}`;
      const entry = exclusions.get(key) ?? { roleKey: node.ownerRoleKey, reason, nodeKeys: [], model: model?.model ?? null };
      entry.nodeKeys.push(node.key);
      exclusions.set(key, entry);
      continue;
    }
    expected += cents!;
    pricedNodeCount += 1;
  }
  const totalNodeCount = input.graph.nodes.length;
  const completeness = pricedNodeCount === totalNodeCount ? "complete" : pricedNodeCount === 0 ? "unavailable" : "partial";
  const expectedCents = Math.ceil(expected * CONTINGENCY);
  const pricedPortion = pricedNodeCount
    ? { lowCents: Math.floor(expectedCents * LOW_FACTOR), expectedCents, highCents: Math.ceil(expectedCents * HIGH_FACTOR) }
    : null;
  const cap = input.executionBudgetCapCents;
  return {
    currency: "USD",
    estimatorVersion: MISSION_ESTIMATOR_VERSION,
    completeness,
    pricedNodeCount,
    totalNodeCount,
    pricedPortion,
    exclusions: [...exclusions.values()],
    capCheck: cap === null ? null : {
      capCents: cap,
      withinCap: (pricedPortion?.expectedCents ?? 0) <= cap,
      pricedPortionOnly: completeness !== "complete",
    },
  };
}

/** How the estimate must be described: a partial estimate is never a total. */
export function describeEstimate(estimate: MissionEstimate): string {
  const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  const range = estimate.pricedPortion
    ? `${usd(estimate.pricedPortion.lowCents)}–${usd(estimate.pricedPortion.highCents)} (expected ${usd(estimate.pricedPortion.expectedCents)})`
    : "";
  const excluded = estimate.totalNodeCount - estimate.pricedNodeCount;
  if (estimate.completeness === "complete") return `Estimated execution cost: ${range}`;
  if (estimate.completeness === "partial") {
    return `Partial estimate (priced portion only): ${range}. Excludes ${excluded} of ${estimate.totalNodeCount} tasks whose models are unpriced, subscription-billed or unresolved.`;
  }
  return "No cost estimate available: no task in this plan runs on a priced model.";
}
