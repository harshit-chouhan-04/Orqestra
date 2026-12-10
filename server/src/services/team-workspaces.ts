import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { companies, companyMemberships, type Db } from "@paperclipai/db";
import { resolveSignupSettings, type MyWorkspacesResponse, type WorkspaceSummary } from "@paperclipai/shared";
import { conflict, forbidden } from "../errors.js";
import { accessService } from "./access.js";
import { logActivity } from "./activity-log.js";
import { companyService } from "./companies.js";
import { instanceSettingsService } from "./instance-settings.js";

/**
 * Teams (doc/plans/2026-12-10-orqestra-saas-step3-teams.md): optional
 * workspaces a person creates to work with others. A team is a company marked
 * with `team_creator_user_id`. It starts with no credits; its runs spend its
 * own balance.
 */
export function teamWorkspaceService(db: Db) {
  const access = accessService(db);

  async function settings() {
    return resolveSignupSettings((await instanceSettingsService(db).getGeneral()).signup);
  }

  async function teamsCreatedBy(userId: string, dbOrTx: Pick<Db, "select"> = db): Promise<number> {
    const [row] = await dbOrTx.select({ count: sql<number>`count(*)::int` }).from(companies)
      .where(eq(companies.teamCreatorUserId, userId));
    return row?.count ?? 0;
  }

  /** The caller's personal workspace first, then each team they are an active member of, oldest first. */
  async function listForUser(userId: string): Promise<MyWorkspacesResponse> {
    const rows = await db
      .select({
        companyId: companies.id, name: companies.name, issuePrefix: companies.issuePrefix,
        personalOwnerUserId: companies.personalOwnerUserId, role: companyMemberships.membershipRole,
      })
      .from(companyMemberships)
      .innerJoin(companies, eq(companies.id, companyMemberships.companyId))
      .where(and(
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
        inArray(companies.status, ["active", "paused"]),
        or(eq(companies.personalOwnerUserId, userId), isNotNull(companies.teamCreatorUserId)),
      ))
      .orderBy(asc(companies.createdAt));
    const workspaces: WorkspaceSummary[] = rows
      .map((row) => ({
        companyId: row.companyId,
        name: row.name,
        issuePrefix: row.issuePrefix,
        kind: row.personalOwnerUserId === userId ? "personal" as const : "team" as const,
        role: row.role ?? "member",
      }))
      .sort((a, b) => Number(b.kind === "personal") - Number(a.kind === "personal"));
    const resolved = await settings();
    return {
      workspaces,
      canCreateTeam: resolved.teams && (await teamsCreatedBy(userId)) < resolved.maxTeamsPerUser,
      maxTeamsPerUser: resolved.maxTeamsPerUser,
    };
  }

  /**
   * Creates a team owned by the caller. Under a per-user lock, so two requests
   * at once cannot both pass the limit. No starting grant: a team is funded by
   * moving credits in, or runs on its own key.
   */
  async function create(user: { userId: string }, name: string): Promise<WorkspaceSummary> {
    const resolved = await settings();
    if (!resolved.teams) throw forbidden("Teams are off on this instance", { code: "teams_disabled" });
    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:team-create:${user.userId}`}, 0))`);
      if ((await teamsCreatedBy(user.userId, tx)) >= resolved.maxTeamsPerUser) {
        throw conflict(`You can create up to ${resolved.maxTeamsPerUser} teams.`, { code: "team_limit" });
      }
      const company = await companyService(db).create({
        name,
        teamCreatorUserId: user.userId,
        defaultResponsibleUserId: user.userId,
      });
      await access.ensureMembership(company.id, "user", user.userId, "owner", "active");
      await access.ensureRoleDefaultGrants(company.id, user.userId, "owner", user.userId);
      await logActivity(db, {
        companyId: company.id,
        actorType: "user",
        actorId: user.userId,
        action: "team.created",
        entityType: "company",
        entityId: company.id,
        details: { name: company.name },
      });
      return { companyId: company.id, name: company.name, issuePrefix: company.issuePrefix, kind: "team", role: "owner" };
    });
  }

  return { listForUser, create, teamsCreatedBy };
}
