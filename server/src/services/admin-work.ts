import { and, asc, desc, eq, gte, inArray, lte, or, sql, type SQL } from "drizzle-orm";
import {
  agents,
  approvals,
  authUsers,
  chatConversations,
  companies,
  costEvents,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  missionNodes,
  missionProposals,
  missionRoles,
  missions,
  type Db,
} from "@paperclipai/db";
import {
  ADMIN_RUN_STATUS_UNSUCCESSFUL,
  type AdminAgentListQuery,
  type AdminAgentPage,
  type AdminAgentRow,
  type AdminAgentSummary,
  type AdminRequestDetail,
  type AdminRequestListQuery,
  type AdminRequestPage,
  type AdminRequestRow,
  type AdminRequestSummary,
  type AdminRequestTimelineEntry,
  type AdminRunDetail,
  type AdminRunEvent,
  type AdminRunListQuery,
  type AdminRunPage,
  type AdminRunRow,
  type AdminRunSummary,
} from "@paperclipai/shared";
import { redactSensitiveText } from "../redaction.js";
import { agentService } from "./agents.js";
import { escapeLikePattern } from "./admin-people.js";
import { canRetryStoppedRun } from "./cancelled-native-startup.js";
import { rejectedModelRetryRefusal } from "./native-runtime/model-rejected-retry.js";
import { createRunSecretRedactionRegistry } from "./run-secret-redaction.js";

/**
 * Read models and retry eligibility for the Admin Console's work pages
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5 phase 3, §6). Every
 * shape is metadata: never a request's prompt, a run's log, stdout/stderr,
 * result JSON, context snapshot, event payload or message, or an agent's
 * adapter/runtime config. Instance-wide by nature; see
 * rules/company-scope-exceptions.mdc.
 */

const DAY_MS = 86_400_000;
/** Run lists without `from` cover this many days, so the scan stays bounded. */
export const ADMIN_RUN_DEFAULT_RANGE_DAYS = 30;
const RUN_EVENT_LIMIT = 500;
const TIMELINE_SOURCE_LIMIT = 200;
const ERROR_MAX_CHARS = 500;
const TOOL_NAME_MAX_CHARS = 120;

export const ADMIN_CANCELLABLE_RUN_STATUSES = ["queued", "running", "scheduled_retry"] as const;

function encodeCursor(createdAt: string, id: string) {
  return Buffer.from(JSON.stringify([createdAt, id]), "utf8").toString("base64url");
}
export { encodeCursor as encodeWorkCursor };

export function decodeWorkCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [createdAt, id] = parsed;
    if (typeof createdAt !== "string" || typeof id !== "string") return null;
    if (Number.isNaN(Date.parse(createdAt))) return null;
    if (!isUuid(id)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

export class InvalidWorkCursorError extends Error {}

export function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);
const cents = (value: string | number | null | undefined) => Math.round(Number(value ?? 0));

/** The agent's model id from its adapter config, trimmed; null when unset. Only this key is read. */
const agentModelSql = sql<string | null>`nullif(btrim(${agents.adapterConfig}->>'model'), '')`;
/** The run's task: the column, else the id the wake context names. Only this key is read. */
const runIssueIdSql = sql<string | null>`coalesce(${heartbeatRuns.issueId}::text, ${heartbeatRuns.contextSnapshot}->>'issueId')`;

export type RetryEligibility =
  | {
      ok: true;
      agentId: string;
      payload: Record<string, string>;
      responsibleUserId: string | null;
    }
  | { ok: false; code: string; message: string; details?: Record<string, unknown> };

export function adminWorkService(db: Db) {
  const runRedactions = createRunSecretRedactionRegistry(db);
  const agentsSvc = agentService(db);

  /* ---------------- Requests ---------------- */

  async function requestSummary(now = new Date()): Promise<AdminRequestSummary> {
    const since = sql`${new Date(now.getTime() - 30 * DAY_MS).toISOString()}::timestamptz`;
    const [phases, [counts]] = await Promise.all([
      db.select({ phase: missions.phase, count: sql<number>`count(*)::int` }).from(missions).groupBy(missions.phase),
      db.select({
        created30d: sql<number>`count(*) filter (where ${missions.createdAt} >= ${since})::int`,
        completed30d: sql<number>`count(*) filter (where ${missions.completedAt} >= ${since})::int`,
        failed30d: sql<number>`count(*) filter (where ${missions.phase} = 'failed' and ${missions.phaseEnteredAt} >= ${since})::int`,
      }).from(missions),
    ]);
    return {
      byPhase: Object.fromEntries(phases.map((row) => [row.phase, row.count])),
      created30d: counts?.created30d ?? 0,
      completed30d: counts?.completed30d ?? 0,
      failed30d: counts?.failed30d ?? 0,
    };
  }

  const requestColumns = {
    id: missions.id,
    title: missions.title,
    phase: missions.phase,
    companyId: missions.companyId,
    companyName: companies.name,
    issuePrefix: companies.issuePrefix,
    projectId: missions.projectId,
    createdByUserId: missions.createdByUserId,
    createdByName: authUsers.name,
    createdAt: missions.createdAt,
    cursorAt: sql<string>`${missions.createdAt}::text`,
    phaseEnteredAt: missions.phaseEnteredAt,
    planningBudgetCents: missions.planningBudgetCents,
    executionBudgetCapCents: missions.executionBudgetCapCents,
    stopCode: missions.stopCode,
  };
  type RequestRowSource = {
    id: string; title: string; phase: string; companyId: string; companyName: string; issuePrefix: string; projectId: string;
    createdByUserId: string | null; createdByName: string | null; createdAt: Date; phaseEnteredAt: Date;
    planningBudgetCents: number; executionBudgetCapCents: number | null; stopCode: string | null;
  };

  /** AI cost per (company, project) for a page of requests: one grouped query. */
  async function projectCosts(rows: Array<{ companyId: string; projectId: string }>) {
    if (rows.length === 0) return new Map<string, number>();
    const totals = await db.select({
      companyId: costEvents.companyId,
      projectId: costEvents.projectId,
      total: sql<string | null>`sum(${costEvents.costCents})`,
    }).from(costEvents)
      .where(and(
        inArray(costEvents.companyId, [...new Set(rows.map((row) => row.companyId))]),
        inArray(costEvents.projectId, [...new Set(rows.map((row) => row.projectId))]),
      ))
      .groupBy(costEvents.companyId, costEvents.projectId);
    return new Map(totals.map((row) => [`${row.companyId}:${row.projectId}`, cents(row.total)]));
  }

  function toRequestRow(row: RequestRowSource, costs: Map<string, number>): AdminRequestRow {
    return {
      id: row.id,
      title: row.title,
      phase: row.phase,
      companyId: row.companyId,
      companyName: row.companyName,
      issuePrefix: row.issuePrefix,
      createdBy: row.createdByUserId ? { userId: row.createdByUserId, name: row.createdByName ?? null } : null,
      createdAt: row.createdAt.toISOString(),
      phaseEnteredAt: row.phaseEnteredAt.toISOString(),
      planningBudgetCents: row.planningBudgetCents,
      executionBudgetCapCents: row.executionBudgetCapCents,
      costCents: costs.get(`${row.companyId}:${row.projectId}`) ?? 0,
      stopCode: row.stopCode,
    };
  }

  async function listRequests(query: AdminRequestListQuery): Promise<AdminRequestPage> {
    const conditions: SQL[] = [];
    const search = query.query?.trim();
    if (search) conditions.push(sql`${missions.title} ilike ${`%${escapeLikePattern(search)}%`} escape '\\'`);
    if (query.phase) conditions.push(eq(missions.phase, query.phase));
    if (query.companyId) conditions.push(eq(missions.companyId, query.companyId));
    if (query.from) conditions.push(gte(missions.createdAt, new Date(query.from)));
    if (query.to) conditions.push(lte(missions.createdAt, new Date(query.to)));
    if (query.cursor) {
      const cursor = decodeWorkCursor(query.cursor);
      if (!cursor) throw new InvalidWorkCursorError("Invalid cursor");
      conditions.push(sql`(${missions.createdAt}, ${missions.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    }
    const limit = query.limit ?? 50;
    const rows = await db.select(requestColumns)
      .from(missions)
      .innerJoin(companies, eq(companies.id, missions.companyId))
      .leftJoin(authUsers, eq(authUsers.id, missions.createdByUserId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(missions.createdAt), desc(missions.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const costs = await projectCosts(page);
    const last = page[page.length - 1];
    return {
      items: page.map((row) => toRequestRow(row, costs)),
      nextCursor: rows.length > limit && last ? encodeCursor(last.cursorAt, last.id) : null,
    };
  }

  async function getRequestDetail(missionId: string): Promise<AdminRequestDetail | null> {
    if (!isUuid(missionId)) return null;
    const [row] = await db.select({
      ...requestColumns,
      rootIssueId: missions.rootIssueId,
      currentStep: missions.currentStep,
      stepAttempts: missions.stepAttempts,
      approvedAt: missions.approvedAt,
      launchedAt: missions.launchedAt,
      completedAt: missions.completedAt,
      cancelledAt: missions.cancelledAt,
      strategistApprovalId: missions.strategistApprovalId,
    }).from(missions)
      .innerJoin(companies, eq(companies.id, missions.companyId))
      .leftJoin(authUsers, eq(authUsers.id, missions.createdByUserId))
      .where(eq(missions.id, missionId));
    if (!row) return null;

    const nodeStatus = sql<string>`case when ${missionNodes.retiredAt} is not null then 'retired'
      when ${issues.status} is null then 'pending' else ${issues.status} end`;
    const hireApprovalIds = db.select({ id: missionRoles.hireApprovalId }).from(missionRoles)
      .where(and(eq(missionRoles.companyId, row.companyId), eq(missionRoles.missionId, row.id)));
    const projectIssueIds = sql`(select ${issues.id} from ${issues} where ${issues.companyId} = ${row.companyId} and ${issues.projectId} = ${row.projectId})`;

    const [costs, nodeCounts, runCounts, proposals, nodes, approvalRows] = await Promise.all([
      projectCosts([row]),
      db.select({ status: nodeStatus, count: sql<number>`count(*)::int` })
        .from(missionNodes)
        .leftJoin(issues, and(eq(issues.companyId, missionNodes.companyId), eq(issues.id, missionNodes.issueId)))
        .where(and(eq(missionNodes.companyId, row.companyId), eq(missionNodes.missionId, row.id)))
        .groupBy(nodeStatus),
      db.select({ status: heartbeatRuns.status, count: sql<number>`count(*)::int` })
        .from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.companyId, row.companyId),
          or(
            sql`${heartbeatRuns.issueId} in ${projectIssueIds}`,
            sql`${heartbeatRuns.issueId} is null and (${heartbeatRuns.contextSnapshot}->>'issueId') in (select id::text from ${projectIssueIds} as project_issues(id))`,
          ),
        ))
        .groupBy(heartbeatRuns.status),
      db.select({ step: missionProposals.step, status: missionProposals.status, createdAt: missionProposals.createdAt })
        .from(missionProposals)
        .where(and(eq(missionProposals.companyId, row.companyId), eq(missionProposals.missionId, row.id)))
        .orderBy(asc(missionProposals.createdAt))
        .limit(TIMELINE_SOURCE_LIMIT),
      db.select({ kind: missionNodes.kind, createdAt: missionNodes.createdAt, retiredAt: missionNodes.retiredAt })
        .from(missionNodes)
        .where(and(eq(missionNodes.companyId, row.companyId), eq(missionNodes.missionId, row.id)))
        .orderBy(asc(missionNodes.createdAt))
        .limit(TIMELINE_SOURCE_LIMIT),
      db.select({ type: approvals.type, status: approvals.status, createdAt: approvals.createdAt, decidedAt: approvals.decidedAt })
        .from(approvals)
        .where(and(
          eq(approvals.companyId, row.companyId),
          or(
            row.strategistApprovalId ? eq(approvals.id, row.strategistApprovalId) : sql`false`,
            inArray(approvals.id, hireApprovalIds),
          ),
        ))
        .orderBy(asc(approvals.createdAt))
        .limit(TIMELINE_SOURCE_LIMIT),
    ]);

    const timeline: AdminRequestTimelineEntry[] = [];
    const push = (kind: string, label: string, at: Date | null) => {
      if (at) timeline.push({ kind, label, at: at.toISOString() });
    };
    push("phase", "created", row.createdAt);
    push("phase", "approved", row.approvedAt);
    push("phase", "launched", row.launchedAt);
    push("phase", "completed", row.completedAt);
    push("phase", "cancelled", row.cancelledAt);
    if (!["completed", "cancelled"].includes(row.phase)) push("phase", row.phase, row.phaseEnteredAt);
    for (const proposal of proposals) push("proposal", `${proposal.step}:${proposal.status}`, proposal.createdAt);
    for (const node of nodes) {
      push("node", `${node.kind}:added`, node.createdAt);
      push("node", `${node.kind}:retired`, node.retiredAt);
    }
    for (const approval of approvalRows) {
      push("approval", `${approval.type}:requested`, approval.createdAt);
      if (approval.decidedAt) push("approval", `${approval.type}:${approval.status}`, approval.decidedAt);
    }
    timeline.sort((a, b) => a.at.localeCompare(b.at));

    return {
      ...toRequestRow(row, costs),
      projectId: row.projectId,
      rootIssueId: row.rootIssueId,
      currentStep: row.currentStep,
      stepAttempts: row.stepAttempts,
      approvedAt: iso(row.approvedAt),
      launchedAt: iso(row.launchedAt),
      completedAt: iso(row.completedAt),
      cancelledAt: iso(row.cancelledAt),
      nodesByStatus: Object.fromEntries(nodeCounts.map((r) => [r.status, r.count])),
      runsByStatus: Object.fromEntries(runCounts.map((r) => [r.status, r.count])),
      timeline,
    };
  }

  /* ---------------- Agents ---------------- */

  async function agentSummary(): Promise<AdminAgentSummary> {
    const model = sql<string>`coalesce(${agentModelSql}, 'unset')`;
    const [statuses, models] = await Promise.all([
      db.select({ status: agents.status, count: sql<number>`count(*)::int` }).from(agents).groupBy(agents.status),
      db.select({ model, count: sql<number>`count(*)::int` }).from(agents)
        .where(sql`${agents.status} <> 'terminated'`).groupBy(model),
    ]);
    return {
      byStatus: Object.fromEntries(statuses.map((row) => [row.status, row.count])),
      byModel: Object.fromEntries(models.map((row) => [row.model, row.count])),
    };
  }

  async function listAgents(query: AdminAgentListQuery, now = new Date()): Promise<AdminAgentPage> {
    const conditions: SQL[] = [];
    const search = query.query?.trim();
    if (search) {
      const pattern = `%${escapeLikePattern(search)}%`;
      conditions.push(or(
        sql`${agents.name} ilike ${pattern} escape '\\'`,
        sql`${agents.title} ilike ${pattern} escape '\\'`,
      )!);
    }
    if (query.status) conditions.push(eq(agents.status, query.status));
    if (query.companyId) conditions.push(eq(agents.companyId, query.companyId));
    if (query.cursor) {
      const cursor = decodeWorkCursor(query.cursor);
      if (!cursor) throw new InvalidWorkCursorError("Invalid cursor");
      conditions.push(sql`(${agents.createdAt}, ${agents.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    }
    const limit = query.limit ?? 50;
    // Explicit columns: never adapter_config, runtime_config or any secret.
    const rows = await db.select({
      id: agents.id, name: agents.name, role: agents.role, title: agents.title, status: agents.status,
      lifecycleState: agents.lifecycleState, adapterType: agents.adapterType, model: agentModelSql,
      companyId: agents.companyId, companyName: companies.name, issuePrefix: companies.issuePrefix,
      budgetMonthlyCents: agents.budgetMonthlyCents, lastHeartbeatAt: agents.lastHeartbeatAt,
      createdAt: agents.createdAt, cursorAt: sql<string>`${agents.createdAt}::text`,
    }).from(agents)
      .innerJoin(companies, eq(companies.id, agents.companyId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(agents.createdAt), desc(agents.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const ids = page.map((row) => row.id);
    const since30d = new Date(now.getTime() - 30 * DAY_MS);
    const [runStats, costStats] = ids.length
      ? await Promise.all([
          db.select({
            agentId: heartbeatRuns.agentId,
            runs: sql<number>`count(*)::int`,
            failed: sql<number>`count(*) filter (where ${heartbeatRuns.status} in ('failed', 'timed_out'))::int`,
          }).from(heartbeatRuns)
            .where(and(inArray(heartbeatRuns.agentId, ids), gte(heartbeatRuns.createdAt, since30d)))
            .groupBy(heartbeatRuns.agentId),
          db.select({ agentId: costEvents.agentId, total: sql<string | null>`sum(${costEvents.costCents})` })
            .from(costEvents)
            .where(and(inArray(costEvents.agentId, ids), gte(costEvents.occurredAt, since30d)))
            .groupBy(costEvents.agentId),
        ])
      : [[], []];
    const runsBy = new Map(runStats.map((row) => [row.agentId, row]));
    const costBy = new Map(costStats.map((row) => [row.agentId, cents(row.total)]));
    const last = page[page.length - 1];
    return {
      items: page.map((row): AdminAgentRow => ({
        id: row.id,
        name: row.name,
        role: row.role,
        title: row.title,
        status: row.status,
        lifecycleState: row.lifecycleState,
        adapterType: row.adapterType,
        model: row.model,
        companyId: row.companyId,
        companyName: row.companyName,
        issuePrefix: row.issuePrefix,
        budgetMonthlyCents: row.budgetMonthlyCents,
        lastHeartbeatAt: iso(row.lastHeartbeatAt),
        createdAt: row.createdAt.toISOString(),
        runs30d: runsBy.get(row.id)?.runs ?? 0,
        failedRuns30d: runsBy.get(row.id)?.failed ?? 0,
        costCents30d: costBy.get(row.id) ?? 0,
      })),
      nextCursor: rows.length > limit && last ? encodeCursor(last.cursorAt, last.id) : null,
    };
  }

  /* ---------------- Runs ---------------- */

  async function runSummary(now = new Date()): Promise<AdminRunSummary> {
    const since = sql`${new Date(now.getTime() - DAY_MS).toISOString()}::timestamptz`;
    const [[live], [recent]] = await Promise.all([
      db.select({
        queued: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'queued')::int`,
        running: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'running')::int`,
      }).from(heartbeatRuns).where(inArray(heartbeatRuns.status, ["queued", "running"])),
      db.select({
        succeeded: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'succeeded')::int`,
        failed: sql<number>`count(*) filter (where ${heartbeatRuns.status} in ('failed', 'timed_out'))::int`,
        cancelled: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'cancelled')::int`,
        median: sql<string | null>`percentile_cont(0.5) within group (order by extract(epoch from (${heartbeatRuns.finishedAt} - ${heartbeatRuns.startedAt})) * 1000)
          filter (where ${heartbeatRuns.startedAt} is not null)`,
      }).from(heartbeatRuns).where(sql`${heartbeatRuns.finishedAt} >= ${since}`),
    ]);
    return {
      queued: live?.queued ?? 0,
      running: live?.running ?? 0,
      succeeded24h: recent?.succeeded ?? 0,
      failed24h: recent?.failed ?? 0,
      cancelled24h: recent?.cancelled ?? 0,
      medianDurationMs24h: recent?.median == null ? null : Math.round(Number(recent.median)),
    };
  }

  // Explicit columns: never stdout/stderr, logs, result_json, usage_json or the context snapshot.
  const runColumns = {
    id: heartbeatRuns.id,
    status: heartbeatRuns.status,
    agentId: heartbeatRuns.agentId,
    agentName: agents.name,
    companyId: heartbeatRuns.companyId,
    companyName: companies.name,
    issuePrefix: companies.issuePrefix,
    issueId: runIssueIdSql,
    invocationSource: heartbeatRuns.invocationSource,
    triggerDetail: heartbeatRuns.triggerDetail,
    errorCode: heartbeatRuns.errorCode,
    createdAt: heartbeatRuns.createdAt,
    cursorAt: sql<string>`${heartbeatRuns.createdAt}::text`,
    startedAt: heartbeatRuns.startedAt,
    finishedAt: heartbeatRuns.finishedAt,
  };
  type RunRowSource = {
    id: string; status: string; agentId: string; agentName: string; companyId: string; companyName: string; issuePrefix: string;
    issueId: string | null; invocationSource: string; triggerDetail: string | null; errorCode: string | null;
    createdAt: Date; startedAt: Date | null; finishedAt: Date | null;
  };

  async function runCostTotals(runIds: string[]) {
    if (runIds.length === 0) return new Map<string, { costCents: number; inputTokens: number; outputTokens: number }>();
    const rows = await db.select({
      runId: costEvents.heartbeatRunId,
      total: sql<string | null>`sum(${costEvents.costCents})`,
      inputTokens: sql<string | null>`sum(${costEvents.inputTokens})`,
      outputTokens: sql<string | null>`sum(${costEvents.outputTokens})`,
    }).from(costEvents).where(inArray(costEvents.heartbeatRunId, runIds)).groupBy(costEvents.heartbeatRunId);
    return new Map(rows.map((row) => [row.runId!, {
      costCents: cents(row.total), inputTokens: Number(row.inputTokens ?? 0), outputTokens: Number(row.outputTokens ?? 0),
    }]));
  }

  function toRunRow(row: RunRowSource, totals: Map<string, { costCents: number; inputTokens: number; outputTokens: number }>): AdminRunRow {
    const total = totals.get(row.id);
    return {
      id: row.id,
      status: row.status,
      agentId: row.agentId,
      agentName: row.agentName,
      companyId: row.companyId,
      companyName: row.companyName,
      issuePrefix: row.issuePrefix,
      issueId: row.issueId && isUuid(row.issueId) ? row.issueId : null,
      invocationSource: row.invocationSource,
      triggerDetail: row.triggerDetail,
      errorCode: row.errorCode,
      createdAt: row.createdAt.toISOString(),
      startedAt: iso(row.startedAt),
      finishedAt: iso(row.finishedAt),
      durationMs: row.startedAt && row.finishedAt ? row.finishedAt.getTime() - row.startedAt.getTime() : null,
      costCents: total?.costCents ?? 0,
      inputTokens: total?.inputTokens ?? 0,
      outputTokens: total?.outputTokens ?? 0,
    };
  }

  async function listRuns(query: AdminRunListQuery, now = new Date()): Promise<AdminRunPage> {
    const conditions: SQL[] = [];
    if (query.status === ADMIN_RUN_STATUS_UNSUCCESSFUL) conditions.push(inArray(heartbeatRuns.status, ["failed", "timed_out"]));
    else if (query.status) conditions.push(eq(heartbeatRuns.status, query.status));
    if (query.companyId) conditions.push(eq(heartbeatRuns.companyId, query.companyId));
    if (query.agentId) conditions.push(eq(heartbeatRuns.agentId, query.agentId));
    const from = query.from ? new Date(query.from) : new Date(now.getTime() - ADMIN_RUN_DEFAULT_RANGE_DAYS * DAY_MS);
    conditions.push(gte(heartbeatRuns.createdAt, from));
    if (query.to) conditions.push(lte(heartbeatRuns.createdAt, new Date(query.to)));
    if (query.cursor) {
      const cursor = decodeWorkCursor(query.cursor);
      if (!cursor) throw new InvalidWorkCursorError("Invalid cursor");
      conditions.push(sql`(${heartbeatRuns.createdAt}, ${heartbeatRuns.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    }
    const limit = query.limit ?? 50;
    const rows = await db.select(runColumns)
      .from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
      .where(and(...conditions))
      .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const totals = await runCostTotals(page.map((row) => row.id));
    const last = page[page.length - 1];
    return {
      items: page.map((row) => toRunRow(row, totals)),
      nextCursor: rows.length > limit && last ? encodeCursor(last.cursorAt, last.id) : null,
    };
  }

  /** The run's error after the run's registered-secret redaction and the generic secret patterns, cut to 500 characters. */
  async function redactedRunError(run: { id: string; companyId: string; error: string | null; failureCause: unknown }) {
    if (!run.error) return null;
    // redactForRun also strips SQL statement text (it reads only resultJson.failureCause).
    const redacted = await runRedactions.redactForRun(run.companyId, run.id, {
      error: run.error,
      resultJson: run.failureCause === undefined || run.failureCause === null ? null : { failureCause: run.failureCause },
    });
    const text = redactSensitiveText(typeof redacted.error === "string" ? redacted.error : "");
    return text ? text.slice(0, ERROR_MAX_CHARS) : null;
  }

  /**
   * The non-chat branch of the board's exact failed-run retry
   * (POST /agents/:id/wakeup with failedRunId in routes/agents.ts), as checks
   * only. An admin retry never takes over a chat turn or a review assignment.
   */
  async function retryEligibility(runId: string): Promise<RetryEligibility | null> {
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    if (!run) return null;
    const refuse = (code: string, message: string, details?: Record<string, unknown>): RetryEligibility =>
      ({ ok: false, code, message, ...(details ? { details } : {}) });
    if ((ADMIN_CANCELLABLE_RUN_STATUSES as readonly string[]).includes(run.status)) {
      return refuse("run_active", "This run has not stopped yet.");
    }
    if (run.status !== "failed" || !(await canRetryStoppedRun(db, run))) {
      return refuse("run_not_retryable", "Only a failed run can be retried here.", { status: run.status });
    }
    const agent = await agentsSvc.getById(run.agentId);
    if (!agent || agent.companyId !== run.companyId) return refuse("agent_missing", "The run's agent no longer exists.");
    if (agent.orgChainHealth?.status === "invalid_org_chain") {
      return refuse("invalid_org_chain", agent.orgChainHealth.repairGuidance ?? "Repair this agent's reporting chain before starting runs");
    }
    const context = (run.contextSnapshot && typeof run.contextSnapshot === "object" ? run.contextSnapshot : {}) as Record<string, unknown>;
    const issueId = typeof context.issueId === "string" ? context.issueId : null;
    if (issueId) {
      const [issue] = isUuid(issueId)
        ? await db.select({
            id: issues.id, companyId: issues.companyId, assigneeAgentId: issues.assigneeAgentId, status: issues.status,
            assigneeAdapterOverrides: issues.assigneeAdapterOverrides, conversationAgentId: issues.conversationAgentId,
          }).from(issues).where(and(eq(issues.companyId, run.companyId), eq(issues.id, issueId)))
        : [];
      if (!issue) return refuse("task_missing", "The run's task no longer exists.");
      if (issue.conversationAgentId) return refuse("chat_run", "Chat runs are retried from the conversation.");
      const [chatBinding] = await db.select({ id: chatConversations.id }).from(chatConversations)
        .where(and(eq(chatConversations.companyId, run.companyId), eq(chatConversations.issueId, issue.id))).limit(1);
      if (chatBinding) return refuse("chat_run", "Chat runs are retried from the conversation.");
      if (issue.assigneeAgentId !== agent.id) return refuse("task_reassigned", "The task is no longer assigned to this agent.");
      if (issue.status === "done" || issue.status === "cancelled") {
        return refuse("task_closed", "The run's task is closed, so a new run would stop at once.", { taskStatus: issue.status });
      }
      const modelRefusal = await rejectedModelRetryRefusal(db, { failedRun: run, agent, issue });
      if (modelRefusal) return refuse(modelRefusal.details.code, modelRefusal.message, { ...modelRefusal.details });
    }
    if (typeof context.source === "string" && context.source.startsWith("chat:")) {
      return refuse("chat_run", "Chat runs are retried from the conversation.");
    }
    return {
      ok: true,
      agentId: agent.id,
      payload: Object.fromEntries(
        ["issueId", "taskId", "taskKey"].flatMap((key) => (typeof context[key] === "string" ? [[key, context[key] as string]] : [])),
      ),
      responsibleUserId: run.responsibleUserId,
    };
  }

  async function getRunDetail(runId: string): Promise<AdminRunDetail | null> {
    if (!isUuid(runId)) return null;
    const [row] = await db.select({
      ...runColumns,
      runtimeMode: heartbeatRuns.runtimeMode,
      error: heartbeatRuns.error,
      failureCause: sql<unknown>`${heartbeatRuns.resultJson}->'failureCause'`,
      exitCode: heartbeatRuns.exitCode,
      retryOfRunId: heartbeatRuns.retryOfRunId,
      cancelledByActorType: sql<string | null>`${heartbeatRuns.resultJson}->>'cancelledByActorType'`,
      cancelledByUserId: sql<string | null>`${heartbeatRuns.resultJson}->>'cancelledByUserId'`,
    }).from(heartbeatRuns)
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
      .where(eq(heartbeatRuns.id, runId));
    if (!row) return null;

    const toolName = sql<string | null>`case when ${heartbeatRunEvents.eventType} like 'tool.%'
      then left(coalesce(${heartbeatRunEvents.payload}->'prpEvent'->'payload'->>'name', ${heartbeatRunEvents.payload}->>'name'), ${TOOL_NAME_MAX_CHARS})
      else null end`;
    const [totals, costLines, events, error, eligibility] = await Promise.all([
      runCostTotals([row.id]),
      db.select({
        provider: costEvents.provider,
        model: costEvents.model,
        inputTokens: sql<string>`coalesce(sum(${costEvents.inputTokens}), 0)`,
        outputTokens: sql<string>`coalesce(sum(${costEvents.outputTokens}), 0)`,
        total: sql<string | null>`sum(${costEvents.costCents})`,
      }).from(costEvents)
        .where(and(eq(costEvents.companyId, row.companyId), eq(costEvents.heartbeatRunId, row.id)))
        .groupBy(costEvents.provider, costEvents.model)
        .orderBy(costEvents.provider, costEvents.model),
      // Type, tool name, level and time only: never the payload or message.
      db.select({
        seq: heartbeatRunEvents.seq,
        eventType: heartbeatRunEvents.eventType,
        toolName,
        level: heartbeatRunEvents.level,
        createdAt: heartbeatRunEvents.createdAt,
      }).from(heartbeatRunEvents)
        .where(and(eq(heartbeatRunEvents.companyId, row.companyId), eq(heartbeatRunEvents.runId, row.id)))
        .orderBy(asc(heartbeatRunEvents.seq))
        .limit(RUN_EVENT_LIMIT),
      redactedRunError(row),
      (ADMIN_CANCELLABLE_RUN_STATUSES as readonly string[]).includes(row.status) ? Promise.resolve(null) : retryEligibility(row.id),
    ]);

    const canCancel = (ADMIN_CANCELLABLE_RUN_STATUSES as readonly string[]).includes(row.status);
    return {
      ...toRunRow(row, totals),
      runtimeMode: row.runtimeMode,
      error,
      exitCode: row.exitCode,
      retryOfRunId: row.retryOfRunId,
      cancelledBy: row.status === "cancelled" && row.cancelledByActorType
        ? { type: row.cancelledByActorType, userId: row.cancelledByUserId ?? null }
        : null,
      costs: costLines.map((line) => ({
        provider: line.provider,
        model: line.model,
        inputTokens: Number(line.inputTokens),
        outputTokens: Number(line.outputTokens),
        costCents: cents(line.total),
      })),
      events: events.map((event): AdminRunEvent => ({
        seq: event.seq,
        eventType: event.eventType,
        toolName: event.toolName ?? null,
        level: event.level,
        createdAt: event.createdAt.toISOString(),
      })),
      canCancel,
      canRetry: eligibility?.ok === true,
      retryBlockedReason: eligibility && !eligibility.ok ? eligibility.code : null,
    };
  }

  /** Status, company and agent of a run, for the control routes. */
  async function getRunState(runId: string) {
    if (!isUuid(runId)) return null;
    const [row] = await db.select({ id: heartbeatRuns.id, status: heartbeatRuns.status, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
    return row ?? null;
  }

  return {
    requestSummary,
    listRequests,
    getRequestDetail,
    agentSummary,
    listAgents,
    runSummary,
    listRuns,
    getRunDetail,
    getRunState,
    retryEligibility,
  };
}
