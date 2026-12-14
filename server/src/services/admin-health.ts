import { and, gte, lte, sql } from "drizzle-orm";
import { heartbeatRuns, instanceHealthSamples, pluginJobRuns, type Db } from "@paperclipai/db";
import type {
  AdminHealthHistory,
  AdminHealthNow,
  AdminHealthPoint,
  AdminHealthState,
  AdminHealthWindow,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { getServerProcessStartedAt } from "../server-info.js";
import { serverVersion } from "../version.js";
import { controllerInstanceLeaseEnabled } from "./controller-instance-lease.js";
import { inspectDatabaseBackupHealth, type InspectDatabaseBackupHealthOptions } from "./database-backup-health.js";
import { countLiveServers, measureDatabaseLatencyMs, readRunGauges } from "./instance-health-samples.js";

/**
 * Live health and its history for the Admin Console
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5 phase 5, §4.6). Current
 * state is read live; the history reads stored samples. A value that could not
 * be read is null, never zero. Instance-wide by nature; see
 * rules/company-scope-exceptions.mdc.
 */

const DAY_MS = 86_400_000;

/** Page loads run several queries in a row, so a quarter second per round trip is felt and a full second is not usable. */
export const DATABASE_LATENCY_WARNING_MS = 250;
export const DATABASE_LATENCY_PROBLEM_MS = 1_000;
/** A database that has not answered by now counts as failed, so the page still loads. */
const DATABASE_CHECK_TIMEOUT_MS = 5_000;
/** Any failed plugin job deserves a look; when half of them fail, plugins are not working. */
export const PLUGIN_JOB_PROBLEM_FAILURE_RATE = 0.5;

const HISTORY_WINDOWS: Record<AdminHealthWindow, { days: number; bucketMinutes: number }> = {
  // Three sample intervals wide: samples are at least five minutes apart, so a
  // five-minute bucket would show gaps on a busy instance.
  "24h": { days: 1, bucketMinutes: 15 },
  "7d": { days: 7, bucketMinutes: 60 },
  "30d": { days: 30, bucketMinutes: 360 },
};

export interface AdminHealthOptions {
  /** The same options app.ts gives healthRoutes; undefined when backups are off. */
  databaseBackupHealth?: InspectDatabaseBackupHealthOptions;
}

export function databaseState(latencyMs: number | null): AdminHealthState {
  if (latencyMs === null || latencyMs >= DATABASE_LATENCY_PROBLEM_MS) return "problem";
  return latencyMs >= DATABASE_LATENCY_WARNING_MS ? "warning" : "ok";
}

export function pluginJobState(jobs: { failed: number; finished: number } | null): AdminHealthState {
  // Nothing finished means nothing to judge.
  if (!jobs || jobs.finished === 0) return "unknown";
  if (jobs.failed === 0) return "ok";
  return jobs.failed / jobs.finished >= PLUGIN_JOB_PROBLEM_FAILURE_RATE ? "problem" : "warning";
}

function serversState(live: number | null): AdminHealthState {
  // Without leases (PAPERCLIP_CONTROLLER_INSTANCE_LEASE=off) the count says nothing.
  if (live === null || (live === 0 && !controllerInstanceLeaseEnabled())) return "unknown";
  // A server holds a lease only while it has work in progress, so none is normal when idle.
  return "ok";
}

/** Runs that finished at or after `since`; failed includes timed out, never cancelled. */
export async function runOutcomesSince(db: Db, since: Date): Promise<{ failed: number; finished: number }> {
  const [row] = await db.select({
    failed: sql<number>`count(*) filter (where ${heartbeatRuns.status} in ('failed', 'timed_out'))::int`,
    finished: sql<number>`count(*)::int`,
  }).from(heartbeatRuns).where(gte(heartbeatRuns.finishedAt, since));
  return { failed: row?.failed ?? 0, finished: row?.finished ?? 0 };
}

export function adminHealthService(db: Db, opts: AdminHealthOptions = {}) {
  /** Null on an error: one failed read must not hide the rest of the page. */
  async function readOrNull<T>(what: string, read: () => Promise<T>): Promise<T | null> {
    try {
      return await read();
    } catch (err) {
      logger.warn({ err, what }, "Admin health check failed");
      return null;
    }
  }

  async function databaseLatency(): Promise<number> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("The database did not answer in time")), DATABASE_CHECK_TIMEOUT_MS);
    });
    try {
      return await Promise.race([measureDatabaseLatencyMs(db), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function backups(): Promise<AdminHealthNow["backups"]> {
    if (!opts.databaseBackupHealth?.enabled) return { state: "unknown", enabled: false, warningCodes: [] };
    const health = await inspectDatabaseBackupHealth(opts.databaseBackupHealth);
    // Codes only: the messages name directories and files. The backup service
    // decides what is wrong (missing, older than the configured age, a failure
    // marker); a late backup harms nobody yet, so it is a warning, not a problem.
    return { state: health.warnings.length > 0 ? "warning" : "ok", enabled: true, warningCodes: health.warnings.map((warning) => warning.code) };
  }

  async function now(at = new Date()): Promise<AdminHealthNow> {
    const since = new Date(at.getTime() - DAY_MS);
    const [latencyMs, backupHealth] = await Promise.all([readOrNull("database", databaseLatency), backups()]);
    const live = latencyMs === null
      ? { servers: null, runs: null, jobs: null }
      : await (async () => {
        const [servers, runs, jobs] = await Promise.all([
          readOrNull("servers", () => countLiveServers(db)),
          readOrNull("runs", async () => {
            const [gauges, outcomes] = await Promise.all([readRunGauges(db), runOutcomesSince(db, since)]);
            return {
              running: gauges.running,
              queued: gauges.queued,
              oldestQueuedAt: gauges.oldestQueuedAt?.toISOString() ?? null,
              failed24h: outcomes.failed,
              finished24h: outcomes.finished,
            };
          }),
          readOrNull("plugin jobs", async () => {
            const [row] = await db.select({
              failed: sql<number>`count(*) filter (where ${pluginJobRuns.status} = 'failed')::int`,
              finished: sql<number>`count(*)::int`,
            }).from(pluginJobRuns).where(gte(pluginJobRuns.finishedAt, since));
            return { failed: row?.failed ?? 0, finished: row?.finished ?? 0 };
          }),
        ]);
        return { servers, runs, jobs };
      })();
    return {
      checkedAt: at.toISOString(),
      version: serverVersion,
      startedAt: getServerProcessStartedAt(),
      database: { state: databaseState(latencyMs), latencyMs: latencyMs === null ? null : roundMs(latencyMs) },
      servers: { state: serversState(live.servers), live: live.servers },
      backups: backupHealth,
      runs: live.runs,
      pluginJobs: { state: pluginJobState(live.jobs), failed24h: live.jobs?.failed ?? null, finished24h: live.jobs?.finished ?? null },
    };
  }

  /**
   * Stored samples in equal buckets aligned to UTC, across every server
   * process. Latency is averaged. Runs and servers are instance-wide readings,
   * so the highest in the bucket is kept; requests are counted per process, so
   * they are added up. A bucket with no sample stays null.
   */
  async function history(window: AdminHealthWindow, at = new Date()): Promise<AdminHealthHistory> {
    const { days, bucketMinutes } = HISTORY_WINDOWS[window];
    const bucketMs = bucketMinutes * 60_000;
    const count = (days * DAY_MS) / bucketMs;
    const lastBucket = Math.floor(at.getTime() / bucketMs);
    const firstBucket = lastBucket - count + 1;
    const from = new Date(firstBucket * bucketMs);
    // A literal, not a parameter: the same expression is selected and grouped by.
    const bucket = sql<number>`floor(extract(epoch from ${instanceHealthSamples.sampledAt}) / ${sql.raw(String(bucketMinutes * 60))})::int`;
    const [rows, [first]] = await Promise.all([
      db.select({
        bucket,
        databaseLatencyMs: sql<number>`avg(${instanceHealthSamples.dbLatencyMs})::float8`,
        runsRunning: sql<number>`max(${instanceHealthSamples.runsRunning})`,
        runsQueued: sql<number>`max(${instanceHealthSamples.runsQueued})`,
        serversLive: sql<number>`max(${instanceHealthSamples.serversLive})`,
        requests: sql<number>`sum(${instanceHealthSamples.requests})::float8`,
        serverErrors: sql<number>`sum(${instanceHealthSamples.serverErrors})::float8`,
      }).from(instanceHealthSamples)
        .where(and(gte(instanceHealthSamples.sampledAt, from), lte(instanceHealthSamples.sampledAt, at)))
        .groupBy(bucket),
      db.select({ at: sql<string | null>`min(${instanceHealthSamples.sampledAt})::text` }).from(instanceHealthSamples),
    ]);
    const byBucket = new Map(rows.map((row) => [row.bucket, row]));
    return {
      window,
      from: from.toISOString(),
      to: at.toISOString(),
      bucketMinutes,
      firstSampleAt: first?.at ? new Date(first.at).toISOString() : null,
      points: Array.from({ length: count }, (_, index): AdminHealthPoint => {
        const row = byBucket.get(firstBucket + index);
        return {
          at: new Date((firstBucket + index) * bucketMs).toISOString(),
          databaseLatencyMs: row ? roundMs(row.databaseLatencyMs) : null,
          runsRunning: row?.runsRunning ?? null,
          runsQueued: row?.runsQueued ?? null,
          serversLive: row?.serversLive ?? null,
          requests: row?.requests ?? null,
          serverErrors: row?.serverErrors ?? null,
        };
      }),
    };
  }

  return { now, history };
}

const roundMs = (value: number) => Math.round(value * 10) / 10;
