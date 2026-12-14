import { and, asc, gt, inArray, isNull, lt, sql } from "drizzle-orm";
import type { RequestHandler } from "express";
import { controllerInstances, heartbeatRuns, instanceHealthSamples, type Db } from "@paperclipai/db";
import { INSTANCE_HEALTH_SAMPLE_INTERVAL_MS, INSTANCE_HEALTH_SAMPLE_RETENTION_DAYS } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { currentControllerBootId } from "./controller-process-identity.js";
import { isIdleTaskDrainActive, trackIdleWork } from "./task-admission.js";

/**
 * Health history for the Admin Console (doc/plans/2026-12-13-orqestra-admin-console.md
 * §4.6). Activity-driven, never a timer (rules/sleep-aware-background-work.mdc):
 *
 * - Trigger: a signed-in API request that finishes at least
 *   INSTANCE_HEALTH_SAMPLE_INTERVAL_MS after this process's last sample.
 * - Quiet: with no signed-in requests there is no SQL and no scheduled work, so
 *   an idle instance can sleep. The gap shows as a gap in the history.
 * - Retention: old rows are pruned as part of a sample, at most once a day.
 */

const DAY_MS = 86_400_000;
/** The longest wait between attempts while samples keep failing. */
const MAX_BACKOFF_MS = 60 * 60_000;
const PRUNE_BATCH_SIZE = 5_000;
const PRUNE_MAX_BATCHES = 10;
const MAX_INT4 = 2_147_483_647;

/** Runs running and queued now, the same definition as the Admin Console's run summary. */
export async function readRunGauges(db: Db): Promise<{ running: number; queued: number; oldestQueuedAt: Date | null }> {
  const [row] = await db.select({
    running: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'running')::int`,
    queued: sql<number>`count(*) filter (where ${heartbeatRuns.status} = 'queued')::int`,
    oldestQueuedAt: sql<string | null>`min(${heartbeatRuns.createdAt}) filter (where ${heartbeatRuns.status} = 'queued')::text`,
  }).from(heartbeatRuns).where(inArray(heartbeatRuns.status, ["queued", "running"]));
  return {
    running: row?.running ?? 0,
    queued: row?.queued ?? 0,
    oldestQueuedAt: row?.oldestQueuedAt ? new Date(row.oldestQueuedAt) : null,
  };
}

/** Server processes with work in progress; an idle one holds no lease (controller-instance-lease.ts). Live: not expired on the database clock, not stopped and not fenced. */
export async function countLiveServers(db: Db): Promise<number> {
  const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(controllerInstances)
    .where(and(
      gt(controllerInstances.leaseExpiresAt, sql`now()`),
      isNull(controllerInstances.stoppedAt),
      isNull(controllerInstances.fencedAt),
    ));
  return row?.count ?? 0;
}

/** One database round trip, in milliseconds. */
export async function measureDatabaseLatencyMs(db: Db): Promise<number> {
  const start = performance.now();
  await db.execute(sql`select 1`);
  return performance.now() - start;
}

/** Delete samples older than the retention window, in bounded batches. */
export async function pruneInstanceHealthSamples(db: Db, now: Date, batchSize = PRUNE_BATCH_SIZE): Promise<number> {
  const cutoff = new Date(now.getTime() - INSTANCE_HEALTH_SAMPLE_RETENTION_DAYS * DAY_MS);
  let total = 0;
  for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch++) {
    const ids = db.select({ id: instanceHealthSamples.id }).from(instanceHealthSamples)
      .where(lt(instanceHealthSamples.sampledAt, cutoff))
      .orderBy(asc(instanceHealthSamples.sampledAt))
      .limit(batchSize);
    const deleted = await db.delete(instanceHealthSamples)
      .where(inArray(instanceHealthSamples.id, ids))
      .returning({ id: instanceHealthSamples.id });
    total += deleted.length;
    if (deleted.length < batchSize) break;
  }
  return total;
}

/**
 * Counts this process's signed-in API requests in memory and stores a sample
 * when one is due. The first sample is due one interval after the process
 * started, so every stored window is a real one.
 */
export function createInstanceHealthSampler(db: Db, opts: { now?: () => number; processId?: string } = {}) {
  const now = opts.now ?? Date.now;
  const processId = opts.processId ?? currentControllerBootId();
  let windowStartedAt = now();
  let nextAttemptAt = windowStartedAt + INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
  let requests = 0;
  let serverErrors = 0;
  let failures = 0;
  let lastPruneAt: number | null = null;
  let sampling = false;

  async function store(sampledAt: number): Promise<void> {
    const counted = { requests, serverErrors };
    const dbLatencyMs = await measureDatabaseLatencyMs(db);
    const runs = await readRunGauges(db);
    const serversLive = await countLiveServers(db);
    await db.insert(instanceHealthSamples).values({
      processId,
      sampledAt: new Date(sampledAt),
      windowMs: Math.min(MAX_INT4, Math.max(0, Math.round(sampledAt - windowStartedAt))),
      dbLatencyMs,
      runsRunning: runs.running,
      runsQueued: runs.queued,
      serversLive,
      ...counted,
    });
    // Requests that finished while the sample ran stay for the next window.
    requests -= counted.requests;
    serverErrors -= counted.serverErrors;
    windowStartedAt = sampledAt;
  }

  async function prune(at: number): Promise<void> {
    if (lastPruneAt !== null && at - lastPruneAt < DAY_MS) return;
    lastPruneAt = at;
    try {
      await pruneInstanceHealthSamples(db, new Date(at));
    } catch (err) {
      logger.warn({ err }, "Failed to prune instance health samples");
    }
  }

  async function sample(at: number): Promise<void> {
    try {
      await store(at);
      failures = 0;
      nextAttemptAt = at + INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
    } catch (err) {
      // The counters and the window stay, so the next sample covers both.
      failures += 1;
      nextAttemptAt = at + Math.min(MAX_BACKOFF_MS, INSTANCE_HEALTH_SAMPLE_INTERVAL_MS * 2 ** Math.min(failures, 10));
      logger.warn({ err, failures }, "Failed to store an instance health sample");
      return;
    }
    await prune(at);
  }

  /**
   * Count one finished signed-in request, and start a sample when one is due.
   * Returns the sample's promise for tests; callers do not await it. It never
   * rejects.
   */
  function record(statusCode: number): Promise<void> | null {
    requests += 1;
    if (statusCode >= 500) serverErrors += 1;
    const at = now();
    // A process told to prepare for sleep starts no new database work.
    if (sampling || at < nextAttemptAt || isIdleTaskDrainActive()) return null;
    sampling = true;
    return trackIdleWork(sample(at)).finally(() => { sampling = false; });
  }

  return { record };
}

export type InstanceHealthSampler = ReturnType<typeof createInstanceHealthSampler>;

/** Probes and the sleep controller's own polling say nothing about use, whoever sends them. */
const UNCOUNTED_PATHS = /^\/(health|liveness|ready|instance\/task-drain)(\/|$)/;

/**
 * Mount on `/api` after the actor middleware. Counts a request when its
 * response finishes, so it never delays one; signed-out requests are ignored.
 */
export function instanceHealthSamplerMiddleware(sampler: Pick<InstanceHealthSampler, "record">): RequestHandler {
  return (req, res, next) => {
    if (!UNCOUNTED_PATHS.test(req.path)) {
      res.once("finish", () => {
        // Read at the end: a later middleware may have replaced the actor.
        const actor = req.actor;
        if (!actor || actor.type === "none" || actor.source === "cloud_control") return;
        void sampler.record(res.statusCode);
      });
    }
    next();
  };
}
