import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, ne, or, sql, type SQL } from "drizzle-orm";
import {
  agents,
  authAccounts,
  authSessions,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  costEvents,
  creditLedgerEntries,
  heartbeatRuns,
  instanceUserRoles,
  missions,
  paymentOrders,
  type Db,
} from "@paperclipai/db";
import {
  INSTANCE_ADMIN_ROLES,
  isInstanceAdminRole,
  type AdminPeopleSummary,
  type AdminUserDetail,
  type AdminUserListQuery,
  type AdminUserPage,
  type AdminUserRow,
  type AdminUserSession,
  type AdminUserWorkspace,
  type AdminWorkspaceDetail,
  type AdminWorkspaceKind,
  type AdminWorkspaceMember,
  type InstanceAdminRole,
} from "@paperclipai/shared";

/**
 * Read models and account suspension for the Admin Console's people and
 * workspace pages (doc/plans/2026-12-13-orqestra-admin-console.md §4.2, §4.5,
 * §6). Every shape here is metadata: no message bodies, documents, prompts,
 * model output, tokens or IP addresses. Instance-wide by nature; see
 * rules/company-scope-exceptions.mdc.
 */

type DbOrTx = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

const DAY_MS = 86_400_000;
const SESSION_LIMIT = 20;
const LEDGER_LIMIT = 20;
const ORDER_LIMIT = 20;
const ROLE_ORDER = new Map(INSTANCE_ADMIN_ROLES.map((role, index) => [role, index]));
/** Orders that took money. A refund keeps the order counted; refundedMinor is netted out below. */
const PAID_ORDER_STATUSES = ["paid", "refund_pending", "partly_refunded", "refunded"];

function sortRoles(roles: Iterable<string | null>): InstanceAdminRole[] {
  return [...new Set([...roles].filter((role): role is InstanceAdminRole => typeof role === "string" && isInstanceAdminRole(role)))]
    .sort((a, b) => (ROLE_ORDER.get(a) ?? 0) - (ROLE_ORDER.get(b) ?? 0));
}

export function workspaceKind(row: { personalOwnerUserId: string | null; teamCreatorUserId: string | null }): AdminWorkspaceKind {
  return row.personalOwnerUserId ? "personal" : row.teamCreatorUserId ? "team" : "company";
}

/** `%`, `_` and `\` match themselves in an ILIKE pattern built from user input. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * A short device summary from a user agent, e.g. "Chrome on macOS". Only the
 * browser family and operating system; never versions or the raw string.
 */
export function summarizeUserAgent(userAgent: string | null | undefined): string | null {
  if (!userAgent) return null;
  const ua = userAgent;
  const browser =
    /\bEdg(e|A|iOS)?\//.test(ua) ? "Edge"
    : /\bOPR\/|\bOpera\b/.test(ua) ? "Opera"
    : /\bSamsungBrowser\//.test(ua) ? "Samsung Internet"
    : /\bFirefox\/|\bFxiOS\//.test(ua) ? "Firefox"
    : /\bChrome\/|\bCriOS\/|\bChromium\//.test(ua) ? "Chrome"
    : /\bSafari\//.test(ua) && /\bVersion\//.test(ua) ? "Safari"
    : /^curl\//i.test(ua) ? "curl"
    : /\bnode(-fetch)?\b|\bundici\b/i.test(ua) ? "Node.js"
    : /\bpaperclip/i.test(ua) ? "Paperclip CLI"
    : null;
  const os =
    /\b(iPhone|iPad|iPod)\b/.test(ua) ? "iOS"
    : /\bAndroid\b/.test(ua) ? "Android"
    : /\bCrOS\b/.test(ua) ? "ChromeOS"
    : /\bMac OS X\b|\bMacintosh\b/.test(ua) ? "macOS"
    : /\bWindows\b/.test(ua) ? "Windows"
    : /\bLinux\b/.test(ua) ? "Linux"
    : null;
  if (browser && os) return `${browser} on ${os}`;
  return browser ?? os ?? "Unknown device";
}

function encodeUserCursor(createdAt: string, id: string) {
  return Buffer.from(JSON.stringify([createdAt, id]), "utf8").toString("base64url");
}

export function decodeUserCursor(cursor: string): { createdAt: string; id: string } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [createdAt, id] = parsed;
    if (typeof createdAt !== "string" || typeof id !== "string" || id.length === 0 || id.length > 200) return null;
    if (Number.isNaN(Date.parse(createdAt))) return null;
    return { createdAt, id };
  } catch {
    return null;
  }
}

export class InvalidUserCursorError extends Error {}

/** A refused admin action: 409 with a stable code, and an audit row with outcome `refused`. */
export class AdminActionRefused extends Error {
  constructor(message: string, readonly code: string, readonly details: Record<string, unknown> = {}) {
    super(message);
  }
}

export function adminPeopleService(db: Db) {
  async function summary(now = new Date()): Promise<AdminPeopleSummary> {
    const ago = (days: number) => sql`${new Date(now.getTime() - days * DAY_MS).toISOString()}::timestamptz`;
    const [row] = await db.select({
      totalUsers: sql<number>`count(*)::int`,
      newUsers7d: sql<number>`count(*) filter (where ${authUsers.createdAt} >= ${ago(7)})::int`,
      newUsers30d: sql<number>`count(*) filter (where ${authUsers.createdAt} >= ${ago(30)})::int`,
      activeUsers1d: sql<number>`count(*) filter (where ${authUsers.lastActiveAt} >= ${ago(1)})::int`,
      activeUsers7d: sql<number>`count(*) filter (where ${authUsers.lastActiveAt} >= ${ago(7)})::int`,
      activeUsers30d: sql<number>`count(*) filter (where ${authUsers.lastActiveAt} >= ${ago(30)})::int`,
      suspendedUsers: sql<number>`count(*) filter (where ${authUsers.suspendedAt} is not null)::int`,
      activityTrackedSince: sql<Date | string | null>`min(${authUsers.lastActiveAt})`,
    }).from(authUsers);
    const since = row?.activityTrackedSince ? new Date(row.activityTrackedSince) : null;
    return {
      totalUsers: row?.totalUsers ?? 0,
      newUsers7d: row?.newUsers7d ?? 0,
      newUsers30d: row?.newUsers30d ?? 0,
      activeUsers1d: row?.activeUsers1d ?? 0,
      activeUsers7d: row?.activeUsers7d ?? 0,
      activeUsers30d: row?.activeUsers30d ?? 0,
      suspendedUsers: row?.suspendedUsers ?? 0,
      activityTrackedSince: since ? since.toISOString() : null,
    };
  }

  /** Workspace counts, sign-in methods and roles for a page of users. */
  async function decorateRows(users: Array<typeof authUsers.$inferSelect>): Promise<AdminUserRow[]> {
    const ids = users.map((user) => user.id);
    if (ids.length === 0) return [];
    const [workspaceCounts, methods, roles] = await Promise.all([
      db.select({ userId: companyMemberships.principalId, count: sql<number>`count(*)::int` })
        .from(companyMemberships)
        .where(and(eq(companyMemberships.principalType, "user"), inArray(companyMemberships.principalId, ids), eq(companyMemberships.status, "active")))
        .groupBy(companyMemberships.principalId),
      db.selectDistinct({ userId: authAccounts.userId, providerId: authAccounts.providerId })
        .from(authAccounts).where(inArray(authAccounts.userId, ids)),
      db.select({ userId: instanceUserRoles.userId, role: instanceUserRoles.role })
        .from(instanceUserRoles).where(inArray(instanceUserRoles.userId, ids)),
    ]);
    const countByUser = new Map(workspaceCounts.map((row) => [row.userId, row.count]));
    const methodsByUser = new Map<string, string[]>();
    for (const row of methods) methodsByUser.set(row.userId, [...(methodsByUser.get(row.userId) ?? []), row.providerId]);
    const rolesByUser = new Map<string, string[]>();
    for (const row of roles) rolesByUser.set(row.userId, [...(rolesByUser.get(row.userId) ?? []), row.role]);
    return users.map((user) => ({
      id: user.id,
      name: user.name,
      email: user.email,
      emailVerified: user.emailVerified,
      status: user.suspendedAt ? "suspended" : "active",
      createdAt: user.createdAt.toISOString(),
      lastActiveAt: user.lastActiveAt ? user.lastActiveAt.toISOString() : null,
      workspaceCount: countByUser.get(user.id) ?? 0,
      instanceRoles: sortRoles(rolesByUser.get(user.id) ?? []),
      signInMethods: [...new Set(methodsByUser.get(user.id) ?? [])].sort(),
    }));
  }

  async function listUsers(query: AdminUserListQuery): Promise<AdminUserPage> {
    const conditions: SQL[] = [];
    const search = query.query?.trim();
    if (search) {
      const pattern = `%${escapeLikePattern(search)}%`;
      conditions.push(or(
        sql`${authUsers.name} ilike ${pattern} escape '\\'`,
        sql`${authUsers.email} ilike ${pattern} escape '\\'`,
      )!);
    }
    if (query.status === "suspended") conditions.push(isNotNull(authUsers.suspendedAt));
    if (query.status === "active") conditions.push(isNull(authUsers.suspendedAt));
    if (query.cursor) {
      const cursor = decodeUserCursor(query.cursor);
      if (!cursor) throw new InvalidUserCursorError("Invalid cursor");
      // Keyset on the exact stored microsecond timestamp, newest first.
      conditions.push(sql`(${authUsers.createdAt}, ${authUsers.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id})`);
    }
    const limit = query.limit ?? 50;
    const rows = await db.select({ user: authUsers, cursorAt: sql<string>`${authUsers.createdAt}::text` })
      .from(authUsers)
      .where(conditions.length ? and(...conditions) : undefined)
      .orderBy(desc(authUsers.createdAt), desc(authUsers.id))
      .limit(limit + 1);
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: await decorateRows(page.map((row) => row.user)),
      nextCursor: rows.length > limit && last ? encodeUserCursor(last.cursorAt, last.user.id) : null,
    };
  }

  async function getUserDetail(userId: string, opts: { currentSessionId?: string | null; now?: Date } = {}): Promise<AdminUserDetail | null> {
    const [user] = await db.select().from(authUsers).where(eq(authUsers.id, userId));
    if (!user) return null;
    const now = opts.now ?? new Date();
    const since30d = new Date(now.getTime() - 30 * DAY_MS);
    const [[row], memberships, personal, sessions, [requests], [cost], suspendedBy] = await Promise.all([
      decorateRows([user]),
      db.select({
        companyId: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, status: companies.status,
        personalOwnerUserId: companies.personalOwnerUserId, teamCreatorUserId: companies.teamCreatorUserId,
        membershipRole: companyMemberships.membershipRole, membershipStatus: companyMemberships.status, joinedAt: companyMemberships.createdAt,
      }).from(companyMemberships)
        .innerJoin(companies, eq(companies.id, companyMemberships.companyId))
        .where(and(eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId)))
        .orderBy(asc(companyMemberships.createdAt)),
      db.select({
        companyId: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, status: companies.status,
        personalOwnerUserId: companies.personalOwnerUserId, teamCreatorUserId: companies.teamCreatorUserId, createdAt: companies.createdAt,
      }).from(companies).where(eq(companies.personalOwnerUserId, userId)),
      db.select({
        id: authSessions.id, createdAt: authSessions.createdAt, updatedAt: authSessions.updatedAt,
        expiresAt: authSessions.expiresAt, userAgent: authSessions.userAgent,
      }).from(authSessions)
        .where(and(eq(authSessions.userId, userId), gte(authSessions.expiresAt, now)))
        .orderBy(desc(authSessions.createdAt))
        .limit(SESSION_LIMIT),
      db.select({ count: sql<number>`count(*)::int` }).from(missions)
        .where(and(eq(missions.createdByUserId, userId), gte(missions.createdAt, since30d))),
      db.select({ total: sql<string | null>`sum(${costEvents.costCents})` }).from(costEvents)
        .where(and(eq(costEvents.responsibleUserId, userId), gte(costEvents.occurredAt, since30d))),
      user.suspendedByUserId
        ? db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(eq(authUsers.id, user.suspendedByUserId))
        : Promise.resolve([]),
    ]);

    const workspaces: AdminUserWorkspace[] = memberships.map((membership) => ({
      companyId: membership.companyId,
      name: membership.name,
      issuePrefix: membership.issuePrefix,
      kind: workspaceKind(membership),
      status: membership.status,
      membershipRole: membership.membershipRole,
      membershipStatus: membership.membershipStatus,
      joinedAt: membership.joinedAt.toISOString(),
    }));
    // A personal workspace is listed even when its owner membership row is missing.
    for (const company of personal) {
      if (workspaces.some((workspace) => workspace.companyId === company.companyId)) continue;
      workspaces.push({
        companyId: company.companyId, name: company.name, issuePrefix: company.issuePrefix, kind: workspaceKind(company),
        status: company.status, membershipRole: "owner", membershipStatus: "active", joinedAt: company.createdAt.toISOString(),
      });
    }

    // Credit purchases count the paid orders of the workspaces this person owns:
    // their personal workspace, and any workspace where they hold an active
    // `owner` membership. Orders in workspaces they only belong to are the
    // owner's purchases, not theirs. Refunds are netted out of the amount.
    const ownedCompanyIds = [...new Set([
      ...personal.map((company) => company.companyId),
      ...memberships.filter((m) => m.membershipRole === "owner" && m.membershipStatus === "active").map((m) => m.companyId),
    ])];
    const purchaseRows = ownedCompanyIds.length
      ? await db.select({
          currency: paymentOrders.currency,
          count: sql<number>`count(*)::int`,
          amountMinor: sql<string>`coalesce(sum(${paymentOrders.amountMinor} - ${paymentOrders.refundedMinor}), 0)`,
        }).from(paymentOrders)
          .where(and(inArray(paymentOrders.companyId, ownedCompanyIds), inArray(paymentOrders.status, PAID_ORDER_STATUSES)))
          .groupBy(paymentOrders.currency)
      : [];
    const purchaseCount = purchaseRows.reduce((sum, r) => sum + r.count, 0);
    // One currency in practice; with several, the amount cannot be summed, so it is the largest currency's.
    const topCurrency = [...purchaseRows].sort((a, b) => Number(b.amountMinor) - Number(a.amountMinor))[0];

    const sessionRows: AdminUserSession[] = sessions.map((session) => ({
      id: session.id,
      createdAt: session.createdAt.toISOString(),
      updatedAt: session.updatedAt.toISOString(),
      expiresAt: session.expiresAt.toISOString(),
      device: summarizeUserAgent(session.userAgent),
      current: Boolean(opts.currentSessionId) && session.id === opts.currentSessionId,
    }));

    return {
      ...row!,
      image: user.image ?? null,
      suspension: user.suspendedAt
        ? {
            suspendedAt: user.suspendedAt.toISOString(),
            suspendedBy: user.suspendedByUserId
              ? { id: user.suspendedByUserId, name: suspendedBy[0]?.name ?? null }
              : null,
            reason: user.suspensionReason ?? "",
          }
        : null,
      workspaces,
      requestsCreated30d: requests?.count ?? 0,
      aiCostCents30d: Math.round(Number(cost?.total ?? 0)),
      creditPurchases: {
        count: purchaseCount,
        amountMinor: topCurrency ? Number(topCurrency.amountMinor) : 0,
        currency: topCurrency?.currency ?? null,
      },
      sessions: sessionRows,
    };
  }

  /**
   * Suspend a user: mark the row, delete every session (signs them out
   * everywhere) and revoke their board API keys, in one transaction. Throws
   * AdminActionRefused for the cases the plan refuses.
   */
  async function suspendUser(tx: DbOrTx, input: {
    userId: string;
    actorUserId: string | null;
    actorIsSuperAdmin: boolean;
    reason: string;
    now?: Date;
  }): Promise<{ sessionsRevoked: number; keysRevoked: number; targetRoles: InstanceAdminRole[] }> {
    const now = input.now ?? new Date();
    if (input.actorUserId && input.actorUserId === input.userId) {
      throw new AdminActionRefused("You cannot suspend your own account.", "self_suspension");
    }
    // Lock every Super Admin row so two suspensions cannot each remove "another" last admin.
    const superAdmins = await tx.select({ userId: instanceUserRoles.userId, suspendedAt: authUsers.suspendedAt })
      .from(instanceUserRoles)
      .innerJoin(authUsers, eq(authUsers.id, instanceUserRoles.userId))
      .where(eq(instanceUserRoles.role, "instance_admin"))
      .for("update", { of: instanceUserRoles });
    const [target] = await tx.select({ id: authUsers.id, suspendedAt: authUsers.suspendedAt })
      .from(authUsers).where(eq(authUsers.id, input.userId)).for("update");
    if (!target) throw new AdminActionRefused("User not found", "not_found");
    const targetRoles = sortRoles((await tx.select({ role: instanceUserRoles.role }).from(instanceUserRoles)
      .where(eq(instanceUserRoles.userId, input.userId))).map((r) => r.role));
    if (target.suspendedAt) {
      throw new AdminActionRefused("This account is already suspended.", "already_suspended");
    }
    const targetIsSuperAdmin = targetRoles.includes("instance_admin");
    if (targetIsSuperAdmin && !input.actorIsSuperAdmin) {
      throw new AdminActionRefused("Only a Super Admin can suspend a Super Admin.", "super_admin_target");
    }
    if (targetIsSuperAdmin && !superAdmins.some((row) => row.userId !== input.userId && !row.suspendedAt)) {
      throw new AdminActionRefused("This is the last active Super Admin. Give someone else Super Admin first.", "last_super_admin");
    }
    await tx.update(authUsers).set({
      suspendedAt: now,
      suspendedByUserId: input.actorUserId,
      suspensionReason: input.reason,
    }).where(eq(authUsers.id, input.userId));
    const sessions = await tx.delete(authSessions).where(eq(authSessions.userId, input.userId)).returning({ id: authSessions.id });
    const keys = await tx.update(boardApiKeys).set({ revokedAt: now })
      .where(and(eq(boardApiKeys.userId, input.userId), isNull(boardApiKeys.revokedAt)))
      .returning({ id: boardApiKeys.id });
    return { sessionsRevoked: sessions.length, keysRevoked: keys.length, targetRoles };
  }

  /** Lift a suspension. Revoked sessions and keys stay revoked; the person signs in again. */
  async function unsuspendUser(tx: DbOrTx, userId: string) {
    const [target] = await tx.select({ id: authUsers.id, suspendedAt: authUsers.suspendedAt, reason: authUsers.suspensionReason })
      .from(authUsers).where(eq(authUsers.id, userId)).for("update");
    if (!target) throw new AdminActionRefused("User not found", "not_found");
    if (!target.suspendedAt) throw new AdminActionRefused("This account is not suspended.", "not_suspended");
    await tx.update(authUsers).set({ suspendedAt: null, suspendedByUserId: null, suspensionReason: null })
      .where(eq(authUsers.id, userId));
    return { previousReason: target.reason };
  }

  async function getWorkspaceDetail(companyId: string, now = new Date()): Promise<AdminWorkspaceDetail | null> {
    const [company] = await db.select({
      id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, status: companies.status,
      pauseReason: companies.pauseReason, pausedAt: companies.pausedAt, createdAt: companies.createdAt,
      personalOwnerUserId: companies.personalOwnerUserId, teamCreatorUserId: companies.teamCreatorUserId,
    }).from(companies).where(eq(companies.id, companyId));
    if (!company) return null;
    const since30d = new Date(now.getTime() - 30 * DAY_MS);
    const [members, [balance], phases, [agentCount], runs, [cost], ledger, orders] = await Promise.all([
      db.select({
        userId: companyMemberships.principalId, membershipRole: companyMemberships.membershipRole,
        status: companyMemberships.status, joinedAt: companyMemberships.createdAt,
        name: authUsers.name, email: authUsers.email, suspendedAt: authUsers.suspendedAt,
      }).from(companyMemberships)
        .leftJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
        .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user")))
        .orderBy(asc(companyMemberships.createdAt), asc(companyMemberships.principalId)),
      db.select({ total: sql<string | null>`sum(${creditLedgerEntries.amountMicro})` })
        .from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId)),
      db.select({ phase: missions.phase, count: sql<number>`count(*)::int` })
        .from(missions).where(eq(missions.companyId, companyId)).groupBy(missions.phase),
      db.select({ count: sql<number>`count(*)::int` }).from(agents)
        .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated"))),
      db.select({ status: heartbeatRuns.status, count: sql<number>`count(*)::int` })
        .from(heartbeatRuns)
        .where(and(eq(heartbeatRuns.companyId, companyId), gte(heartbeatRuns.createdAt, since30d)))
        .groupBy(heartbeatRuns.status),
      db.select({ total: sql<string | null>`sum(${costEvents.costCents})` }).from(costEvents)
        .where(and(eq(costEvents.companyId, companyId), gte(costEvents.occurredAt, since30d))),
      db.select({
        id: creditLedgerEntries.id, kind: creditLedgerEntries.kind, amountMicro: creditLedgerEntries.amountMicro,
        note: creditLedgerEntries.note, createdAt: creditLedgerEntries.createdAt,
      }).from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, companyId))
        .orderBy(desc(creditLedgerEntries.createdAt), desc(creditLedgerEntries.id)).limit(LEDGER_LIMIT),
      db.select({
        id: paymentOrders.id, status: paymentOrders.status, credits: paymentOrders.credits, amountMinor: paymentOrders.amountMinor,
        currency: paymentOrders.currency, createdAt: paymentOrders.createdAt, paidAt: paymentOrders.paidAt,
      }).from(paymentOrders).where(eq(paymentOrders.companyId, companyId))
        .orderBy(desc(paymentOrders.createdAt), desc(paymentOrders.id)).limit(ORDER_LIMIT),
    ]);

    // Owner: the personal workspace's owner, else the earliest active owner membership.
    const ownerId = company.personalOwnerUserId
      ?? members.find((m) => m.membershipRole === "owner" && m.status === "active")?.userId
      ?? null;
    let owner: AdminWorkspaceDetail["owner"] = null;
    if (ownerId) {
      const member = members.find((m) => m.userId === ownerId);
      const ownerRow = member?.name != null
        ? { name: member.name, email: member.email ?? "" }
        : (await db.select({ name: authUsers.name, email: authUsers.email }).from(authUsers).where(eq(authUsers.id, ownerId)))[0];
      if (ownerRow) owner = { userId: ownerId, name: ownerRow.name, email: ownerRow.email ?? "" };
    }

    const memberRows: AdminWorkspaceMember[] = members.map((m) => ({
      userId: m.userId,
      name: m.name ?? null,
      email: m.email ?? null,
      membershipRole: m.membershipRole,
      status: m.status,
      joinedAt: m.joinedAt.toISOString(),
      userStatus: m.suspendedAt ? "suspended" : "active",
    }));

    return {
      companyId: company.id,
      name: company.name,
      issuePrefix: company.issuePrefix,
      kind: workspaceKind(company),
      status: company.status,
      pauseReason: company.pauseReason,
      pausedAt: company.pausedAt ? company.pausedAt.toISOString() : null,
      createdAt: company.createdAt.toISOString(),
      owner,
      members: memberRows,
      balanceMicro: BigInt(balance?.total ?? "0").toString(),
      requestsByPhase: Object.fromEntries(phases.map((row) => [row.phase, row.count])),
      agentCount: agentCount?.count ?? 0,
      runs30d: Object.fromEntries(runs.map((row) => [row.status, row.count])),
      aiCostCents30d: Math.round(Number(cost?.total ?? 0)),
      recentLedger: ledger.map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        amountMicro: entry.amountMicro.toString(),
        note: entry.note,
        createdAt: entry.createdAt.toISOString(),
      })),
      orders: orders.map((order) => ({
        id: order.id,
        status: order.status,
        credits: order.credits,
        amountMinor: order.amountMinor,
        currency: order.currency,
        createdAt: order.createdAt.toISOString(),
        paidAt: order.paidAt ? order.paidAt.toISOString() : null,
      })),
    };
  }

  return { summary, listUsers, getUserDetail, suspendUser, unsuspendUser, getWorkspaceDetail };
}
