import {
  isMissionTerminalPhase,
  MISSION_STOP_CODES,
  type MissionNodeKind,
  type MissionPhase,
  type MissionRoleStaffingStatus,
  type MissionRequirementCode,
  type MissionResumePhase,
  type MissionStep,
  type MissionStopCode,
} from "@paperclipai/shared";

export const MISSION_MAX_STEP_ATTEMPTS = 3;
export const MISSION_MAX_PROPOSAL_REJECTIONS = 3;
export const MISSION_MAX_PLAN_REJECTIONS = 3;
export const MISSION_MAX_CLARIFICATION_ROUNDS = 2;
export const MISSION_MAX_OVER_CAP_REPLANS = 1;
/** Wait before retry attempt 2 and 3 of a step. */
export const MISSION_STEP_RETRY_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

/** Wait before re-reading a role whose hire approval is still open, when no hint arrives. */
export const MISSION_STAFFING_RECHECK_MS = 15 * 60_000;

/** What the reconciler read about a launched mission (M2). */
export interface MissionExecutionFacts {
  roles: Array<{ roleKey: string; status: MissionRoleStaffingStatus; failureCode: string | null; mode?: "reuse" | "hire" }>;
  nodes: Array<{
    nodeKey: string;
    kind: MissionNodeKind;
    /** Null when the node has no task yet, or its task is gone. */
    issueStatus: string | null;
    /** The task was checked out at least once. */
    started: boolean;
    /** At least one of the node's blockers is not done. */
    blockersOpen: boolean;
    /** M3: the plan keys this node waits for (its dependencies and the nodes it checks). */
    dependsOn?: string[];
    /** M3: verification nodes only, the nodes the check covers. */
    verifiesNodeKeys?: string[];
    /** M3: verification nodes only, rework rounds this check has started. */
    reworkRound?: number;
    /** M6: the node publishes a deliverable outside Orqestra. */
    publish?: boolean;
    /** M6 decision 6: a rework round waits for this node's task to be done. */
    reworkPending?: boolean;
  }>;
  /** M3: rework rounds a failed check may start; absent or 0 stops at the first failure, as in M2. */
  maxReworkRounds?: number;
  /** Every node has its task. */
  nodesCreated: boolean;
  /** The mission project is paused by its hard stop. */
  budgetPaused: boolean;
  /** M4 decision 8: an attached mission spent its own execution budget. */
  ownBudgetReached?: boolean;
  /** The latest change to any node task, or when the phase began if later. */
  lastChangeAt: Date;
  stallTimeoutMs: number;
}

/** How often a mission paused for credits checks the balance again. */
export const MISSION_CREDITS_RECHECK_MS = 5 * 60_000;

/** Phases a credits refusal pauses, and that resume once credits are back. */
const CREDITS_PAUSABLE_PHASES = ["awaiting_strategist", "understanding", "planning", "executing", "replanning"] as const;

/** What the reconciler read from the database, under the mission row lock. */
export interface MissionFacts {
  phase: MissionPhase;
  phaseEnteredAt: Date;
  stopCode: MissionStopCode | null;
  /** Where a paused or blocked mission continues. */
  resumePhase?: MissionResumePhase | null;
  /** M4: no first brief or revision starts before this time (files are uploading). */
  inputsHeldUntil?: Date | null;
  hasBrief: boolean;
  /** Blocking ambiguities in the current brief revision. */
  blockingAmbiguities: number;
  clarificationRounds: number;
  stepAttempts: number;
  proposalRejections: number;
  planRejections: number;
  overCapReplans: number;
  rootIssueStatus: string;
  projectArchived: boolean;
  requirements: readonly MissionRequirementCode[];
  setupTimeoutMs: number;
  stepTimeoutMs: number;
  /** The live step issue for the current step sequence, if any. */
  step: null | {
    name: MissionStep;
    issueStatus: string;
    startedAt: Date;
    /** A proposal was recorded for this step sequence. */
    recorded: boolean;
    /** A run for the step is queued or running. */
    runActive: boolean;
    /** When the step ended without a proposal (run failed, issue closed, or deadline). */
    settledAt: Date | null;
  };
  planIsOverCap: boolean;
  /**
   * Credits, when the instance meters them: a run for this mission was refused
   * for credits since the phase began, and whether the balance covers new work.
   */
  credits?: { refused: boolean; available: boolean };
  /**
   * M5 decision 2: a settled run of this mission was billed in a way the class
   * its estimate approved did not predict, and no person has accepted it yet.
   */
  billingContradiction?: boolean;
  /** M6 decision 1: a staffed role's agent was edited into another spending class. */
  agentChanged?: boolean;
  /** M6 decision 5: the mission may revise its plan once more (replanCount is under the limit). */
  replansLeft?: boolean;
  budget: { spentCents: number; reservationCents: number; planningBudgetCents: number; hardStop: boolean };
  /** The open or most recent mission interaction for the current phase. */
  interaction: null | {
    kind: "clarification" | "approval";
    status: string;
    /** Approval only: the plan revision the confirmation targets is current. */
    targetsCurrentPlan: boolean;
  };
  /** Present once the mission is launched. */
  execution: MissionExecutionFacts | null;
}

export type MissionEffect =
  | { kind: "start_step"; step: MissionStep; retry: boolean }
  | { kind: "close_step" }
  | { kind: "open_clarification" }
  | { kind: "open_approval" }
  | { kind: "withdraw_interactions" }
  // M2
  | { kind: "create_nodes" }
  | { kind: "write_report" }
  | { kind: "cancel_nodes" }
  | { kind: "withdraw_hires" }
  /** Wake the assignee of every unfinished node task (after a credits pause). */
  | { kind: "wake_nodes" }
  // M3
  /** Reopen the nodes a failed check covers, for rework round `round`. */
  | { kind: "start_rework"; checkNodeKey: string; nodeKeys: string[]; round: number; dependentKeys?: string[] }
  /** M6 decision 6: dependents whose rework waited for their task to be done. */
  | { kind: "reopen_pending"; nodeKeys: string[] };

export interface MissionDecision {
  /** Unchanged when `to` equals the current phase. */
  to: MissionPhase;
  code: MissionStopCode | "step_retry" | "plan_rejected" | "approval_reissued" | "roles_declined" | null;
  /** M6 decision 5: with `roles_declined`, the roles the board declined. */
  declinedRoleKeys?: string[];
  resumePhase: MissionResumePhase | null;
  effects: MissionEffect[];
  counters: Partial<Record<"stepAttempts" | "proposalRejections" | "planRejections" | "clarificationRounds" | "overCapReplans", number>>;
  /** The next concrete deadline that needs a pass even without a hint. */
  nextCheckAt: Date | null;
}

const stay = (facts: MissionFacts, nextCheckAt: Date | null = null): MissionDecision =>
  ({ to: facts.phase, code: null, resumePhase: null, effects: [], counters: {}, nextCheckAt });

function stop(facts: MissionFacts, to: "blocked" | "paused", code: MissionStopCode, resumePhase: MissionResumePhase): MissionDecision {
  return { to, code, resumePhase, effects: facts.step ? [{ kind: "close_step" }] : [], counters: {}, nextCheckAt: null };
}

function workingPhase(facts: MissionFacts): "understanding" | "planning" {
  return facts.hasBrief ? "planning" : "understanding";
}

type StepPhase = "understanding" | "planning" | "replanning";
const PHASE_STEP: Record<StepPhase, MissionStep> = { understanding: "brief", planning: "plan", replanning: "replan" };

/**
 * Start a step for `phase` unless the planning budget cannot cover one more
 * run. A revision of a launched mission (M3) is not held to the planning
 * budget: once launched, project spend includes the work, and the Strategist's
 * revision runs spend from the execution budget, bounded by the project hard stop.
 */
function startStep(
  facts: MissionFacts,
  now: Date,
  phase: StepPhase,
  retry: boolean,
  extra: Partial<MissionDecision> = {},
): MissionDecision {
  // M4 decision 11: a first brief or a revision waits while the person uploads its files.
  if (!retry && !facts.step && (phase === "understanding" || phase === "replanning")
    && facts.inputsHeldUntil && now < facts.inputsHeldUntil) {
    return stay(facts, facts.inputsHeldUntil);
  }
  const { spentCents, reservationCents, planningBudgetCents } = facts.budget;
  if (phase !== "replanning" && spentCents + reservationCents > planningBudgetCents) {
    return { ...stop(facts, "paused", "planning_budget_exhausted", phase), effects: facts.step ? [{ kind: "close_step" }] : [] };
  }
  const effects: MissionEffect[] = facts.step ? [{ kind: "close_step" }] : [];
  effects.push({ kind: "start_step", step: PHASE_STEP[phase], retry });
  return {
    to: phase,
    code: extra.code ?? (retry ? "step_retry" : null),
    resumePhase: null,
    effects,
    counters: { ...(retry ? { stepAttempts: facts.stepAttempts + 1 } : { stepAttempts: 1, proposalRejections: 0 }), ...extra.counters },
    // The step starts now, so its deadline is known now; the next pass would compute the same instant.
    nextCheckAt: new Date(now.getTime() + facts.stepTimeoutMs),
  };
}

/**
 * The single transition function. It returns at most one phase change and the
 * keyed side effects that go with it; the caller applies them atomically with
 * a phase_version compare-and-set.
 */
export function decideMission(facts: MissionFacts, now: Date): MissionDecision {
  if (isMissionTerminalPhase(facts.phase)) return stay(facts);
  if (facts.rootIssueStatus === "cancelled") {
    return { to: "cancelled", code: "root_cancelled", resumePhase: null, effects: endEffects(facts), counters: {}, nextCheckAt: null };
  }
  if (facts.projectArchived) {
    return { to: "failed", code: "project_archived", resumePhase: null, effects: endEffects(facts), counters: {}, nextCheckAt: null };
  }
  const pausable = (CREDITS_PAUSABLE_PHASES as readonly string[]).includes(facts.phase);
  if (pausable && facts.credits?.refused && !facts.credits.available) {
    return { ...stop(facts, "paused", "credits_exhausted", facts.phase as MissionResumePhase),
      nextCheckAt: new Date(now.getTime() + MISSION_CREDITS_RECHECK_MS) };
  }
  // M5: the estimate's billing was wrong; a person looks before more work runs.
  if (pausable && facts.billingContradiction) return stop(facts, "paused", "run_billing_unexpected", facts.phase as MissionResumePhase);
  // M6: an agent now bills differently than the mission accepted; a person accepts or undoes it.
  if (pausable && facts.agentChanged) return stop(facts, "paused", "role_agent_changed", facts.phase as MissionResumePhase);
  switch (facts.phase) {
    case "blocked":
      return stay(facts);
    case "paused":
      // A credits stop clears itself once the balance covers new work again.
      if (facts.stopCode === "credits_exhausted") {
        if (!facts.credits?.available) return stay(facts, new Date(now.getTime() + MISSION_CREDITS_RECHECK_MS));
        const to = facts.resumePhase ?? "understanding";
        return { to, code: null, resumePhase: null, effects: to === "executing" ? [{ kind: "wake_nodes" }] : [],
          counters: { stepAttempts: 0 }, nextCheckAt: now };
      }
      // An execution stop clears itself when the board resolves the budget incident.
      if (facts.stopCode === "execution_budget_reached" && facts.execution && !facts.execution.budgetPaused) {
        return { to: "executing", code: null, resumePhase: null, effects: [], counters: {}, nextCheckAt: null };
      }
      return stay(facts);
    case "approved":
      // Launch is a separate board action.
      return stay(facts);
    case "staffing":
      return decideStaffing(facts, now);
    case "executing":
      return decideExecuting(facts, now);
    case "initializing":
    case "awaiting_strategist":
      return decideStrategistGate(facts, now);
    case "understanding":
    case "planning":
    case "replanning":
      return decideWorkingStep(facts, now);
    case "clarifying":
      return decideClarifying(facts, now);
    case "awaiting_approval":
      return decideApproval(facts, now);
    default:
      return stay(facts);
  }
}

/** Effects that end a mission: stop the step, the interactions and, once launched, the open work. */
function endEffects(facts: MissionFacts): MissionEffect[] {
  return [
    ...(facts.step ? [{ kind: "close_step" } as const] : []),
    { kind: "withdraw_interactions" },
    ...(facts.execution ? [{ kind: "cancel_nodes" } as const, { kind: "withdraw_hires" } as const] : []),
  ];
}

const isStopCode = (code: string | null): code is MissionStopCode => (MISSION_STOP_CODES as readonly string[]).includes(code ?? "");

function decideStaffing(facts: MissionFacts, now: Date): MissionDecision {
  const execution = facts.execution;
  if (!execution) return stay(facts);
  const failedRoles = execution.roles.filter((role) => role.status === "failed");
  const failed = failedRoles.find((role) => role.failureCode !== "role_hire_rejected") ?? failedRoles[0];
  // M6 decision 5: when the board declined only some hires, the plan is revised to staff that work another way.
  if (failed && failedRoles.every((role) => role.failureCode === "role_hire_rejected")
    && execution.roles.some((role) => role.status !== "failed" && role.mode === "hire") && facts.replansLeft) {
    return { ...startStep(facts, now, "replanning", false, { code: "roles_declined" }), declinedRoleKeys: failedRoles.map((role) => role.roleKey) };
  }
  if (failed) return stop(facts, "blocked", isStopCode(failed.failureCode) ? failed.failureCode : "role_hire_failed", "staffing");
  if (execution.roles.every((role) => role.status === "ready")) {
    // Tasks are created only once every role can be assigned work.
    return { to: "executing", code: null, resumePhase: null, effects: [{ kind: "create_nodes" }], counters: {},
      nextCheckAt: new Date(now.getTime() + execution.stallTimeoutMs) };
  }
  // A fixed grid from the phase start, so repeated passes keep the same deadline.
  const elapsed = Math.max(0, now.getTime() - facts.phaseEnteredAt.getTime());
  const slots = Math.floor(elapsed / MISSION_STAFFING_RECHECK_MS) + 1;
  return stay(facts, new Date(facts.phaseEnteredAt.getTime() + slots * MISSION_STAFFING_RECHECK_MS));
}

/**
 * M3 decisions 1–3: each failed check sends the work it covers back for one
 * more round, while rounds remain and no later work has used that work.
 */
function planRework(
  execution: MissionExecutionFacts,
  failedChecks: MissionExecutionFacts["nodes"],
): { effects: MissionEffect[] } | { stopCode: MissionStopCode } {
  const maxRounds = execution.maxReworkRounds ?? 0;
  const effects: MissionEffect[] = [];
  for (const check of failedChecks) {
    const covered = check.verifiesNodeKeys ?? [];
    if (maxRounds === 0 || covered.length === 0) return { stopCode: "verification_failed" };
    const round = check.reworkRound ?? 0;
    if (round >= maxRounds) return { stopCode: "rework_limit_reached" };
    // M6 decision 6: started work that used the covered work, directly or through other work, goes back too.
    const dependents = startedDependents(execution.nodes, covered);
    // A published deliverable already left Orqestra; it cannot be sent back.
    if (dependents.some((node) => node.publish && node.issueStatus === "done")) return { stopCode: "rework_used_downstream" };
    effects.push({ kind: "start_rework", checkNodeKey: check.nodeKey, nodeKeys: [...covered], round: round + 1,
      dependentKeys: dependents.map((node) => node.nodeKey) });
  }
  return { effects };
}

/** Started, non-verification nodes that depend on `covered`, directly or transitively. */
function startedDependents(nodes: MissionExecutionFacts["nodes"], covered: readonly string[]): MissionExecutionFacts["nodes"] {
  const reached = new Set(covered);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of nodes) {
      if (node.kind === "verification" || reached.has(node.nodeKey)) continue;
      if ((node.dependsOn ?? []).some((key) => reached.has(key))) { reached.add(node.nodeKey); grew = true; }
    }
  }
  // Done work counts as started even when its task was never checked out.
  return nodes.filter((node) => reached.has(node.nodeKey) && !covered.includes(node.nodeKey) && (node.started || node.issueStatus === "done"));
}

function decideExecuting(facts: MissionFacts, now: Date): MissionDecision {
  const execution = facts.execution;
  if (!execution) return stay(facts);
  if (!execution.nodesCreated) {
    return { to: "executing", code: null, resumePhase: null, effects: [{ kind: "create_nodes" }], counters: {},
      nextCheckAt: new Date(now.getTime() + execution.stallTimeoutMs) };
  }
  if (execution.budgetPaused) return stop(facts, "paused", "execution_budget_reached", "executing");
  // M4 decision 8: the shared project's stop cannot hold the mission to its own budget, so the mission stops itself
  // and starts no new task. Runs under way finish.
  if (execution.ownBudgetReached) return stop(facts, "paused", "mission_budget_reached", "executing");
  if (execution.nodes.some((node) => node.issueStatus === null || node.issueStatus === "cancelled")) {
    return stop(facts, "blocked", "node_cancelled", "executing");
  }
  const failedChecks = execution.nodes.filter((node) => node.kind === "verification" && node.issueStatus === "blocked" && node.started && !node.blockersOpen);
  if (failedChecks.length) {
    const rework = planRework(execution, failedChecks);
    if ("stopCode" in rework) return stop(facts, "blocked", rework.stopCode, "executing");
    return { to: "executing", code: null, resumePhase: null, effects: rework.effects, counters: {},
      nextCheckAt: new Date(now.getTime() + execution.stallTimeoutMs) };
  }
  // M6 decision 6 (S34): a dependent whose rework waited is sent back once its task is done.
  const pending = execution.nodes.filter((node) => node.reworkPending && node.issueStatus === "done");
  if (pending.length) {
    return { to: "executing", code: null, resumePhase: null, effects: [{ kind: "reopen_pending", nodeKeys: pending.map((node) => node.nodeKey) }],
      counters: {}, nextCheckAt: new Date(now.getTime() + execution.stallTimeoutMs) };
  }
  if (execution.nodes.every((node) => node.issueStatus === "done")) {
    return { to: "completed", code: null, resumePhase: null, effects: [{ kind: "write_report" }], counters: {}, nextCheckAt: null };
  }
  const stallAt = new Date(execution.lastChangeAt.getTime() + execution.stallTimeoutMs);
  if (now >= stallAt) return stop(facts, "blocked", "stalled", "executing");
  return stay(facts, stallAt);
}

function decideStrategistGate(facts: MissionFacts, now: Date): MissionDecision {
  if (facts.requirements.includes("strategist_rejected")) return stop(facts, "blocked", "strategist_rejected", "awaiting_strategist");
  if (facts.requirements.length) {
    if (facts.phase === "awaiting_strategist") {
      const deadline = new Date(facts.phaseEnteredAt.getTime() + facts.setupTimeoutMs);
      if (now >= deadline) return stop(facts, "blocked", "strategist_setup_stalled", "awaiting_strategist");
      return stay(facts, deadline);
    }
    return { to: "awaiting_strategist", code: null, resumePhase: null, effects: [], counters: {},
      nextCheckAt: new Date(now.getTime() + facts.setupTimeoutMs) };
  }
  return startStep(facts, now, workingPhase(facts), false);
}

function decideWorkingStep(facts: MissionFacts, now: Date): MissionDecision {
  const phase = facts.phase as StepPhase;
  if (facts.budget.hardStop) return stop(facts, "paused", "budget_hard_stop", phase);
  const step = facts.step;

  if (step?.recorded) {
    if (phase === "understanding") {
      if (facts.blockingAmbiguities > 0) {
        if (facts.clarificationRounds >= MISSION_MAX_CLARIFICATION_ROUNDS) {
          return stop(facts, "blocked", "clarification_rounds_exceeded", "understanding");
        }
        return { to: "clarifying", code: null, resumePhase: null,
          effects: [{ kind: "close_step" }, { kind: "open_clarification" }],
          counters: { clarificationRounds: facts.clarificationRounds + 1 }, nextCheckAt: null };
      }
      return startStep(facts, now, "planning", false);
    }
    if (facts.planIsOverCap) {
      if (facts.overCapReplans >= MISSION_MAX_OVER_CAP_REPLANS) return stop(facts, "blocked", "estimate_over_cap", phase);
      return startStep(facts, now, phase, false, { code: "estimate_over_cap", counters: { overCapReplans: facts.overCapReplans + 1 } });
    }
    return { to: "awaiting_approval", code: null, resumePhase: null,
      effects: [{ kind: "close_step" }, { kind: "open_approval" }], counters: {}, nextCheckAt: null };
  }

  if (facts.requirements.length) {
    return { to: "awaiting_strategist", code: null, resumePhase: null,
      effects: step ? [{ kind: "close_step" }] : [], counters: {}, nextCheckAt: new Date(now.getTime() + facts.setupTimeoutMs) };
  }

  if (facts.proposalRejections >= MISSION_MAX_PROPOSAL_REJECTIONS) {
    return stop(facts, "blocked", phase === "understanding" ? "brief_invalid" : "plan_invalid", phase);
  }

  if (!step || step.name !== PHASE_STEP[phase]) return startStep(facts, now, phase, false);

  const deadline = new Date(step.startedAt.getTime() + facts.stepTimeoutMs);
  // A run still active past the deadline is bounded by its own timeout; never
  // start a second attempt beside it.
  const settledAt = step.settledAt ?? (now >= deadline && !step.runActive ? deadline : null);
  if (settledAt === null) return stay(facts, now >= deadline ? new Date(now.getTime() + facts.stepTimeoutMs) : deadline);

  if (facts.stepAttempts >= MISSION_MAX_STEP_ATTEMPTS) return stop(facts, "blocked", "step_attempts_exhausted", phase);
  const backoff = MISSION_STEP_RETRY_BACKOFF_MS[Math.min(facts.stepAttempts, MISSION_STEP_RETRY_BACKOFF_MS.length) - 1] ?? 0;
  const retryAt = new Date(settledAt.getTime() + backoff);
  if (now < retryAt) return stay(facts, retryAt);
  return startStep(facts, now, phase, true);
}

function decideClarifying(facts: MissionFacts, now: Date): MissionDecision {
  const interaction = facts.interaction;
  if (!interaction || interaction.kind !== "clarification") {
    return { to: "clarifying", code: null, resumePhase: null, effects: [{ kind: "open_clarification" }], counters: {}, nextCheckAt: null };
  }
  if (interaction.status === "answered") return startStep({ ...facts, step: null }, now, "understanding", false);
  if (interaction.status === "pending") return stay(facts);
  return stop({ ...facts, step: null }, "blocked", "clarification_unanswered", "understanding");
}

function decideApproval(facts: MissionFacts, now: Date): MissionDecision {
  const interaction = facts.interaction;
  if (!interaction || interaction.kind !== "approval") {
    return { to: "awaiting_approval", code: null, resumePhase: null, effects: [{ kind: "open_approval" }], counters: {}, nextCheckAt: null };
  }
  if (interaction.status === "accepted" && interaction.targetsCurrentPlan) {
    return { to: "approved", code: null, resumePhase: null, effects: [], counters: {}, nextCheckAt: null };
  }
  if (interaction.status === "rejected") {
    // A rejected revision of a launched mission is revised again; the work keeps running.
    const phase = facts.execution ? "replanning" : "planning";
    const rejections = facts.planRejections + 1;
    if (rejections >= MISSION_MAX_PLAN_REJECTIONS) {
      return { ...stop({ ...facts, step: null }, "blocked", "plan_rejection_limit", phase), counters: { planRejections: rejections } };
    }
    return startStep({ ...facts, step: null }, now, phase, false, { code: "plan_rejected", counters: { planRejections: rejections } });
  }
  if (interaction.status === "pending" && interaction.targetsCurrentPlan) return stay(facts);
  return { to: "awaiting_approval", code: "approval_reissued", resumePhase: null, effects: [{ kind: "open_approval" }], counters: {}, nextCheckAt: null };
}

/** Commands from people. Returns null when the command does not apply. */
export function retryTarget(phase: MissionPhase, resumePhase: MissionResumePhase | null): MissionResumePhase | null {
  return phase === "blocked" ? resumePhase ?? "awaiting_strategist" : null;
}

export function resumeTarget(phase: MissionPhase, resumePhase: MissionResumePhase | null): MissionResumePhase | null {
  return phase === "paused" ? resumePhase ?? "understanding" : null;
}

/** Launch applies only to an approved plan; for a launched mission (M3) it applies the approved revision. */
export function canLaunch(phase: MissionPhase): boolean {
  return phase === "approved";
}

/** M3 decision 5: the board may ask for changes while the work runs or is stopped. */
export function canRequestChanges(phase: MissionPhase, launched: boolean): boolean {
  return launched && (phase === "executing" || phase === "blocked" || phase === "paused");
}

export function canCancel(phase: MissionPhase): boolean {
  return !isMissionTerminalPhase(phase);
}
