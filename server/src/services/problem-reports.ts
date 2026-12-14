import { and, asc, desc, eq, gte, inArray, lt, sql, type SQL } from "drizzle-orm";
import { authUsers, companies, missions, problemReports, type Db } from "@paperclipai/db";
import {
  PROBLEM_REPORT_DAILY_LIMIT,
  PROBLEM_REPORT_RETENTION_DAYS,
  type AdminProblemReportDetail,
  type AdminProblemReportListQuery,
  type AdminProblemReportPage,
  type AdminProblemReportRow,
  type AdminProblemReportSummary,
  type CreateProblemReport,
  type MyProblemReport,
  type ProblemReportKind,
  type ProblemReportStatus,
  type UpdateProblemReport,
} from "@paperclipai/shared";
import { conflict, notFound, tooManyRequests } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { redactSensitiveText } from "../redaction.js";
import { serverVersion } from "../version.js";
import { readCursor, toPage } from "./admin-integrations.js";
import { registerDeadlineWork } from "./deadline-work.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

/**
 * Problem reports (doc/plans/2026-12-14-orqestra-problem-reports.md). A person
 * reads only their own reports; staff read every report through the Admin
 * Console. The message is redacted before it is stored and never reaches a log,
 * an audit row or an export.
 */

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

const DAY_MS = 86_400_000;
const MINE_LIMIT = 100;
const DELETE_BATCH_SIZE = 1_000;
const MAX_DELETE_BATCHES = 20;

const iso = (value: Date | null) => value?.toISOString() ?? null;

/** Columns for the staff list: never the message or the answer. */
const rowColumns = {
  id: problemReports.id,
  kind: problemReports.kind,
  status: problemReports.status,
  companyId: problemReports.companyId,
  companyName: companies.name,
  reporterUserId: problemReports.reporterUserId,
  reporterName: authUsers.name,
  missionId: problemReports.missionId,
  answered: sql<boolean>`${problemReports.answer} is not null`,
  createdAt: problemReports.createdAt,
  cursorAt: sql<string>`${problemReports.createdAt}::text`,
};

type SelectedRow = {
  id: string; kind: string; status: string; companyId: string; companyName: string; reporterUserId: string;
  reporterName: string | null; missionId: string | null; answered: boolean; createdAt: Date;
};

function toRow(row: SelectedRow): AdminProblemReportRow {
  return {
    id: row.id,
    kind: row.kind as ProblemReportKind,
    status: row.status as ProblemReportStatus,
    companyId: row.companyId,
    companyName: row.companyName,
    reporter: { id: row.reporterUserId, name: row.reporterName },
    missionId: row.missionId,
    answered: row.answered,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Reports nobody has looked at yet, for the attention counts. */
export async function countNewProblemReports(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(problemReports).where(eq(problemReports.status, "new"));
  return row?.count ?? 0;
}

export function problemReportsService(db: Db) {
  async function create(input: { companyId: string; userId: string; body: CreateProblemReport }, now = new Date()): Promise<MyProblemReport> {
    const { companyId, userId, body } = input;
    const row = await db.transaction(async (tx) => {
      if (body.missionId) {
        const [mission] = await tx.select({ id: missions.id }).from(missions)
          .where(and(eq(missions.id, body.missionId), eq(missions.companyId, companyId)));
        if (!mission) throw notFound("Request not found");
      }
      // One at a time per person, so reports sent together cannot pass the limit.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`problem-reports:${userId}`}, 0))`);
      const [sent] = await tx.select({ count: sql<number>`count(*)::int` }).from(problemReports)
        .where(and(eq(problemReports.reporterUserId, userId), gte(problemReports.createdAt, new Date(now.getTime() - DAY_MS))));
      if ((sent?.count ?? 0) >= PROBLEM_REPORT_DAILY_LIMIT) {
        throw tooManyRequests(`You've sent ${PROBLEM_REPORT_DAILY_LIMIT} reports in the last 24 hours. Try again later.`, { code: "problem_report_limit" });
      }
      const [created] = await tx.insert(problemReports).values({
        companyId,
        reporterUserId: userId,
        missionId: body.missionId ?? null,
        kind: body.kind,
        message: redactSensitiveText(body.message),
        page: body.page ?? null,
        appVersion: serverVersion,
        createdAt: now,
        updatedAt: now,
      }).returning();
      return created!;
    });
    return toMine(row);
  }

  function toMine(row: typeof problemReports.$inferSelect): MyProblemReport {
    return {
      id: row.id,
      kind: row.kind as ProblemReportKind,
      status: row.status as ProblemReportStatus,
      message: row.message,
      missionId: row.missionId,
      answer: row.answer,
      answeredAt: iso(row.answeredAt),
      createdAt: row.createdAt.toISOString(),
    };
  }

  async function listMine(companyId: string, userId: string): Promise<MyProblemReport[]> {
    const rows = await db.select().from(problemReports)
      .where(and(eq(problemReports.reporterUserId, userId), eq(problemReports.companyId, companyId)))
      .orderBy(desc(problemReports.createdAt), desc(problemReports.id)).limit(MINE_LIMIT);
    return rows.map(toMine);
  }

  async function summary(): Promise<AdminProblemReportSummary> {
    const [row] = await db.select({
      new: sql<number>`count(*) filter (where ${problemReports.status} = 'new')::int`,
      inProgress: sql<number>`count(*) filter (where ${problemReports.status} = 'in_progress')::int`,
      oldestOpenAt: sql<string | null>`min(${problemReports.createdAt})::text`,
    }).from(problemReports).where(inArray(problemReports.status, ["new", "in_progress"]));
    return {
      new: row?.new ?? 0,
      inProgress: row?.inProgress ?? 0,
      oldestOpenAt: row?.oldestOpenAt ? new Date(row.oldestOpenAt).toISOString() : null,
    };
  }

  async function list(query: AdminProblemReportListQuery): Promise<AdminProblemReportPage> {
    const conditions: SQL[] = [];
    if (query.status === "open") conditions.push(inArray(problemReports.status, ["new", "in_progress"]));
    else if (query.status !== "all") conditions.push(eq(problemReports.status, query.status));
    if (query.kind) conditions.push(eq(problemReports.kind, query.kind));
    if (query.companyId) conditions.push(eq(problemReports.companyId, query.companyId));
    if (query.from) conditions.push(gte(problemReports.createdAt, new Date(query.from)));
    if (query.to) conditions.push(lt(problemReports.createdAt, new Date(query.to)));
    const cursor = readCursor(query.cursor);
    if (cursor) conditions.push(sql`(${problemReports.createdAt}, ${problemReports.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    const rows = await db.select(rowColumns).from(problemReports)
      .innerJoin(companies, eq(companies.id, problemReports.companyId))
      .innerJoin(authUsers, eq(authUsers.id, problemReports.reporterUserId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(problemReports.createdAt), desc(problemReports.id))
      .limit(query.limit + 1);
    const { page, nextCursor } = toPage(rows, query.limit);
    return { items: page.map(toRow), nextCursor };
  }

  async function detail(id: string): Promise<AdminProblemReportDetail> {
    const [row] = await db.select({
      ...rowColumns,
      message: problemReports.message,
      page: problemReports.page,
      appVersion: problemReports.appVersion,
      answer: problemReports.answer,
      answeredAt: problemReports.answeredAt,
      closedAt: problemReports.closedAt,
      updatedAt: problemReports.updatedAt,
    }).from(problemReports)
      .innerJoin(companies, eq(companies.id, problemReports.companyId))
      .innerJoin(authUsers, eq(authUsers.id, problemReports.reporterUserId))
      .where(eq(problemReports.id, id));
    if (!row) throw notFound("Problem report not found");
    return {
      ...toRow(row),
      message: row.message,
      page: row.page,
      appVersion: row.appVersion,
      answer: row.answer,
      answeredAt: iso(row.answeredAt),
      closedAt: iso(row.closedAt),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  /**
   * Move a report to another status, with `record` in the same transaction: a
   * change is never stored without its audit row.
   */
  async function update(
    input: { id: string; staffUserId: string | null; body: UpdateProblemReport },
    record: (tx: Tx, change: { companyId: string; from: ProblemReportStatus; to: ProblemReportStatus; answered: boolean }) => Promise<unknown>,
  ): Promise<AdminProblemReportDetail> {
    const { id, staffUserId, body } = input;
    await db.transaction(async (tx) => {
      const [current] = await tx.select({ status: problemReports.status, companyId: problemReports.companyId })
        .from(problemReports).where(eq(problemReports.id, id)).for("update");
      if (!current) throw notFound("Problem report not found");
      if (current.status !== body.expectedStatus) {
        throw conflict("Someone else changed this report. Reload to see its current status.", { code: "problem_report_changed" });
      }
      const at = new Date();
      await tx.update(problemReports).set({
        status: body.status,
        closedAt: body.status === "closed" ? at : null,
        updatedAt: at,
        ...(body.answer === undefined ? {} : { answer: body.answer, answeredAt: at, answeredByUserId: staffUserId }),
      }).where(eq(problemReports.id, id));
      await record(tx, {
        companyId: current.companyId, from: body.expectedStatus, to: body.status, answered: body.answer !== undefined,
      });
    });
    return detail(id);
  }

  /** Delete reports closed longer ago than the retention window, in bounded batches. Open reports are kept. */
  async function prune(now = new Date(), signal?: AbortSignal): Promise<number> {
    const cutoff = new Date(now.getTime() - PROBLEM_REPORT_RETENTION_DAYS * DAY_MS);
    let total = 0;
    for (let batch = 0; batch < MAX_DELETE_BATCHES; batch++) {
      if (signal?.aborted) break;
      const ids = db.select({ id: problemReports.id }).from(problemReports)
        .where(lt(problemReports.closedAt, cutoff)).orderBy(asc(problemReports.closedAt)).limit(DELETE_BATCH_SIZE);
      const deleted = await db.delete(problemReports)
        .where(and(inArray(problemReports.id, ids), lt(problemReports.closedAt, cutoff)))
        .returning({ id: problemReports.id });
      total += deleted.length;
      if (deleted.length < DELETE_BATCH_SIZE) break;
    }
    if (total > 0) logger.info({ total }, "Pruned expired problem reports");
    return total;
  }

  /** When the report that was closed first expires. Null while none is closed. */
  async function nextPruneAt(): Promise<number | null> {
    const [row] = await db.select({ closedAt: problemReports.closedAt }).from(problemReports)
      .where(sql`${problemReports.closedAt} is not null`).orderBy(asc(problemReports.closedAt)).limit(1);
    return row?.closedAt ? row.closedAt.getTime() + PROBLEM_REPORT_RETENTION_DAYS * DAY_MS : null;
  }

  return { create, listMine, summary, list, detail, update, prune, nextPruneAt };
}

/**
 * Retention on the shared deadline scheduler: it sleeps until the report closed
 * first expires, and has no deadline while none is closed. A newly closed report
 * expires later than any other, so closing one need not signal it.
 */
export function registerProblemReportRetentionWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  service: ReturnType<typeof problemReportsService>,
  canRun: () => boolean,
) {
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.problemReportRetention, {
    run: (signal) => service.prune(new Date(), signal),
    next: () => service.nextPruneAt(),
    canRun,
    retryMs: 60_000,
  });
}
