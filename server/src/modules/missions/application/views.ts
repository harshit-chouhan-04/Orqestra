import type {
  MissionBillingMismatch,
  MissionExecutionView,
  MissionNodeView,
  MissionTeamRoleView,
  MissionComplexityTier,
  MissionDigest,
  MissionEstimate,
  MissionListPage,
  MissionListQuery,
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
import { missionDeliverables } from "./deliverables.js";
import type { MissionGraphStats } from "../domain/plan-validator.js";
import { MissionError, type MissionDigestFacts, type MissionPorts, type MissionRecord } from "./ports.js";
import { briefOf, executionSpentCents, missionSettingsOf, planningSpentCents } from "./reconcile.js";
import { launchBlockers } from "./launch.js";
import { appliedRevisionId, approvedPlan, type ApprovedPlan } from "./staffing.js";
import type { RunningEstimate } from "./proposals.js";
import { diffPlans } from "../domain/revision.js";
import { agentChangesOf, readRoleAgents } from "./agent-changes.js";
import { roleChangeBlocker } from "./role-change.js";
import { canRequestChanges } from "../domain/state-machine.js";

export function missionSummary(mission: MissionRecord, digest: MissionDigest): MissionSummary {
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
    digest,
  };
}

const ACTIVE_STEP_STATUSES = new Set(["in_progress", "in_review"]);
const DEFAULT_LIST_LIMIT = 50;
const CURSOR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * M4 decisions 13 and 15: a page of missions, newest first, each with its
 * digest. The page and its digests take a fixed number of queries. The cursor
 * is the last mission of the previous page.
 */
export async function missionListPage(ports: MissionPorts, companyId: string, query: MissionListQuery): Promise<MissionListPage> {
  if (query.cursor !== undefined && !CURSOR.test(query.cursor)) {
    throw new MissionError("invalid", "mission_list_cursor_invalid", "The list cursor is not valid");
  }
  const limit = query.limit ?? DEFAULT_LIST_LIMIT;
  const [rows, counts] = await Promise.all([
    ports.listMissionPage(companyId, { state: query.state, q: query.q, afterId: query.cursor, limit: limit + 1 }),
    ports.countMissionStates(companyId, query.q),
  ]);
  const page = rows.slice(0, limit);
  const facts = await ports.missionDigestFacts(companyId, page);
  const empty: MissionDigestFacts = { missionSpentCents: "0", budgetPaused: false, roles: [], nodes: [], pendingConfirmations: 0 };
  return {
    items: page.map((mission) => missionSummary(mission, buildMissionDigest(mission, facts.get(mission.id) ?? empty))),
    nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
    counts,
  };
}

/**
 * M4 decision 13: the one place a mission's digest is built. The list and the
 * full view both call it, so a card and its page cannot disagree.
 */
export function buildMissionDigest(mission: MissionRecord, facts: MissionDigestFacts): MissionDigest {
  const launched = mission.launchedAt !== null;
  const phase = mission.phase as MissionPhase;
  const nodes = launched ? facts.nodes.map((node) => ({ ...node, status: node.issueId ? node.status : null })) : [];
  const roles = launched ? facts.roles : [];
  const active = nodes.filter((node) => node.status !== null && ACTIVE_STEP_STATUSES.has(node.status));
  // The same arithmetic as the view's planning and execution spend.
  const planning = planningSpentCents(mission, mission.launchSpendBaselineCents ?? facts.missionSpentCents);
  const execution = launched ? executionSpentCents(facts.missionSpentCents, mission.launchSpendBaselineCents) : "0";
  return {
    openInteraction: phase === "clarifying" && mission.clarificationInteractionId
      ? "ask_user_questions"
      : phase === "awaiting_approval" && mission.approvalInteractionId ? "request_confirmation" : null,
    revision: launched && (phase === "awaiting_approval" || phase === "approved") && mission.planRevisionId !== appliedRevisionId(mission),
    revisionPending: phase === "approved" && launched,
    stopCode: (mission.stopCode as MissionStopCode | null) ?? null,
    requirementCodes: mission.requirementCodes as MissionRequirementCode[],
    terminal: phase === "completed" || phase === "cancelled" || phase === "failed",
    launched,
    budgetPaused: launched && facts.budgetPaused,
    team: {
      total: roles.length,
      ready: roles.filter((role) => role.status === "ready").length,
      awaitingApproval: roles.filter((role) => role.status === "awaiting_approval").length,
    },
    steps: {
      total: nodes.length,
      withTask: nodes.filter((node) => node.issueId !== null).length,
      done: nodes.filter((node) => node.status === "done").length,
      active: active.length,
      blocked: nodes.filter((node) => node.status === "blocked").length,
      activeTitle: active.length === 1 ? active[0]!.title : null,
    },
    spentCents: String(Math.round((Number(planning) + Number(execution)) * 1_000_000) / 1_000_000),
    pendingConfirmations: launched ? facts.pendingConfirmations : 0,
  };
}

type StoredEstimate = MissionEstimate & { planRoles?: MissionPlanRoleView[]; planStats?: MissionGraphStats };

export async function missionView(ports: MissionPorts, mission: MissionRecord): Promise<MissionView> {
  const [strategist, spend, briefProposal, creditsUsed] = await Promise.all([
    ports.strategist(mission.companyId, mission.strategistApprovalId),
    ports.missionSpend(mission, mission.strategistAgentId),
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
  const pendingConfirmations = (await ports.pendingConfirmations(mission.companyId, [mission.id]))
    .map(({ missionId: _missionId, ...confirmation }) => confirmation);
  const digest = buildMissionDigest(mission, {
    missionSpentCents: spend.spentCents,
    budgetPaused: launched.execution?.budgetPaused ?? false,
    roles: launched.team,
    nodes: launched.nodes,
    pendingConfirmations: pendingConfirmations.length,
  });
  return {
    ...missionSummary(mission, digest),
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
    inputsHeldUntil: mission.inputsHeldUntil?.toISOString() ?? null,
    billingMismatch: await billingMismatchView(ports, mission),
    agentChanges: mission.stopCode === "role_agent_changed" ? agentChangesOf(await readRoleAgents(ports, mission)) : [],
    pendingConfirmations,
    deliverables: await missionDeliverables(ports, mission),
  };
}

/** M5: the contradiction that paused the mission, until a person resumes it. */
async function billingMismatchView(ports: MissionPorts, mission: MissionRecord): Promise<MissionBillingMismatch | null> {
  const check = await ports.openBillingMismatch(mission.id);
  if (!check?.expectedClass) return null;
  const role = (await ports.missionRoles(mission.id)).find((entry) => entry.agentId === check.agentId);
  return {
    runId: check.runId, agentId: check.agentId, roleKey: role?.roleKey ?? null, expectedClass: check.expectedClass,
    observed: check.observed, checkedAt: check.checkedAt.toISOString(),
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
    ports.missionSpend(mission, null),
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
      skills: role.skills ?? [],
      canChange: roleChangeBlocker(mission, role) === null,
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
