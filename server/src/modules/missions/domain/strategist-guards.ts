import {
  MISSION_ALLOWED_STRATEGIST_SPENDING_CLASSES,
  type MissionRequirementCode,
  type MissionSettings,
  type MissionSpendingClass,
} from "@paperclipai/shared";

/** Adapters the Strategist may run on. `process` cannot be priced or limited. */
export const STRATEGIST_ADAPTER_TYPES = ["claude_local", "codex_local", "gemini_local", "opencode_local"] as const;

export type StrategistProvisioningState =
  | "not_provisioned"
  | "pending_approval"
  | "needs_setup"
  | "paused"
  | "ready";

export interface StrategistAgentFacts {
  id: string;
  status: string;
  lifecycleState: string;
  adapterType: string;
  adapterConfig: Record<string, unknown>;
  runtimeConfig: Record<string, unknown>;
}

export interface StrategistBudgetFacts {
  amount: number;
  hardStopEnabled: boolean;
  isActive: boolean;
  unpricedUsagePolicy: string;
}

export interface StrategistGuardInput {
  provisioning: StrategistProvisioningState;
  /** The hire approval missions requested, when one was rejected. */
  hireRejected: boolean;
  agent: StrategistAgentFacts | null;
  /** The agent's monthly `billed_cents` policy, if any. */
  monthlyPolicy: StrategistBudgetFacts | null;
  spendingClass: MissionSpendingClass | null;
  settings: MissionSettings;
}

/**
 * Every reason the Strategist cannot run a mission step now. Empty means all
 * six guards hold: budget, timeout, turns (claude), daily cost, concurrency,
 * and a spending class whose cost can be bounded.
 */
const PREPARING_LIFECYCLE_STATES: readonly string[] = ["preparing", "verifying", "resuming"];

export function strategistRequirements(input: StrategistGuardInput): MissionRequirementCode[] {
  if (input.provisioning === "not_provisioned") return [input.hireRejected ? "strategist_rejected" : "strategist_not_provisioned"];
  if (input.provisioning === "pending_approval") return ["strategist_pending_approval"];
  const agent = input.agent;
  if (!agent || agent.status === "terminated") return ["strategist_terminated"];
  const codes: MissionRequirementCode[] = [];
  if (input.provisioning === "needs_setup") codes.push("strategist_needs_setup");
  // A new or resuming agent reads as paused until the lifecycle driver makes it ready; that is a wait, not a pause.
  if (PREPARING_LIFECYCLE_STATES.includes(agent.lifecycleState)) codes.push("strategist_preparing");
  else if (input.provisioning === "paused" || agent.status === "paused") codes.push("strategist_paused");
  if (agent.adapterType === "paperclip_runner") {
    // The native runner offers no per-run timeout for local harnesses.
    codes.push("strategist_runtime_unsupported");
    return codes;
  }
  if (!(STRATEGIST_ADAPTER_TYPES as readonly string[]).includes(agent.adapterType)) {
    codes.push("strategist_runtime_unsupported");
    return codes;
  }
  if (!input.spendingClass || !MISSION_ALLOWED_STRATEGIST_SPENDING_CLASSES.includes(input.spendingClass)) {
    codes.push("strategist_model_unpriced");
  }
  const policy = input.monthlyPolicy;
  if (!policy || policy.amount <= 0 || !policy.isActive || !policy.hardStopEnabled || policy.unpricedUsagePolicy === "allow") {
    codes.push("strategist_budget_missing");
  }
  if (missingGuardKeys(agent, input.settings).length) codes.push("strategist_limits_missing");
  return codes;
}

export interface StrategistGuardPatch {
  adapterConfig: Record<string, unknown>;
  runtimeConfig: Record<string, unknown>;
}

type GuardKey = "timeoutSec" | "maxTurnsPerRun" | "maxDailyCostCents" | "maxConcurrentRuns";

function heartbeatOf(runtimeConfig: Record<string, unknown>): Record<string, unknown> {
  const heartbeat = runtimeConfig.heartbeat;
  return heartbeat && typeof heartbeat === "object" && !Array.isArray(heartbeat) ? heartbeat as Record<string, unknown> : {};
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

/** Guard keys that are absent or looser than the effective settings. */
export function missingGuardKeys(agent: Pick<StrategistAgentFacts, "adapterType" | "adapterConfig" | "runtimeConfig">, settings: MissionSettings): GuardKey[] {
  const missing: GuardKey[] = [];
  const timeout = positiveInt(agent.adapterConfig.timeoutSec);
  if (timeout === null || timeout > settings.strategistRunTimeoutSec) missing.push("timeoutSec");
  if (agent.adapterType === "claude_local") {
    const turns = positiveInt(agent.adapterConfig.maxTurnsPerRun);
    if (turns === null || turns > settings.strategistMaxTurnsPerRun) missing.push("maxTurnsPerRun");
  }
  const heartbeat = heartbeatOf(agent.runtimeConfig);
  const daily = positiveInt(heartbeat.maxDailyCostCents);
  if (daily === null || daily > settings.strategistMaxDailyCostCents) missing.push("maxDailyCostCents");
  const concurrency = positiveInt(heartbeat.maxConcurrentRuns);
  if (concurrency === null || concurrency > settings.strategistMaxConcurrentRuns) missing.push("maxConcurrentRuns");
  return missing;
}

/**
 * The configuration with only the missing or too-loose guard keys tightened.
 * Every other key is preserved, because configuration patches replace whole
 * objects.
 */
export function applyStrategistGuards(agent: StrategistAgentFacts, settings: MissionSettings): { patch: StrategistGuardPatch; applied: GuardKey[] } {
  const applied = missingGuardKeys(agent, settings);
  const adapterConfig = { ...agent.adapterConfig };
  const heartbeat = { ...heartbeatOf(agent.runtimeConfig) };
  for (const key of applied) {
    if (key === "timeoutSec") adapterConfig.timeoutSec = settings.strategistRunTimeoutSec;
    if (key === "maxTurnsPerRun") adapterConfig.maxTurnsPerRun = settings.strategistMaxTurnsPerRun;
    if (key === "maxDailyCostCents") heartbeat.maxDailyCostCents = settings.strategistMaxDailyCostCents;
    if (key === "maxConcurrentRuns") heartbeat.maxConcurrentRuns = settings.strategistMaxConcurrentRuns;
  }
  return { patch: { adapterConfig, runtimeConfig: { ...agent.runtimeConfig, heartbeat } }, applied };
}
