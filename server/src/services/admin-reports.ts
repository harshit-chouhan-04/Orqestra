import { and, asc, desc, eq, gte, lt, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  costEvents,
  creditLedgerEntries,
  heartbeatRuns,
  missions,
  paymentOrders,
  type Db,
} from "@paperclipai/db";
import { ADMIN_REPORT_MAX_ROWS, formatMicroCredits, type AdminReportName } from "@paperclipai/shared";
import { csvCell } from "../csv.js";
import { workspaceKind } from "./admin-people.js";

/**
 * CSV exports for the Admin Console
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5 phase 5, §6). Each file
 * holds the metadata columns its page shows: never a prompt, log, payload,
 * error text or key. Rows are newest first, so a capped file keeps the newest.
 * Instance-wide by nature; see rules/company-scope-exceptions.mdc.
 */

/** A number stays a number in the file; everything else is text. */
type Cell = string | number | boolean | Date | null;
type Row = Record<string, Cell>;
type Range = { from: Date; to: Date };

const num = (value: string | number | null | undefined) => Number(value ?? 0);

/** A number this server computed cannot be a formula, so a negative one is written as it is. */
function cell(value: Cell): string {
  return typeof value === "number" ? String(value) : csvCell(value);
}

export const ADMIN_REPORT_COLUMNS: Record<AdminReportName, readonly string[]> = {
  users: ["user_id", "name", "email", "email_verified", "status", "signed_up_at", "last_active_at", "workspaces"],
  workspaces: ["workspace_id", "name", "issue_prefix", "kind", "status", "created_at", "members", "requests", "credit_balance"],
  requests: [
    "request_id", "title", "phase", "workspace_id", "workspace", "created_by_user_id", "created_at", "phase_entered_at", "completed_at",
    "planning_budget_cents", "execution_budget_cap_cents", "ai_cost_cents", "stop_code",
  ],
  runs: [
    "run_id", "status", "workspace_id", "workspace", "agent_id", "agent", "invocation_source", "error_code", "created_at", "started_at",
    "finished_at", "duration_ms", "ai_cost_cents", "input_tokens", "output_tokens",
  ],
  orders: [
    "order_id", "workspace_id", "workspace", "buyer_user_id", "pack", "credits", "amount_minor", "refunded_minor", "currency", "status",
    "provider", "created_at", "paid_at",
  ],
  usage: [
    "day", "workspace_id", "workspace", "provider", "model", "ai_cost_cents", "input_tokens", "cached_input_tokens", "output_tokens",
    "events", "runs",
  ],
};

export function toCsv(columns: readonly string[], rows: Row[]): string {
  return [columns.join(","), ...rows.map((row) => columns.map((column) => cell(row[column] ?? null)).join(","))].join("\r\n") + "\r\n";
}

/** `orqestra-runs-2026-12-01-to-2026-12-14.csv`: the first and last UTC day the range touches. */
export function adminReportFilename(name: AdminReportName, range: Range): string {
  const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
  // `to` is exclusive, so a range that ends at midnight ends on the day before.
  return `orqestra-${name}-${day(range.from.getTime())}-to-${day(range.to.getTime() - 1)}.csv`;
}

export function adminReportsService(db: Db, opts: { maxRows?: number } = {}) {
  const maxRows = opts.maxRows ?? ADMIN_REPORT_MAX_ROWS;
  const inRange = (column: AnyPgColumn, range: Range) => and(gte(column, range.from), lt(column, range.to));

  const loaders: Record<AdminReportName, (range: Range, limit: number) => Promise<Row[]>> = {
    async users(range, limit) {
      const rows = await db.select({
        id: authUsers.id, name: authUsers.name, email: authUsers.email, emailVerified: authUsers.emailVerified,
        suspendedAt: authUsers.suspendedAt, createdAt: authUsers.createdAt, lastActiveAt: authUsers.lastActiveAt,
        workspaces: sql<number>`(select count(*)::int from ${companyMemberships} where ${companyMemberships.principalType} = 'user'
          and ${companyMemberships.principalId} = ${authUsers}.id and ${companyMemberships.status} = 'active')`,
      }).from(authUsers).where(inRange(authUsers.createdAt, range))
        .orderBy(desc(authUsers.createdAt), desc(authUsers.id)).limit(limit);
      return rows.map((row) => ({
        user_id: row.id, name: row.name, email: row.email, email_verified: row.emailVerified,
        status: row.suspendedAt ? "suspended" : "active", signed_up_at: row.createdAt, last_active_at: row.lastActiveAt, workspaces: row.workspaces,
      }));
    },

    async workspaces(range, limit) {
      const rows = await db.select({
        id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, status: companies.status, createdAt: companies.createdAt,
        personalOwnerUserId: companies.personalOwnerUserId, teamCreatorUserId: companies.teamCreatorUserId,
        members: sql<number>`(select count(*)::int from ${companyMemberships} where ${companyMemberships.companyId} = ${companies}.id
          and ${companyMemberships.principalType} = 'user' and ${companyMemberships.status} = 'active')`,
        requests: sql<number>`(select count(*)::int from ${missions} where ${missions.companyId} = ${companies}.id)`,
        balanceMicro: sql<string>`(select coalesce(sum(${creditLedgerEntries.amountMicro}), 0)::text from ${creditLedgerEntries}
          where ${creditLedgerEntries.companyId} = ${companies}.id)`,
      }).from(companies).where(inRange(companies.createdAt, range))
        .orderBy(desc(companies.createdAt), desc(companies.id)).limit(limit);
      return rows.map((row) => ({
        workspace_id: row.id, name: row.name, issue_prefix: row.issuePrefix, kind: workspaceKind(row), status: row.status,
        created_at: row.createdAt, members: row.members, requests: row.requests, credit_balance: Number(formatMicroCredits(row.balanceMicro)),
      }));
    },

    async requests(range, limit) {
      const rows = await db.select({
        id: missions.id, title: missions.title, phase: missions.phase, companyId: missions.companyId, companyName: companies.name,
        createdByUserId: missions.createdByUserId, createdAt: missions.createdAt, phaseEnteredAt: missions.phaseEnteredAt,
        completedAt: missions.completedAt, planningBudgetCents: missions.planningBudgetCents,
        executionBudgetCapCents: missions.executionBudgetCapCents, stopCode: missions.stopCode,
        // The request page's cost: what its project's AI use cost.
        cost: sql<string | null>`(select sum(${costEvents.costCents}) from ${costEvents}
          where ${costEvents.companyId} = ${missions}.company_id and ${costEvents.projectId} = ${missions}.project_id)`,
      }).from(missions).innerJoin(companies, eq(companies.id, missions.companyId))
        .where(inRange(missions.createdAt, range))
        .orderBy(desc(missions.createdAt), desc(missions.id)).limit(limit);
      return rows.map((row) => ({
        request_id: row.id, title: row.title, phase: row.phase, workspace_id: row.companyId, workspace: row.companyName,
        created_by_user_id: row.createdByUserId, created_at: row.createdAt, phase_entered_at: row.phaseEnteredAt, completed_at: row.completedAt,
        planning_budget_cents: row.planningBudgetCents, execution_budget_cap_cents: row.executionBudgetCapCents,
        ai_cost_cents: num(row.cost), stop_code: row.stopCode,
      }));
    },

    async runs(range, limit) {
      const page = db.$with("report_runs").as(
        db.select({
          id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status,
          invocationSource: heartbeatRuns.invocationSource, errorCode: heartbeatRuns.errorCode,
          createdAt: heartbeatRuns.createdAt, startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt,
        }).from(heartbeatRuns).where(inRange(heartbeatRuns.createdAt, range))
          .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(limit),
      );
      const rows = await db.with(page).select({
        id: page.id, status: page.status, companyId: page.companyId, companyName: companies.name, agentId: page.agentId, agentName: agents.name,
        invocationSource: page.invocationSource, errorCode: page.errorCode,
        createdAt: page.createdAt, startedAt: page.startedAt, finishedAt: page.finishedAt,
        cost: sql<string | null>`sum(${costEvents.costCents})`,
        inputTokens: sql<string | null>`sum(${costEvents.inputTokens})`,
        outputTokens: sql<string | null>`sum(${costEvents.outputTokens})`,
      }).from(page)
        .innerJoin(companies, eq(companies.id, page.companyId))
        .innerJoin(agents, eq(agents.id, page.agentId))
        .leftJoin(costEvents, and(eq(costEvents.companyId, page.companyId), eq(costEvents.heartbeatRunId, page.id)))
        .groupBy(page.id, page.status, page.companyId, companies.name, page.agentId, agents.name, page.invocationSource, page.errorCode,
          page.createdAt, page.startedAt, page.finishedAt)
        .orderBy(desc(page.createdAt), desc(page.id));
      return rows.map((row) => ({
        run_id: row.id, status: row.status, workspace_id: row.companyId, workspace: row.companyName, agent_id: row.agentId, agent: row.agentName,
        invocation_source: row.invocationSource, error_code: row.errorCode, created_at: row.createdAt, started_at: row.startedAt,
        finished_at: row.finishedAt, duration_ms: row.startedAt && row.finishedAt ? row.finishedAt.getTime() - row.startedAt.getTime() : null,
        ai_cost_cents: num(row.cost), input_tokens: num(row.inputTokens), output_tokens: num(row.outputTokens),
      }));
    },

    async orders(range, limit) {
      const rows = await db.select({
        id: paymentOrders.id, companyId: paymentOrders.companyId, companyName: companies.name, buyerUserId: paymentOrders.createdByUserId,
        packName: paymentOrders.packName, credits: paymentOrders.credits, amountMinor: paymentOrders.amountMinor,
        refundedMinor: paymentOrders.refundedMinor, currency: paymentOrders.currency, status: paymentOrders.status,
        provider: paymentOrders.provider, createdAt: paymentOrders.createdAt, paidAt: paymentOrders.paidAt,
      }).from(paymentOrders).innerJoin(companies, eq(companies.id, paymentOrders.companyId))
        .where(inRange(paymentOrders.createdAt, range))
        .orderBy(desc(paymentOrders.createdAt), desc(paymentOrders.id)).limit(limit);
      return rows.map((row) => ({
        order_id: row.id, workspace_id: row.companyId, workspace: row.companyName, buyer_user_id: row.buyerUserId, pack: row.packName,
        credits: row.credits, amount_minor: row.amountMinor, refunded_minor: row.refundedMinor, currency: row.currency, status: row.status,
        provider: row.provider, created_at: row.createdAt, paid_at: row.paidAt,
      }));
    },

    async usage(range, limit) {
      const day = sql<string>`to_char(${costEvents.occurredAt} at time zone 'UTC', 'YYYY-MM-DD')`;
      const rows = await db.select({
        day, companyId: costEvents.companyId, companyName: companies.name, provider: costEvents.provider, model: costEvents.model,
        cost: sql<string | null>`sum(${costEvents.costCents})`,
        inputTokens: sql<string | null>`sum(${costEvents.inputTokens})`,
        cachedInputTokens: sql<string | null>`sum(${costEvents.cachedInputTokens})`,
        outputTokens: sql<string | null>`sum(${costEvents.outputTokens})`,
        events: sql<number>`count(*)::int`,
        runs: sql<number>`count(distinct ${costEvents.heartbeatRunId})::int`,
      }).from(costEvents).innerJoin(companies, eq(companies.id, costEvents.companyId))
        .where(inRange(costEvents.occurredAt, range))
        .groupBy(day, costEvents.companyId, companies.name, costEvents.provider, costEvents.model)
        .orderBy(desc(day), asc(companies.name), asc(costEvents.companyId), asc(costEvents.provider), asc(costEvents.model))
        .limit(limit);
      return rows.map((row) => ({
        day: row.day, workspace_id: row.companyId, workspace: row.companyName, provider: row.provider, model: row.model,
        ai_cost_cents: num(row.cost), input_tokens: num(row.inputTokens), cached_input_tokens: num(row.cachedInputTokens),
        output_tokens: num(row.outputTokens), events: row.events, runs: row.runs,
      }));
    },
  };

  async function exportCsv(name: AdminReportName, range: Range): Promise<{ csv: string; rows: number; truncated: boolean }> {
    const loaded = await loaders[name](range, maxRows + 1);
    const rows = loaded.slice(0, maxRows);
    return { csv: toCsv(ADMIN_REPORT_COLUMNS[name], rows), rows: rows.length, truncated: loaded.length > maxRows };
  }

  return { exportCsv };
}
