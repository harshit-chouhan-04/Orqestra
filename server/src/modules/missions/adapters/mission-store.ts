import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, notInArray, sql } from "drizzle-orm";
import { MISSION_STEPS } from "@paperclipai/shared";
import { companyMissionSettings, missionDrafts, missionNodes, missionProposals, missionRoles, missionRunChecks, missions, type Db } from "@paperclipai/db";
import { MISSION_TERMINAL_PHASES, type MissionListState } from "@paperclipai/shared";

export type MissionRow = typeof missions.$inferSelect;
export type MissionInsert = typeof missions.$inferInsert;
export type MissionPatch = Partial<Omit<MissionInsert, "id" | "companyId" | "createdAt">>;
export type MissionProposalRow = typeof missionProposals.$inferSelect;
export type MissionRoleRow = typeof missionRoles.$inferSelect;
export type MissionNodeRow = typeof missionNodes.$inferSelect;
export type MissionDraftRow = typeof missionDrafts.$inferSelect;
export type MissionRunCheckRow = typeof missionRunChecks.$inferSelect;
type Client = Pick<Db, "select" | "selectDistinct" | "insert" | "update" | "delete" | "execute">;

const terminal = [...MISSION_TERMINAL_PHASES];
const stopped = ["cancelled", "failed"];

/** M4 decision 15: completed, stopped (cancelled or failed), or active (every other phase). */
function listStateOf(phase: string): MissionListState {
  if (phase === "completed") return "completed";
  return stopped.includes(phase) ? "stopped" : "active";
}

function listFilters(state: MissionListState | undefined, q: string | undefined) {
  const filters = [];
  if (state === "completed") filters.push(eq(missions.phase, "completed"));
  else if (state === "stopped") filters.push(inArray(missions.phase, stopped));
  else if (state === "active") filters.push(notInArray(missions.phase, terminal));
  // A literal title match: escape LIKE's wildcards.
  if (q) filters.push(sql`${missions.title} ilike ${`%${q.replace(/[\\%_]/g, (char) => `\\${char}`)}%`}`);
  return filters;
}

/** SQL for mission rows. Every read is company-scoped unless it is the worker's due scan. */
export function missionStore(db: Client) {
  return {
    async insert(values: MissionInsert): Promise<MissionRow> {
      const [row] = await db.insert(missions).values(values).returning();
      return row!;
    },

    async continuationOf(missionId: string): Promise<MissionRow | null> {
      const [row] = await db.select().from(missions)
        .where(and(eq(missions.parentMissionId, missionId), eq(missions.roundKind, "continue")));
      return row ?? null;
    },

    async findByIdempotencyKey(companyId: string, key: string): Promise<MissionRow | null> {
      const [row] = await db.select().from(missions)
        .where(and(eq(missions.companyId, companyId), eq(missions.idempotencyKey, key)));
      return row ?? null;
    },

    async get(companyId: string, id: string): Promise<MissionRow | null> {
      const [row] = await db.select().from(missions).where(and(eq(missions.companyId, companyId), eq(missions.id, id)));
      return row ?? null;
    },

    /** Unscoped read for agent requests; the caller checks the company against the actor. */
    async getById(id: string): Promise<MissionRow | null> {
      const [row] = await db.select().from(missions).where(eq(missions.id, id));
      return row ?? null;
    },

    /** Row lock that serializes the reconciler, proposals and commands for one mission. */
    async lock(id: string): Promise<MissionRow | null> {
      const [row] = await db.select().from(missions).where(eq(missions.id, id)).for("update");
      return row ?? null;
    },

    /** M4: newest first, by (createdAt, id), after a mission of the same company. */
    async listPage(companyId: string, query: { state?: MissionListState; q?: string; afterId?: string; limit: number }): Promise<MissionRow[]> {
      const conditions = [eq(missions.companyId, companyId), ...listFilters(query.state, query.q)];
      if (query.afterId) {
        // The cursor row is read in the same company: another company's id matches nothing.
        conditions.push(sql`(${missions.createdAt}, ${missions.id}) < (
          select m.created_at, m.id from ${missions} m where m.id = ${query.afterId} and m.company_id = ${companyId}
        )`);
      }
      return db.select().from(missions).where(and(...conditions))
        .orderBy(desc(missions.createdAt), desc(missions.id)).limit(query.limit);
    },

    async countStates(companyId: string, q?: string): Promise<Record<MissionListState, number>> {
      const rows = await db.select({ phase: missions.phase, count: sql<number>`count(*)::integer` }).from(missions)
        .where(and(eq(missions.companyId, companyId), ...listFilters(undefined, q)))
        .groupBy(missions.phase);
      const counts: Record<MissionListState, number> = { active: 0, completed: 0, stopped: 0 };
      for (const row of rows) counts[listStateOf(row.phase)] += Number(row.count);
      return counts;
    },

    /** M4: a person's drafts, newest first. */
    async listDrafts(companyId: string, userId: string): Promise<MissionDraftRow[]> {
      return db.select().from(missionDrafts)
        .where(and(eq(missionDrafts.companyId, companyId), eq(missionDrafts.userId, userId)))
        .orderBy(desc(missionDrafts.updatedAt), desc(missionDrafts.id));
    },

    async getDraft(companyId: string, draftId: string): Promise<MissionDraftRow | null> {
      const [row] = await db.select().from(missionDrafts)
        .where(and(eq(missionDrafts.companyId, companyId), eq(missionDrafts.id, draftId)));
      return row ?? null;
    },

    async countDrafts(companyId: string, userId: string): Promise<number> {
      const [row] = await db.select({ count: sql<number>`count(*)::integer` }).from(missionDrafts)
        .where(and(eq(missionDrafts.companyId, companyId), eq(missionDrafts.userId, userId)));
      return Number(row?.count ?? 0);
    },

    /** Inserts a new draft; null when the id is already taken, in any company. */
    async insertDraft(values: typeof missionDrafts.$inferInsert): Promise<MissionDraftRow | null> {
      const [row] = await db.insert(missionDrafts).values(values).onConflictDoNothing({ target: missionDrafts.id }).returning();
      return row ?? null;
    },

    async updateDraft(companyId: string, userId: string, draftId: string, patch: { prompt: string; parentMissionId: string | null; updatedAt: Date }): Promise<MissionDraftRow | null> {
      const [row] = await db.update(missionDrafts).set(patch)
        .where(and(eq(missionDrafts.companyId, companyId), eq(missionDrafts.userId, userId), eq(missionDrafts.id, draftId)))
        .returning();
      return row ?? null;
    },

    async deleteDraft(companyId: string, userId: string, draftId: string): Promise<boolean> {
      const rows = await db.delete(missionDrafts)
        .where(and(eq(missionDrafts.companyId, companyId), eq(missionDrafts.userId, userId), eq(missionDrafts.id, draftId)))
        .returning({ id: missionDrafts.id });
      return rows.length > 0;
    },

    /** M5: runs the billing check read; a run already recorded is left as it is. */
    async insertRunChecks(rows: Array<typeof missionRunChecks.$inferInsert>): Promise<void> {
      if (!rows.length) return;
      await db.insert(missionRunChecks).values(rows).onConflictDoNothing({ target: [missionRunChecks.missionId, missionRunChecks.runId] });
    },

    async acceptRunChecks(missionId: string, now: Date): Promise<void> {
      await db.update(missionRunChecks).set({ acceptedAt: now })
        .where(and(eq(missionRunChecks.missionId, missionId), eq(missionRunChecks.contradicts, true), isNull(missionRunChecks.acceptedAt)));
    },

    async acceptedBillingAgents(missionId: string): Promise<string[]> {
      const rows = await db.selectDistinct({ agentId: missionRunChecks.agentId }).from(missionRunChecks)
        .where(and(eq(missionRunChecks.missionId, missionId), isNotNull(missionRunChecks.acceptedAt)));
      return rows.map((row) => row.agentId);
    },

    async openBillingMismatch(missionId: string): Promise<MissionRunCheckRow | null> {
      const [row] = await db.select().from(missionRunChecks)
        .where(and(eq(missionRunChecks.missionId, missionId), eq(missionRunChecks.contradicts, true), isNull(missionRunChecks.acceptedAt)))
        .orderBy(desc(missionRunChecks.checkedAt)).limit(1);
      return row ?? null;
    },

    async followUps(companyId: string, parentMissionId: string): Promise<MissionRow[]> {
      return db.select().from(missions)
        .where(and(eq(missions.companyId, companyId), eq(missions.parentMissionId, parentMissionId)))
        .orderBy(asc(missions.createdAt));
    },

    async countActive(companyId: string): Promise<number> {
      const [row] = await db.select({ count: sql<number>`count(*)::integer` }).from(missions)
        .where(and(eq(missions.companyId, companyId), notInArray(missions.phase, terminal)));
      return Number(row?.count ?? 0);
    },

    /**
     * Writes `patch` only if the row is still at `expectedVersion`, and bumps
     * the version. Returns null when another writer moved first.
     */
    async compareAndSet(id: string, expectedVersion: number, patch: MissionPatch, now: Date): Promise<MissionRow | null> {
      const [row] = await db.update(missions)
        .set({ ...patch, phaseVersion: expectedVersion + 1, updatedAt: now })
        .where(and(eq(missions.id, id), eq(missions.phaseVersion, expectedVersion)))
        .returning();
      return row ?? null;
    },

    async byStepIssueIds(issueIds: string[]): Promise<Array<Pick<MissionRow, "id" | "companyId">>> {
      if (!issueIds.length) return [];
      return db.select({ id: missions.id, companyId: missions.companyId }).from(missions)
        .where(and(inArray(missions.currentStepIssueId, issueIds), notInArray(missions.phase, terminal)));
    },

    async byRootIssueIds(issueIds: string[]): Promise<Array<Pick<MissionRow, "id" | "companyId" | "rootIssueId">>> {
      if (!issueIds.length) return [];
      return db.select({ id: missions.id, companyId: missions.companyId, rootIssueId: missions.rootIssueId }).from(missions)
        .where(inArray(missions.rootIssueId, issueIds));
    },

    /** Non-terminal missions with a deadline at or before `now` (the worker's scan). */
    async due(now: Date, limit: number): Promise<Array<Pick<MissionRow, "id" | "companyId">>> {
      return db.select({ id: missions.id, companyId: missions.companyId }).from(missions)
        .where(and(isNotNull(missions.nextCheckAt), lte(missions.nextCheckAt, now), notInArray(missions.phase, terminal)))
        .orderBy(asc(missions.nextCheckAt)).limit(limit);
    },

    async nextDeadline(): Promise<Date | null> {
      const [row] = await db.select({ at: sql<Date | null>`min(${missions.nextCheckAt})` }).from(missions)
        .where(and(isNotNull(missions.nextCheckAt), notInArray(missions.phase, terminal)));
      return row?.at ? new Date(row.at) : null;
    },

    async activeIds(companyId: string | null, limit: number): Promise<Array<Pick<MissionRow, "id" | "companyId">>> {
      return db.select({ id: missions.id, companyId: missions.companyId }).from(missions)
        .where(and(companyId ? eq(missions.companyId, companyId) : undefined, notInArray(missions.phase, terminal)))
        .orderBy(asc(missions.updatedAt)).limit(limit);
    },

    /** Records a proposal once per (mission, run, payload); a replay returns the first row. A submitted proposal always has its run. */
    async insertProposal(values: typeof missionProposals.$inferInsert & { runId: string | null; agentId: string | null }): Promise<{ row: MissionProposalRow; replayed: boolean }> {
      const [row] = await db.insert(missionProposals).values(values).onConflictDoNothing().returning();
      if (row) return { row, replayed: false };
      const [existing] = await db.select().from(missionProposals).where(and(
        eq(missionProposals.missionId, values.missionId),
        values.runId === null ? isNull(missionProposals.runId) : eq(missionProposals.runId, values.runId),
        eq(missionProposals.payloadSha256, values.payloadSha256),
      ));
      return { row: existing!, replayed: true };
    },

    async acceptedProposal(missionId: string, stepSequence: number): Promise<MissionProposalRow | null> {
      const [row] = await db.select().from(missionProposals).where(and(
        eq(missionProposals.missionId, missionId),
        eq(missionProposals.stepSequence, stepSequence),
        eq(missionProposals.status, "accepted"),
      ));
      return row ?? null;
    },

    async latestAccepted(missionId: string, step: string): Promise<MissionProposalRow | null> {
      const [row] = await db.select().from(missionProposals).where(and(
        eq(missionProposals.missionId, missionId),
        eq(missionProposals.step, step),
        eq(missionProposals.status, "accepted"),
      )).orderBy(desc(missionProposals.createdAt)).limit(1);
      return row ?? null;
    },

    async latestRejection(missionId: string, stepSequence: number): Promise<MissionProposalRow | null> {
      const [row] = await db.select().from(missionProposals).where(and(
        eq(missionProposals.missionId, missionId),
        eq(missionProposals.stepSequence, stepSequence),
        eq(missionProposals.status, "rejected"),
      )).orderBy(desc(missionProposals.createdAt)).limit(1);
      return row ?? null;
    },

    async roles(missionId: string): Promise<MissionRoleRow[]> {
      return db.select().from(missionRoles).where(eq(missionRoles.missionId, missionId)).orderBy(asc(missionRoles.createdAt), asc(missionRoles.roleKey));
    },

    async insertRoles(rows: Array<typeof missionRoles.$inferInsert>): Promise<void> {
      if (rows.length) await db.insert(missionRoles).values(rows).onConflictDoNothing();
    },

    /** Compare-and-set on the role's status (and, for a stale claim, that it was last updated at or before `updatedBefore`). */
    async updateRole(id: string, fromStatus: string, patch: Partial<typeof missionRoles.$inferInsert>, now: Date, updatedBefore?: Date): Promise<boolean> {
      const rows = await db.update(missionRoles).set({ ...patch, updatedAt: now })
        .where(and(eq(missionRoles.id, id), eq(missionRoles.status, fromStatus),
          updatedBefore ? lte(missionRoles.updatedAt, updatedBefore) : undefined))
        .returning({ id: missionRoles.id });
      return rows.length > 0;
    },

    async nodes(missionId: string): Promise<MissionNodeRow[]> {
      return db.select().from(missionNodes).where(eq(missionNodes.missionId, missionId)).orderBy(asc(missionNodes.position));
    },

    async insertNodes(rows: Array<typeof missionNodes.$inferInsert>): Promise<void> {
      if (rows.length) await db.insert(missionNodes).values(rows).onConflictDoNothing();
    },

    /** M3: nodes a revision adds. A row left by a retired node with the same key starts over as a new node. */
    async addRevisionNodes(rows: Array<typeof missionNodes.$inferInsert & { addedInRevisionId: string }>): Promise<void> {
      if (!rows.length) return;
      await db.insert(missionNodes).values(rows).onConflictDoUpdate({
        target: [missionNodes.missionId, missionNodes.nodeKey],
        set: {
          kind: sql`excluded.kind`, roleKey: sql`excluded.role_key`, position: sql`excluded.position`,
          addedInRevisionId: sql`excluded.added_in_revision_id`,
          issueId: null, retiredAt: null, reworkRound: 0, reworkRequestedAt: null,
        },
        setWhere: isNotNull(missionNodes.retiredAt),
      });
    },

    async reviseNode(id: string, patch: { kind: string; roleKey: string; position: number }): Promise<void> {
      await db.update(missionNodes).set(patch).where(eq(missionNodes.id, id));
    },

    async retireNode(id: string, now: Date): Promise<void> {
      await db.update(missionNodes).set({ retiredAt: now }).where(eq(missionNodes.id, id));
    },

    /** M3: the accepted plan or replan proposal behind a plan document revision. */
    async proposalForRevision(missionId: string, revisionId: string): Promise<MissionProposalRow | null> {
      const [row] = await db.select().from(missionProposals).where(and(
        eq(missionProposals.missionId, missionId),
        eq(missionProposals.status, "accepted"),
        eq(missionProposals.documentRevisionId, revisionId),
        inArray(missionProposals.step, MISSION_STEPS.filter((step) => step !== "brief")),
      )).orderBy(desc(missionProposals.createdAt)).limit(1);
      return row ?? null;
    },

    async setNodeIssue(id: string, issueId: string): Promise<void> {
      await db.update(missionNodes).set({ issueId }).where(eq(missionNodes.id, id));
    },

    /** M6 decision 8: hands a node's task to a node of another mission; a task belongs to one node. */
    async moveNodeIssue(fromId: string, toId: string, issueId: string): Promise<void> {
      await db.update(missionNodes).set({ issueId: null }).where(and(eq(missionNodes.id, fromId), eq(missionNodes.issueId, issueId)));
      await db.update(missionNodes).set({ issueId }).where(eq(missionNodes.id, toId));
    },

    async setNodeReworkPending(id: string, round: number | null, checkNodeKey: string | null): Promise<void> {
      await db.update(missionNodes).set({ reworkPendingRound: round, reworkPendingCheckKey: checkNodeKey }).where(eq(missionNodes.id, id));
    },

    async startReworkRound(id: string, round: number, now: Date): Promise<boolean> {
      const rows = await db.update(missionNodes).set({ reworkRound: round, reworkRequestedAt: now })
        .where(and(eq(missionNodes.id, id), eq(missionNodes.reworkRound, round - 1)))
        .returning({ id: missionNodes.id });
      return rows.length > 0;
    },

    async companySettings(companyId: string): Promise<{ settings: Record<string, unknown>; version: number }> {
      const [row] = await db.select().from(companyMissionSettings).where(eq(companyMissionSettings.companyId, companyId));
      return row ? { settings: row.settings, version: row.version } : { settings: {}, version: 0 };
    },

    /** Writes company settings if still at `expectedVersion`; returns the new version or null. */
    async putCompanySettings(companyId: string, settings: Record<string, unknown>, expectedVersion: number, userId: string | null, now: Date): Promise<number | null> {
      if (expectedVersion === 0) {
        const [inserted] = await db.insert(companyMissionSettings)
          .values({ companyId, settings, version: 1, updatedByUserId: userId, createdAt: now, updatedAt: now })
          .onConflictDoNothing().returning({ version: companyMissionSettings.version });
        return inserted?.version ?? null;
      }
      const [updated] = await db.update(companyMissionSettings)
        .set({ settings, version: expectedVersion + 1, updatedByUserId: userId, updatedAt: now })
        .where(and(eq(companyMissionSettings.companyId, companyId), eq(companyMissionSettings.version, expectedVersion)))
        .returning({ version: companyMissionSettings.version });
      return updated?.version ?? null;
    },
  };
}

export type MissionStore = ReturnType<typeof missionStore>;
