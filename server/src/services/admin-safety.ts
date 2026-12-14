import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import { agents, approvals, authUsers, budgetIncidents, companies, projects, type Db } from "@paperclipai/db";
import type {
  AdminApprovalListQuery,
  AdminApprovalPage,
  AdminBudgetIncidentListQuery,
  AdminBudgetIncidentPage,
  AdminSafetySummary,
} from "@paperclipai/shared";
import { runOutcomesSince } from "./admin-health.js";
import { readCursor, toPage } from "./admin-integrations.js";
import { adminMoneyService } from "./admin-money.js";
import { adminPeopleService } from "./admin-people.js";
import { countNewProblemReports } from "./problem-reports.js";

/**
 * Read models for the Admin Console's approvals and safety page
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5 phase 5, §6). Read-only:
 * decisions stay with the workspace. Never an approval's payload or decision
 * note. Instance-wide by nature; see rules/company-scope-exceptions.mdc.
 */

const DAY_MS = 86_400_000;

export function adminSafetyService(db: Db) {
  const money = adminMoneyService(db);
  const people = adminPeopleService(db);

  async function pendingApprovals(): Promise<{ count: number; oldestAt: string | null }> {
    const [row] = await db.select({
      count: sql<number>`count(*)::int`,
      oldestAt: sql<string | null>`min(${approvals.createdAt})::text`,
    }).from(approvals).where(eq(approvals.status, "pending"));
    return { count: row?.count ?? 0, oldestAt: row?.oldestAt ? new Date(row.oldestAt).toISOString() : null };
  }

  async function openBudgetIncidents(): Promise<{ open: number; hardStops: number }> {
    const [row] = await db.select({
      open: sql<number>`count(*)::int`,
      hardStops: sql<number>`count(*) filter (where ${budgetIncidents.thresholdType} = 'hard')::int`,
    }).from(budgetIncidents).where(eq(budgetIncidents.status, "open"));
    return { open: row?.open ?? 0, hardStops: row?.hardStops ?? 0 };
  }

  async function summary(viewer: { canReadBilling: boolean; canReadSupport: boolean }, now = new Date()): Promise<AdminSafetySummary> {
    const [pending, incidents, runs, accounts, flaggedPaymentEvents, newProblemReports] = await Promise.all([
      pendingApprovals(),
      openBudgetIncidents(),
      runOutcomesSince(db, new Date(now.getTime() - DAY_MS)),
      people.summary(now),
      viewer.canReadBilling ? money.flaggedEventCount() : null,
      viewer.canReadSupport ? countNewProblemReports(db) : null,
    ]);
    return {
      pendingApprovals: pending.count,
      oldestPendingApprovalAt: pending.oldestAt,
      openBudgetIncidents: incidents.open,
      openHardStops: incidents.hardStops,
      failedRuns24h: runs.failed,
      suspendedUsers: accounts.suspendedUsers,
      flaggedPaymentEvents,
      newProblemReports,
    };
  }

  async function listApprovals(query: AdminApprovalListQuery): Promise<AdminApprovalPage> {
    const conditions: SQL[] = [];
    if (query.status !== "all") conditions.push(eq(approvals.status, query.status));
    if (query.companyId) conditions.push(eq(approvals.companyId, query.companyId));
    const cursor = readCursor(query.cursor);
    if (cursor) conditions.push(sql`(${approvals.createdAt}, ${approvals.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    const limit = query.limit ?? 50;
    // Explicit columns: never the payload or the decision note.
    const rows = await db.select({
      id: approvals.id,
      type: approvals.type,
      status: approvals.status,
      companyId: approvals.companyId,
      companyName: companies.name,
      agentId: approvals.requestedByAgentId,
      agentName: agents.name,
      userId: approvals.requestedByUserId,
      userName: authUsers.name,
      createdAt: approvals.createdAt,
      cursorAt: sql<string>`${approvals.createdAt}::text`,
      decidedAt: approvals.decidedAt,
    }).from(approvals)
      .innerJoin(companies, eq(companies.id, approvals.companyId))
      .leftJoin(agents, eq(agents.id, approvals.requestedByAgentId))
      .leftJoin(authUsers, eq(authUsers.id, approvals.requestedByUserId))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(approvals.createdAt), desc(approvals.id))
      .limit(limit + 1);
    const { page, nextCursor } = toPage(rows, limit);
    return {
      items: page.map((row) => ({
        id: row.id,
        type: row.type,
        status: row.status,
        companyId: row.companyId,
        companyName: row.companyName,
        requestedBy: row.agentId
          ? { kind: "agent", id: row.agentId, name: row.agentName }
          : row.userId ? { kind: "person", id: row.userId, name: row.userName } : null,
        createdAt: row.createdAt.toISOString(),
        decidedAt: row.decidedAt?.toISOString() ?? null,
      })),
      nextCursor,
    };
  }

  async function listBudgetIncidents(query: AdminBudgetIncidentListQuery): Promise<AdminBudgetIncidentPage> {
    const conditions: SQL[] = [];
    if (query.status === "open") conditions.push(eq(budgetIncidents.status, "open"));
    if (query.companyId) conditions.push(eq(budgetIncidents.companyId, query.companyId));
    const cursor = readCursor(query.cursor);
    if (cursor) conditions.push(sql`(${budgetIncidents.createdAt}, ${budgetIncidents.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    const limit = query.limit ?? 50;
    const rows = await db.select({
      id: budgetIncidents.id,
      companyId: budgetIncidents.companyId,
      companyName: companies.name,
      scopeType: budgetIncidents.scopeType,
      scopeId: budgetIncidents.scopeId,
      // Null when the agent or project was deleted.
      scopeName: sql<string | null>`case ${budgetIncidents.scopeType}
        when 'company' then ${companies.name} when 'agent' then ${agents.name} when 'project' then ${projects.name} end`,
      metric: budgetIncidents.metric,
      windowKind: budgetIncidents.windowKind,
      thresholdType: budgetIncidents.thresholdType,
      amountLimit: budgetIncidents.amountLimit,
      amountObserved: budgetIncidents.amountObserved,
      status: budgetIncidents.status,
      createdAt: budgetIncidents.createdAt,
      cursorAt: sql<string>`${budgetIncidents.createdAt}::text`,
      resolvedAt: budgetIncidents.resolvedAt,
    }).from(budgetIncidents)
      .innerJoin(companies, eq(companies.id, budgetIncidents.companyId))
      .leftJoin(agents, and(eq(budgetIncidents.scopeType, "agent"), eq(agents.id, budgetIncidents.scopeId), eq(agents.companyId, budgetIncidents.companyId)))
      .leftJoin(projects, and(eq(budgetIncidents.scopeType, "project"), eq(projects.id, budgetIncidents.scopeId), eq(projects.companyId, budgetIncidents.companyId)))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(budgetIncidents.createdAt), desc(budgetIncidents.id))
      .limit(limit + 1);
    const { page, nextCursor } = toPage(rows, limit);
    return {
      items: page.map(({ cursorAt: _cursorAt, ...row }) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
        resolvedAt: row.resolvedAt?.toISOString() ?? null,
      })),
      nextCursor,
    };
  }

  return { pendingApprovals, openBudgetIncidents, summary, listApprovals, listBudgetIncidents };
}
