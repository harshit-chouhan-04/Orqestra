import {
  missionGraphSchema,
  missionWorkforceProposalSchema,
  type MissionBrief,
  type MissionGraph,
  type MissionGraphNode,
  type MissionPlanRoleView,
  type MissionRole,
  type MissionSettings,
  type MissionWorkforceProposal,
} from "@paperclipai/shared";
import { hiredAgentName, roleInstructions } from "../domain/execution.js";
import type { ModelCandidate } from "../domain/model-resolver.js";
import type { CapabilitySnapshot, MissionPorts, MissionRecord, MissionRoleRecord, PublishTool } from "./ports.js";
import { briefOf } from "./reconcile.js";

/** A `hiring` claim older than this with no tagged agent was lost in a crash and may be taken again. */
const STALE_HIRE_CLAIM_MS = 10 * 60_000;

export interface ApprovedPlan {
  workforce: MissionWorkforceProposal;
  graph: MissionGraph;
  brief: MissionBrief | null;
  roleViews: MissionPlanRoleView[];
}

/** The plan revision the mission runs (M3): a newer approved revision runs only once Launch applies it. */
export function appliedRevisionId(mission: Pick<MissionRecord, "appliedPlanRevisionId" | "planRevisionId">): string | null {
  return mission.appliedPlanRevisionId ?? mission.planRevisionId;
}

/**
 * A plan the board approved: by default the one the mission runs; `proposed`
 * reads the current plan revision, which Launch starts or (M3) applies.
 */
export async function approvedPlan(ports: MissionPorts, mission: MissionRecord, which: "applied" | "proposed" = "applied"): Promise<ApprovedPlan | null> {
  const revisionId = which === "applied" ? appliedRevisionId(mission) : mission.planRevisionId;
  if (!revisionId) return null;
  const [planProposal, briefProposal] = await Promise.all([
    ports.proposalForRevision(mission.id, revisionId),
    ports.latestAcceptedProposal(mission.id, "brief"),
  ]);
  if (!planProposal) return null;
  const workforce = missionWorkforceProposalSchema.safeParse(planProposal.payload?.workforce);
  const graph = missionGraphSchema.safeParse(planProposal.payload?.graph);
  if (!workforce.success || !graph.success) return null;
  const roleViews = ((mission.estimate as { planRoles?: MissionPlanRoleView[] } | null)?.planRoles ?? []);
  return { workforce: workforce.data, graph: graph.data, brief: briefOf(briefProposal?.payload), roleViews };
}

function agentRoleFor(role: MissionRole): string {
  if (role.kind === "lead") return "pm";
  if (role.kind === "verifier") return "qa";
  return "general";
}

/** The candidate a hire copies credentials from: the one the plan resolved, as recorded in the snapshot. */
/** M5: the publish node's tool as the snapshot named it, for its task description. */
export function publishToolFor(mission: Pick<MissionRecord, "capabilitySnapshot">, node: MissionGraphNode): PublishTool | null {
  if (!node.publish) return null;
  const tools = (mission.capabilitySnapshot as unknown as CapabilitySnapshot | null)?.publishTools ?? [];
  return tools.find((tool) => tool.connectionId === node.publish!.connectionId && tool.toolName === node.publish!.toolName) ?? null;
}

function sourceCandidate(mission: MissionRecord, adapterType: string, model: string): ModelCandidate | null {
  const snapshot = mission.capabilitySnapshot as unknown as CapabilitySnapshot | null;
  return snapshot?.models.find((candidate) => candidate.adapterType === adapterType && candidate.model === model) ?? null;
}

/**
 * Moves every role of a staffing mission one step forward. Idempotent: a role
 * is claimed (`pending` -> `hiring`) before its hire, and a hired agent carries
 * the mission and role in its metadata, so a retry finds it instead of hiring
 * again. Failures are recorded on the role; the state machine turns them into
 * a stop.
 */
export async function advanceStaffing(ports: MissionPorts, mission: MissionRecord, settings: MissionSettings, now: Date): Promise<void> {
  const roles = await ports.missionRoles(mission.id);
  if (!roles.some((role) => role.status !== "ready" && role.status !== "failed")) return;
  const plan = await approvedPlan(ports, mission);
  if (!plan) {
    for (const role of roles) {
      if (role.status !== "ready" && role.status !== "failed") {
        await ports.updateMissionRole(role.id, role.status, { status: "failed", failureCode: "role_hire_failed" }, now);
      }
    }
    return;
  }
  const byKey = new Map(plan.workforce.roles.map((role) => [role.roleKey, role]));
  for (const row of roles) {
    const role = byKey.get(row.roleKey);
    // M3: a role the running plan no longer uses (a revision dropped it) gets no work and is left as it is.
    if (!role) continue;
    if (row.mode === "reuse") await checkReusedRole(ports, mission, row, settings, now);
    else await advanceHiredRole(ports, mission, row, role, plan, settings, now);
  }
  await askForTeam(ports, mission, new Set(byKey.keys()), now);
}

/**
 * M4 decisions 2 and 3: once every hired role of the pass has its pending
 * agent, the board is asked once for all of them with one `hire_agents`
 * approval, which every role then waits on. An open team approval the mission
 * already has for exactly these agents (a crash before the roles recorded it)
 * is adopted instead of asking twice. Nothing is asked while a role is still
 * being hired or after one failed: the mission stops on the failure.
 */
async function askForTeam(ports: MissionPorts, mission: MissionRecord, planRoleKeys: ReadonlySet<string>, now: Date): Promise<void> {
  const roles = (await ports.missionRoles(mission.id)).filter((role) => role.mode !== "reuse" && planRoleKeys.has(role.roleKey));
  const waiting = roles.filter((role) => role.status === "awaiting_approval" && !role.hireApprovalId && role.agentId);
  if (!waiting.length) return;
  if (roles.some((role) => role.status === "pending" || role.status === "hiring" || role.status === "failed")) return;
  const agentIds = waiting.map((role) => role.agentId!);
  const open = await ports.openTeamHireApproval(mission.companyId, mission.id);
  const sameTeam = open && open.agentIds.length === agentIds.length && agentIds.every((id) => open.agentIds.includes(id));
  const approvalId = sameTeam
    ? open.id
    : await ports.requestTeamHire({ companyId: mission.companyId, missionId: mission.id, agentIds, requestedByUserId: mission.launchedByUserId });
  for (const role of waiting) await ports.updateMissionRole(role.id, "awaiting_approval", { hireApprovalId: approvalId }, now);
  if (sameTeam) return;
  await ports.logActivity({
    companyId: mission.companyId,
    actor: { type: "system", id: "missions" },
    action: "mission.team_hire_requested",
    entity: { type: "mission", id: mission.id },
    issueId: mission.rootIssueId,
    details: { approvalId, roleKeys: waiting.map((role) => role.roleKey), agentIds },
  });
}

async function checkReusedRole(ports: MissionPorts, mission: MissionRecord, row: MissionRoleRecord, settings: MissionSettings, now: Date) {
  if (row.status === "ready" || row.status === "failed" || !row.agentId) {
    if (!row.agentId && row.status !== "failed") {
      await ports.updateMissionRole(row.id, row.status, { status: "failed", failureCode: "role_agent_unavailable" }, now);
    }
    return;
  }
  const agent = await ports.agentStaffing(mission.companyId, row.agentId);
  if (!agent || agent.unassignableReason) {
    await ports.updateMissionRole(row.id, row.status, { status: "failed", failureCode: "role_agent_unavailable" }, now);
    return;
  }
  if (settings.requirePricedModelsForRoles && agent.spendingClass === "unpriced") {
    await ports.updateMissionRole(row.id, row.status, { status: "failed", failureCode: "role_model_unset" }, now);
    return;
  }
  await ports.updateMissionRole(row.id, row.status, { status: "ready" }, now);
}

async function advanceHiredRole(
  ports: MissionPorts,
  mission: MissionRecord,
  row: MissionRoleRecord,
  role: MissionRole,
  plan: ApprovedPlan,
  settings: MissionSettings,
  now: Date,
) {
  if (row.status === "awaiting_approval") {
    await settleApproval(ports, mission, row, now);
    return;
  }
  if (row.status !== "pending" && row.status !== "hiring") return;

  // A crash between the hire and the row update left a tagged agent: adopt it.
  const existing = await ports.findMissionAgent(mission.companyId, mission.id, row.roleKey);
  if (existing) {
    const pending = existing.status === "pending_approval";
    await ports.updateMissionRole(row.id, row.status, {
      agentId: existing.id,
      hireApprovalId: existing.approvalId,
      status: pending ? "awaiting_approval" : "ready",
    }, now);
    return;
  }
  // Claim the role. Only the pass that moves it (or takes over a claim lost in a crash) hires.
  const staleBefore = row.status === "hiring" ? new Date(now.getTime() - STALE_HIRE_CLAIM_MS) : undefined;
  if (!await ports.updateMissionRole(row.id, row.status, { status: "hiring" }, now, staleBefore)) return;

  const view = plan.roleViews.find((entry) => entry.roleKey === row.roleKey);
  const resolved = view?.resolvedModel ?? null;
  if (!resolved || (settings.requirePricedModelsForRoles && resolved.spendingClass === "unpriced")) {
    await ports.updateMissionRole(row.id, "hiring", { status: "failed", failureCode: "role_model_unset" }, now);
    return;
  }
  const result = await ports.hireMissionAgent({
    companyId: mission.companyId,
    missionId: mission.id,
    roleKey: row.roleKey,
    name: hiredAgentName(role),
    title: role.title,
    agentRole: agentRoleFor(role),
    capabilities: role.capabilities.join(", ").slice(0, 1000),
    adapterType: resolved.adapterType,
    model: resolved.model,
    sourceAgentId: sourceCandidate(mission, resolved.adapterType, resolved.model)?.sourceAgentId ?? null,
    connection: sourceCandidate(mission, resolved.adapterType, resolved.model)?.connection ?? null,
    skills: role.skills ?? [],
    expectedSpendingClass: row.expectedSpendingClass ?? resolved.spendingClass,
    instructions: roleInstructions({ missionTitle: mission.title, role, brief: plan.brief }),
    settings,
    requestedByUserId: mission.launchedByUserId,
  });
  if (!result.ok) {
    await ports.updateMissionRole(row.id, "hiring", { status: "failed", failureCode: result.code }, now);
    await ports.logActivity({
      companyId: mission.companyId,
      actor: { type: "system", id: "missions" },
      action: "mission.role_hire_failed",
      entity: { type: "mission", id: mission.id },
      issueId: mission.rootIssueId,
      details: { roleKey: row.roleKey, code: result.code, detail: result.detail },
    });
    return;
  }
  await ports.updateMissionRole(row.id, "hiring", {
    agentId: result.agentId,
    // M6 decision 4: the skills the mission added, so a role change removes only these.
    skills: [...(role.skills ?? [])],
    hireApprovalId: result.approvalId,
    status: result.pending ? "awaiting_approval" : "ready",
  }, now);
  await ports.logActivity({
    companyId: mission.companyId,
    actor: { type: "system", id: "missions" },
    action: "mission.role_hired",
    entity: { type: "mission", id: mission.id },
    issueId: mission.rootIssueId,
    details: { roleKey: row.roleKey, agentId: result.agentId, approvalId: result.approvalId, pending: result.pending },
  });
}

async function settleApproval(ports: MissionPorts, mission: MissionRecord, row: MissionRoleRecord, now: Date) {
  const status = row.hireApprovalId ? await ports.approvalStatus(mission.companyId, row.hireApprovalId) : null;
  if (status === "rejected" || status === "cancelled") {
    await ports.updateMissionRole(row.id, "awaiting_approval", { status: "failed", failureCode: "role_hire_rejected" }, now);
    return;
  }
  // Approved (or no approval to wait for): ready once work can be assigned to the agent.
  if (status !== null && status !== "approved") return;
  const agent = row.agentId ? await ports.agentStaffing(mission.companyId, row.agentId) : null;
  if (!agent) {
    await ports.updateMissionRole(row.id, "awaiting_approval", { status: "failed", failureCode: "role_agent_unavailable" }, now);
    return;
  }
  // M6 decision 5 (S33): a team approval may decline this agent while approving the rest.
  if (agent.lifecycleState === "rejected") {
    await ports.updateMissionRole(row.id, "awaiting_approval", { status: "failed", failureCode: "role_hire_rejected" }, now);
    return;
  }
  if (agent.unassignableReason === null) await ports.updateMissionRole(row.id, "awaiting_approval", { status: "ready" }, now);
}
