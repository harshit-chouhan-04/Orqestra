import { canonicalJson } from "../domain/render.js";
import {
  isMissionTerminalPhase,
  MISSION_STEP_ORIGIN_KIND,
  missionBriefSchema,
  type MissionBrief,
  type MissionPhase,
  type MissionRequirementCode,
  type MissionSettings,
  type MissionStep,
} from "@paperclipai/shared";
import { blockingAmbiguities } from "../domain/brief-rules.js";
import { decideMission, type MissionDecision, type MissionFacts } from "../domain/state-machine.js";
import { stepIssueDescription, stepIssueTitle } from "../domain/step-instructions.js";
import { strategistRequirements } from "../domain/strategist-guards.js";
import { resolveMissionSettings } from "../domain/settings.js";
import type { MissionPatch, MissionPorts, MissionRecord, MissionUnitOfWork, StrategistSnapshot } from "./ports.js";
import { parseOverride } from "./settings.js";

/** Slack beyond the per-run timeout before a step with no live run counts as settled. */
const STEP_DEADLINE_SLACK_MS = 15 * 60_000;
const STOP_PHASES: MissionPhase[] = ["blocked", "paused", "cancelled", "failed"];

export function missionSettingsOf(mission: Pick<MissionRecord, "settingsSnapshot">): MissionSettings {
  return resolveMissionSettings(parseOverride(mission.settingsSnapshot), null).effective;
}

export function briefOf(payload: Record<string, unknown> | null | undefined): MissionBrief | null {
  const parsed = missionBriefSchema.safeParse(payload?.brief);
  return parsed.success ? parsed.data : null;
}

export async function strategistState(ports: MissionPorts, mission: MissionRecord, settings: MissionSettings) {
  let snapshot = await ports.strategist(mission.companyId, mission.strategistApprovalId);
  let requirements = requirementsFor(snapshot, settings);
  // Missing or loose limits are the one requirement the server fixes itself.
  if (requirements.includes("strategist_limits_missing") && snapshot.agent
    && await ports.applyStrategistGuards(mission.companyId, snapshot.agent.id, settings)) {
    snapshot = await ports.strategist(mission.companyId, mission.strategistApprovalId);
    requirements = requirementsFor(snapshot, settings);
  }
  return { snapshot, requirements };
}

function requirementsFor(snapshot: StrategistSnapshot, settings: MissionSettings): MissionRequirementCode[] {
  return strategistRequirements({ ...snapshot, hireRejected: snapshot.approvalStatus === "rejected", settings });
}

async function gatherFacts(ports: MissionPorts, mission: MissionRecord, settings: MissionSettings, requirements: MissionRequirementCode[], now: Date) {
  const [rootStatus, project, spend, briefProposal] = await Promise.all([
    ports.getIssueStatus(mission.companyId, mission.rootIssueId),
    ports.getProject(mission.companyId, mission.projectId),
    ports.planningSpend(mission.companyId, mission.projectId, mission.strategistAgentId),
    ports.latestAcceptedProposal(mission.id, "brief"),
  ]);
  const brief = briefOf(briefProposal?.payload);

  let step: MissionFacts["step"] = null;
  let observedSettledAt: Date | null = null;
  if (mission.currentStep && mission.currentStepIssueId && mission.currentStepStartedAt) {
    const [runs, accepted] = await Promise.all([
      ports.stepRunFacts(mission.companyId, mission.currentStepIssueId, mission.currentStepStartedAt),
      ports.acceptedProposal(mission.id, mission.stepSequence),
    ]);
    if (!accepted && !mission.currentStepSettledAt) {
      if (runs.issueStatus === "done" || runs.issueStatus === "cancelled") observedSettledAt = runs.issueUpdatedAt ?? now;
      else if (!runs.activeRun && runs.lastFinishedAt) observedSettledAt = runs.lastFinishedAt;
    }
    step = {
      name: mission.currentStep as MissionStep,
      issueStatus: runs.issueStatus ?? "unknown",
      startedAt: mission.currentStepStartedAt,
      recorded: accepted !== null,
      runActive: runs.activeRun,
      settledAt: mission.currentStepSettledAt ?? observedSettledAt,
    };
  }

  let interaction: MissionFacts["interaction"] = null;
  if (mission.phase === "clarifying" && mission.clarificationInteractionId) {
    const found = await ports.readInteraction(mission.companyId, mission.clarificationInteractionId);
    if (found) interaction = { kind: "clarification", status: found.status, targetsCurrentPlan: false };
  } else if (mission.phase === "awaiting_approval" && mission.approvalInteractionId) {
    const found = await ports.readInteraction(mission.companyId, mission.approvalInteractionId);
    if (found) interaction = { kind: "approval", status: found.status, targetsCurrentPlan: found.targetRevisionId === mission.planRevisionId };
  }

  const capCheck = (mission.estimate as { capCheck?: { withinCap?: boolean } | null } | null)?.capCheck;
  const facts: MissionFacts = {
    phase: mission.phase as MissionPhase,
    phaseEnteredAt: mission.phaseEnteredAt,
    hasBrief: brief !== null,
    blockingAmbiguities: brief ? blockingAmbiguities(brief).length : 0,
    clarificationRounds: mission.clarificationRounds,
    stepAttempts: mission.stepAttempts,
    proposalRejections: mission.proposalRejections,
    planRejections: mission.planRejections,
    overCapReplans: mission.overCapReplans,
    rootIssueStatus: rootStatus ?? "cancelled",
    projectArchived: project === null || project.archived,
    requirements,
    setupTimeoutMs: settings.strategistSetupTimeoutHours * 3_600_000,
    stepTimeoutMs: settings.strategistRunTimeoutSec * 1000 + STEP_DEADLINE_SLACK_MS,
    step,
    planIsOverCap: capCheck?.withinCap === false,
    budget: {
      spentCents: spend.spentWholeCents,
      reservationCents: settings.strategistRunReservationCents,
      planningBudgetCents: mission.planningBudgetCents,
      hardStop: spend.hardStop,
    },
    interaction,
  };
  return { facts, brief, briefProposalId: briefProposal?.id ?? null, observedSettledAt };
}

function patchFor(mission: MissionRecord, decision: MissionDecision, requirements: MissionRequirementCode[], strategistAgentId: string | null, now: Date): MissionPatch {
  const patch: MissionPatch = { ...decision.counters, requirementCodes: requirements, nextCheckAt: decision.nextCheckAt };
  if (strategistAgentId && strategistAgentId !== mission.strategistAgentId) patch.strategistAgentId = strategistAgentId;
  if (decision.to !== mission.phase) {
    patch.phase = decision.to;
    patch.phaseEnteredAt = now;
    patch.stopCode = (STOP_PHASES as string[]).includes(decision.to) ? decision.code : null;
    patch.resumePhase = decision.resumePhase;
    if (decision.to === "cancelled") patch.cancelledAt = now;
  }
  const effects = decision.effects.map((effect) => effect.kind);
  if (effects.includes("close_step") && !effects.includes("start_step")) {
    patch.currentStep = null;
    patch.currentStepIssueId = null;
    patch.currentStepStartedAt = null;
    patch.currentStepSettledAt = null;
  }
  const start = decision.effects.find((effect) => effect.kind === "start_step");
  if (start) {
    patch.stepSequence = mission.stepSequence + 1;
    patch.currentStep = start.step;
    patch.currentStepIssueId = null;
    patch.currentStepStartedAt = now;
    patch.currentStepSettledAt = null;
  }
  if (decision.effects.some((effect) => effect.kind === "open_approval")) patch.approvalInteractionId = null;
  if (decision.effects.some((effect) => effect.kind === "open_clarification")) patch.clarificationInteractionId = null;
  return patch;
}

/** Creates the step task for the current step sequence if it does not exist yet (idempotent). */
async function ensureStepIssue(ports: MissionPorts, mission: MissionRecord): Promise<string | null> {
  if (!mission.currentStep || mission.currentStepIssueId || !mission.strategistAgentId) return mission.currentStepIssueId;
  const step = mission.currentStep as MissionStep;
  const issue = await ports.createIssue(mission.companyId, {
    title: stepIssueTitle(step, mission.title, mission.stepAttempts),
    description: stepIssueDescription({ missionId: mission.id, step, stepSequence: mission.stepSequence }),
    status: "todo",
    projectId: mission.projectId,
    goalId: mission.goalId,
    parentId: mission.rootIssueId,
    assigneeAgentId: mission.strategistAgentId,
    originKind: MISSION_STEP_ORIGIN_KIND,
    originId: mission.id,
    createdByUserId: null,
    idempotencyKey: `mission:${mission.id}:step:${mission.stepSequence}`,
  });
  return issue.id;
}

/**
 * One reconciliation pass: read the facts, decide, then apply the decision in
 * one transaction guarded by the mission's phase version. Interactions and the
 * assignee wakeup run after commit with idempotency keys derived from the
 * committed row, so a crash between the two is repaired by the next pass.
 */
export async function reconcileMission(uow: MissionUnitOfWork, missionId: string, now: Date): Promise<void> {
  const ports = uow.root;
  const mission = await ports.getMissionById(missionId);
  if (!mission || isMissionTerminalPhase(mission.phase as MissionPhase)) return;
  const settings = missionSettingsOf(mission);
  const { snapshot, requirements } = await strategistState(ports, mission, settings);
  const { facts, brief, briefProposalId, observedSettledAt } = await gatherFacts(ports, mission, settings, requirements, now);
  const decision = decideMission(facts, now);

  const committed = await uow.transaction(async (tx) => {
    const locked = await tx.lockMission(mission.id);
    if (!locked || locked.phaseVersion !== mission.phaseVersion) {
      await tx.notify(mission.companyId, mission.id);
      return null;
    }
    const patch = patchFor(locked, decision, requirements, snapshot.agent?.id ?? null, now);
    if (observedSettledAt && !patch.currentStepStartedAt && locked.currentStep) patch.currentStepSettledAt = observedSettledAt;
    if (decision.to === "approved") {
      const approval = locked.approvalInteractionId ? await tx.readInteraction(locked.companyId, locked.approvalInteractionId) : null;
      patch.approvedAt = now;
      patch.approvedByUserId = approval?.resolvedByUserId ?? null;
    }
    if (decision.effects.some((effect) => effect.kind === "close_step") && locked.currentStepIssueId) {
      const accepted = await tx.acceptedProposal(locked.id, locked.stepSequence);
      const status = await tx.getIssueStatus(locked.companyId, locked.currentStepIssueId);
      if (status && status !== "done" && status !== "cancelled") {
        await tx.setIssueStatus(locked.companyId, locked.currentStepIssueId, accepted ? "done" : "cancelled");
      }
    }
    if (decision.to === "cancelled" && facts.rootIssueStatus !== "cancelled") {
      await tx.setIssueStatus(locked.companyId, locked.rootIssueId, "cancelled");
    }
    const start = decision.effects.find((effect) => effect.kind === "start_step");
    if (start?.step === "plan") {
      patch.capabilitySnapshot = await tx.capabilitySnapshot(locked.companyId, locked.strategistAgentId ?? snapshot.agent?.id ?? null, now) as unknown as Record<string, unknown>;
    }
    const changed = (Object.keys(patch) as Array<keyof MissionPatch>)
      .some((key) => !sameValue(patch[key], (locked as unknown as Record<string, unknown>)[key]));
    if (!changed && !decision.effects.length) return locked;
    let next = await tx.compareAndSet(locked.id, locked.phaseVersion, patch, now);
    if (!next) return null;
    if (start) {
      const issueId = await ensureStepIssue(tx, next);
      if (issueId) next = await tx.compareAndSet(next.id, next.phaseVersion, { currentStepIssueId: issueId }, now) ?? next;
    }
    if (decision.to !== locked.phase || decision.code) {
      await tx.logActivity({
        companyId: locked.companyId,
        actor: { type: "system", id: "missions" },
        action: decision.to !== locked.phase ? "mission.phase_changed" : "mission.updated",
        entity: { type: "mission", id: locked.id },
        issueId: locked.rootIssueId,
        details: { from: locked.phase, to: decision.to, code: decision.code, requirements },
      });
    }
    return next;
  });
  if (!committed) return;

  // After commit: wake the Strategist and open or withdraw interactions.
  if (decision.effects.some((effect) => effect.kind === "start_step") && committed.currentStepIssueId) {
    await ports.wakeAssignee(committed.companyId, committed.currentStepIssueId);
  }
  if (decision.effects.some((effect) => effect.kind === "withdraw_interactions")) {
    for (const id of [mission.clarificationInteractionId, mission.approvalInteractionId]) {
      if (id) await ports.withdrawInteraction(committed.companyId, committed.rootIssueId, id, "Mission ended");
    }
  }
  if (decision.effects.some((effect) => effect.kind === "open_clarification") && brief) {
    const opened = await ports.openClarification(committed.companyId, committed.rootIssueId, {
      idempotencyKey: `mission:${committed.id}:clarify:${briefProposalId}`,
      questions: blockingAmbiguities(brief).map((ambiguity) => ({
        id: ambiguity.key,
        prompt: ambiguity.question,
        options: ambiguity.options ?? [],
        defaultAssumption: ambiguity.defaultAssumption ?? null,
      })),
      addresseeUserId: committed.createdByUserId,
    });
    await storeInteraction(uow, committed, { clarificationInteractionId: opened.id }, now);
  }
  if (decision.effects.some((effect) => effect.kind === "open_approval") && committed.planRevisionId) {
    const document = await ports.documentForRevision(committed.companyId, committed.rootIssueId, "plan");
    if (document && document.revisionId === committed.planRevisionId) {
      const opened = await ports.openApproval(committed.companyId, committed.rootIssueId, {
        idempotencyKey: `mission:${committed.id}:approve:${committed.planRevisionId}:${committed.phaseVersion}`,
        documentId: document.documentId,
        revisionId: document.revisionId,
        revisionNumber: document.revisionNumber,
        addresseeUserId: committed.createdByUserId,
      });
      await storeInteraction(uow, committed, { approvalInteractionId: opened.id }, now);
    }
  }
}

/** Value equality for patch fields: dates by instant, arrays and objects by canonical JSON. */
function sameValue(next: unknown, current: unknown): boolean {
  if (next instanceof Date || current instanceof Date) {
    return (next instanceof Date ? next.getTime() : next ?? null) === (current instanceof Date ? current.getTime() : current ?? null);
  }
  if (typeof next === "object" && next !== null) return canonicalJson(next) === canonicalJson(current ?? null);
  return (next ?? null) === (current ?? null);
}

async function storeInteraction(uow: MissionUnitOfWork, mission: MissionRecord, patch: MissionPatch, now: Date) {
  await uow.transaction(async (tx) => {
    const locked = await tx.lockMission(mission.id);
    if (!locked || locked.phase !== mission.phase) return;
    await tx.compareAndSet(locked.id, locked.phaseVersion, patch, now);
  });
}
