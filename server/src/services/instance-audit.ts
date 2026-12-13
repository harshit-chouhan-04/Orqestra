import { createHash, createHmac } from "node:crypto";
import type { Request } from "express";
import { and, asc, desc, eq, gte, inArray, lt, lte, sql, type SQL } from "drizzle-orm";
import { authUsers, instanceAuditEvents, type Db } from "@paperclipai/db";
import {
  INSTANCE_AUDIT_RETENTION_DAYS_DEFAULT,
  type InstanceAuditActorType,
  type InstanceAuditEvent,
  type InstanceAuditOutcome,
  type InstanceAuditPage,
  type InstanceAuditQuery,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { sanitizeRecord } from "../redaction.js";
import type { createDeliveryWorkCoordinator } from "./delivery-work-coordinator.js";
import { registerDeadlineWork } from "./deadline-work.js";
import { DELIVERY_QUEUES } from "./delivery-work-notifications.js";

/**
 * The instance audit log (doc/plans/2026-12-13-orqestra-admin-console.md §4.1):
 * one row per instance-wide admin action. Company activity keeps its own log.
 * See rules/company-scope-exceptions.mdc for why this table has no company scope.
 */

type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface InstanceAuditInput {
  actorType: InstanceAuditActorType;
  actorId: string;
  action: string;
  targetType: string;
  targetId?: string | null;
  companyId?: string | null;
  outcome?: InstanceAuditOutcome;
  metadata?: Record<string, unknown>;
  requestId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
}

const DAY_MS = 86_400_000;
const DELETE_BATCH_SIZE = 5_000;
const MAX_DELETE_BATCHES = 100;

function auditHashKey(): string | null {
  const secret = process.env.BETTER_AUTH_SECRET?.trim() || process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim();
  return secret ? secret : null;
}

/** A keyed hash so the stored value cannot be reversed by guessing; plain sha256 when no instance secret is set. */
export function hashAuditValue(kind: "ip" | "user_agent", value: string | null | undefined): string | null {
  if (!value) return null;
  const key = auditHashKey();
  const message = `instance-audit:${kind}:${value}`;
  return key
    ? createHmac("sha256", key).update(message).digest("hex")
    : createHash("sha256").update(message).digest("hex");
}

/** Strip secret-looking keys and values with the same redaction activity details use. */
export function redactAuditMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!metadata) return {};
  return sanitizeRecord(metadata);
}

export type InstanceAuditContext = Pick<InstanceAuditInput, "actorType" | "actorId" | "requestId" | "ip" | "userAgent">;

/** Who did it, where from: derived from the request's actor. */
export function auditContextFromRequest(req: Request): InstanceAuditContext {
  const actor = req.actor;
  let actorType: InstanceAuditActorType = "system";
  let actorId = "unknown";
  if (actor.type === "agent") {
    actorType = "agent";
    actorId = actor.agentId ?? "unknown";
  } else if (actor.type === "board") {
    if (actor.source === "cloud_control") {
      actorType = "system";
      actorId = actor.userId ?? "cloud_control";
    } else {
      actorType = "user";
      actorId = actor.userId ?? "board";
    }
  }
  const rawId = (req as unknown as { id?: unknown }).id;
  const requestId = typeof rawId === "string" || typeof rawId === "number" ? String(rawId) : null;
  return {
    actorType,
    actorId,
    requestId,
    ip: req.ip ?? req.socket?.remoteAddress ?? null,
    userAgent: req.header("user-agent") ?? null,
  };
}

export async function recordInstanceAuditEvent(database: DbOrTx, event: InstanceAuditInput) {
  const [row] = await database.insert(instanceAuditEvents).values({
    actorType: event.actorType,
    actorId: event.actorId,
    action: event.action,
    targetType: event.targetType,
    targetId: event.targetId ?? null,
    companyId: event.companyId ?? null,
    outcome: event.outcome ?? "succeeded",
    metadata: redactAuditMetadata(event.metadata),
    requestId: event.requestId ?? null,
    ipHash: hashAuditValue("ip", event.ip),
    userAgentHash: hashAuditValue("user_agent", event.userAgent),
  }).returning({ id: instanceAuditEvents.id });
  return row!;
}

/** Record an event for a request's actor. */
export function recordInstanceAuditForRequest(
  database: DbOrTx,
  req: Request,
  event: Omit<InstanceAuditInput, "actorType" | "actorId" | "requestId" | "ip" | "userAgent">,
) {
  return recordInstanceAuditEvent(database, { ...auditContextFromRequest(req), ...event });
}

function encodeCursor(createdAt: string, id: string) {
  return Buffer.from(JSON.stringify([createdAt, id]), "utf8").toString("base64url");
}

export function decodeInstanceAuditCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [createdAt, id] = parsed;
    if (typeof createdAt !== "string" || typeof id !== "string") return null;
    if (Number.isNaN(Date.parse(createdAt))) return null;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

export class InvalidInstanceAuditCursorError extends Error {}

export function instanceAuditService(db: Db) {
  async function list(query: InstanceAuditQuery): Promise<InstanceAuditPage> {
    const conditions: SQL[] = [];
    if (query.actorId) conditions.push(eq(instanceAuditEvents.actorId, query.actorId));
    if (query.action) conditions.push(eq(instanceAuditEvents.action, query.action));
    if (query.targetType) conditions.push(eq(instanceAuditEvents.targetType, query.targetType));
    if (query.targetId) conditions.push(eq(instanceAuditEvents.targetId, query.targetId));
    if (query.outcome) conditions.push(eq(instanceAuditEvents.outcome, query.outcome));
    if (query.from) conditions.push(gte(instanceAuditEvents.createdAt, new Date(query.from)));
    if (query.to) conditions.push(lte(instanceAuditEvents.createdAt, new Date(query.to)));
    if (query.cursor) {
      const cursor = decodeInstanceAuditCursor(query.cursor);
      if (!cursor) throw new InvalidInstanceAuditCursorError("Invalid cursor");
      // Keyset on the exact stored microsecond timestamp, newest first.
      conditions.push(sql`(${instanceAuditEvents.createdAt}, ${instanceAuditEvents.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`);
    }
    const limit = query.limit ?? 50;
    const rows = await db.select({
      id: instanceAuditEvents.id,
      actorType: instanceAuditEvents.actorType,
      actorId: instanceAuditEvents.actorId,
      actorName: authUsers.name,
      action: instanceAuditEvents.action,
      targetType: instanceAuditEvents.targetType,
      targetId: instanceAuditEvents.targetId,
      companyId: instanceAuditEvents.companyId,
      outcome: instanceAuditEvents.outcome,
      metadata: instanceAuditEvents.metadata,
      requestId: instanceAuditEvents.requestId,
      createdAt: instanceAuditEvents.createdAt,
      cursorAt: sql<string>`${instanceAuditEvents.createdAt}::text`,
    }).from(instanceAuditEvents)
      .leftJoin(authUsers, and(eq(instanceAuditEvents.actorType, "user"), eq(authUsers.id, instanceAuditEvents.actorId)))
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(instanceAuditEvents.createdAt), desc(instanceAuditEvents.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const items: InstanceAuditEvent[] = page.map((row) => ({
      id: row.id,
      actorType: row.actorType as InstanceAuditActorType,
      actorId: row.actorId,
      actorName: row.actorName ?? null,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      companyId: row.companyId,
      outcome: row.outcome as InstanceAuditOutcome,
      metadata: row.metadata ?? {},
      requestId: row.requestId,
      createdAt: row.createdAt.toISOString(),
    }));
    return { items, nextCursor: rows.length > limit && last ? encodeCursor(last.cursorAt, last.id) : null };
  }

  /** Delete events older than the retention window, in bounded batches. */
  async function prune(now: Date = new Date(), retentionDays = INSTANCE_AUDIT_RETENTION_DAYS_DEFAULT, signal?: AbortSignal) {
    const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);
    let total = 0;
    for (let batch = 0; batch < MAX_DELETE_BATCHES; batch++) {
      if (signal?.aborted) break;
      const ids = db.select({ id: instanceAuditEvents.id }).from(instanceAuditEvents)
        .where(lt(instanceAuditEvents.createdAt, cutoff))
        .orderBy(asc(instanceAuditEvents.createdAt))
        .limit(DELETE_BATCH_SIZE);
      const deleted = await db.delete(instanceAuditEvents)
        .where(inArray(instanceAuditEvents.id, ids))
        .returning({ id: instanceAuditEvents.id });
      total += deleted.length;
      if (deleted.length < DELETE_BATCH_SIZE) break;
    }
    if (total > 0) logger.info({ total, retentionDays }, "Pruned expired instance audit events");
    return total;
  }

  /** The next real deadline: when the oldest kept event expires. Null when the log is empty. */
  async function nextPruneAt(retentionDays = INSTANCE_AUDIT_RETENTION_DAYS_DEFAULT): Promise<number | null> {
    const [row] = await db.select({ createdAt: instanceAuditEvents.createdAt }).from(instanceAuditEvents)
      .orderBy(asc(instanceAuditEvents.createdAt)).limit(1);
    return row ? row.createdAt.getTime() + retentionDays * DAY_MS : null;
  }

  return { list, prune, nextPruneAt };
}

/**
 * Retention on the shared deadline scheduler: it sleeps until the oldest event
 * expires and has no deadline while the log is empty. A new event never moves
 * the deadline earlier, so writers need not signal it.
 */
export function registerInstanceAuditRetentionWork(
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  service: ReturnType<typeof instanceAuditService>,
  canRun: () => boolean,
) {
  return registerDeadlineWork(coordinator, DELIVERY_QUEUES.instanceAuditRetention, {
    run: (signal) => service.prune(new Date(), INSTANCE_AUDIT_RETENTION_DAYS_DEFAULT, signal),
    next: () => service.nextPruneAt(),
    canRun,
    retryMs: 60_000,
  });
}
