import { canonicalJson } from "../domain/render.js";
import { acceptRoleAgent, readRoleAgents, type RoleAgentReading } from "./agent-changes.js";
import {
  isMissionTerminalPhase,
  MISSION_NODE_ORIGIN_KIND,
  MISSION_PLANNING_SKILL_ID,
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
import { observedBillingContradicts } from "../domain/spending-class.js";
import { missionDeliverables } from "./deliverables.js";
import { stepIssueDescription, stepIssueTitle } from "../domain/step-instructions.js";
import { nodeBlockerKeys, nodeIssueDescription, nodeIssueTitle, renderMissionReport } from "../domain/execution.js";
import { strategistRequirements } from "../domain/strategist-guards.js";
import { resolveMissionSettings } from "../domain/settings.js";
import type { MissionNodeState, MissionPatch, MissionPorts, MissionRecord, MissionRunCheckRecord, MissionUnitOfWork, StrategistSnapshot } from "./ports.js";
import { parseOverride } from "./settings.js";
import { advanceStaffing, approvedPlan, publishToolFor } from "./staffing.js";

/** Slack beyond the per-run timeout before a step with no live run counts as settled. */
const STEP_DEADLINE_SLACK_MS = 15 * 60_000;
const STOP_PHASES: MissionPhase[] = ["blocked", "paused", "cancelled", "failed"];
/** Phases a billing contradiction pauses (M5 decision 2): the ones where mission runs happen. */
const BILLING_CHECKED_PHASES: MissionPhase[] = ["awaiting_strategist", "understanding", "planning", "executing", "replanning"];
/** Settled runs one pass reads; the rest wait for the next pass. */
const RUN_CHECKS_PER_PASS = 100;

type RunCheck = Omit<MissionRunCheckRecord, "acceptedAt" | "checkedAt">;

/**
 * M5 decision 1: compares each settled run with the class its estimate
 * approved for the agent's role. The Strategist has no approved class; its
 * current configuration's class stands in. An agent whose contradiction a
 * person accepted no longer contradicts.
 */
async function runBillingChecks(ports: MissionPorts, mission: MissionRecord): Promise<RunCheck[]> {
  if (!BILLING_CHECKED_PHASES.includes(mission.phase as MissionPhase)) return [];
  const runs = await ports.uncheckedRuns(mission, RUN_CHECKS_PER_PASS);
  if (!runs.length) return [];
  const [roles, accepted] = await Promise.all([ports.missionRoles(mission.id), ports.acceptedBillingAgents(mission.id)]);
  const expectedByAgent = new Map(roles.flatMap((role) => role.agentId && role.expectedSpendingClass ? [[role.agentId, role.expectedSpendingClass] as const] : []));
  const acceptedAgents = new Set(accepted);
  return runs.map((run) => {
    const expectedClass = expectedByAgent.get(run.agentId)
      ?? (run.agentId === mission.strategistAgentId ? run.agentSpendingClass : null);
    const contradicts = expectedClass !== null && !acceptedAgents.has(run.agentId) && observedBillingContradicts(expectedClass, run.observed);
    return { runId: run.runId, agentId: run.agentId, expectedClass, observed: run.observed, contradicts };
  });
}

/**
 * M6 decision 1: records a role's agent the first time, and an edit that
 * keeps its class; logs the edit, and the change that paused the mission.
 */
async function recordRoleAgents(tx: MissionPorts, mission: MissionRecord, readings: readonly RoleAgentReading[], paused: boolean, now: Date) {
  for (const reading of readings) {
    const { role, billing, check } = reading;
    if (check.kind === "baseline" || check.kind === "edited") await acceptRoleAgent(tx, reading, now);
    if (check.kind === "edited" || (check.kind === "changed" && paused)) {
      await tx.logActivity({
        companyId: mission.companyId,
        actor: { type: "system", id: "missions" },
        action: check.kind === "edited" ? "mission.role_agent_edited" : "mission.role_agent_changed",
        entity: { type: "mission", id: mission.id },
        issueId: mission.rootIssueId,
        details: check.kind === "edited"
          ? { roleKey: role.roleKey, agentId: role.agentId, spendingClass: billing.spendingClass }
          : { roleKey: role.roleKey, agentId: role.agentId, fromClass: check.fromClass, toClass: check.toClass },
      });
    }
  }
}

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
  // M5 decision 19: the Strategist's step protocol is the mission-planning skill. A no-op once attached.
  if (snapshot.agent && !requirements.length) await ports.ensureAgentSkills(mission.companyId, snapshot.agent.id, [MISSION_PLANNING_SKILL_ID]);
  return { snapshot, requirements };
}

function requirementsFor(snapshot: StrategistSnapshot, settings: MissionSettings): MissionRequirementCode[] {
  return strategistRequirements({ ...snapshot, hireRejected: snapshot.approvalStatus === "rejected", settings });
}

async function gatherFacts(ports: MissionPorts, mission: MissionRecord, settings: MissionSettings, requirements: MissionRequirementCode[], now: Date) {
  const [rootStatus, project, spend, briefProposal] = await Promise.all([
    ports.getIssueStatus(mission.companyId, mission.rootIssueId),
    ports.getProject(mission.companyId, mission.projectId),
    ports.missionSpend(mission, mission.strategistAgentId),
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

  let execution: MissionFacts["execution"] = null;
  if (mission.launchedAt) {
    const [roles, nodes, budgetPaused, plan] = await Promise.all([
      ports.missionRoles(mission.id),
      ports.listMissionNodes(mission.companyId, mission.id),
      ports.projectBudgetPaused(mission.companyId, mission.projectId),
      approvedPlan(ports, mission),
    ]);
    const planNodes = new Map((plan?.graph.nodes ?? []).map((node) => [node.key, node]));
    // M3: roles a revision dropped no longer count for staffing.
    const planRoles = new Set((plan?.workforce.roles ?? []).map((role) => role.roleKey));
    const changes = nodes.flatMap((node) => node.updatedAt ? [node.updatedAt.getTime()] : []);
    execution = {
      roles: roles.filter((role) => !plan || planRoles.has(role.roleKey))
        .map((role) => ({ roleKey: role.roleKey, status: role.status, failureCode: role.failureCode, mode: role.mode })),
      nodes: nodes.map((node) => ({
        nodeKey: node.nodeKey,
        kind: node.kind,
        issueStatus: node.issueId ? node.status : null,
        // After a rework request, a check counts as started only once its agent picked it up again.
        started: node.startedAt !== null && (!node.reworkRequestedAt || node.startedAt > node.reworkRequestedAt),
        blockersOpen: node.openBlockers > 0,
        dependsOn: planNodes.has(node.nodeKey) ? nodeBlockerKeys(planNodes.get(node.nodeKey)!) : [],
        verifiesNodeKeys: planNodes.get(node.nodeKey)?.verifiesNodeKeys ?? [],
        reworkRound: node.reworkRound,
        publish: Boolean(planNodes.get(node.nodeKey)?.publish),
        reworkPending: node.reworkPendingRound != null,
      })),
      maxReworkRounds: settings.maxReworkRounds,
      nodesCreated: nodes.length > 0 && nodes.every((node) => node.issueId !== null),
      budgetPaused,
      ownBudgetReached: mission.projectMode === "attached" && mission.executionBudgetCents !== null
        && Number(executionSpentCents(spend.spentCents, mission.launchSpendBaselineCents)) >= mission.executionBudgetCents,
      lastChangeAt: new Date(Math.max(mission.phaseEnteredAt.getTime(), ...changes)),
      stallTimeoutMs: settings.stallTimeoutHours * 3_600_000,
    };
  }

  // Credits: a refused run on the step or a node task pauses the mission; the
  // balance decides when it continues.
  const creditIssueIds = [mission.currentStepIssueId, ...(execution ? (await ports.listMissionNodes(mission.companyId, mission.id))
    .map((node) => node.issueId) : [])].filter((id): id is string => typeof id === "string");
  const credits = await ports.creditsFacts(mission.companyId, creditIssueIds, mission.phaseEnteredAt);

  const runChecks = await runBillingChecks(ports, mission);
  const roleAgents = await readRoleAgents(ports, mission);

  const capCheck = (mission.estimate as { capCheck?: { withinCap?: boolean } | null } | null)?.capCheck;
  const facts: MissionFacts = {
    phase: mission.phase as MissionPhase,
    phaseEnteredAt: mission.phaseEnteredAt,
    stopCode: (mission.stopCode as MissionFacts["stopCode"]) ?? null,
    resumePhase: (mission.resumePhase as MissionFacts["resumePhase"]) ?? null,
    inputsHeldUntil: mission.inputsHeldUntil,
    credits,
    billingContradiction: runChecks.some((check) => check.contradicts),
    agentChanged: roleAgents.some((reading) => reading.check.kind === "changed"),
    replansLeft: mission.replanCount < settings.maxReplans,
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
      spentCents: Math.ceil(Number(planningSpentCents(mission, spend.spentCents))),
      reservationCents: settings.strategistRunReservationCents,
      planningBudgetCents: mission.planningBudgetCents,
      hardStop: spend.hardStop,
    },
    interaction,
    execution,
  };
  return { facts, brief, briefProposalId: briefProposal?.id ?? null, observedSettledAt, runChecks, roleAgents };
}

function patchFor(mission: MissionRecord, decision: MissionDecision, requirements: MissionRequirementCode[], strategistAgentId: string | null, now: Date): MissionPatch {
  const patch: MissionPatch = { ...decision.counters, requirementCodes: requirements, nextCheckAt: decision.nextCheckAt };
  if (strategistAgentId && strategistAgentId !== mission.strategistAgentId) patch.strategistAgentId = strategistAgentId;
  if (decision.code === "roles_declined" && decision.declinedRoleKeys?.length) {
    // M6 decision 5: a system change request, counted against the replan limit as a person's is.
    patch.changeRequest = `The board declined these roles: ${decision.declinedRoleKeys.join(", ")}. `
      + "Staff their work another way: reuse another agent, give it to another role, or drop it.";
    patch.replanCount = mission.replanCount + 1;
    patch.appliedPlanRevisionId = mission.appliedPlanRevisionId ?? mission.planRevisionId;
  }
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
  if (mission.phase === "staffing") await advanceStaffing(ports, mission, settings, now);
  // Once launched, the Strategist no longer gates the mission.
  const { snapshot, requirements } = mission.launchedAt
    ? { snapshot: { agent: null } as Pick<StrategistSnapshot, "agent">, requirements: [] as MissionRequirementCode[] }
    : await strategistState(ports, mission, settings);
  const { facts, brief, briefProposalId, observedSettledAt, runChecks, roleAgents } = await gatherFacts(ports, mission, settings, requirements, now);
  const decision = decideMission(facts, now);

  let createdNodes: string[] = [];
  let reopened: string[] = [];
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
    const has = (kind: MissionDecision["effects"][number]["kind"]) => decision.effects.some((effect) => effect.kind === kind);
    if (has("create_nodes")) {
      createdNodes = await createNodeIssues(tx, locked);
      if (locked.roundKind === "continue") await closeImportedTasks(tx, locked);
    }
    if (has("cancel_nodes")) await cancelOpenNodes(tx, locked);
    for (const effect of decision.effects) {
      if (effect.kind === "start_rework") reopened.push(...await startRework(tx, locked, effect, settings.maxReworkRounds, now));
      if (effect.kind === "reopen_pending") reopened.push(...await reopenPending(tx, locked, effect.nodeKeys, settings.maxReworkRounds));
    }
    if (has("write_report")) {
      await writeReport(tx, locked);
      await tx.setIssueStatus(locked.companyId, locked.rootIssueId, "done");
      patch.completedAt = now;
    }
    const start = decision.effects.find((effect) => effect.kind === "start_step");
    if (start?.step === "plan" || start?.step === "replan") {
      patch.capabilitySnapshot = await tx.capabilitySnapshot(locked.companyId, locked.strategistAgentId ?? snapshot.agent?.id ?? null, now) as unknown as Record<string, unknown>;
    }
    // M5 decision 4: each settled run is checked once, under the same lock as the pause it may cause.
    await tx.recordRunChecks(locked.companyId, locked.id, runChecks, now);
    await recordRoleAgents(tx, locked, roleAgents, decision.code === "role_agent_changed", now);
    const mismatch = decision.code === "run_billing_unexpected" ? runChecks.find((check) => check.contradicts) : undefined;
    if (mismatch) {
      await tx.logActivity({
        companyId: locked.companyId,
        actor: { type: "system", id: "missions" },
        action: "mission.run_billing_unexpected",
        entity: { type: "mission", id: locked.id },
        issueId: locked.rootIssueId,
        details: { runId: mismatch.runId, agentId: mismatch.agentId, expectedClass: mismatch.expectedClass, observed: mismatch.observed },
      });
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

  // After commit: wake the assignees of new tasks that can start now, and of reworked tasks.
  for (const issueId of [...createdNodes, ...reopened]) await ports.wakeAssignee(committed.companyId, issueId);
  // After a credits pause, every unfinished node task starts again.
  if (decision.effects.some((effect) => effect.kind === "wake_nodes")) {
    for (const node of await ports.listMissionNodes(committed.companyId, committed.id)) {
      if (node.issueId && node.status !== "done" && node.status !== "cancelled") await ports.wakeAssignee(committed.companyId, node.issueId);
    }
  }
  if (decision.effects.some((effect) => effect.kind === "withdraw_hires")) await withdrawOpenHires(ports, committed, "Mission ended");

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

/**
 * Creates the task of every node that has none yet, in topological order so
 * each blocker exists first. Idempotent: each task has a deterministic
 * idempotency key, and the node row records it. Returns the tasks that can
 * start now (no blockers), whose assignees are woken after commit.
 *
 * After a revision (M3) it also finishes the open tasks the revision changed:
 * a task that now waits for a new node gets it as a blocker, and a task whose
 * new role was staffed after the revision gets its agent.
 */
async function createNodeIssues(ports: MissionPorts, mission: MissionRecord): Promise<string[]> {
  const plan = await approvedPlan(ports, mission);
  if (!plan) return [];
  const [nodes, roles] = await Promise.all([ports.listMissionNodes(mission.companyId, mission.id), ports.missionRoles(mission.id)]);
  const agentByRole = new Map(roles.map((role) => [role.roleKey, role.agentId]));
  const roleByKey = new Map(plan.workforce.roles.map((role) => [role.roleKey, role]));
  const graphNodes = new Map(plan.graph.nodes.map((node) => [node.key, node]));
  const issueByKey = new Map(nodes.flatMap((node) => node.issueId ? [[node.nodeKey, node.issueId] as const] : []));
  const ready: string[] = [];
  const created = new Set<string>();
  for (const row of [...nodes].sort((left, right) => left.position - right.position)) {
    if (row.issueId) continue;
    const node = graphNodes.get(row.nodeKey);
    if (!node) continue;
    const blockedBy = nodeBlockerKeys(node).map((key) => issueByKey.get(key)).filter((id): id is string => Boolean(id));
    const issue = await ports.createIssue(mission.companyId, {
      title: nodeIssueTitle(node),
      description: nodeIssueDescription({ missionTitle: mission.title, node, brief: plan.brief, role: roleByKey.get(node.ownerRoleKey) ?? null, publishTool: publishToolFor(mission, node) }),
      status: blockedBy.length ? "blocked" : "todo",
      blockedByIssueIds: blockedBy,
      projectId: mission.projectId,
      goalId: mission.goalId,
      parentId: mission.rootIssueId,
      assigneeAgentId: agentByRole.get(node.ownerRoleKey) ?? null,
      originKind: MISSION_NODE_ORIGIN_KIND,
      originId: mission.id,
      createdByUserId: mission.launchedByUserId,
      // A node a revision added (or brought back) gets a fresh task, not the retired one.
      idempotencyKey: `mission:${mission.id}:node:${node.key}${row.addedInRevisionId ? `:${row.addedInRevisionId}` : ""}`,
    });
    await ports.setNodeIssue(row.id, issue.id);
    issueByKey.set(row.nodeKey, issue.id);
    created.add(row.nodeKey);
    if (!blockedBy.length) ready.push(issue.id);
  }
  for (const row of nodes) {
    const node = graphNodes.get(row.nodeKey);
    if (!node || !row.issueId || created.has(row.nodeKey) || row.status === "done" || row.status === "cancelled" || row.startedAt) continue;
    const agentId = agentByRole.get(node.ownerRoleKey) ?? null;
    const waitsForNew = nodeBlockerKeys(node).some((key) => created.has(key));
    if (!waitsForNew && (row.assigneeAgentId || !agentId)) continue;
    await ports.updateNodeIssue(mission.companyId, row.issueId, {
      title: nodeIssueTitle(node),
      description: nodeIssueDescription({ missionTitle: mission.title, node, brief: plan.brief, role: roleByKey.get(node.ownerRoleKey) ?? null, publishTool: publishToolFor(mission, node) }),
      assigneeAgentId: agentId,
      blockedByIssueIds: nodeBlockerKeys(node).map((key) => issueByKey.get(key)).filter((id): id is string => Boolean(id)),
      ...(waitsForNew ? { status: "blocked" as const } : {}),
    });
    if (!waitsForNew && row.status === "todo") ready.push(row.issueId);
  }
  return ready;
}

/**
 * M3 decision 1: reopens the work a failed check covers, quoting the check's
 * reason, and notes the round on the check. The check stays blocked: its
 * blockers are open again, and the dependency path wakes it when they are done.
 * Returns the reopened tasks, whose assignees are woken after commit.
 */
async function startRework(
  ports: MissionPorts,
  mission: MissionRecord,
  effect: Extract<MissionDecision["effects"][number], { kind: "start_rework" }>,
  maxRounds: number,
  now: Date,
): Promise<string[]> {
  const nodes = await ports.listMissionNodes(mission.companyId, mission.id);
  const check = nodes.find((node) => node.nodeKey === effect.checkNodeKey);
  if (!check?.issueId || !await ports.startReworkRound(check.id, effect.round, now)) return [];
  const reason = await ports.verificationFailureNote(mission.companyId, check.issueId);
  const checkName = check.identifier ?? check.title ?? check.nodeKey;
  const quoted = reason ? reason.split("\n").map((line) => `> ${line}`).join("\n") : "> The check left no note.";
  const reopened: string[] = [];
  for (const node of nodes) {
    if (!node.issueId || !effect.nodeKeys.includes(node.nodeKey)) continue;
    const comment = `The check ${checkName} did not pass, so this work is open again (rework round ${effect.round} of ${maxRounds}).\n\nThe check said:\n\n${quoted}`;
    if (await ports.reopenNodeIssue(mission.companyId, node.issueId, comment)) reopened.push(node.issueId);
  }
  // M6 decision 6: work that used the covered work goes back too; a task not done yet goes back once it is.
  const pendingKeys: string[] = [];
  for (const node of nodes) {
    if (!node.issueId || !(effect.dependentKeys ?? []).includes(node.nodeKey)) continue;
    if (node.status === "done") {
      if (await ports.reopenNodeIssue(mission.companyId, node.issueId, dependentComment(nodes, checkName, effect.nodeKeys, effect.round, maxRounds))) {
        reopened.push(node.issueId);
      }
    } else {
      await ports.setNodeReworkPending(node.id, effect.round, effect.checkNodeKey);
      pendingKeys.push(node.nodeKey);
    }
  }
  await ports.addSystemComment(mission.companyId, check.issueId, `Recheck after rework, round ${effect.round} of ${maxRounds}.`);
  await ports.logActivity({
    companyId: mission.companyId,
    actor: { type: "system", id: "missions" },
    action: "mission.rework_started",
    entity: { type: "mission", id: mission.id },
    issueId: mission.rootIssueId,
    details: { checkNodeKey: effect.checkNodeKey, nodeKeys: effect.nodeKeys, round: effect.round, maxRounds,
      dependentKeys: effect.dependentKeys ?? [], pendingKeys },
  });
  return reopened;
}

/** M6 decision 6: the comment on a dependent sent back, naming the failed check and the covered work that changed. */
function dependentComment(nodes: MissionNodeState[], checkName: string, coveredKeys: readonly string[], round: number, maxRounds: number): string {
  const covered = nodes.filter((node) => coveredKeys.includes(node.nodeKey)).map((node) => node.identifier ?? node.title ?? node.nodeKey);
  return `The check ${checkName} did not pass, so ${covered.join(", ")} is being redone (rework round ${round} of ${maxRounds}). `
    + "This work used it, so it is open again: check it against the new version once that is done.";
}

/** M6 decision 6 (S34): sends back the dependents whose rework waited for their task to be done. */
async function reopenPending(ports: MissionPorts, mission: MissionRecord, nodeKeys: readonly string[], maxRounds: number): Promise<string[]> {
  const nodes = await ports.listMissionNodes(mission.companyId, mission.id);
  const reopened: string[] = [];
  for (const node of nodes) {
    if (!node.issueId || !nodeKeys.includes(node.nodeKey) || node.reworkPendingRound == null) continue;
    const check = nodes.find((entry) => entry.nodeKey === node.reworkPendingCheckKey);
    const checkName = check ? check.identifier ?? check.title ?? check.nodeKey : "a check";
    const comment = dependentComment(nodes, checkName, check ? (await approvedPlanCovered(ports, mission, check.nodeKey)) : [], node.reworkPendingRound, maxRounds);
    if (await ports.reopenNodeIssue(mission.companyId, node.issueId, comment)) reopened.push(node.issueId);
    await ports.setNodeReworkPending(node.id, null, null);
    await ports.logActivity({
      companyId: mission.companyId,
      actor: { type: "system", id: "missions" },
      action: "mission.rework_reached_dependent",
      entity: { type: "mission", id: mission.id },
      issueId: mission.rootIssueId,
      details: { nodeKey: node.nodeKey, checkNodeKey: node.reworkPendingCheckKey, round: node.reworkPendingRound },
    });
  }
  return reopened;
}

async function approvedPlanCovered(ports: MissionPorts, mission: MissionRecord, checkNodeKey: string): Promise<string[]> {
  const plan = await approvedPlan(ports, mission);
  return plan?.graph.nodes.find((node) => node.key === checkNodeKey)?.verifiesNodeKeys ?? [];
}

/**
 * M6 decision 8: once a continue round has its tasks, the imported mission's
 * open node tasks are cancelled, each with a comment that links the new task.
 */
async function closeImportedTasks(ports: MissionPorts, mission: MissionRecord): Promise<void> {
  if (!mission.parentMissionId) return;
  const current = new Map((await ports.listMissionNodes(mission.companyId, mission.id)).map((node) => [node.nodeKey, node]));
  for (const node of await ports.listMissionNodes(mission.companyId, mission.parentMissionId)) {
    if (!node.issueId || node.status === "done" || node.status === "cancelled") continue;
    const next = current.get(node.nodeKey);
    if (!next?.issueId || next.issueId === node.issueId) continue;
    await ports.addSystemComment(mission.companyId, node.issueId,
      `This work goes on in round ${mission.round} of the mission, as ${next.identifier ?? next.title ?? next.nodeKey}.`);
    await ports.setIssueStatus(mission.companyId, node.issueId, "cancelled");
  }
}

/** Cancels every node task that is still open. Agents stay; they run only when work wakes them. */
async function cancelOpenNodes(ports: MissionPorts, mission: MissionRecord): Promise<void> {
  for (const node of await ports.listMissionNodes(mission.companyId, mission.id)) {
    if (node.issueId && node.status && node.status !== "done" && node.status !== "cancelled") {
      await ports.setIssueStatus(mission.companyId, node.issueId, "cancelled");
    }
  }
}

/** Withdraws the hire approvals the mission opened that nobody has decided yet. */
export async function withdrawOpenHires(ports: MissionPorts, mission: MissionRecord, reason: string, userId: string | null = null): Promise<void> {
  for (const role of await ports.missionRoles(mission.id)) {
    if (role.hireApprovalId && (role.status === "awaiting_approval" || role.status === "hiring")) {
      await ports.cancelApproval(mission.companyId, role.hireApprovalId, reason, userId);
    }
  }
}

async function writeReport(ports: MissionPorts, mission: MissionRecord): Promise<void> {
  const plan = await approvedPlan(ports, mission);
  if (!plan) return;
  const nodes = await ports.listMissionNodes(mission.companyId, mission.id);
  const [deliverables, spend] = await Promise.all([
    missionDeliverables(ports, mission),
    ports.missionSpend(mission, null),
  ]);
  const body = renderMissionReport({
    missionTitle: mission.title,
    workforce: plan.workforce,
    graph: plan.graph,
    brief: plan.brief,
    nodes: nodes.map((node) => ({
      nodeKey: node.nodeKey,
      title: node.title ?? node.nodeKey,
      kind: node.kind,
      identifier: node.identifier,
      issueId: node.issueId ?? "",
      status: node.status ?? "missing",
    })),
    deliverables: deliverables ?? [],
    execution: {
      budgetCents: mission.executionBudgetCents ?? 0,
      spentCents: executionSpentCents(spend.spentCents, mission.launchSpendBaselineCents),
      includesUnpricedUsage: spend.includesUnpricedUsage,
      accountingPending: spend.accountingPending,
    },
  });
  await ports.upsertRootDocument(mission.companyId, mission.rootIssueId, "report", "Mission report", body, null, null);
}

/**
 * Planning spend of this round (M3 decision 15): project spend since a
 * follow-up round was created, or all project spend for a first round.
 */
export function planningSpentCents(mission: Pick<MissionRecord, "planningSpendBaselineCents">, totalCents: string): string {
  return executionSpentCents(totalCents, mission.planningSpendBaselineCents);
}

/** Project spend since launch, as an exact decimal string of cents. */
export function executionSpentCents(totalCents: string, baselineCents: string | null): string {
  const value = Number(totalCents) - Number(baselineCents ?? "0");
  return String(Math.max(0, Math.round(value * 1_000_000) / 1_000_000));
}
