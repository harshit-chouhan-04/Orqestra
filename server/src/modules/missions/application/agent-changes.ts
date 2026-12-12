import type { MissionAgentChange, MissionPhase, MissionSpendingClass } from "@paperclipai/shared";
import { checkRoleAgent, type RoleAgentCheck } from "../domain/agent-change.js";
import type { AgentBillingNow, MissionPorts, MissionRecord, MissionRoleRecord } from "./ports.js";

/** Phases with staffed roles whose agents the mission watches (M6 decision 1). */
const WATCHED_PHASES: MissionPhase[] = ["staffing", "executing", "replanning", "paused", "blocked"];

export interface RoleAgentReading {
  role: MissionRoleRecord;
  billing: AgentBillingNow;
  check: RoleAgentCheck;
}

/**
 * M6 decision 1: compares each ready role's agent with what the mission last
 * accepted. A role whose agent is gone is left to staffing.
 */
export async function readRoleAgents(ports: MissionPorts, mission: MissionRecord): Promise<RoleAgentReading[]> {
  if (!mission.launchedAt || !WATCHED_PHASES.includes(mission.phase as MissionPhase)) return [];
  const roles = (await ports.missionRoles(mission.id)).filter((role) => role.status === "ready" && role.agentId);
  if (!roles.length) return [];
  const billing = await ports.agentBillingNow(mission.companyId, roles.map((role) => role.agentId!));
  return roles.flatMap((role) => {
    const now = billing.get(role.agentId!);
    return now ? [{ role, billing: now, check: checkRoleAgent(role.agentBillingFingerprint, now) }] : [];
  });
}

/** The changes that pause the mission, as the mission page shows them. */
export function agentChangesOf(readings: readonly RoleAgentReading[]): MissionAgentChange[] {
  return readings.flatMap(({ role, check }) => check.kind === "changed" ? [{
    roleKey: role.roleKey, agentId: role.agentId!, fromClass: check.fromClass, toClass: check.toClass,
    // M6 decision 4: a mission changes only agents it hired. S32: Undo needs the revision it recorded.
    canUndo: role.mode === "hire" && role.agentConfigRevisionId !== null,
  }] : []);
}

/** Records the agent as the mission accepts it now; `expectedSpendingClass` too when the class changed. */
export async function acceptRoleAgent(ports: MissionPorts, reading: RoleAgentReading, now: Date, newClass?: MissionSpendingClass): Promise<void> {
  await ports.updateMissionRole(reading.role.id, "ready", {
    agentBillingFingerprint: reading.billing.fingerprint,
    agentConfigRevisionId: reading.billing.latestRevisionId,
    ...(newClass ? { expectedSpendingClass: newClass } : {}),
  }, now);
}
