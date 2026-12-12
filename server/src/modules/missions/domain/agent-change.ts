import { MISSION_SPENDING_CLASSES, type MissionSpendingClass } from "@paperclipai/shared";
import { canonicalJson } from "./render.js";

/**
 * M6 decision 1 (amended by S31): what decides how an agent is billed, and its
 * skills. A rename, a new title or a budget edit change the agent's
 * configuration revision but none of this, so they are not mission events.
 */
export interface AgentBillingState {
  adapterType: string;
  model: string | null;
  aiConnection: { provider: string | null; method: string | null; mode: string | null; connectionId: string | null } | null;
  platformInference: boolean;
  skills: string[];
  spendingClass: MissionSpendingClass;
}

export function agentBillingFingerprint(state: AgentBillingState): string {
  return canonicalJson({ ...state, skills: [...state.skills].sort() });
}

/** The class a stored fingerprint recorded, or null for a fingerprint this code cannot read. */
export function fingerprintSpendingClass(fingerprint: string | null): MissionSpendingClass | null {
  if (!fingerprint) return null;
  try {
    const value = (JSON.parse(fingerprint) as { spendingClass?: unknown }).spendingClass;
    return (MISSION_SPENDING_CLASSES as readonly unknown[]).includes(value) ? value as MissionSpendingClass : null;
  } catch {
    return null;
  }
}

export type RoleAgentCheck =
  /** First look at this role's agent: record it. */
  | { kind: "baseline" }
  /** Edited, but billed as before: record it and log the edit. */
  | { kind: "edited" }
  /** Billed differently now: the mission pauses until a person accepts or undoes it. */
  | { kind: "changed"; fromClass: MissionSpendingClass | null; toClass: MissionSpendingClass }
  | { kind: "same" };

export function checkRoleAgent(stored: string | null, current: { fingerprint: string; spendingClass: MissionSpendingClass }): RoleAgentCheck {
  if (stored === null) return { kind: "baseline" };
  if (stored === current.fingerprint) return { kind: "same" };
  const fromClass = fingerprintSpendingClass(stored);
  if (fromClass === current.spendingClass) return { kind: "edited" };
  return { kind: "changed", fromClass, toClass: current.spendingClass };
}
