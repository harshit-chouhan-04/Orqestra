import { sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { authUsers, companies, costEvents, heartbeatRuns, missions, type Db } from "@paperclipai/db";
import type { AdminOverview, AdminOverviewDay, AdminOverviewFigures, AdminOverviewQuery } from "@paperclipai/shared";
import { adminIntegrationsService } from "./admin-integrations.js";
import { adminMoneyService, previousRange, resolveMoneyRange } from "./admin-money.js";
import { adminPeopleService } from "./admin-people.js";
import { adminSafetyService } from "./admin-safety.js";
import { readRunGauges } from "./instance-health-samples.js";
import { countNewProblemReports } from "./problem-reports.js";

/**
 * The Admin Console's overview (doc/plans/2026-12-13-orqestra-admin-console.md
 * §4.5 phase 5). Every figure is a SQL aggregate and uses the definition of the
 * page it links to: accounts from admin-people, money and flagged events from
 * admin-money, attention counts from admin-safety and admin-integrations.
 * Instance-wide by nature; see rules/company-scope-exceptions.mdc.
 */

const DAY_MS = 86_400_000;
type Range = { from: Date; to: Date };

const inRange = (column: AnyPgColumn, range: Range) =>
  sql`${column} >= ${range.from.toISOString()}::timestamptz and ${column} < ${range.to.toISOString()}::timestamptz`;
const utcDay = (column: AnyPgColumn) => sql<string>`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD')`;
const num = (value: string | number | null | undefined) => Number(value ?? 0);

/** Every UTC date the range [from, to) touches, oldest first. */
export function utcDaysIn(range: Range): string[] {
  const days: string[] = [];
  for (let at = Math.floor(range.from.getTime() / DAY_MS) * DAY_MS; at < range.to.getTime(); at += DAY_MS) {
    days.push(new Date(at).toISOString().slice(0, 10));
  }
  return days;
}

export function adminOverviewService(db: Db) {
  const money = adminMoneyService(db);
  const people = adminPeopleService(db);
  const integrations = adminIntegrationsService(db);
  const safety = adminSafetyService(db);

  async function countIn(table: PgTable, column: AnyPgColumn, range: Range): Promise<number> {
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(table).where(inRange(column, range));
    return row?.count ?? 0;
  }

  async function figures(range: Range): Promise<AdminOverviewFigures> {
    const [newUsers, newWorkspaces, requestsCreated, requestsCompleted, [runs], [cost]] = await Promise.all([
      countIn(authUsers, authUsers.createdAt, range),
      countIn(companies, companies.createdAt, range),
      countIn(missions, missions.createdAt, range),
      countIn(missions, missions.completedAt, range),
      // The run summary's outcomes: failed includes timed out, cancelled stands alone.
      db.select({
        succeeded: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'succeeded')::int`,
        failed: sql<number>`count(*) filter (where ${heartbeatRuns.status} in ('failed', 'timed_out'))::int`,
        cancelled: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'cancelled')::int`,
      }).from(heartbeatRuns).where(inRange(heartbeatRuns.finishedAt, range)),
      db.select({ cents: sql<string | null>`sum(${costEvents.costCents})` }).from(costEvents).where(inRange(costEvents.occurredAt, range)),
    ]);
    return {
      newUsers,
      newWorkspaces,
      requestsCreated,
      requestsCompleted,
      runsSucceeded: runs?.succeeded ?? 0,
      runsFailed: runs?.failed ?? 0,
      runsCancelled: runs?.cancelled ?? 0,
      aiCostCents: num(cost?.cents),
    };
  }

  async function days(range: Range): Promise<AdminOverviewDay[]> {
    const perDay = async (table: PgTable, column: AnyPgColumn) => {
      const day = utcDay(column);
      return db.select({ day, count: sql<number>`count(*)::int` }).from(table).where(inRange(column, range)).groupBy(day);
    };
    const runDay = utcDay(heartbeatRuns.finishedAt);
    const costDay = utcDay(costEvents.occurredAt);
    const [users, requests, runs, costs] = await Promise.all([
      perDay(authUsers, authUsers.createdAt),
      perDay(missions, missions.createdAt),
      db.select({
        day: runDay,
        succeeded: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'succeeded')::int`,
        failed: sql<number>`count(*) filter (where ${heartbeatRuns.status} in ('failed', 'timed_out'))::int`,
      }).from(heartbeatRuns).where(inRange(heartbeatRuns.finishedAt, range)).groupBy(runDay),
      db.select({ day: costDay, cents: sql<string | null>`sum(${costEvents.costCents})` })
        .from(costEvents).where(inRange(costEvents.occurredAt, range)).groupBy(costDay),
    ]);
    const byDay = new Map(utcDaysIn(range).map((date): [string, AdminOverviewDay] => [
      date, { date, newUsers: 0, requestsCreated: 0, runsSucceeded: 0, runsFailed: 0, aiCostCents: 0 },
    ]));
    const set = (day: string, values: Partial<AdminOverviewDay>) => {
      const entry = byDay.get(day);
      if (entry) Object.assign(entry, values);
    };
    for (const row of users) set(row.day, { newUsers: row.count });
    for (const row of requests) set(row.day, { requestsCreated: row.count });
    for (const row of runs) set(row.day, { runsSucceeded: row.succeeded, runsFailed: row.failed });
    for (const row of costs) set(row.day, { aiCostCents: num(row.cents) });
    return [...byDay.values()];
  }

  async function overview(query: AdminOverviewQuery, viewer: { canReadBilling: boolean; canReadSupport: boolean }, now = new Date()): Promise<AdminOverview> {
    const range = resolveMoneyRange(query, now);
    const previous = previousRange(range);
    const [
      current, before, perDay, accounts, [workspaces], runs, pending, incidents, connections, failedDeliveries, newProblemReports, billing,
    ] = await Promise.all([
      figures(range),
      figures(previous),
      days(range),
      people.summary(now),
      db.select({ count: sql<number>`count(*)::int` }).from(companies),
      readRunGauges(db),
      safety.pendingApprovals(),
      safety.openBudgetIncidents(),
      integrations.connectionCounts(),
      integrations.failedDeliveries7d(now),
      viewer.canReadSupport ? countNewProblemReports(db) : null,
      // Not read at all for a viewer without admin.billing.read.
      viewer.canReadBilling
        ? Promise.all([money.moneyTotals(range), money.moneyTotals(previous), money.flaggedEventCount()])
        : null,
    ]);
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      figures: current,
      previousFigures: before,
      now: {
        users: accounts.totalUsers,
        workspaces: workspaces?.count ?? 0,
        activeUsers1d: accounts.activeUsers1d,
        activeUsers7d: accounts.activeUsers7d,
        activeUsers30d: accounts.activeUsers30d,
        activityTrackedSince: accounts.activityTrackedSince,
        runsRunning: runs.running,
        runsQueued: runs.queued,
      },
      money: billing ? { totals: billing[0], previousTotals: billing[1] } : null,
      attention: {
        pendingApprovals: pending.count,
        openBudgetIncidents: incidents.open,
        connectionsNeedingAttention: connections.needingAttention,
        failedDeliveries7d: failedDeliveries,
        flaggedPaymentEvents: billing ? billing[2] : null,
        newProblemReports,
      },
      days: perDay,
    };
  }

  return { overview };
}
