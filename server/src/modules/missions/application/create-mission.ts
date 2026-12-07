import type { CreateMission } from "@paperclipai/shared";
import { MISSION_ROOT_ORIGIN_KIND } from "@paperclipai/shared";
import { canonicalJson } from "../domain/render.js";
import { resolvePlanningBudget } from "../domain/settings.js";
import { MissionError, type MissionRecord, type MissionUnitOfWork } from "./ports.js";
import { effectiveMissionSettings } from "./settings.js";

export function missionTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/, 1)[0]!.replace(/\s+/g, " ").trim();
  return firstLine.length > 80 ? `${firstLine.slice(0, 79).trimEnd()}…` : firstLine;
}

/**
 * Creates the goal, the project (or attaches one), the project's planning
 * hard stop, the hidden root task and the mission row in one transaction, under
 * the company lock that company deletion waits on. The Strategist is
 * provisioned first, outside that transaction, with the requester's own
 * permissions; without them the mission waits for someone who has them.
 */
export async function createMission(
  uow: MissionUnitOfWork,
  input: { companyId: string; body: CreateMission; userId: string | null; canProvisionAgents: boolean; now: Date },
): Promise<{ mission: MissionRecord; replayed: boolean }> {
  const { root } = uow;
  const { companyId, body } = input;
  if (!(await root.missionsEnabled())) throw new MissionError("unavailable", "missions_disabled", "Missions are not enabled");

  const settings = await effectiveMissionSettings(root, companyId);
  const budget = resolvePlanningBudget(settings, body.planningBudgetCents);
  if (!budget.ok) {
    throw new MissionError("invalid", budget.code, `The planning budget can be at most ${budget.maxCents} cents`, { maxCents: budget.maxCents });
  }
  const fingerprint = root.sha256(canonicalJson({
    prompt: body.prompt,
    project: body.project,
    planningBudgetCents: budget.cents,
    executionBudgetCapCents: body.executionBudgetCapCents ?? null,
    constraints: body.constraints ?? [],
  }));
  const replay = async (existing: MissionRecord | null) => {
    if (!existing) return null;
    if (existing.requestFingerprint !== fingerprint) {
      throw new MissionError("conflict", "mission_idempotency_key_reused", "This idempotency key was used for a different mission request");
    }
    return { mission: existing, replayed: true };
  };
  const earlier = await replay(await root.findByIdempotencyKey(companyId, body.idempotencyKey));
  if (earlier) return earlier;

  if ((await root.countActiveMissions(companyId)) >= settings.maxActiveMissionsPerCompany) {
    throw new MissionError("conflict", "mission_limit_reached", `At most ${settings.maxActiveMissionsPerCompany} missions can be active at once`);
  }
  if (body.project.mode === "attach") {
    const project = await root.getProject(companyId, body.project.projectId);
    if (!project) throw new MissionError("not_found", "mission_project_not_found", "Project not found");
    if (project.archived) throw new MissionError("invalid", "mission_project_archived", "The project is archived");
  }

  const strategist = input.canProvisionAgents
    ? await root.provisionStrategist(companyId, settings, input.userId)
    : { agentId: (await root.strategist(companyId, null)).agent?.id ?? null, approvalId: null };

  const missionId = crypto.randomUUID();
  const title = missionTitle(body.prompt);
  return uow.transaction(async (tx) => {
    if (!(await tx.lockCompany(companyId))) throw new MissionError("not_found", "company_not_found", "Company not found");
    const raced = await replay(await tx.findByIdempotencyKey(companyId, body.idempotencyKey));
    if (raced) return raced;

    const goal = await tx.createGoal(companyId, { title, description: `Mission goal. Prompt:\n\n${body.prompt.slice(0, 2_000)}` });
    let projectId: string;
    let policyId: string | null = null;
    if (body.project.mode === "attach") {
      // An attached project keeps its own budget; the planning cap is checked before each step.
      projectId = body.project.projectId;
    } else {
      projectId = (await tx.createProject(companyId, { name: body.project.name ?? title, description: `Mission: ${title}`, goalId: goal.id })).id;
      policyId = (await tx.createProjectBudget(companyId, projectId, budget.cents, settings.strategistRunReservationCents, input.userId)).policyId;
    }
    const rootIssue = await tx.createIssue(companyId, {
      title: `Mission: ${title}`,
      description: body.prompt,
      status: "todo",
      projectId,
      goalId: goal.id,
      parentId: null,
      assigneeAgentId: null,
      originKind: MISSION_ROOT_ORIGIN_KIND,
      originId: missionId,
      createdByUserId: input.userId,
      idempotencyKey: `mission:${missionId}:root`,
    });
    const mission = await tx.insertMission({
      id: missionId,
      companyId,
      goalId: goal.id,
      projectId,
      projectMode: body.project.mode === "attach" ? "attached" : "created",
      rootIssueId: rootIssue.id,
      title,
      prompt: body.prompt,
      constraints: body.constraints ?? [],
      strategistAgentId: strategist.agentId,
      strategistApprovalId: strategist.approvalId,
      planningBudgetCents: budget.cents,
      executionBudgetCapCents: body.executionBudgetCapCents ?? null,
      settingsSnapshot: settings as unknown as Record<string, unknown>,
      idempotencyKey: body.idempotencyKey,
      requestFingerprint: fingerprint,
      createdByUserId: input.userId,
      nextCheckAt: input.now,
    });
    const patched = policyId ? await tx.compareAndSet(mission.id, mission.phaseVersion, { projectBudgetPolicyId: policyId }, input.now) : mission;
    await tx.logActivity({
      companyId,
      actor: { type: "user", id: input.userId ?? "board" },
      action: "mission.created",
      entity: { type: "mission", id: missionId },
      issueId: rootIssue.id,
      details: { projectId, projectMode: mission.projectMode, planningBudgetCents: budget.cents, strategistAgentId: strategist.agentId },
    });
    await tx.notify(companyId, missionId);
    return { mission: patched ?? mission, replayed: false };
  });
}
