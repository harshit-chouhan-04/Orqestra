import { MISSION_ROOT_ORIGIN_KIND, type MissionRole } from "@paperclipai/shared";
import { canonicalJson, renderBriefDocument } from "../domain/render.js";
import { orderNodes } from "../domain/execution.js";
import { MissionError, type MissionPorts, type MissionRecord, type MissionUnitOfWork } from "./ports.js";
import { checkPlan } from "./proposals.js";
import { approvedPlan } from "./staffing.js";

/**
 * M6 decision 8 (amended by S36): carries on an imported mission, cancelled
 * with `imported`, as a new round. The round's plan is the whole imported
 * plan, restaffed from a fresh capability snapshot: a role whose agent came
 * with the import reuses it, any other role hires. The Strategist is skipped:
 * the round starts waiting for the board to approve that plan, then launches
 * as any plan does. Its done nodes link to the imported tasks at launch.
 * Asking twice gives back the same round.
 */
export async function continueImported(
  uow: MissionUnitOfWork,
  input: { companyId: string; missionId: string; userId: string | null; now: Date },
): Promise<MissionRecord> {
  const root = uow.root;
  const imported = await root.getMission(input.companyId, input.missionId);
  if (!imported) throw new MissionError("not_found", "mission_not_found", "Mission not found");
  if (imported.phase !== "cancelled" || imported.stopCode !== "imported") {
    throw new MissionError("conflict", "mission_not_imported", "Only a mission that arrived in an import while it ran can be continued");
  }
  const earlier = await root.continuationOf(imported.id);
  if (earlier) return earlier;
  const plan = await approvedPlan(root, imported);
  if (!plan || !plan.brief) throw new MissionError("conflict", "mission_import_without_plan", "The imported mission has no plan to continue");
  const brief = plan.brief;
  const strategistAgentId = (await root.strategist(input.companyId, null)).agent?.id ?? null;
  const snapshot = await root.capabilitySnapshot(input.companyId, strategistAgentId, input.now);
  const reusable = new Set(snapshot.agents.map((agent) => agent.agentId));
  const importedRoles = await root.missionRoles(imported.id);
  const roles: MissionRole[] = plan.workforce.roles.map((role) => {
    const agentId = importedRoles.find((row) => row.roleKey === role.roleKey)?.agentId ?? null;
    return agentId && reusable.has(agentId)
      ? { ...role, staffing: { mode: "reuse", agentId, rationale: "Came with the import" } }
      : { ...role, staffing: { mode: "hire", rationale: role.staffing.rationale } };
  });
  const workforce = { ...plan.workforce, roles };

  return uow.transaction(async (tx) => {
    // Locking the imported mission serializes two requests to continue it.
    await tx.lockMission(imported.id);
    const raced = await tx.continuationOf(imported.id);
    if (raced) return raced;
    const missionId = crypto.randomUUID();
    const projectMode = imported.projectMode === "attached" ? "attached" : "continued";
    const spend = await tx.planningSpend(input.companyId, imported.projectId, null);
    const rootIssue = await tx.createIssue(input.companyId, {
      title: `Mission: ${imported.title}`,
      description: imported.prompt,
      status: "todo",
      projectId: imported.projectId,
      goalId: imported.goalId,
      parentId: null,
      assigneeAgentId: null,
      originKind: MISSION_ROOT_ORIGIN_KIND,
      originId: missionId,
      createdByUserId: input.userId,
      idempotencyKey: `mission:${missionId}:root`,
    });
    const created = await tx.insertMission({
      id: missionId,
      companyId: input.companyId,
      goalId: imported.goalId,
      projectId: imported.projectId,
      projectMode,
      parentMissionId: imported.id,
      round: imported.round + 1,
      roundKind: "continue",
      planningSpendBaselineCents: projectMode === "attached" ? "0" : spend.spentCents,
      rootIssueId: rootIssue.id,
      title: imported.title,
      prompt: imported.prompt,
      constraints: imported.constraints,
      strategistAgentId,
      strategistApprovalId: null,
      planningBudgetCents: imported.planningBudgetCents,
      executionBudgetCapCents: imported.executionBudgetCapCents,
      settingsSnapshot: imported.settingsSnapshot,
      idempotencyKey: `continue:${imported.id}`,
      requestFingerprint: tx.sha256(canonicalJson({ continues: imported.id })),
      createdByUserId: input.userId,
      nextCheckAt: input.now,
      phase: "awaiting_approval",
      capabilitySnapshot: snapshot as unknown as Record<string, unknown>,
    });
    // An import need not keep the nodes in dependency order (rule G4); the order changes nothing else.
    const checked = await checkPlan(tx, created, snapshot, brief, workforce, { ...plan.graph, nodes: orderNodes(plan.graph) });
    if (!checked.ok) {
      throw new MissionError("invalid", "mission_import_plan_invalid", "The imported plan does not fit this company now", { issues: checked.issues });
    }
    const briefDocument = await seedDocument(tx, created, "brief", "Mission brief", renderBriefDocument(brief));
    const planDocument = await seedDocument(tx, created, "plan", "Mission plan", checked.documentBody);
    const base = { companyId: input.companyId, missionId, runId: null, agentId: null, status: "accepted" as const, validationIssues: [] };
    await tx.insertProposal({ ...base, step: "brief", stepSequence: 1, payload: { brief }, payloadSha256: tx.sha256(canonicalJson({ brief })),
      documentRevisionId: briefDocument });
    const planPayload = { workforce: checked.workforce, graph: checked.graph, narrativeMarkdown: "" };
    await tx.insertProposal({ ...base, step: "plan", stepSequence: 2, payload: planPayload, payloadSha256: tx.sha256(canonicalJson(planPayload)),
      documentRevisionId: planDocument });
    const next = await tx.compareAndSet(created.id, created.phaseVersion, {
      briefRevisionId: briefDocument,
      briefSha256: tx.sha256(canonicalJson(brief)),
      planRevisionId: planDocument,
      planSha256: checked.planSha256,
      estimate: checked.estimate,
      stepSequence: 2,
    }, input.now);
    for (const [entityId, action] of [[missionId, "mission.created"], [imported.id, "mission.continued"]] as const) {
      await tx.logActivity({
        companyId: input.companyId,
        actor: { type: "user", id: input.userId ?? "board" },
        action,
        entity: { type: "mission", id: entityId },
        issueId: entityId === missionId ? rootIssue.id : imported.rootIssueId,
        details: { continues: imported.id, round: created.round, continuedBy: missionId },
      });
    }
    await tx.notify(input.companyId, missionId);
    return next ?? created;
  });
}

async function seedDocument(tx: MissionPorts, mission: MissionRecord, key: "brief" | "plan", title: string, body: string): Promise<string> {
  return (await tx.upsertRootDocument(mission.companyId, mission.rootIssueId, key, title, body, null, null)).revisionId;
}

