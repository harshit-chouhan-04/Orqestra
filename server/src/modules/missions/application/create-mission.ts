import type { CreateMission } from "@paperclipai/shared";
import { isMissionTerminalPhase, MISSION_INPUTS_HOLD_MS, MISSION_ROOT_ORIGIN_KIND } from "@paperclipai/shared";
import { canonicalJson } from "../domain/render.js";
import { resolvePlanningBudget } from "../domain/settings.js";
import { MissionError, type MissionPorts, type MissionRecord, type MissionUnitOfWork } from "./ports.js";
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
 *
 * M3 decisions 13–15: with `parentMissionId`, the mission is a follow-up round
 * of a completed mission. It reuses the parent's goal and project (mode
 * `continued`, or `attached` when the parent's project was attached), raises
 * the project hard stop to its spend so far plus this round's planning budget,
 * and counts its planning spend from that baseline.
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
    project: body.project ?? null,
    parentMissionId: body.parentMissionId ?? null,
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
  const parentId = body.parentMissionId ?? null;
  const projectToCheck = body.project?.mode === "attach" ? body.project.projectId
    : parentId ? (await requireFollowableParent(root, companyId, parentId)).projectId : null;
  if (projectToCheck) {
    const project = await root.getProject(companyId, projectToCheck);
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

    let goalId: string;
    let projectId: string;
    let projectMode: "created" | "attached" | "continued";
    let policyId: string | null = null;
    let followUp: { parentMissionId: string; round: number; planningSpendBaselineCents: string } | null = null;
    if (parentId) {
      // Locking the parent serializes two follow-ups of the same mission.
      const parent = (await tx.lockMission(parentId))!;
      await requireFollowableParent(tx, companyId, parentId);
      goalId = parent.goalId;
      projectId = parent.projectId;
      projectMode = parent.projectMode === "attached" ? "attached" : "continued";
      policyId = parent.projectBudgetPolicyId;
      const spend = await tx.planningSpend(companyId, projectId, null);
      // A project the mission created gets room for this round's planning; an attached one keeps its owner's budget.
      if (projectMode === "continued") {
        await tx.updateProjectBudget(companyId, projectId, spend.spentWholeCents + budget.cents, settings.strategistRunReservationCents, input.userId);
      }
      // M4: an attached round counts its own task tree, which starts empty.
      followUp = { parentMissionId: parent.id, round: parent.round + 1, planningSpendBaselineCents: projectMode === "attached" ? "0" : spend.spentCents };
    } else {
      const project = body.project!;
      goalId = (await tx.createGoal(companyId, { title, description: `Mission goal. Prompt:\n\n${body.prompt.slice(0, 2_000)}` })).id;
      if (project.mode === "attach") {
        // An attached project keeps its own budget; the planning cap is checked before each step.
        projectId = project.projectId;
        projectMode = "attached";
      } else {
        projectId = (await tx.createProject(companyId, { name: project.name ?? title, description: `Mission: ${title}`, goalId })).id;
        projectMode = "created";
        policyId = (await tx.createProjectBudget(companyId, projectId, budget.cents, settings.strategistRunReservationCents, input.userId)).policyId;
      }
    }
    const rootIssue = await tx.createIssue(companyId, {
      title: `Mission: ${title}`,
      description: body.prompt,
      status: "todo",
      projectId,
      goalId,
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
      goalId,
      projectId,
      projectMode,
      ...(followUp ?? {}),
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
      // M4 decision 11: the files follow; planning waits for inputs_ready, or the hold's end.
      ...(body.attachmentsPending ? { inputsHeldUntil: new Date(input.now.getTime() + MISSION_INPUTS_HOLD_MS) } : {}),
    });
    const patched = policyId ? await tx.compareAndSet(mission.id, mission.phaseVersion, { projectBudgetPolicyId: policyId }, input.now) : mission;
    // M4: the sender's draft became this request. Someone else's draft, or none, is left alone.
    const draftDeleted = body.draftId && input.userId ? await tx.deleteDraft(companyId, input.userId, body.draftId) : false;
    await tx.logActivity({
      companyId,
      actor: { type: "user", id: input.userId ?? "board" },
      action: "mission.created",
      entity: { type: "mission", id: missionId },
      issueId: rootIssue.id,
      details: { projectId, projectMode: mission.projectMode, planningBudgetCents: budget.cents, strategistAgentId: strategist.agentId,
        ...(followUp ? { parentMissionId: followUp.parentMissionId, round: followUp.round } : {}),
        ...(draftDeleted ? { draftId: body.draftId } : {}) },
    });
    await tx.notify(companyId, missionId);
    return { mission: patched ?? mission, replayed: false };
  });
}

/**
 * M3 decision 14: a follow-up needs a completed parent in the same company with
 * no other open follow-up. M5 decision 17: a mission imported while it ran
 * (cancelled, `imported`) continues only this way, so it may be followed up too.
 */
async function requireFollowableParent(ports: MissionPorts, companyId: string, parentId: string): Promise<MissionRecord> {
  const parent = await ports.getMission(companyId, parentId);
  if (!parent) throw new MissionError("not_found", "mission_parent_not_found", "The mission to follow up was not found");
  if (parent.phase !== "completed" && !(parent.phase === "cancelled" && parent.stopCode === "imported")) {
    throw new MissionError("conflict", "mission_parent_not_completed", "Only a completed mission can get a follow-up round", { phase: parent.phase });
  }
  const open = (await ports.followUps(companyId, parentId)).find((round) => !isMissionTerminalPhase(round.phase));
  if (open) throw new MissionError("conflict", "mission_followup_open", "This mission already has a follow-up round in progress", { missionId: open.id });
  return parent;
}
