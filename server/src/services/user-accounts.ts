import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { authUsers, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { recordInstanceAuditEvent } from "./instance-audit.js";

/**
 * Account state the Admin Console owns (doc/plans/2026-12-13-orqestra-admin-console.md
 * §4.2 suspension and §4.3 activity signals): the suspension check used by the
 * Better Auth session hook and the auth middleware, the throttled
 * `user.last_active_at` write, and the sign-up / sign-in audit events.
 */

export const ACCOUNT_SUSPENDED_CODE = "account_suspended";
export const ACCOUNT_SUSPENDED_MESSAGE = "This account is suspended. Contact support.";

const HOUR_MS = 3_600_000;
/** Bound the in-memory throttle; when full it starts over (the SQL guard still holds). */
const LAST_ACTIVE_TRACKER_MAX_ENTRIES = 50_000;

export class AccountSuspendedError extends Error {
  readonly code = ACCOUNT_SUSPENDED_CODE;
  constructor() {
    super(ACCOUNT_SUSPENDED_MESSAGE);
  }
}

export async function isUserSuspended(db: Db, userId: string): Promise<boolean> {
  const [row] = await db.select({ suspendedAt: authUsers.suspendedAt }).from(authUsers).where(eq(authUsers.id, userId));
  return Boolean(row?.suspendedAt);
}

/** Throws AccountSuspendedError when the user may not start a new session. */
export async function assertUserMayStartSession(db: Db, userId: string): Promise<void> {
  if (await isUserSuspended(db, userId)) throw new AccountSuspendedError();
}

/**
 * Writes `user.last_active_at` at most once per hour per user. Two guards: an
 * in-memory per-process throttle so most requests write nothing, and a
 * conditional update so several processes still write at most once an hour.
 * Fire-and-forget: the request never waits and a failure is only logged.
 */
export function createLastActiveTracker(db: Db, opts: { now?: () => number } = {}) {
  const now = opts.now ?? Date.now;
  const lastWriteAt = new Map<string, number>();

  function shouldTouch(userId: string, storedLastActiveAt: Date | null | undefined): boolean {
    const current = now();
    if (storedLastActiveAt && current - storedLastActiveAt.getTime() < HOUR_MS) return false;
    const previous = lastWriteAt.get(userId);
    if (previous !== undefined && current - previous < HOUR_MS) return false;
    return true;
  }

  /** Returns the write's promise for tests; callers do not await it. */
  function touch(userId: string, storedLastActiveAt?: Date | null): Promise<void> | null {
    if (!shouldTouch(userId, storedLastActiveAt)) return null;
    if (lastWriteAt.size >= LAST_ACTIVE_TRACKER_MAX_ENTRIES) lastWriteAt.clear();
    lastWriteAt.set(userId, now());
    const failed = (err: unknown) => {
      lastWriteAt.delete(userId);
      logger.warn({ err, userId }, "Failed to record user last activity");
    };
    try {
      return write(userId).catch(failed);
    } catch (err) {
      failed(err);
      return null;
    }
  }

  function write(userId: string): Promise<void> {
    return db.update(authUsers)
      .set({ lastActiveAt: sql`now()` })
      .where(and(
        eq(authUsers.id, userId),
        or(isNull(authUsers.lastActiveAt), lt(authUsers.lastActiveAt, sql`now() - interval '1 hour'`)),
      ))
      .then(() => undefined);
  }

  return { shouldTouch, touch };
}

export type LastActiveTracker = ReturnType<typeof createLastActiveTracker>;

/** The subset of Better Auth's hook context these helpers read. */
export interface AuthHookContext {
  path?: string;
  params?: Record<string, unknown>;
  headers?: Headers;
  request?: { headers?: Headers };
}

/** How someone authenticated, from the Better Auth endpoint path. Never PII. */
export function authMethodFromHookContext(context: AuthHookContext | null | undefined): string | null {
  const path = typeof context?.path === "string" ? context.path : "";
  if (!path) return null;
  if (/\/(sign-up|sign-in)\/email\b/.test(path)) return "credential";
  const providerId = context?.params?.id ?? context?.params?.providerId;
  if (typeof providerId === "string" && /^[a-z0-9_-]{1,64}$/i.test(providerId)) return providerId;
  const segment = path.replace(/^\/+/, "").split("/")[0] ?? "";
  return /^[a-z0-9_-]{1,64}$/i.test(segment) ? segment : null;
}

function hookHeader(context: AuthHookContext | null | undefined, name: string): string | null {
  return context?.headers?.get(name) ?? context?.request?.headers?.get(name) ?? null;
}

/** `auth.user.signed_up`: the user id and method only; the user agent is stored as a keyed hash. */
export async function recordUserSignedUp(db: Db, user: { id: string }, context: AuthHookContext | null | undefined) {
  try {
    await recordInstanceAuditEvent(db, {
      actorType: "user",
      actorId: user.id,
      action: "auth.user.signed_up",
      targetType: "user",
      targetId: user.id,
      metadata: { method: authMethodFromHookContext(context) },
      userAgent: hookHeader(context, "user-agent"),
    });
  } catch (err) {
    logger.warn({ err, userId: user.id }, "Failed to record sign-up audit event");
  }
}

/** `auth.user.signed_in`: the user id and method only; IP and user agent are stored as keyed hashes. */
export async function recordUserSignedIn(
  db: Db,
  session: { userId: string; ipAddress?: string | null; userAgent?: string | null },
  context: AuthHookContext | null | undefined,
) {
  try {
    await recordInstanceAuditEvent(db, {
      actorType: "user",
      actorId: session.userId,
      action: "auth.user.signed_in",
      targetType: "user",
      targetId: session.userId,
      metadata: { method: authMethodFromHookContext(context) },
      ip: session.ipAddress ?? null,
      userAgent: session.userAgent ?? hookHeader(context, "user-agent"),
    });
  } catch (err) {
    logger.warn({ err, userId: session.userId }, "Failed to record sign-in audit event");
  }
}
