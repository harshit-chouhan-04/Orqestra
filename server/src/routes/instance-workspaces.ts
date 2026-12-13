import { Router } from "express";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { authUsers, companies, companyMemberships, creditLedgerEntries, missions, type Db } from "@paperclipai/db";
import type { InstanceWorkspaceRow } from "@paperclipai/shared";
import { assertInstancePermission } from "./authz.js";

/**
 * The admin app's home: every workspace on the instance, with its owner, credit
 * balance and request count. Read-only, for admins with admin.workspaces.read; it reads company
 * rows and grants nothing. See rules/company-scope-exceptions.mdc.
 */
export function instanceWorkspaceRoutes(db: Db) {
  const router = Router();

  router.get("/instance/workspaces", async (req, res) => {
    assertInstancePermission(req, "admin.workspaces.read");
    const rows = await db.select({
      id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix, status: companies.status,
      personalOwnerUserId: companies.personalOwnerUserId, teamCreatorUserId: companies.teamCreatorUserId, createdAt: companies.createdAt,
    }).from(companies).orderBy(asc(companies.createdAt));
    const ids = rows.map((row) => row.id);
    const [balances, requestCounts, owners, memberCounts] = ids.length ? await Promise.all([
      db.select({ companyId: creditLedgerEntries.companyId, total: sql<string>`sum(${creditLedgerEntries.amountMicro})` })
        .from(creditLedgerEntries).where(inArray(creditLedgerEntries.companyId, ids)).groupBy(creditLedgerEntries.companyId),
      db.select({ companyId: missions.companyId, count: sql<number>`count(*)::int` })
        .from(missions).where(inArray(missions.companyId, ids)).groupBy(missions.companyId),
      db.select({ companyId: companyMemberships.companyId, userId: companyMemberships.principalId, createdAt: companyMemberships.createdAt })
        .from(companyMemberships)
        .where(and(inArray(companyMemberships.companyId, ids), eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.membershipRole, "owner"), eq(companyMemberships.status, "active")))
        .orderBy(asc(companyMemberships.createdAt)),
      db.select({ companyId: companyMemberships.companyId, count: sql<number>`count(*)::int` })
        .from(companyMemberships)
        .where(and(inArray(companyMemberships.companyId, ids), eq(companyMemberships.principalType, "user"), eq(companyMemberships.status, "active")))
        .groupBy(companyMemberships.companyId),
    ]) : [[], [], [], []];
    const memberCountById = new Map(memberCounts.map((row) => [row.companyId, row.count]));
    const firstOwner = new Map<string, string>();
    for (const owner of owners) if (!firstOwner.has(owner.companyId)) firstOwner.set(owner.companyId, owner.userId);
    const ownerIds = [...new Set(rows.map((row) => row.personalOwnerUserId ?? firstOwner.get(row.id)).filter((id): id is string => Boolean(id)))];
    const users = ownerIds.length
      ? await db.select({ id: authUsers.id, name: authUsers.name, email: authUsers.email }).from(authUsers).where(inArray(authUsers.id, ownerIds))
      : [];
    const userById = new Map(users.map((user) => [user.id, user]));
    const balanceById = new Map(balances.map((row) => [row.companyId, row.total]));
    const countById = new Map(requestCounts.map((row) => [row.companyId, row.count]));
    const body: InstanceWorkspaceRow[] = rows.map((row) => {
      const owner = userById.get(row.personalOwnerUserId ?? firstOwner.get(row.id) ?? "");
      return {
        companyId: row.id,
        name: row.name,
        issuePrefix: row.issuePrefix,
        kind: row.personalOwnerUserId ? "personal" : row.teamCreatorUserId ? "team" : "company",
        status: row.status,
        owner: owner ? { name: owner.name, email: owner.email } : null,
        balanceMicro: BigInt(balanceById.get(row.id) ?? "0").toString(),
        requestCount: countById.get(row.id) ?? 0,
        memberCount: memberCountById.get(row.id) ?? 0,
        createdAt: row.createdAt.toISOString(),
      };
    });
    res.set("Cache-Control", "no-store");
    res.json(body);
  });

  return router;
}
