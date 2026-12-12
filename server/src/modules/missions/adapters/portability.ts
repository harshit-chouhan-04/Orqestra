import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import {
  documents,
  goals,
  issueDocuments,
  missionNodes,
  missionProposals,
  missionRoles,
  missions,
  type Db,
} from "@paperclipai/db";
import type { PortableMission } from "@paperclipai/shared";
import { goalService } from "../../../services/goals.js";
import { normalizeAgentUrlKey } from "@paperclipai/shared";
import { planMissionImport, toPortableMission, type ImportRefs } from "../domain/portable.js";

/**
 * M5 decisions 15-18: the missions section of a company bundle. Company
 * portability owns the bundle and the slugs; this module owns what a mission
 * row means and how one is rebuilt as history.
 */
export async function exportMissionHistory(db: Db, companyId: string, refs: {
  /** The exported tasks that are mission roots. */
  rootIssueIds: readonly string[];
  taskSlugByIssueId: ReadonlyMap<string, string>;
  agentSlugById: ReadonlyMap<string, string>;
  projectSlugById: ReadonlyMap<string, string>;
}): Promise<PortableMission[]> {
  const rootIds = [...refs.rootIssueIds];
  if (!rootIds.length) return [];
  const rows = await db.select({ mission: missions, goalTitle: goals.title }).from(missions)
    .leftJoin(goals, and(eq(goals.id, missions.goalId), eq(goals.companyId, missions.companyId)))
    .where(and(eq(missions.companyId, companyId), inArray(missions.rootIssueId, rootIds)))
    .orderBy(missions.createdAt);
  if (!rows.length) return [];
  const ids = rows.map((row) => row.mission.id);
  const [proposals, roles, nodes] = await Promise.all([
    db.select().from(missionProposals).where(and(eq(missionProposals.companyId, companyId), inArray(missionProposals.missionId, ids), eq(missionProposals.status, "accepted")))
      .orderBy(desc(missionProposals.createdAt)),
    db.select().from(missionRoles).where(and(eq(missionRoles.companyId, companyId), inArray(missionRoles.missionId, ids))),
    db.select().from(missionNodes).where(and(eq(missionNodes.companyId, companyId), inArray(missionNodes.missionId, ids))).orderBy(missionNodes.position),
  ]);
  const used = new Set<string>();
  const missionSlugById = new Map<string, string>();
  for (const { mission } of rows) {
    const base = normalizeAgentUrlKey(mission.title) ?? "mission";
    let slug = base;
    for (let n = 2; used.has(slug); n += 1) slug = `${base}-${n}`;
    used.add(slug);
    missionSlugById.set(mission.id, slug);
  }
  return rows.map(({ mission, goalTitle }) => {
    const own = proposals.filter((proposal) => proposal.missionId === mission.id);
    const appliedRevision = mission.appliedPlanRevisionId ?? mission.planRevisionId;
    const plan = own.find((proposal) => proposal.step !== "brief" && proposal.documentRevisionId === appliedRevision)
      ?? own.find((proposal) => proposal.step !== "brief");
    return toPortableMission({
      ...mission,
      constraints: mission.constraints ?? [],
      goalTitle,
      briefPayload: own.find((proposal) => proposal.step === "brief")?.payload ?? null,
      planPayload: plan?.payload ?? null,
      estimate: mission.estimate ?? null,
      roles: roles.filter((role) => role.missionId === mission.id),
      nodes: nodes.filter((node) => node.missionId === mission.id)
        .map((node) => ({ ...node, retired: node.retiredAt !== null })),
    }, { ...refs, missionSlugById });
  });
}

const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** The latest revision of a document the imported root task carries, if any. */
async function rootDocumentRevision(db: Db, companyId: string, issueId: string, key: string): Promise<string | null> {
  const [row] = await db.select({ revisionId: documents.latestRevisionId }).from(issueDocuments)
    .innerJoin(documents, eq(documents.id, issueDocuments.documentId))
    .where(and(eq(issueDocuments.companyId, companyId), eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, key)))
    .limit(1);
  return row?.revisionId ?? null;
}

/**
 * Decision 17: each mission arrives finished, or cancelled with the code
 * `imported`, and runs nothing. Its brief and plan become accepted proposals
 * with no run, bound to the imported root task's documents.
 */
export async function importMissionHistory(db: Db, companyId: string, raw: unknown, refs: ImportRefs, actorUserId: string | null, now: Date): Promise<{ missionIds: string[]; warnings: string[] }> {
  const { missions: planned, warnings } = planMissionImport(raw, refs);
  const idBySlug = new Map<string, string>();
  for (const mission of planned) {
    const goal = await goalService(db).create(companyId, { title: mission.goalTitle, level: "company", status: mission.phase === "completed" ? "achieved" : "cancelled" } as never);
    const [briefRevisionId, planRevisionId] = await Promise.all([
      rootDocumentRevision(db, companyId, mission.rootIssueId, "brief"),
      rootDocumentRevision(db, companyId, mission.rootIssueId, "plan"),
    ]);
    const id = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(missions).values({
        id, companyId, goalId: goal.id, projectId: mission.projectId, rootIssueId: mission.rootIssueId,
        title: mission.title, prompt: mission.prompt, constraints: mission.constraints,
        phase: mission.phase, stopCode: mission.stopCode, nextCheckAt: null,
        planningBudgetCents: mission.planningBudgetCents, executionBudgetCents: mission.executionBudgetCents,
        settingsSnapshot: mission.settingsSnapshot, estimate: mission.estimate,
        briefRevisionId: mission.brief ? briefRevisionId : null, briefSha256: mission.brief ? sha256(mission.brief) : null,
        planRevisionId: mission.plan ? planRevisionId : null, planSha256: mission.plan ? sha256(mission.plan) : null,
        idempotencyKey: `import:${id}`, requestFingerprint: sha256({ prompt: mission.prompt, imported: id }),
        createdByUserId: actorUserId, launchedAt: mission.launchedAt, createdAt: mission.createdAt,
        cancelledAt: mission.phase === "cancelled" ? now : null,
        parentMissionId: mission.parentSlug ? idBySlug.get(mission.parentSlug) ?? null : null, round: mission.round,
      });
      const proposals = [
        ...(mission.brief ? [{ step: "brief", stepSequence: 1, payload: { brief: mission.brief }, documentRevisionId: briefRevisionId }] : []),
        ...(mission.plan ? [{ step: "plan", stepSequence: 2, payload: mission.plan, documentRevisionId: planRevisionId }] : []),
      ];
      if (proposals.length) {
        await tx.insert(missionProposals).values(proposals.map((proposal) => ({
          companyId, missionId: id, step: proposal.step, stepSequence: proposal.stepSequence, runId: null, agentId: null,
          status: "accepted", payloadSha256: sha256(proposal.payload), payload: proposal.payload as Record<string, unknown>,
          documentRevisionId: proposal.documentRevisionId,
        })));
      }
      if (mission.roles.length) {
        // An imported role is history: it keeps the agent it had, or none.
        await tx.insert(missionRoles).values(mission.roles.map((role) => ({
          companyId, missionId: id, roleKey: role.roleKey, mode: role.mode, status: role.agentId ? "ready" : "failed", agentId: role.agentId,
        })));
      }
      if (mission.nodes.length) {
        await tx.insert(missionNodes).values(mission.nodes.map((node) => ({
          companyId, missionId: id, nodeKey: node.nodeKey, kind: node.kind, roleKey: node.roleKey, position: node.position,
          issueId: node.issueId, retiredAt: node.retired ? now : null,
        })));
      }
    });
    idBySlug.set(mission.slug, id);
  }
  return { missionIds: [...idBySlug.values()], warnings };
}
