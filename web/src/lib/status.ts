import type {
  MissionPhase,
  MissionRequirementCode,
  MissionRoleStaffingStatus,
  MissionStopCode,
  MissionSummary,
  MissionView,
} from "@paperclipai/shared";

/**
 * The five statuses a person sees on Orqestra pages. Every mission phase maps
 * to exactly one of them here, and nowhere else (DESIGN.md "Consumer surfaces").
 */
export const REQUEST_STATUSES = ["needs_you", "planning", "working", "done", "stopped"] as const;
export type RequestStatus = (typeof REQUEST_STATUSES)[number];

export const REQUEST_STATUS_LABEL: Record<RequestStatus, string> = {
  needs_you: "Needs you",
  planning: "Planning",
  working: "Working",
  done: "Done",
  stopped: "Stopped",
};

/** The status a phase has when nothing else is known (list rows carry only the phase). */
const PHASE_STATUS: Record<MissionPhase, RequestStatus> = {
  initializing: "planning",
  awaiting_strategist: "planning",
  understanding: "planning",
  clarifying: "needs_you",
  planning: "planning",
  awaiting_approval: "needs_you",
  approved: "needs_you",
  staffing: "working",
  executing: "working",
  replanning: "planning",
  completed: "done",
  blocked: "needs_you",
  paused: "needs_you",
  cancelled: "stopped",
  failed: "stopped",
};

export function phaseStatus(phase: MissionPhase): RequestStatus {
  return PHASE_STATUS[phase] ?? "planning";
}

/**
 * What the status helpers read: the phase and the digest (M4). A list row and
 * the full request both carry them, so a card and its page cannot disagree.
 */
export type RequestState = Pick<MissionSummary, "phase" | "digest">;

/** The status of a request, which can also need you while it is working or waiting for the planner. */
export function requestStatus(mission: RequestState): RequestStatus {
  const base = phaseStatus(mission.phase);
  if (base === "done" || base === "stopped") return base;
  const { digest } = mission;
  if (digest.openInteraction) return "needs_you";
  if (digest.team.awaitingApproval > 0) return "needs_you";
  if (digest.budgetPaused) return "needs_you";
  if (digest.pendingConfirmations > 0) return "needs_you";
  if (personRequirement(mission)) return "needs_you";
  return base;
}

/** The first planner requirement that waits on a person, while the planner is not ready. */
function personRequirement(mission: RequestState): MissionRequirementCode | undefined {
  if (mission.phase !== "awaiting_strategist") return undefined;
  return mission.digest.requirementCodes.find((code) => code in PERSON_REQUIREMENTS);
}

/** Planner requirements that wait on a person rather than on time. */
const PERSON_REQUIREMENTS: Partial<Record<MissionRequirementCode, true>> = {
  strategist_requires_admin: true,
  strategist_pending_approval: true,
  strategist_rejected: true,
  strategist_needs_setup: true,
  strategist_model_unpriced: true,
  strategist_budget_missing: true,
  strategist_limits_missing: true,
  strategist_runtime_unsupported: true,
  strategist_paused: true,
  strategist_terminated: true,
};

/** Sort order for lists: what needs you first, finished work last. */
export const REQUEST_STATUS_ORDER: Record<RequestStatus, number> = {
  needs_you: 0,
  working: 1,
  planning: 2,
  done: 3,
  stopped: 4,
};

export function sortRequests<T extends RequestState & Pick<MissionSummary, "updatedAt">>(items: readonly T[]): T[] {
  return [...items].sort((a, b) =>
    REQUEST_STATUS_ORDER[requestStatus(a)] - REQUEST_STATUS_ORDER[requestStatus(b)]
    || b.updatedAt.localeCompare(a.updatedAt));
}

/** One plain sentence for where a request is now, from its phase. */
export const PHASE_HEADLINE: Record<MissionPhase, string> = {
  initializing: "Getting started on your request.",
  awaiting_strategist: "Waiting for your Planner to be ready.",
  understanding: "Reading your request and working out what you need.",
  clarifying: "A few questions before planning.",
  planning: "Putting together a plan and a team.",
  awaiting_approval: "Your plan is ready to review.",
  approved: "Plan approved. Nothing is spent until you start work.",
  staffing: "Bringing your team together.",
  executing: "Your team is working.",
  replanning: "Updating the plan with your changes. Your team keeps working.",
  completed: "Your results are ready.",
  blocked: "Work stopped and needs you.",
  paused: "Work is paused.",
  cancelled: "This request was cancelled.",
  failed: "This request could not be finished.",
};

/** Why a request stopped, in plain words, with what to do next. */
export const STOP_COPY: Record<MissionStopCode, string> = {
  root_cancelled: "The request's task was cancelled.",
  user_cancelled: "You cancelled this request.",
  strategist_rejected: "Adding the Planner to your team was declined.",
  strategist_setup_stalled: "Your Planner was not ready in time. Check its setup, then try again.",
  clarification_rounds_exceeded: "Some questions were still open after several rounds. Try again with more detail in your request.",
  clarification_unanswered: "The questions were not answered in time. Try again when you're ready to answer them.",
  step_attempts_exhausted: "The Planner could not finish a step after several attempts. Try again.",
  brief_invalid: "The Planner could not work out what you need. Try again, or reword your request.",
  plan_invalid: "The Planner could not put together a workable plan. Try again.",
  estimate_over_cap: "The plan would cost more than the limit you set.",
  plan_rejection_limit: "The plan was declined too many times.",
  planning_budget_exhausted: "Planning used its whole allowance. Raise the allowance to continue.",
  budget_hard_stop: "A spending limit paused planning.",
  project_archived: "The request's project was archived.",
  role_model_unset: "One specialist has no AI model it can use. Add one in Settings, then try again.",
  role_spending_class_changed: "A specialist would be billed differently from the plan you approved. Try again after checking its AI account.",
  role_hire_rejected: "Adding a specialist to your team was declined. Try again to ask again.",
  role_agent_unavailable: "A team member can't take work right now (paused, removed or not approved).",
  role_hire_failed: "A specialist could not be added to your team. Try again.",
  execution_budget_reached: "Work reached your spending limit and is paused. Raise the limit to continue; work picks up on its own.",
  mission_budget_reached: "This request used its spending limit and is paused. Other work in the project goes on. Raise this request's limit to continue.",
  credits_exhausted: "Paused: out of credits. It continues when you have credits again. Ask your administrator to add credits.",
  node_cancelled: "A step was cancelled. Reopen it, then try again.",
  verification_failed: "A check found a problem with the work. Review that step, reopen it when it's fixed, then try again.",
  stalled: "Nothing moved for a long time. Check the steps, then try again.",
  rework_limit_reached: "A check still found problems after the work was redone. Review that step, then try again.",
  rework_used_downstream: "A check found a problem in work that later steps already used. Review those steps, then try again.",
  replan_limit: "Some steps started while your changes waited, and this request can't be revised again. Try again to update the plan once more.",
  run_billing_unexpected: "Paused: some work was billed differently from the plan you approved. Check the AI account it used. Resume to accept the new billing and continue.",
  role_agent_changed: "Paused: someone changed a team member's AI setup, so its work is now billed differently from the plan you approved. Resume to accept the change and continue.",
  imported: "This request was copied from another workspace while it was running. Start a new round to continue it.",
};

/** What the Planner still needs before planning can start. */
export const REQUIREMENT_COPY: Record<MissionRequirementCode, string> = {
  strategist_not_provisioned: "Your Planner is being added to the team.",
  strategist_requires_admin: "Adding the Planner needs someone who can add team members.",
  strategist_pending_approval: "Approve adding the Planner to your team.",
  strategist_rejected: "Adding the Planner was declined.",
  strategist_needs_setup: "Finish setting up your Planner's AI account.",
  strategist_preparing: "Your Planner is getting ready. Planning starts on its own.",
  strategist_model_unpriced: "Your Planner's AI model has no known price. Choose a priced model or a subscription.",
  strategist_budget_missing: "Give your Planner a monthly spending limit.",
  strategist_limits_missing: "Your Planner needs time and step limits.",
  strategist_runtime_unsupported: "Your Planner's setup isn't supported yet.",
  strategist_paused: "Your Planner is paused.",
  strategist_terminated: "Your Planner was removed.",
};

export const TEAM_MEMBER_STATUS_LABEL: Record<MissionRoleStaffingStatus, string> = {
  pending: "Waiting to join",
  hiring: "Joining",
  awaiting_approval: "Needs your OK",
  ready: "Ready",
  failed: "Couldn't join",
};

const LAUNCH_BLOCKER_COPY: Record<string, string> = {
  mission_plan_missing: "The approved plan could not be read.",
  estimate_over_cap: "The estimate is over the limit you set.",
  role_model_unset: "No AI model is available for",
  role_unpriced: "The AI model has no known price for",
};

/** A launch blocker code (`code` or `code:roleKey`) in plain words. */
export function launchBlockerText(code: string, roleTitle?: (roleKey: string) => string | undefined): string {
  const [key, roleKey] = code.split(":");
  const copy = LAUNCH_BLOCKER_COPY[key!] ?? "Something needs attention before work can start.";
  if (!roleKey) return copy;
  return `${copy} ${roleTitle?.(roleKey) ?? roleKey}.`;
}

/** Steps a person can count. A step without a task yet is not started. */
export function stepCounts(mission: Pick<MissionView, "nodes">) {
  const total = mission.nodes.length;
  const done = mission.nodes.filter((node) => node.status === "done").length;
  const active = mission.nodes.filter((node) => node.status === "in_progress" || node.status === "in_review").length;
  const blocked = mission.nodes.filter((node) => node.status === "blocked").length;
  return { total, done, active, blocked, remaining: total - done };
}

/** A step's status in plain words. */
export function stepStatusLabel(status: string | null): string {
  switch (status) {
    case null: return "Not started";
    case "done": return "Done";
    case "in_progress": return "In progress";
    case "in_review": return "Being reviewed";
    case "blocked": return "Waiting on an earlier step";
    case "todo": return "Up next";
    case "backlog": return "Not started";
    case "cancelled": return "Cancelled";
    default: return "In progress";
  }
}

/**
 * Why a request needs the person, in one sentence, or null. Built only from
 * the request's current state, in the order a person should act on it.
 */
export function attentionReason(mission: RequestState): string | null {
  const { digest } = mission;
  if (digest.terminal) return null;
  if (digest.openInteraction) {
    if (mission.phase === "awaiting_approval") return digest.revision ? "Review and approve the changes." : "Review and approve the plan.";
    return "Answer a few questions so planning can continue.";
  }
  const waitingHires = digest.team.awaitingApproval;
  // M4: one approval covers the whole new team.
  if (waitingHires) return `Approve ${waitingHires === 1 ? "one new team member" : `your new team of ${waitingHires}`} so work can start.`;
  if (digest.budgetPaused) return "Work reached your spending limit. Raise it to continue.";
  // M5: a publish (or any step) asked a person to confirm before it acts.
  if (digest.pendingConfirmations === 1) return "A step is waiting for you to confirm it.";
  if (digest.pendingConfirmations > 1) return `${digest.pendingConfirmations} steps are waiting for you to confirm them.`;
  if (mission.phase === "approved") return digest.revisionPending ? "Apply the approved changes when you're ready." : "Start work when you're ready.";
  if (digest.stopCode) return STOP_COPY[digest.stopCode] ?? "Work stopped and needs you.";
  if (mission.phase === "paused") return "Work is paused. Resume it when you're ready.";
  const requirement = personRequirement(mission);
  if (requirement) return REQUIREMENT_COPY[requirement];
  return null;
}

/** M3 and M5 decision 17: a finished request, or one copied in while it ran, can get a new round. */
export function canFollowUp(mission: Pick<MissionView, "phase" | "stop">): boolean {
  return mission.phase === "completed" || (mission.phase === "cancelled" && mission.stop?.code === "imported");
}

/** The phase headline, worded for a revision of a launched request (M3) where that differs. */
export function phaseHeadline(mission: RequestState): string {
  if (mission.phase === "approved" && mission.digest.revisionPending) {
    return "Changes approved. Your team keeps working on the current plan until you apply them.";
  }
  if (mission.phase === "awaiting_approval" && mission.digest.revision) {
    return "Your changes are ready to review. Your team keeps working meanwhile.";
  }
  return PHASE_HEADLINE[mission.phase];
}

/** The latest state of a request in one sentence: what needs you, else what is happening. */
export function latestUpdate(mission: RequestState): string {
  const attention = attentionReason(mission);
  if (attention) return attention;
  const { steps, team } = mission.digest;
  // Staffing can already have tasks when a revision is applied to a running request.
  if (mission.phase === "executing" || (mission.phase === "staffing" && steps.withTask > 0)) {
    if (steps.active === 1 && steps.activeTitle) return `Working on "${steps.activeTitle}". ${steps.done} of ${steps.total} steps done.`;
    if (steps.active > 1) return `Working on ${steps.active} steps at once. ${steps.done} of ${steps.total} steps done.`;
    return `${steps.done} of ${steps.total} steps done.`;
  }
  if (mission.phase === "staffing") return `Bringing your team together: ${team.ready} of ${team.total} ready.`;
  return phaseHeadline(mission);
}

/** The journey a request moves through, as a person sees it. */
export const JOURNEY_STAGES = ["Understand", "Plan", "Start", "Work", "Results"] as const;

const PHASE_STAGE: Partial<Record<MissionPhase, number>> = {
  initializing: 0,
  awaiting_strategist: 0,
  understanding: 0,
  clarifying: 0,
  planning: 1,
  awaiting_approval: 1,
  approved: 2,
  staffing: 3,
  executing: 3,
  replanning: 1,
  completed: 4,
};

/** The stage a request is at. Stopped and paused requests stay at the stage they reached. */
export function journeyStage(mission: Pick<MissionView, "phase" | "execution" | "plan" | "approvedAt" | "brief">): number {
  // A launched request stays at Work while its plan is revised, approved or applied (M3): the team keeps working.
  if (mission.execution && mission.phase !== "completed") return 3;
  const direct = PHASE_STAGE[mission.phase];
  if (direct !== undefined) return direct;
  if (mission.execution) return 3;
  if (mission.approvedAt) return 2;
  if (mission.plan) return 1;
  return 0;
}
