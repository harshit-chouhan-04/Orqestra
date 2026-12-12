import { isMissionTerminalPhase, MISSION_INPUTS_HOLD_MS, type MissionPhase } from "@paperclipai/shared";
import { canRequestChanges, resumeTarget, retryTarget } from "../domain/state-machine.js";
import { MissionError, type MissionPatch, type MissionPorts, type MissionRecord, type MissionUnitOfWork } from "./ports.js";
import { raiseAttachedProjectBudget } from "./launch.js";
import { executionSpentCents, missionSettingsOf, planningSpentCents, withdrawOpenHires } from "./reconcile.js";
import { acceptRoleAgent, readRoleAgents } from "./agent-changes.js";

interface CommandInput {
  companyId: string;
  missionId: string;
  expectedPhaseVersion: number;
  userId: string | null;
  now: Date;
}

async function command(
  uow: MissionUnitOfWork,
  input: CommandInput,
  action: string,
  build: (mission: MissionRecord, tx: MissionPorts) => Promise<MissionPatch> | MissionPatch,
  details: Record<string, unknown> = {},
): Promise<MissionRecord> {
  const result = await uow.transaction(async (tx) => {
    const found = await tx.getMission(input.companyId, input.missionId);
    if (!found) throw new MissionError("not_found", "mission_not_found", "Mission not found");
    const mission = (await tx.lockMission(found.id))!;
    if (mission.phaseVersion !== input.expectedPhaseVersion) {
      throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read", { phaseVersion: mission.phaseVersion, phase: mission.phase });
    }
    const patch = await build(mission, tx);
    const next = await tx.compareAndSet(mission.id, mission.phaseVersion, { ...patch, phaseEnteredAt: input.now, nextCheckAt: input.now }, input.now);
    if (!next) throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read");
    if (patch.phase === "cancelled") {
      if (mission.currentStepIssueId) await tx.setIssueStatus(mission.companyId, mission.currentStepIssueId, "cancelled");
      // Cancel stops the work, not the agents: open node tasks are cancelled, hired agents stay idle.
      for (const node of await tx.listMissionNodes(mission.companyId, mission.id)) {
        if (node.issueId && node.status && node.status !== "done" && node.status !== "cancelled") {
          await tx.setIssueStatus(mission.companyId, node.issueId, "cancelled");
        }
      }
      await tx.setIssueStatus(mission.companyId, mission.rootIssueId, "cancelled");
    }
    if (patch.phase === "staffing") {
      // Retrying staffing hires or checks the failed roles again.
      for (const role of await tx.missionRoles(mission.id)) {
        if (role.status !== "failed") continue;
        await tx.updateMissionRole(role.id, "failed", role.mode === "hire"
          ? { status: "pending", agentId: null, hireApprovalId: null, failureCode: null }
          : { status: "pending", failureCode: null }, input.now);
      }
    }
    await tx.logActivity({
      companyId: mission.companyId,
      actor: { type: "user", id: input.userId ?? "board" },
      action,
      entity: { type: "mission", id: mission.id },
      issueId: mission.rootIssueId,
      details: { from: mission.phase, to: next.phase, ...details },
    });
    await tx.notify(mission.companyId, mission.id);
    return { previous: mission, next };
  });
  if (result.next.phase === "cancelled") {
    for (const id of [result.previous.clarificationInteractionId, result.previous.approvalInteractionId]) {
      if (id) await uow.root.withdrawInteraction(result.next.companyId, result.next.rootIssueId, id, "Mission cancelled");
    }
    if (result.previous.launchedAt) await withdrawOpenHires(uow.root, result.previous, "Mission cancelled", input.userId);
  }
  return result.next;
}

const clearedStep: MissionPatch = { currentStep: null, currentStepIssueId: null, currentStepStartedAt: null, currentStepSettledAt: null };

export function cancelMission(uow: MissionUnitOfWork, input: CommandInput) {
  return command(uow, input, "mission.cancelled", (mission) => {
    if (isMissionTerminalPhase(mission.phase as MissionPhase)) {
      throw new MissionError("conflict", "mission_terminal", `The mission is already ${mission.phase}`);
    }
    return { phase: "cancelled", stopCode: "user_cancelled", resumePhase: null, cancelledAt: input.now, ...clearedStep };
  });
}

/** A blocked mission restarts from its resume phase with fresh attempt counters. */
export function retryMission(uow: MissionUnitOfWork, input: CommandInput) {
  return command(uow, input, "mission.retried", (mission) => {
    const target = retryTarget(mission.phase as MissionPhase, mission.resumePhase as never);
    if (!target) throw new MissionError("conflict", "mission_not_blocked", "Only a blocked mission can be retried");
    const patch: MissionPatch = { phase: target, stopCode: null, resumePhase: null, stepAttempts: 0, proposalRejections: 0, ...clearedStep };
    if (mission.stopCode === "clarification_rounds_exceeded" || mission.stopCode === "clarification_unanswered") patch.clarificationRounds = 0;
    if (mission.stopCode === "plan_rejection_limit") patch.planRejections = 0;
    if (mission.stopCode === "estimate_over_cap") patch.overCapReplans = 0;
    return patch;
  });
}

/**
 * M3 decision 5: the board asks a launched mission for changes. The mission
 * moves to `replanning` and the Strategist revises the plan; running work is
 * not stopped. Each request counts against `maxReplans`.
 */
export function requestChanges(uow: MissionUnitOfWork, input: CommandInput & { text: string; attachmentsPending?: boolean }) {
  return command(uow, input, "mission.changes_requested", (mission) => {
    if (!canRequestChanges(mission.phase as MissionPhase, mission.launchedAt !== null)) {
      throw new MissionError("conflict", "mission_changes_unavailable",
        "Changes can be requested while a launched mission works or is stopped");
    }
    const settings = missionSettingsOf(mission);
    if (mission.replanCount >= settings.maxReplans) {
      throw new MissionError("conflict", "mission_replan_limit",
        `This mission already had ${mission.replanCount} plan revisions, the limit set for it`, { limit: settings.maxReplans });
    }
    return {
      phase: "replanning", stopCode: null, resumePhase: null, changeRequest: input.text, replanCount: mission.replanCount + 1,
      // A mission launched before M3 runs its current plan revision; pin it before a revision replaces planRevisionId.
      appliedPlanRevisionId: mission.appliedPlanRevisionId ?? mission.planRevisionId,
      stepAttempts: 0, proposalRejections: 0, planRejections: 0, overCapReplans: 0, ...clearedStep,
      // M4 decision 12: the change's files follow; the revision waits for them as a new request does.
      ...(input.attachmentsPending ? { inputsHeldUntil: new Date(input.now.getTime() + MISSION_INPUTS_HOLD_MS) } : {}),
    };
  }, { textLength: input.text.length, attachmentsPending: input.attachmentsPending === true });
}

/**
 * M4 decision 11: the person's files are on the root task, so planning may
 * start. Needs no phase version: it only ends the hold, and sending it twice,
 * or after the hold ended on its own, changes nothing.
 */
export async function inputsReady(uow: MissionUnitOfWork, input: Omit<CommandInput, "expectedPhaseVersion">): Promise<MissionRecord> {
  return uow.transaction(async (tx) => {
    const found = await tx.getMission(input.companyId, input.missionId);
    if (!found) throw new MissionError("not_found", "mission_not_found", "Mission not found");
    const mission = (await tx.lockMission(found.id))!;
    if (!mission.inputsHeldUntil) return mission;
    const next = await tx.compareAndSet(mission.id, mission.phaseVersion, { inputsHeldUntil: null, nextCheckAt: input.now }, input.now);
    if (!next) throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read");
    const attachments = await tx.issueAttachments(mission.companyId, mission.rootIssueId);
    await tx.logActivity({
      companyId: mission.companyId,
      actor: { type: "user", id: input.userId ?? "board" },
      action: "mission.inputs_ready",
      entity: { type: "mission", id: mission.id },
      issueId: mission.rootIssueId,
      details: { attachmentCount: attachments.length, heldUntil: mission.inputsHeldUntil.toISOString() },
    });
    await tx.notify(mission.companyId, mission.id);
    return next;
  });
}

/**
 * M4 decision 8: a mission stopped at its own budget resumes only with a
 * larger execution budget than it has spent. The shared project's stop grows
 * by the raise.
 */
async function resumeWithLargerBudget(
  tx: MissionPorts,
  mission: MissionRecord,
  target: MissionPhase,
  input: CommandInput & { executionBudgetCents?: number; canManageBudgets: boolean },
): Promise<MissionPatch> {
  if (!input.canManageBudgets) throw new MissionError("forbidden", "mission_budget_permission", "Raising the execution budget needs budget permission");
  const spend = await tx.missionSpend(mission, null);
  const spent = Number(executionSpentCents(spend.spentCents, mission.launchSpendBaselineCents));
  const current = mission.executionBudgetCents ?? 0;
  if (input.executionBudgetCents === undefined || input.executionBudgetCents <= Math.max(current, spent)) {
    throw new MissionError("conflict", "mission_budget_raise_needed",
      "This mission spent its execution budget; resume it with a larger one", { executionBudgetCents: current, spentCents: String(spent) });
  }
  if (mission.executionBudgetCapCents !== null && input.executionBudgetCents > mission.executionBudgetCapCents) {
    throw new MissionError("invalid", "execution_budget_exceeds_cap",
      `The execution budget can be at most ${mission.executionBudgetCapCents} cents, the cap set for this mission`);
  }
  await raiseAttachedProjectBudget(tx, mission, { addCents: input.executionBudgetCents - current, executionBudgetCents: input.executionBudgetCents, userId: input.userId });
  return { phase: target, stopCode: null, resumePhase: null, executionBudgetCents: input.executionBudgetCents, ...clearedStep };
}

/** A paused mission resumes; the requester may raise the planning budget up to the configured maximum. */
export function resumeMission(uow: MissionUnitOfWork, input: CommandInput & { planningBudgetCents?: number; executionBudgetCents?: number; canManageBudgets: boolean }) {
  return command(uow, input, "mission.resumed", async (mission, tx) => {
    const target = resumeTarget(mission.phase as MissionPhase, mission.resumePhase as never);
    if (!target) throw new MissionError("conflict", "mission_not_paused", "Only a paused mission can be resumed");
    if (mission.stopCode === "mission_budget_reached") return resumeWithLargerBudget(tx, mission, target, input);
    if (mission.stopCode === "execution_budget_reached") {
      // The decision to spend more is recorded on the project's budget incident; the mission follows it.
      throw new MissionError("conflict", "mission_resume_via_budget_incident",
        "Raise the execution budget from the project's budget incident; the mission resumes on its own");
    }
    if (mission.stopCode === "credits_exhausted") {
      throw new MissionError("conflict", "mission_resume_via_credits",
        "This mission resumes on its own once the workspace has credits again");
    }
    // M5 decision 2: the person looked at the billing and goes on; the agent's later runs no longer pause the mission.
    if (mission.stopCode === "run_billing_unexpected") await tx.acceptRunChecks(mission.id, input.now);
    // M6 decision 2: Accept takes each edited agent as it is now, in its new class.
    if (mission.stopCode === "role_agent_changed") {
      const changed = (await readRoleAgents(tx, mission)).filter((reading) => reading.check.kind === "changed");
      if (changed.some((reading) => reading.billing.spendingClass !== "subscription") && !input.canManageBudgets) {
        throw new MissionError("forbidden", "mission_budget_permission", "Accepting an agent that is billed per use needs budget permission");
      }
      for (const reading of changed) await acceptRoleAgent(tx, reading, input.now, reading.billing.spendingClass);
    }
    const patch: MissionPatch = { phase: target, stopCode: null, resumePhase: null, ...clearedStep };
    if (input.planningBudgetCents !== undefined && input.planningBudgetCents !== mission.planningBudgetCents) {
      if (!input.canManageBudgets) throw new MissionError("forbidden", "mission_budget_permission", "Changing the planning budget needs budget permission");
      // Once launched, the project's hard stop holds the execution budget; the planning budget no longer sets it.
      if (mission.launchedAt) {
        throw new MissionError("conflict", "mission_planning_budget_launched", "A launched mission's budget changes through Launch or the project's budget incident");
      }
      const settings = missionSettingsOf(mission);
      if (input.planningBudgetCents > settings.planningBudgetMaxCents) {
        throw new MissionError("invalid", "planning_budget_exceeds_max", `The planning budget can be at most ${settings.planningBudgetMaxCents} cents`);
      }
      patch.planningBudgetCents = input.planningBudgetCents;
      // The hard stop of a project the mission created (or continued, M3) is spend before this round plus the planning budget.
      if (mission.projectMode === "created" || mission.projectMode === "continued") {
        const baseline = Math.ceil(Number(mission.planningSpendBaselineCents ?? "0"));
        await uow.root.updateProjectBudget(mission.companyId, mission.projectId, baseline + input.planningBudgetCents, settings.strategistRunReservationCents, input.userId);
      }
    }
    return patch;
  });
}

/**
 * M6 decision 2: puts a role's agent back to the configuration the mission
 * accepted, then resumes once no other edit holds the mission. The rollback
 * is an agent lifecycle command, so it runs on the root connection before the
 * mission's own transaction.
 */
export async function undoAgentChange(uow: MissionUnitOfWork, input: CommandInput & { roleKey: string }) {
  const mission = await uow.root.getMission(input.companyId, input.missionId);
  if (!mission) throw new MissionError("not_found", "mission_not_found", "Mission not found");
  if (mission.phaseVersion !== input.expectedPhaseVersion) {
    throw new MissionError("conflict", "mission_version_conflict", "The mission changed since it was read", { phaseVersion: mission.phaseVersion, phase: mission.phase });
  }
  if (mission.stopCode !== "role_agent_changed") {
    throw new MissionError("conflict", "mission_not_paused_for_agent", "The mission is not paused for an agent edit");
  }
  const reading = (await readRoleAgents(uow.root, mission))
    .find((entry) => entry.check.kind === "changed" && entry.role.roleKey === input.roleKey);
  if (!reading) throw new MissionError("not_found", "mission_agent_change_not_found", `Role "${input.roleKey}" has no edit to undo`);
  // M6 decision 4: a mission changes only agents it hired.
  if (reading.role.mode !== "hire" || !reading.role.agentConfigRevisionId) {
    throw new MissionError("conflict", "mission_agent_change_not_undoable", "Only an agent this mission hired can be put back from here");
  }
  const result = await uow.root.rollbackAgentConfiguration(mission.companyId, reading.role.agentId!, reading.role.agentConfigRevisionId, input.userId);
  if (!result.ok) throw new MissionError("conflict", "mission_agent_change_not_undoable", result.detail);
  return command(uow, input, "mission.agent_change_undone", async (locked, tx) => {
    const remaining = (await readRoleAgents(tx, locked)).filter((entry) => entry.check.kind === "changed");
    const target = resumeTarget(locked.phase as MissionPhase, locked.resumePhase as never);
    // Another edit still holds the mission: it stays paused for that one.
    if (remaining.length || !target || locked.stopCode !== "role_agent_changed") return {};
    return { phase: target, stopCode: null, resumePhase: null, ...clearedStep };
  }, { roleKey: input.roleKey, agentId: reading.role.agentId });
}

/**
 * M6 decision 7: moves a stopped mission, or one not launched yet, to
 * another project of the company. Its tasks move, the mission becomes
 * `attached` there, and the source project is left as it is. The mission's
 * spend is then counted on its own task tree, with the baselines shifted so
 * what it spent so far stays the same. A launched mission's unspent
 * execution budget is added to the new project's hard stop, as at launch.
 */
export function moveMission(uow: MissionUnitOfWork, input: CommandInput & { projectId: string; canManageBudgets: boolean }) {
  return command(uow, input, "mission.moved", async (mission, tx) => {
    const launched = mission.launchedAt !== null;
    const movable = mission.phase === "blocked" || mission.phase === "paused"
      || (!launched && !isMissionTerminalPhase(mission.phase as MissionPhase) && mission.currentStep === null);
    if (!movable) {
      throw new MissionError("conflict", "mission_not_movable", "A mission moves while it is blocked or paused, or before launch while no step runs");
    }
    if (input.projectId === mission.projectId) throw new MissionError("invalid", "mission_move_same_project", "The mission is already in that project");
    const project = await tx.getProject(mission.companyId, input.projectId);
    if (!project) throw new MissionError("not_found", "mission_project_not_found", "Project not found");
    if (project.archived) throw new MissionError("invalid", "mission_project_archived", "The project is archived");
    if (launched && !input.canManageBudgets) {
      throw new MissionError("forbidden", "mission_budget_permission", "Moving a launched mission sets the new project's budget and needs budget permission");
    }
    const before = await tx.missionSpend(mission, null);
    const planningSpent = Number(planningSpentCents(mission, before.spentCents));
    const executionSpent = launched ? Number(executionSpentCents(before.spentCents, mission.launchSpendBaselineCents)) : 0;
    const taskCount = await tx.moveMissionTasks(mission.companyId, mission.rootIssueId, input.projectId);
    const moved: MissionRecord = { ...mission, projectId: input.projectId, projectMode: "attached" };
    const after = Number((await tx.missionSpend(moved, null)).spentCents);
    const decimal = (value: number) => String(Math.round(value * 1_000_000) / 1_000_000);
    const patch: MissionPatch = {
      projectId: input.projectId,
      projectMode: "attached",
      planningSpendBaselineCents: decimal(after - planningSpent),
      ...(launched ? { launchSpendBaselineCents: decimal(after - executionSpent) } : {}),
    };
    if (launched) {
      const left = Math.max(0, (mission.executionBudgetCents ?? 0) - Math.ceil(executionSpent));
      await raiseAttachedProjectBudget(tx, moved, { addCents: left, executionBudgetCents: mission.executionBudgetCents ?? 0, userId: input.userId });
    }
    for (const [projectId, direction] of [[mission.projectId, "out"], [input.projectId, "in"]] as const) {
      await tx.logActivity({
        companyId: mission.companyId,
        actor: { type: "user", id: input.userId ?? "board" },
        action: direction === "out" ? "mission.moved_out" : "mission.moved_in",
        entity: { type: "project", id: projectId },
        issueId: mission.rootIssueId,
        details: { missionId: mission.id, fromProjectId: mission.projectId, toProjectId: input.projectId, taskCount },
      });
    }
    return patch;
  }, { toProjectId: input.projectId });
}

