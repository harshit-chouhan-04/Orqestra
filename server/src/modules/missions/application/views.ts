import type {
  MissionComplexityTier,
  MissionEstimate,
  MissionPhase,
  MissionPlanRoleView,
  MissionRequirementCode,
  MissionResumePhase,
  MissionStep,
  MissionStopCode,
  MissionSummary,
  MissionView,
  MissionWorkType,
} from "@paperclipai/shared";
import type { MissionGraphStats } from "../domain/plan-validator.js";
import type { MissionPorts, MissionRecord } from "./ports.js";
import { briefOf } from "./reconcile.js";

export function missionSummary(mission: MissionRecord): MissionSummary {
  return {
    id: mission.id,
    companyId: mission.companyId,
    title: mission.title,
    phase: mission.phase as MissionPhase,
    phaseVersion: mission.phaseVersion,
    rootIssueId: mission.rootIssueId,
    projectId: mission.projectId,
    createdAt: mission.createdAt.toISOString(),
    updatedAt: mission.updatedAt.toISOString(),
  };
}

type StoredEstimate = MissionEstimate & { planRoles?: MissionPlanRoleView[]; planStats?: MissionGraphStats };

export async function missionView(ports: MissionPorts, mission: MissionRecord): Promise<MissionView> {
  const [strategist, spend, briefProposal] = await Promise.all([
    ports.strategist(mission.companyId, mission.strategistApprovalId),
    ports.planningSpend(mission.companyId, mission.projectId, mission.strategistAgentId),
    ports.latestAcceptedProposal(mission.id, "brief"),
  ]);
  const brief = briefOf(briefProposal?.payload);
  const stored = mission.estimate as StoredEstimate | null;
  const estimate: MissionEstimate | null = stored
    ? (({ planRoles: _roles, planStats: _stats, ...rest }) => rest)(stored)
    : null;
  const openInteraction = mission.phase === "clarifying" && mission.clarificationInteractionId
    ? { id: mission.clarificationInteractionId, kind: "ask_user_questions" }
    : mission.phase === "awaiting_approval" && mission.approvalInteractionId
      ? { id: mission.approvalInteractionId, kind: "request_confirmation" }
      : null;
  const terminal = mission.phase === "approved" || mission.phase === "cancelled" || mission.phase === "failed";
  return {
    ...missionSummary(mission),
    prompt: mission.prompt,
    goalId: mission.goalId,
    projectMode: mission.projectMode === "attached" ? "attached" : "created",
    resumePhase: mission.resumePhase as MissionResumePhase | null,
    stop: mission.stopCode ? { code: mission.stopCode as MissionStopCode, detail: null } : null,
    requirements: (mission.requirementCodes as MissionRequirementCode[]).map((code) => ({
      code,
      approvalId: code === "strategist_pending_approval" || code === "strategist_rejected" ? mission.strategistApprovalId : null,
      agentId: mission.strategistAgentId,
    })),
    strategist: { agentId: strategist.agent?.id ?? mission.strategistAgentId, status: strategist.provisioning, spendingClass: strategist.spendingClass },
    step: {
      name: mission.currentStep as MissionStep | null,
      sequence: mission.stepSequence,
      attempts: mission.stepAttempts,
      issueId: mission.currentStepIssueId,
    },
    brief: brief && mission.briefRevisionId
      ? { revisionId: mission.briefRevisionId, workType: brief.workType as MissionWorkType, complexityTier: brief.complexityTier as MissionComplexityTier }
      : null,
    plan: stored?.planRoles && mission.planRevisionId
      ? {
        revisionId: mission.planRevisionId,
        roles: stored.planRoles,
        newHireCount: stored.planRoles.filter((role) => role.staffing === "hire").length,
        nodeCount: stored.planStats?.nodeCount ?? stored.totalNodeCount,
        criticalPathEffort: stored.planStats?.criticalPathEffort ?? 0,
        maxParallel: stored.planStats?.maxParallel ?? 0,
      }
      : null,
    estimate,
    planning: {
      currency: "USD",
      budgetCents: mission.planningBudgetCents,
      spentCents: spend.spentCents,
      includesUnpricedUsage: spend.includesUnpricedUsage,
      accountingPending: spend.accountingPending,
      softCap: mission.projectMode === "attached",
    },
    executionBudgetCapCents: mission.executionBudgetCapCents,
    openInteraction,
    currency: "USD",
    approvedAt: mission.approvedAt?.toISOString() ?? null,
    terminalAt: terminal ? (mission.approvedAt ?? mission.cancelledAt ?? mission.phaseEnteredAt).toISOString() : null,
  };
}
