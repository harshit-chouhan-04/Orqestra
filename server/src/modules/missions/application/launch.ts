import type { MissionEstimate, MissionPhase, MissionSettings } from "@paperclipai/shared";
import { orderNodes } from "../domain/execution.js";
import { canLaunch } from "../domain/state-machine.js";
import { MissionError, type MissionRecord, type MissionUnitOfWork } from "./ports.js";
import { missionSettingsOf } from "./reconcile.js";
import { approvedPlan, type ApprovedPlan } from "./staffing.js";

/**
 * Why an approved mission cannot be launched, as codes the UI explains.
 * Empty when Launch is available (or the mission is not approved).
 */
export function launchBlockers(mission: MissionRecord, plan: ApprovedPlan | null, settings: MissionSettings): string[] {
  if (!canLaunch(mission.phase as MissionPhase)) return [];
  const blockers: string[] = [];
  // An attached project's budget belongs to its owner; M2 does not raise it.
  if (mission.projectMode !== "created") blockers.push("mission_launch_attached_project");
  if (!plan) return [...blockers, "mission_plan_missing"];
  const estimate = mission.estimate as MissionEstimate | null;
  if (estimate?.capCheck?.withinCap === false) blockers.push("estimate_over_cap");
  for (const role of plan.roleViews) {
    if (role.staffing === "hire" && !role.resolvedModel) blockers.push(`role_model_unset:${role.roleKey}`);
    if (settings.requirePricedModelsForRoles && role.resolvedModel?.spendingClass === "unpriced") blockers.push(`role_unpriced:${role.roleKey}`);
  }
  return blockers;
}

export interface LaunchInput {
  companyId: string;
  missionId: string;
  expectedPhaseVersion: number;
  executionBudgetCents: number;
  acknowledgeUnpricedWork: boolean;
  userId: string | null;
  canManageBudgets: boolean;
  now: Date;
}

/**
 * Starts execution of an approved plan: records one row per role and node,
 * raises the mission project's lifetime hard stop to planning spend plus the
 * execution budget, and moves the mission to `staffing`. Launch is the
 * board's decision, so it raises the policy directly.
 */
export async function launchMission(uow: MissionUnitOfWork, input: LaunchInput): Promise<MissionRecord> {
  if (!input.canManageBudgets) {
    throw new MissionError("forbidden", "mission_budget_permission", "Launching a mission sets its execution budget and needs budget permission");
  }
  return uow.transaction(async (tx) => {
    const found = await tx.getMission(input.companyId, input.missionId);
    if (!found) throw new MissionError("not_found", "mission_not_found", "Mission not found");
    const mission = (await tx.lockMission(found.id))!;
    if (mission.phaseVersion !== input.expectedPhaseVersion) {
      throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read", { phaseVersion: mission.phaseVersion, phase: mission.phase });
    }
    if (!canLaunch(mission.phase as MissionPhase)) {
      throw new MissionError("conflict", "mission_not_approved", "Only a mission with an approved plan can be launched");
    }
    const settings = missionSettingsOf(mission);
    const plan = await approvedPlan(tx, mission);
    const blockers = launchBlockers(mission, plan, settings);
    if (blockers.length || !plan) {
      throw new MissionError("conflict", "mission_launch_blocked", "The mission cannot be launched yet", { blockers });
    }
    if (mission.executionBudgetCapCents !== null && input.executionBudgetCents > mission.executionBudgetCapCents) {
      throw new MissionError("invalid", "execution_budget_exceeds_cap",
        `The execution budget can be at most ${mission.executionBudgetCapCents} cents, the cap set for this mission`);
    }
    const estimate = mission.estimate as MissionEstimate | null;
    if (estimate?.completeness !== "complete" && !input.acknowledgeUnpricedWork) {
      throw new MissionError("invalid", "mission_unpriced_work_unacknowledged",
        "Some roles' cost is not known in advance and the execution budget does not cap them; acknowledge this to launch");
    }

    const spend = await tx.planningSpend(mission.companyId, mission.projectId, mission.strategistAgentId);
    const views = new Map(plan.roleViews.map((view) => [view.roleKey, view]));
    await tx.insertMissionRoles(plan.workforce.roles.map((role) => ({
      companyId: mission.companyId,
      missionId: mission.id,
      roleKey: role.roleKey,
      mode: role.staffing.mode,
      agentId: role.staffing.mode === "reuse" ? role.staffing.agentId : null,
      expectedSpendingClass: views.get(role.roleKey)?.resolvedModel?.spendingClass ?? null,
    })));
    await tx.insertMissionNodes(orderNodes(plan.graph).map((node, position) => ({
      companyId: mission.companyId,
      missionId: mission.id,
      nodeKey: node.key,
      kind: node.kind,
      roleKey: node.ownerRoleKey,
      position,
    })));
    await tx.updateProjectBudget(mission.companyId, mission.projectId, spend.spentWholeCents + input.executionBudgetCents,
      settings.executionRunReservationCents, input.userId);
    const next = await tx.compareAndSet(mission.id, mission.phaseVersion, {
      phase: "staffing",
      phaseEnteredAt: input.now,
      stopCode: null,
      resumePhase: null,
      executionBudgetCents: input.executionBudgetCents,
      launchSpendBaselineCents: spend.spentCents,
      launchedAt: input.now,
      launchedByUserId: input.userId,
      nextCheckAt: input.now,
    }, input.now);
    if (!next) throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read");
    await tx.logActivity({
      companyId: mission.companyId,
      actor: { type: "user", id: input.userId ?? "board" },
      action: "mission.launched",
      entity: { type: "mission", id: mission.id },
      issueId: mission.rootIssueId,
      details: {
        executionBudgetCents: input.executionBudgetCents,
        projectBudgetCents: spend.spentWholeCents + input.executionBudgetCents,
        acknowledgeUnpricedWork: input.acknowledgeUnpricedWork,
        completeness: estimate?.completeness ?? null,
      },
    });
    await tx.notify(mission.companyId, mission.id);
    return next;
  });
}
