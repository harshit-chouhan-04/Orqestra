import type {
  MissionExecutionView,
  MissionNodeView,
  MissionTeamRoleView,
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
  MissionRevisionView,
  MissionWorkType,
} from "@paperclipai/shared";
import type { MissionGraphStats } from "../domain/plan-validator.js";
import type { MissionPorts, MissionRecord } from "./ports.js";
import { briefOf, executionSpentCents, missionSettingsOf, planningSpentCents } from "./reconcile.js";
import { launchBlockers } from "./launch.js";
import { appliedRevisionId, approvedPlan, type ApprovedPlan } from "./staffing.js";
import type { RunningEstimate } from "./proposals.js";
import { diffPlans } from "../domain/revision.js";
import { canRequestChanges } from "../domain/state-machine.js";

export function missionSummary(mission: MissionRecord): MissionSummary {
  return {
    id: mission.id,
    companyId: mission.companyId,
    title: mission.title,
    parentMissionId: mission.parentMissionId,
    round: mission.round,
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
  const [strategist, spend, briefProposal, creditsUsed] = await Promise.all([
    ports.strategist(mission.companyId, mission.strategistApprovalId),
    ports.planningSpend(mission.companyId, mission.projectId, mission.strategistAgentId),
    ports.latestAcceptedProposal(mission.id, "brief"),
    ports.creditsUsed(mission.companyId, mission.projectId),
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
  const terminal = mission.phase === "completed" || mission.phase === "cancelled" || mission.phase === "failed";
  const plan = mission.phase === "approved" || mission.launchedAt ? await approvedPlan(ports, mission) : null;
  // Launch starts (or, once launched, applies) the current plan revision.
  const launchPlan = mission.phase === "approved" ? await approvedPlan(ports, mission, "proposed") : plan;
  const settings = missionSettingsOf(mission);
  const launched = await executionView(ports, mission, stored?.planRoles ?? [], plan?.workforce.roles.map((role) => ({ roleKey: role.roleKey, title: role.title })) ?? []);
  // A check's rework round also marks the work it sent back, which is what a person sees being redone.
  const reworkOfChecked = new Map<string, number>();
  for (const check of plan?.graph.nodes ?? []) {
    const round = launched.nodes.find((node) => node.nodeKey === check.key)?.reworkRound ?? 0;
    for (const key of check.verifiesNodeKeys ?? []) reworkOfChecked.set(key, Math.max(round, reworkOfChecked.get(key) ?? 0));
  }
  launched.nodes = launched.nodes.map((node) => ({ ...node, reworkRound: Math.max(node.reworkRound, reworkOfChecked.get(node.nodeKey) ?? 0) }));
  return {
    ...missionSummary(mission),
    prompt: mission.prompt,
    creditsUsedMicro: creditsUsed === null ? null : creditsUsed.toString(),
    goalId: mission.goalId,
    projectMode: mission.projectMode === "attached" || mission.projectMode === "continued" ? mission.projectMode : "created",
    rounds: await missionRounds(ports, mission),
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
      // This round's planning: project spend from its baseline (M3) up to launch, or up to now before launch.
      spentCents: planningSpentCents(mission, mission.launchSpendBaselineCents ?? spend.spentCents),
      includesUnpricedUsage: spend.includesUnpricedUsage,
      accountingPending: spend.accountingPending,
      softCap: mission.projectMode === "attached",
    },
    executionBudgetCapCents: mission.executionBudgetCapCents,
    openInteraction,
    currency: "USD",
    approvedAt: mission.approvedAt?.toISOString() ?? null,
    terminalAt: terminal ? (mission.completedAt ?? mission.cancelledAt ?? mission.phaseEnteredAt).toISOString() : null,
    ...launched,
    report: mission.phase === "completed" ? { documentKey: "report", issueId: mission.rootIssueId } : null,
    launchBlockers: launchBlockers(mission, launchPlan, settings),
    changeRequest: mission.changeRequest,
    replans: { count: mission.replanCount, max: settings.maxReplans },
    revisionPending: mission.phase === "approved" && mission.launchedAt !== null,
    canRequestChanges: canRequestChanges(mission.phase as MissionPhase, mission.launchedAt !== null),
    rework: { max: settings.maxReworkRounds },
    revision: await revisionView(ports, mission, plan, mission.phase === "approved" ? launchPlan : null),
  };
}

/**
 * M3 decision 8: what a revision changes, while it waits for approval or to be
 * applied. Null otherwise: during replanning the newest plan may be a rejected one.
 */
async function revisionView(
  ports: MissionPorts,
  mission: MissionRecord,
  running: ApprovedPlan | null,
  proposed: ApprovedPlan | null,
): Promise<MissionRevisionView | null> {
  if (!mission.launchedAt || (mission.phase !== "awaiting_approval" && mission.phase !== "approved")) return null;
  if (mission.planRevisionId === appliedRevisionId(mission)) return null;
  const current = running ?? await approvedPlan(ports, mission);
  const next = proposed ?? await approvedPlan(ports, mission, "proposed");
  if (!current || !next) return null;
  const diff = diffPlans(current, next);
  const nodeTitle = new Map([...current.graph.nodes, ...next.graph.nodes].map((node) => [node.key, node.title]));
  const roleTitle = new Map([...current.workforce.roles, ...next.workforce.roles].map((role) => [role.roleKey, role.title]));
  const nodes = (keys: string[]) => keys.map((nodeKey) => ({ nodeKey, title: nodeTitle.get(nodeKey) ?? nodeKey }));
  const roles = (keys: string[]) => keys.map((roleKey) => ({ roleKey, title: roleTitle.get(roleKey) ?? roleKey }));
  const stored = mission.estimate as (MissionEstimate & { running?: RunningEstimate | null }) | null;
  const before = stored?.running;
  const extraCents = stored?.completeness === "complete" && stored.pricedPortion && before?.completeness === "complete" && before.pricedPortion
    ? {
      lowCents: stored.pricedPortion.lowCents - before.pricedPortion.lowCents,
      expectedCents: stored.pricedPortion.expectedCents - before.pricedPortion.expectedCents,
      highCents: stored.pricedPortion.highCents - before.pricedPortion.highCents,
    }
    : null;
  return {
    keptCount: diff.kept.length,
    changed: nodes(diff.changed),
    added: nodes(diff.added),
    removed: nodes(diff.removed),
    newRoles: roles(diff.newRoles),
    droppedRoles: roles(diff.droppedRoles),
    extraCents,
  };
}

async function executionView(
  ports: MissionPorts,
  mission: MissionRecord,
  planRoles: MissionPlanRoleView[],
  titles: Array<{ roleKey: string; title: string }>,
): Promise<{ team: MissionTeamRoleView[]; nodes: MissionNodeView[]; execution: MissionExecutionView | null }> {
  if (!mission.launchedAt) return { team: [], nodes: [], execution: null };
  const [roles, nodes, spend, budgetPaused] = await Promise.all([
    ports.missionRoles(mission.id),
    ports.listMissionNodes(mission.companyId, mission.id),
    ports.planningSpend(mission.companyId, mission.projectId, null),
    ports.projectBudgetPaused(mission.companyId, mission.projectId),
  ]);
  const order = (roleKey: string) => {
    const index = titles.findIndex((entry) => entry.roleKey === roleKey);
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  const ordered = [...roles].sort((left, right) => order(left.roleKey) - order(right.roleKey));
  const team = await Promise.all(ordered.map(async (role): Promise<MissionTeamRoleView> => {
    const agent = role.agentId ? await ports.agentStaffing(mission.companyId, role.agentId) : null;
    return {
      roleKey: role.roleKey,
      title: titles.find((entry) => entry.roleKey === role.roleKey)?.title ?? role.roleKey,
      mode: role.mode,
      status: role.status,
      agentId: role.agentId,
      agentName: agent?.name ?? null,
      hireApprovalId: role.hireApprovalId,
      spendingClass: role.expectedSpendingClass ?? planRoles.find((entry) => entry.roleKey === role.roleKey)?.resolvedModel?.spendingClass ?? null,
      failureCode: role.failureCode as MissionTeamRoleView["failureCode"],
    };
  }));
  return {
    team,
    nodes: nodes.map((node) => ({
      nodeKey: node.nodeKey,
      title: node.title ?? node.nodeKey,
      kind: node.kind,
      roleKey: node.roleKey,
      issueId: node.issueId,
      identifier: node.identifier,
      status: node.issueId ? node.status : null,
      assigneeAgentId: node.assigneeAgentId,
      reworkRound: node.reworkRound,
    })),
    execution: {
      budgetCents: mission.executionBudgetCents ?? 0,
      spentCents: executionSpentCents(spend.spentCents, mission.launchSpendBaselineCents),
      includesUnpricedUsage: spend.includesUnpricedUsage,
      accountingPending: spend.accountingPending,
      budgetPaused,
      launchedAt: mission.launchedAt.toISOString(),
      completedAt: mission.completedAt?.toISOString() ?? null,
    },
  };
}

/**
 * M3 decision 17: the rounds of a request, oldest first: this round's
 * ancestors, this round, then its latest follow-ups. A completed round can
 * have several follow-ups when earlier ones were cancelled; the latest one is
 * the one that continues.
 */
async function missionRounds(ports: MissionPorts, mission: MissionRecord): Promise<MissionView["rounds"]> {
  const entry = (record: MissionRecord) => ({ id: record.id, round: record.round, phase: record.phase as MissionPhase, title: record.title });
  const earlier: MissionView["rounds"] = [];
  for (let parentId = mission.parentMissionId; parentId && earlier.length < 100;) {
    const parent = await ports.getMission(mission.companyId, parentId);
    if (!parent) break;
    earlier.unshift(entry(parent));
    parentId = parent.parentMissionId;
  }
  const rounds = [...earlier, entry(mission)];
  for (let current = (await ports.followUps(mission.companyId, mission.id)).at(-1); current && rounds.length < 200;) {
    rounds.push(entry(current));
    current = (await ports.followUps(mission.companyId, current.id)).at(-1);
  }
  return rounds;
}
