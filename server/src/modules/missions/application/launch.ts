import type { MissionEstimate, MissionPhase, MissionSettings } from "@paperclipai/shared";
import { nodeBlockerKeys, nodeIssueDescription, nodeIssueTitle, orderNodes } from "../domain/execution.js";
import { diffPlans, isFrozen } from "../domain/revision.js";
import { canLaunch } from "../domain/state-machine.js";
import { MissionError, type MissionPatch, type MissionPorts, type MissionRecord, type MissionUnitOfWork } from "./ports.js";
import { missionSettingsOf } from "./reconcile.js";
import { approvedPlan, publishToolFor, type ApprovedPlan } from "./staffing.js";

/**
 * Why an approved mission cannot be launched, as codes the UI explains.
 * Empty when Launch is available (or the mission is not approved).
 */
export function launchBlockers(mission: MissionRecord, plan: ApprovedPlan | null, settings: MissionSettings): string[] {
  if (!canLaunch(mission.phase as MissionPhase)) return [];
  const blockers: string[] = [];
  // M4 decisions 5 and 6: an attached project's hard stop is added to, never replaced, and Launch
  // already needs budget permission, which covers a project budget edit. So attach needs no blocker.
  if (!plan) return [...blockers, "mission_plan_missing"];
  const estimate = mission.estimate as MissionEstimate | null;
  if (estimate?.capCheck?.withinCap === false) blockers.push("estimate_over_cap");
  for (const role of plan.roleViews) {
    if (role.staffing === "hire" && !role.resolvedModel) blockers.push(`role_model_unset:${role.roleKey}`);
    if (settings.requirePricedModelsForRoles && role.resolvedModel?.spendingClass === "unpriced") blockers.push(`role_unpriced:${role.roleKey}`);
  }
  return blockers;
}

/**
 * M4 decision 5: adds to an attached project's lifetime hard stop. The new
 * amount is max(current amount, project spend) + `addCents` (S17: an overspent
 * project must end up with room), or spend + `addCents` when it has no stop.
 * Never lowers it. Logged on the project, naming the mission.
 */
export async function raiseAttachedProjectBudget(
  tx: MissionPorts,
  mission: MissionRecord,
  input: { addCents: number; executionBudgetCents: number; userId: string | null },
): Promise<number | null> {
  if (mission.projectMode !== "attached" || input.addCents <= 0) return null;
  const [current, project] = await Promise.all([
    tx.projectBudgetAmount(mission.companyId, mission.projectId),
    tx.planningSpend(mission.companyId, mission.projectId, null),
  ]);
  const toCents = Math.max(current ?? 0, project.spentWholeCents) + input.addCents;
  await tx.setAttachedProjectBudget(mission.companyId, mission.projectId, toCents, input.userId);
  await tx.logActivity({
    companyId: mission.companyId,
    actor: { type: "user", id: input.userId ?? "board" },
    action: "mission.project_budget_raised",
    entity: { type: "project", id: mission.projectId },
    issueId: mission.rootIssueId,
    details: { missionId: mission.id, fromCents: current, toCents, addedCents: input.addCents, executionBudgetCents: input.executionBudgetCents },
  });
  return toCents;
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
  const outcome = await uow.transaction(async (tx): Promise<{ next: MissionRecord; stale: string[]; wake: string[] }> => {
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
    const plan = await approvedPlan(tx, mission, "proposed");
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

    // M3: once launched, Launch applies the approved revision.
    if (mission.launchedAt) return applyRevision(tx, mission, plan, input, settings);

    const spend = await tx.missionSpend(mission, mission.strategistAgentId);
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
    // M6 decision 8 (S36): a round that continues an imported mission takes its done work as done; those nodes get no new task.
    if (mission.roundKind === "continue" && mission.parentMissionId) {
      // A task belongs to one node, so the done task moves from the imported node to this round's.
      const importedDone = new Map((await tx.listMissionNodes(mission.companyId, mission.parentMissionId))
        .flatMap((node) => node.issueId && node.status === "done" ? [[node.nodeKey, node] as const] : []));
      for (const node of await tx.listMissionNodes(mission.companyId, mission.id)) {
        const done = importedDone.get(node.nodeKey);
        if (done) await tx.moveNodeIssue(done.id, node.id, done.issueId!);
      }
    }
    const projectBudgetCents = mission.projectMode === "attached"
      ? await raiseAttachedProjectBudget(tx, mission, { addCents: input.executionBudgetCents, executionBudgetCents: input.executionBudgetCents, userId: input.userId })
      : spend.spentWholeCents + input.executionBudgetCents;
    if (mission.projectMode !== "attached") {
      await tx.updateProjectBudget(mission.companyId, mission.projectId, projectBudgetCents!, settings.executionRunReservationCents, input.userId);
    }
    const next = await tx.compareAndSet(mission.id, mission.phaseVersion, {
      phase: "staffing",
      phaseEnteredAt: input.now,
      stopCode: null,
      resumePhase: null,
      executionBudgetCents: input.executionBudgetCents,
      launchSpendBaselineCents: spend.spentCents,
      launchedAt: input.now,
      launchedByUserId: input.userId,
      appliedPlanRevisionId: mission.planRevisionId,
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
        projectBudgetCents,
        acknowledgeUnpricedWork: input.acknowledgeUnpricedWork,
        completeness: estimate?.completeness ?? null,
      },
    });
    await tx.notify(mission.companyId, mission.id);
    return { next, stale: [], wake: [] };
  });
  if (outcome.stale.length) {
    throw new MissionError("conflict", "mission_revision_stale",
      "Some steps the revision changes or removes started meanwhile, so the plan is being revised again", { nodeKeys: outcome.stale, phase: outcome.next.phase });
  }
  for (const issueId of outcome.wake) await uow.root.wakeAssignee(outcome.next.companyId, issueId);
  return outcome.next;
}

/**
 * M3 decisions 9–11: applies an approved revision to a launched mission in one
 * pass. The tasks of changed and removed nodes are locked first, so a checkout
 * waits for this pass; if one of them started since the revision was planned,
 * nothing is applied and the mission goes back to replanning (decision 10).
 */
async function applyRevision(
  tx: MissionPorts,
  mission: MissionRecord,
  plan: ApprovedPlan,
  input: LaunchInput,
  settings: MissionSettings,
): Promise<{ next: MissionRecord; stale: string[]; wake: string[] }> {
  const running = await approvedPlan(tx, mission);
  if (!running) throw new MissionError("conflict", "mission_launch_blocked", "The mission cannot be launched yet", { blockers: ["mission_plan_missing"] });
  const diff = diffPlans(running, plan);
  const nodes = await tx.listMissionNodes(mission.companyId, mission.id);
  const rowByKey = new Map(nodes.map((node) => [node.nodeKey, node]));
  const touched = [...diff.changed, ...diff.removed].flatMap((key) => rowByKey.get(key)?.issueId ? [[rowByKey.get(key)!.issueId!, key] as const] : []);
  const keyByIssue = new Map(touched);
  const locked = await tx.lockNodeIssues(mission.companyId, touched.map(([issueId]) => issueId));
  const stale = locked.filter((issue) => isFrozen(issue)).map((issue) => keyByIssue.get(issue.id)!).sort();

  const base: MissionPatch = { phaseEnteredAt: input.now, nextCheckAt: input.now, stepAttempts: 0, proposalRejections: 0, planRejections: 0,
    overCapReplans: 0, currentStep: null, currentStepIssueId: null, currentStepStartedAt: null, currentStepSettledAt: null };
  if (stale.length) {
    const atLimit = mission.replanCount >= settings.maxReplans;
    const next = await tx.compareAndSet(mission.id, mission.phaseVersion, atLimit
      ? { ...base, phase: "blocked", stopCode: "replan_limit", resumePhase: "replanning" }
      : { ...base, phase: "replanning", stopCode: null, resumePhase: null, replanCount: mission.replanCount + 1 }, input.now);
    if (!next) throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read");
    await tx.logActivity({
      companyId: mission.companyId,
      actor: { type: "user", id: input.userId ?? "board" },
      action: "mission.revision_stale",
      entity: { type: "mission", id: mission.id },
      issueId: mission.rootIssueId,
      details: { nodeKeys: stale, to: next.phase, revisionId: mission.planRevisionId },
    });
    await tx.notify(mission.companyId, mission.id);
    return { next, stale, wake: [] };
  }

  // Roles: new ones are staffed through the M2 hire path; dropped ones keep their agents, idle.
  const existingRoles = await tx.missionRoles(mission.id);
  const existingRoleKeys = new Set(existingRoles.map((role) => role.roleKey));
  const views = new Map(plan.roleViews.map((view) => [view.roleKey, view]));
  await tx.insertMissionRoles(plan.workforce.roles.filter((role) => !existingRoleKeys.has(role.roleKey)).map((role) => ({
    companyId: mission.companyId,
    missionId: mission.id,
    roleKey: role.roleKey,
    mode: role.staffing.mode,
    agentId: role.staffing.mode === "reuse" ? role.staffing.agentId : null,
    expectedSpendingClass: views.get(role.roleKey)?.resolvedModel?.spendingClass ?? null,
  })));
  const roles = await tx.missionRoles(mission.id);
  const agentByRole = new Map(roles.map((role) => [role.roleKey, role.agentId]));
  const planRoles = new Set(plan.workforce.roles.map((role) => role.roleKey));
  const allReady = roles.filter((role) => planRoles.has(role.roleKey)).every((role) => role.status === "ready");

  const position = new Map(orderNodes(plan.graph).map((node, index) => [node.key, index]));
  const graphNodes = new Map(plan.graph.nodes.map((node) => [node.key, node]));
  const roleByKey = new Map(plan.workforce.roles.map((role) => [role.roleKey, role]));

  for (const key of diff.removed) {
    const row = rowByKey.get(key)!;
    if (row.issueId && row.status !== "done" && row.status !== "cancelled") await tx.setIssueStatus(mission.companyId, row.issueId, "cancelled");
    await tx.retireNode(row.id, input.now);
  }
  for (const key of diff.kept) {
    const row = rowByKey.get(key);
    if (row && row.position !== position.get(key)) await tx.reviseNode(row.id, { kind: row.kind, roleKey: row.roleKey, position: position.get(key)! });
  }
  const wake: string[] = [];
  for (const key of diff.changed) {
    const row = rowByKey.get(key)!;
    const node = graphNodes.get(key)!;
    await tx.reviseNode(row.id, { kind: node.kind, roleKey: node.ownerRoleKey, position: position.get(key)! });
    if (!row.issueId) continue;
    const blockerRows = nodeBlockerKeys(node).map((blocker) => rowByKey.get(blocker));
    const blockedByIssueIds = blockerRows.flatMap((blocker) => blocker?.issueId ? [blocker.issueId] : []);
    // A blocker without a task yet is a node this revision adds; the task waits for it.
    const waiting = blockerRows.some((blocker) => !blocker?.issueId || blocker.status !== "done");
    const assigneeAgentId = agentByRole.get(node.ownerRoleKey) ?? null;
    await tx.updateNodeIssue(mission.companyId, row.issueId, {
      title: nodeIssueTitle(node),
      description: nodeIssueDescription({ missionTitle: mission.title, node, brief: plan.brief, role: roleByKey.get(node.ownerRoleKey) ?? null, publishTool: publishToolFor(mission, node) }),
      assigneeAgentId,
      blockedByIssueIds,
      status: waiting ? "blocked" : "todo",
    });
    if (!waiting && assigneeAgentId) wake.push(row.issueId);
  }
  await tx.addRevisionNodes(diff.added.map((key) => ({
    companyId: mission.companyId,
    missionId: mission.id,
    nodeKey: key,
    kind: graphNodes.get(key)!.kind,
    roleKey: graphNodes.get(key)!.ownerRoleKey,
    position: position.get(key)!,
    addedInRevisionId: mission.planRevisionId!,
  })));

  if (mission.projectMode === "attached") {
    // M4: a shared project's stop grows by a raise of the execution budget and never shrinks.
    await raiseAttachedProjectBudget(tx, mission, { addCents: input.executionBudgetCents - (mission.executionBudgetCents ?? 0),
      executionBudgetCents: input.executionBudgetCents, userId: input.userId });
  } else {
    // The project hard stop: spend before the first launch plus the new execution total.
    const baselineWholeCents = Math.ceil(Number(mission.launchSpendBaselineCents ?? "0"));
    await tx.updateProjectBudget(mission.companyId, mission.projectId, baselineWholeCents + input.executionBudgetCents,
      settings.executionRunReservationCents, input.userId);
  }
  const next = await tx.compareAndSet(mission.id, mission.phaseVersion, {
    ...base,
    phase: allReady ? "executing" : "staffing",
    stopCode: null,
    resumePhase: null,
    executionBudgetCents: input.executionBudgetCents,
    appliedPlanRevisionId: mission.planRevisionId,
    changeRequest: null,
  }, input.now);
  if (!next) throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read");
  await tx.logActivity({
    companyId: mission.companyId,
    actor: { type: "user", id: input.userId ?? "board" },
    action: "mission.revision_applied",
    entity: { type: "mission", id: mission.id },
    issueId: mission.rootIssueId,
    details: { revisionId: mission.planRevisionId, executionBudgetCents: input.executionBudgetCents, ...diff },
  });
  await tx.notify(mission.companyId, mission.id);
  return { next, stale: [], wake };
}
