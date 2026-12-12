import type {
  MissionBrief,
  MissionGraph,
  MissionWorkforceProposal,
  MissionEstimate,
  MissionContext,
  MissionPlanRoleView,
  MissionResolvedModel,
  MissionStep,
  MissionValidationIssue,
} from "@paperclipai/shared";
import { validateMissionBrief } from "../domain/brief-rules.js";
import { estimateMission, type RoleResolution } from "../domain/estimator.js";
import { resolveModelForRole } from "../domain/model-resolver.js";
import { validateMissionPlan } from "../domain/plan-validator.js";
import { isFrozen, type RevisionRules } from "../domain/revision.js";
import { canonicalJson, renderBriefDocument, renderPlanDocument } from "../domain/render.js";
import { MissionError, type CapabilitySnapshot, type MissionPorts, type MissionRecord, type MissionRoleRecord, type MissionUnitOfWork } from "./ports.js";
import { briefOf, executionSpentCents, missionSettingsOf } from "./reconcile.js";
import { appliedRevisionId, approvedPlan } from "./staffing.js";

/** The running plan's estimate, stored on a revision's estimate (M3). */
export type RunningEstimate = Pick<MissionEstimate, "completeness" | "pricedPortion">;

export interface StepActor {
  companyId: string;
  agentId: string;
  runId: string | null;
  /** Only a run-scoped agent JWT carries a signed run id. */
  source: string;
}

const STEP_PHASE: Record<MissionStep, string> = { brief: "understanding", plan: "planning", replan: "replanning" };

/** The caller must be this mission's Strategist, inside a live run on the current step task. */
async function authorizeStep(ports: MissionPorts, actor: StepActor, missionId: string): Promise<{ mission: MissionRecord; runId: string }> {
  const mission = await ports.getMissionById(missionId);
  if (!mission || mission.companyId !== actor.companyId) throw new MissionError("not_found", "mission_not_found", "Mission not found");
  if (actor.source !== "agent_jwt" || !actor.runId) {
    throw new MissionError("forbidden", "mission_step_requires_run", "Mission steps accept only a run-scoped agent token");
  }
  if (mission.strategistAgentId !== actor.agentId) {
    throw new MissionError("forbidden", "mission_step_not_strategist", "Only the mission's Strategist can work on its steps");
  }
  if (!mission.currentStepIssueId) throw new MissionError("conflict", "mission_no_active_step", "The mission has no active step");
  const issueId = await ports.liveRunIssue(mission.companyId, actor.agentId, actor.runId);
  if (issueId !== mission.currentStepIssueId) {
    throw new MissionError("forbidden", "mission_run_not_on_step", "This run is not working on the mission's current step");
  }
  return { mission, runId: actor.runId };
}

export async function missionContext(uow: MissionUnitOfWork, actor: StepActor, missionId: string): Promise<MissionContext> {
  const ports = uow.root;
  const { mission } = await authorizeStep(ports, actor, missionId);
  const [briefProposal, rejection, clarification, approval] = await Promise.all([
    ports.latestAcceptedProposal(mission.id, "brief"),
    ports.latestRejectedProposal(mission.id, mission.stepSequence),
    mission.clarificationInteractionId ? ports.readInteraction(mission.companyId, mission.clarificationInteractionId) : null,
    mission.approvalInteractionId ? ports.readInteraction(mission.companyId, mission.approvalInteractionId) : null,
  ]);
  return {
    missionId: mission.id,
    step: mission.currentStep as MissionStep,
    stepSequence: mission.stepSequence,
    prompt: mission.prompt,
    constraints: mission.constraints,
    brief: briefOf(briefProposal?.payload),
    clarificationAnswers: clarification?.status === "answered" ? clarification.answers : [],
    rejectionReasons: approval?.status === "rejected" && approval.rejectionReason ? [approval.rejectionReason] : [],
    previousErrors: rejection?.validationIssues ?? [],
    executionBudgetCapCents: mission.executionBudgetCapCents,
    capabilitySnapshot: mission.capabilitySnapshot,
    revision: mission.currentStep === "replan" ? await revisionContext(ports, mission) : null,
    parent: mission.parentMissionId ? await parentContext(ports, mission.companyId, mission.parentMissionId) : null,
    attachments: await ports.issueAttachments(mission.companyId, mission.rootIssueId),
  };
}

/** M3 decision 16: the earlier round's brief, final plan, report, produced documents and agents. */
async function parentContext(ports: MissionPorts, companyId: string, parentId: string): Promise<MissionContext["parent"]> {
  const parent = await ports.getMission(companyId, parentId);
  if (!parent) return null;
  const [briefProposal, plan, report, nodes, roles] = await Promise.all([
    ports.latestAcceptedProposal(parent.id, "brief"),
    approvedPlan(ports, parent),
    ports.rootDocumentBody(companyId, parent.rootIssueId, "report"),
    ports.listMissionNodes(companyId, parent.id),
    ports.missionRoles(parent.id),
  ]);
  const documents = await ports.issueDocuments(companyId, nodes.flatMap((node) => node.issueId ? [node.issueId] : []));
  return {
    missionId: parent.id,
    round: parent.round,
    prompt: parent.prompt,
    brief: briefOf(briefProposal?.payload),
    plan: plan ? { workforce: plan.workforce, graph: plan.graph } : null,
    report,
    documents: nodes.flatMap((node) => node.issueId
      ? (documents.get(node.issueId) ?? []).map((document) => ({ nodeKey: node.nodeKey, issueId: node.issueId!, identifier: node.identifier, key: document.key, title: document.title }))
      : []),
    agents: roles.flatMap((role) => role.agentId ? [{ roleKey: role.roleKey, agentId: role.agentId }] : []),
  };
}

/** M3 decision 6: the running plan, its nodes and what a revision must keep. */
async function revisionContext(ports: MissionPorts, mission: MissionRecord): Promise<MissionContext["revision"]> {
  const [plan, nodes, roles, spend] = await Promise.all([
    approvedPlan(ports, mission),
    ports.listMissionNodes(mission.companyId, mission.id),
    ports.missionRoles(mission.id),
    ports.missionSpend(mission, null),
  ]);
  if (!plan) return null;
  return {
    changeRequest: mission.changeRequest ?? "",
    currentPlan: { workforce: plan.workforce, graph: plan.graph },
    nodes: nodes.map((node) => ({ nodeKey: node.nodeKey, status: node.status, frozen: isFrozen(node), reworkRound: node.reworkRound })),
    staffedRoleKeys: roles.filter(isStaffed).map((role) => role.roleKey),
    execution: { budgetCents: mission.executionBudgetCents ?? 0, spentCents: executionSpentCents(spend.spentCents, mission.launchSpendBaselineCents) },
  };
}

/** M6 decision 5: a role whose hire the board declined keeps its inactive agent, but is not staffed. */
const isStaffed = (role: MissionRoleRecord) => role.agentId !== null && role.failureCode !== "role_hire_rejected";

/** What a revision proposal must keep: the running plan's frozen nodes and staffed roles. */
async function revisionRules(ports: MissionPorts, mission: MissionRecord): Promise<RevisionRules> {
  const [plan, nodes, roles] = await Promise.all([
    approvedPlan(ports, mission),
    ports.listMissionNodes(mission.companyId, mission.id),
    ports.missionRoles(mission.id),
  ]);
  const frozenKeys = new Set(nodes.filter((node) => isFrozen(node)).map((node) => node.nodeKey));
  const staffedKeys = new Set(roles.filter(isStaffed).map((role) => role.roleKey));
  return {
    frozenNodes: (plan?.graph.nodes ?? []).filter((node) => frozenKeys.has(node.key)),
    staffedRoles: (plan?.workforce.roles ?? []).filter((role) => staffedKeys.has(role.roleKey)),
    declinedRoleKeys: roles.filter((role) => role.failureCode === "role_hire_rejected").map((role) => role.roleKey),
  };
}

export type ProposalResult =
  | { status: "accepted"; revisionId: string; replayed: boolean }
  | { status: "rejected"; issues: MissionValidationIssue[] };

/**
 * Shared proposal flow: lock the mission, recheck that the step is still
 * current, then record the proposal (accepted with its rendered document, or
 * rejected with its issues) in one transaction.
 */
async function submit(
  uow: MissionUnitOfWork,
  actor: StepActor,
  missionId: string,
  step: MissionStep,
  stepSequence: number,
  payload: Record<string, unknown>,
  now: Date,
  accept: (tx: MissionPorts, mission: MissionRecord) => Promise<
    { ok: false; issues: MissionValidationIssue[] } | { ok: true; document: { title: string; body: string }; patch: (revisionId: string) => Record<string, unknown> }
  >,
): Promise<ProposalResult> {
  const { runId } = await authorizeStep(uow.root, actor, missionId);
  return uow.transaction(async (tx) => {
    const mission = await tx.lockMission(missionId);
    const payloadSha256 = tx.sha256(canonicalJson(payload));
    // The same run resending the same accepted proposal gets the first answer, even after the mission moved on.
    const accepted = mission && mission.companyId === actor.companyId ? await tx.acceptedProposal(mission.id, stepSequence) : null;
    if (accepted && accepted.step === step && accepted.runId === runId && accepted.payloadSha256 === payloadSha256 && accepted.documentRevisionId) {
      return { status: "accepted", revisionId: accepted.documentRevisionId, replayed: true };
    }
    if (!mission || mission.phase !== STEP_PHASE[step] || mission.currentStep !== step || mission.stepSequence !== stepSequence) {
      throw new MissionError("conflict", "mission_step_stale", "This step is no longer the mission's current step", {
        currentStep: mission?.currentStep ?? null, stepSequence: mission?.stepSequence ?? null,
      });
    }
    await tx.assertRunWriteAllowed(mission.companyId, actor.agentId, runId);
    if (accepted) {
      throw new MissionError("conflict", "mission_step_already_recorded", "A proposal was already accepted for this step");
    }
    const base = { companyId: mission.companyId, missionId: mission.id, step, stepSequence, runId, agentId: actor.agentId, payloadSha256 };
    const outcome = await accept(tx, mission);
    if (!outcome.ok) {
      const { replayed } = await tx.insertProposal({ ...base, status: "rejected", payload, validationIssues: outcome.issues, documentRevisionId: null });
      if (!replayed) {
        await tx.compareAndSet(mission.id, mission.phaseVersion, { proposalRejections: mission.proposalRejections + 1 }, now);
        await tx.notify(mission.companyId, mission.id);
      }
      return { status: "rejected", issues: outcome.issues };
    }
    // A revision (M3) is a new revision of the same plan document.
    const documentKey = step === "brief" ? "brief" : "plan";
    const document = await tx.upsertRootDocument(mission.companyId, mission.rootIssueId, documentKey, outcome.document.title, outcome.document.body, runId, actor.agentId);
    await tx.insertProposal({ ...base, status: "accepted", payload, validationIssues: [], documentRevisionId: document.revisionId });
    await tx.compareAndSet(mission.id, mission.phaseVersion, outcome.patch(document.revisionId), now);
    await tx.logActivity({
      companyId: mission.companyId,
      actor: { type: "agent", id: actor.agentId, agentId: actor.agentId, runId },
      action: step === "brief" ? "mission.brief_recorded" : step === "replan" ? "mission.revision_recorded" : "mission.plan_recorded",
      entity: { type: "mission", id: mission.id },
      issueId: mission.rootIssueId,
      details: { stepSequence, revisionId: document.revisionId },
    });
    await tx.notify(mission.companyId, mission.id);
    return { status: "accepted", revisionId: document.revisionId, replayed: false };
  });
}

export function submitBriefProposal(uow: MissionUnitOfWork, actor: StepActor, missionId: string, body: { stepSequence: number; brief: unknown }, now: Date) {
  return submit(uow, actor, missionId, "brief", body.stepSequence, { brief: body.brief }, now, async (tx) => {
    const result = validateMissionBrief(body.brief);
    if (!result.ok) return { ok: false, issues: result.issues };
    return {
      ok: true,
      document: { title: "Mission brief", body: renderBriefDocument(result.brief) },
      patch: (revisionId) => ({ briefRevisionId: revisionId, briefSha256: tx.sha256(canonicalJson(result.brief)) }),
    };
  });
}

/** A plan proposal answers a `plan` step, or (M3) a `replan` step of a launched mission. */
export async function submitPlanProposal(
  uow: MissionUnitOfWork,
  actor: StepActor,
  missionId: string,
  body: { stepSequence: number; workforce: unknown; graph: unknown; narrativeMarkdown?: string },
  now: Date,
) {
  // submit() checks the step again under the mission lock.
  const step = (await uow.root.getMissionById(missionId))?.currentStep === "replan" ? "replan" : "plan";
  return submit(uow, actor, missionId, step, body.stepSequence, { workforce: body.workforce, graph: body.graph, narrativeMarkdown: body.narrativeMarkdown ?? "" }, now, async (tx, mission) => {
    const brief = briefOf((await tx.latestAcceptedProposal(mission.id, "brief"))?.payload);
    if (!brief) throw new MissionError("conflict", "mission_brief_missing", "The mission has no accepted brief");
    const snapshot = (mission.capabilitySnapshot ?? { takenAt: "", agents: [], models: [] }) as unknown as CapabilitySnapshot;
    const checked = await checkPlan(tx, mission, snapshot, brief, body.workforce, body.graph, step === "replan" ? await revisionRules(tx, mission) : undefined);
    if (!checked.ok) return checked;
    return {
      ok: true,
      document: { title: "Mission plan", body: checked.documentBody },
      patch: (revisionId) => ({
        planRevisionId: revisionId,
        planSha256: checked.planSha256,
        estimate: { ...checked.estimate, ...(step === "replan" ? { running: runningEstimate(mission) } : {}) },
      }),
    };
  });
}

/**
 * Validates a plan against a capability snapshot, resolves each role's model,
 * and estimates it (M1 decisions; M6 decision 8 reuses it for an imported
 * plan). Returns the plan document and the estimate to store.
 */
export async function checkPlan(
  tx: MissionPorts,
  mission: MissionRecord,
  snapshot: CapabilitySnapshot,
  brief: MissionBrief,
  workforceInput: unknown,
  graphInput: unknown,
  revision?: RevisionRules,
): Promise<{ ok: false; issues: MissionValidationIssue[] } | { ok: true; documentBody: string; planSha256: string; estimate: Record<string, unknown>; workforce: MissionWorkforceProposal; graph: MissionGraph }> {
    const result = validateMissionPlan(workforceInput, graphInput, {
      brief,
      reusableAgentIds: new Set(snapshot.agents.map((agent) => agent.agentId)),
      strategistAgentId: mission.strategistAgentId,
      publishTools: snapshot.publishTools ?? [],
      // A snapshot taken before M5 lists no catalog skills; its plans name none.
      catalogSkillIds: new Set((snapshot.catalogSkills ?? []).map((skill) => skill.id)),
      ...(revision ? { revision } : {}),
    });
    if (!result.ok) return { ok: false, issues: result.issues };

    const settings = missionSettingsOf(mission);
    const agents = new Map(snapshot.agents.map((agent) => [agent.agentId, agent]));
    const roles: RoleResolution[] = [];
    const roleViews: MissionPlanRoleView[] = [];
    for (const role of result.workforce.roles) {
      let resolved: MissionResolvedModel | null = null;
      let unresolvedReason: string | null = null;
      if (role.staffing.mode === "reuse") {
        const agent = agents.get(role.staffing.agentId);
        if (agent?.model) resolved = { adapterType: agent.adapterType, model: agent.model, spendingClass: agent.spendingClass };
        else unresolvedReason = "reused_agent_model_unknown";
      } else {
        const resolution = resolveModelForRole({ tier: role.modelTier, requiresTools: role.requiresTools }, snapshot.models, settings);
        resolved = resolution.resolved;
        unresolvedReason = resolution.reason;
      }
      roles.push({ roleKey: role.roleKey, resolved });
      roleViews.push({
        roleKey: role.roleKey,
        title: role.title,
        kind: role.kind,
        staffing: role.staffing.mode,
        agentId: role.staffing.mode === "reuse" ? role.staffing.agentId : null,
        modelTier: role.modelTier,
        resolvedModel: resolved,
        unresolvedReason,
        nodeCount: result.stats.nodesPerRole[role.roleKey] ?? 0,
      });
    }
    const estimate = estimateMission({
      workforce: result.workforce,
      graph: result.graph,
      roles,
      price: tx.pricer,
      executionBudgetCapCents: mission.executionBudgetCapCents,
    });
    const documentBody = renderPlanDocument({ workforce: result.workforce, graph: result.graph, stats: result.stats, estimate, roles });
    return {
      ok: true,
      documentBody,
      planSha256: tx.sha256(canonicalJson({ workforce: result.workforce, graph: result.graph })),
      estimate: { ...estimate, planRoles: roleViews, planStats: result.stats },
      workforce: result.workforce,
      graph: result.graph,
    };
}

/**
 * M3 decision 8: the running plan's estimate, kept on a revision's estimate so
 * the board sees the extra cost. While no revision of this change request was
 * proposed yet, the stored estimate is the running plan's; after a rejected
 * revision, the earlier revision carried it.
 */
function runningEstimate(mission: MissionRecord): RunningEstimate | null {
  const stored = mission.estimate as (MissionEstimate & { running?: RunningEstimate | null }) | null;
  if (!stored) return null;
  if (appliedRevisionId(mission) === mission.planRevisionId) return { completeness: stored.completeness, pricedPortion: stored.pricedPortion };
  return stored.running ?? null;
}
