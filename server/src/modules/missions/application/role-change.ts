import type { MissionPhase, MissionPlanRoleView, MissionResolvedModel, MissionRoleOptions, MissionSpendingClass } from "@paperclipai/shared";
import { estimateMission } from "../domain/estimator.js";
import type { ModelCandidate } from "../domain/model-resolver.js";
import { fingerprintSpendingClass } from "../domain/agent-change.js";
import { acceptRoleAgent, readRoleAgents } from "./agent-changes.js";
import { MissionError, type MissionPorts, type MissionRecord, type MissionRoleRecord, type MissionUnitOfWork } from "./ports.js";
import { executionSpentCents } from "./reconcile.js";
import { approvedPlan } from "./staffing.js";

/** M6 decision 3: phases in which the board may change a role. */
const CHANGEABLE_PHASES: MissionPhase[] = ["executing", "blocked", "paused"];

/** Why a role cannot change now, or null when it can (live runs are checked on the change itself). */
export function roleChangeBlocker(mission: MissionRecord, role: Pick<MissionRoleRecord, "mode" | "status" | "agentId">): string | null {
  if (!mission.launchedAt || !CHANGEABLE_PHASES.includes(mission.phase as MissionPhase)) return "A role changes only while the mission runs, is blocked or is paused";
  // M6 decision 4: a mission changes only agents it hired.
  if (role.mode !== "hire") return "This agent was not hired by the mission; change it on its own page";
  if (role.status !== "ready" || !role.agentId) return "The role has no ready agent yet";
  return null;
}

const candidateView = (model: ModelCandidate) => ({
  adapterType: model.adapterType, model: model.model, spendingClass: model.spendingClass,
  connection: model.connection ? { connectionId: model.connection.connectionId, name: model.connection.name, provider: model.connection.provider } : null,
});

async function loadRole(ports: MissionPorts, companyId: string, missionId: string, roleKey: string) {
  const mission = await ports.getMission(companyId, missionId);
  if (!mission) throw new MissionError("not_found", "mission_not_found", "Mission not found");
  const role = (await ports.missionRoles(mission.id)).find((entry) => entry.roleKey === roleKey);
  if (!role) throw new MissionError("not_found", "mission_role_not_found", `The mission has no role "${roleKey}"`);
  return { mission, role };
}

/** M6 decision 3: the candidates and catalog skills a role can change to, from a fresh snapshot. */
export async function roleChangeOptions(ports: MissionPorts, companyId: string, missionId: string, roleKey: string, now: Date): Promise<MissionRoleOptions> {
  const { mission, role } = await loadRole(ports, companyId, missionId, roleKey);
  const reason = roleChangeBlocker(mission, role);
  const snapshot = await ports.capabilitySnapshot(companyId, mission.strategistAgentId, now);
  const current = (mission.estimate as { planRoles?: MissionPlanRoleView[] } | null)?.planRoles?.find((entry) => entry.roleKey === roleKey)?.resolvedModel ?? null;
  return {
    roleKey,
    canChange: reason === null,
    reason,
    current: {
      adapterType: current?.adapterType ?? null,
      model: current?.model ?? null,
      spendingClass: fingerprintSpendingClass(role.agentBillingFingerprint) ?? role.expectedSpendingClass,
      skills: role.skills ?? [],
    },
    models: snapshot.models.filter((model) => model.available && model.providerReady).map(candidateView),
    catalogSkills: snapshot.catalogSkills ?? [],
  };
}

export interface ChangeRoleInput {
  companyId: string;
  missionId: string;
  expectedPhaseVersion: number;
  roleKey: string;
  adapterType: string;
  model: string;
  connectionId: string | null;
  skills: string[];
  userId: string | null;
  canManageBudgets: boolean;
  now: Date;
}

/**
 * M6 decisions 3-4: moves a hired role's agent to another model candidate of
 * its harness and sets the catalog skills the mission added. The unfinished
 * work is estimated again and must fit what is left of the execution budget.
 * The agent edit is a lifecycle command, so it runs before the mission's
 * transaction; that transaction then records the role as accepted.
 */
export async function changeRole(uow: MissionUnitOfWork, input: ChangeRoleInput): Promise<MissionRecord> {
  const ports = uow.root;
  const { mission, role } = await loadRole(ports, input.companyId, input.missionId, input.roleKey);
  if (mission.phaseVersion !== input.expectedPhaseVersion) {
    throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read", { phaseVersion: mission.phaseVersion, phase: mission.phase });
  }
  const blocker = roleChangeBlocker(mission, role);
  if (blocker) throw new MissionError("conflict", "mission_role_not_changeable", blocker);
  if (await ports.agentHasLiveRun(mission.companyId, role.agentId!)) {
    throw new MissionError("conflict", "mission_role_agent_running", "The role's agent is running; change it once its run ends");
  }
  const snapshot = await ports.capabilitySnapshot(mission.companyId, mission.strategistAgentId, input.now);
  const candidate = snapshot.models.find((model) => model.available && model.providerReady && model.adapterType === input.adapterType
    && model.model === input.model && (model.connection?.connectionId ?? null) === input.connectionId);
  if (!candidate) throw new MissionError("invalid", "mission_model_unavailable", "That model is not available to this company now");
  const catalog = new Set((snapshot.catalogSkills ?? []).map((skill) => skill.id));
  const skills = [...new Set(input.skills)];
  const unknown = skills.find((skill) => !catalog.has(skill));
  if (unknown) throw new MissionError("invalid", "mission_skill_unknown", `Unknown catalog skill "${unknown}"`);
  if (candidate.spendingClass !== "subscription" && !input.canManageBudgets) {
    throw new MissionError("forbidden", "mission_budget_permission", "Moving a role to a model billed per use needs budget permission");
  }

  // The unfinished work, estimated with the role on its new model, must fit what is left.
  const resolved: MissionResolvedModel = { adapterType: candidate.adapterType, model: candidate.model, spendingClass: candidate.spendingClass,
    ...(candidate.connection ? { connection: { connectionId: candidate.connection.connectionId, name: candidate.connection.name, provider: candidate.connection.provider } } : {}) };
  const plan = await approvedPlan(ports, mission);
  if (plan) {
    const nodes = await ports.listMissionNodes(mission.companyId, mission.id);
    const finished = new Set(nodes.filter((node) => node.status === "done" || node.status === "cancelled").map((node) => node.nodeKey));
    const estimate = estimateMission({
      workforce: plan.workforce,
      graph: { ...plan.graph, nodes: plan.graph.nodes.filter((node) => !finished.has(node.key)) },
      roles: plan.roleViews.map((view) => ({ roleKey: view.roleKey, resolved: view.roleKey === role.roleKey ? resolved : view.resolvedModel })),
      price: ports.pricer,
      executionBudgetCapCents: null,
    });
    const spend = await ports.missionSpend(mission, null);
    const left = (mission.executionBudgetCents ?? 0) - Number(executionSpentCents(spend.spentCents, mission.launchSpendBaselineCents));
    const needed = estimate.pricedPortion?.expectedCents ?? 0;
    if (needed > left) {
      throw new MissionError("conflict", "mission_budget_raise_needed",
        "The rest of the work on this model needs more than the execution budget has left", { neededCents: needed, leftCents: Math.max(0, Math.floor(left)) });
    }
  }

  const changed = await ports.changeMissionAgent({
    companyId: mission.companyId, agentId: role.agentId!, adapterType: candidate.adapterType, model: candidate.model,
    connection: candidate.connection ?? null, sourceAgentId: candidate.sourceAgentId ?? null, expectedSpendingClass: candidate.spendingClass,
    addSkills: skills, removeSkills: (role.skills ?? []).filter((skill) => !skills.includes(skill)),
  });
  if (!changed.ok) throw new MissionError(changed.code === "mission_role_change_class" ? "conflict" : "invalid", changed.code, changed.detail);

  return uow.transaction(async (tx) => {
    const locked = (await tx.lockMission(mission.id))!;
    const reading = (await readRoleAgents(tx, locked)).find((entry) => entry.role.id === role.id);
    if (reading) await acceptRoleAgent(tx, reading, input.now, candidate.spendingClass as MissionSpendingClass);
    await tx.updateMissionRole(role.id, "ready", { skills }, input.now);
    const stored = (locked.estimate ?? null) as { planRoles?: MissionPlanRoleView[] } | null;
    const patch: Parameters<MissionPorts["compareAndSet"]>[2] = stored?.planRoles
      ? { estimate: { ...stored, planRoles: stored.planRoles.map((view) => view.roleKey === role.roleKey ? { ...view, resolvedModel: resolved } : view) } as never }
      : {};
    // A pass that saw the edit before it was recorded paused the mission for it; nothing is left to accept.
    if (locked.stopCode === "role_agent_changed" && !(await readRoleAgents(tx, locked)).some((entry) => entry.check.kind === "changed") && locked.resumePhase) {
      Object.assign(patch, { phase: locked.resumePhase, stopCode: null, resumePhase: null, phaseEnteredAt: input.now });
    }
    const next = (await tx.compareAndSet(locked.id, locked.phaseVersion, { ...patch, nextCheckAt: input.now }, input.now)) ?? locked;
    await tx.logActivity({
      companyId: mission.companyId,
      actor: { type: "user", id: input.userId ?? "board" },
      action: "mission.role_changed",
      entity: { type: "mission", id: mission.id },
      issueId: mission.rootIssueId,
      details: { roleKey: role.roleKey, agentId: role.agentId, adapterType: candidate.adapterType, model: candidate.model,
        connectionId: input.connectionId, spendingClass: candidate.spendingClass, skills },
    });
    await tx.notify(mission.companyId, mission.id);
    return next;
  });
}
