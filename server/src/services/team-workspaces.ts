import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { authUsers, companies, companyMemberships, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  resolveSignupSettings,
  TEAM_ROLES,
  type MyWorkspacesResponse,
  type TeamMembersResponse,
  type TeamRole,
  type WorkspaceSummary,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound } from "../errors.js";
import { grantsForHumanRole } from "./company-member-roles.js";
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
      .where(and(eq(companies.teamCreatorUserId, userId), inArray(companies.status, ["active", "paused"])));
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

  function teamRole(value: string | null): TeamRole {
    if (value === "member") return "operator";
    return (TEAM_ROLES as readonly string[]).includes(value ?? "") ? value as TeamRole : "operator";
  }

  /**
   * The caller's active membership in a team. Anything else, including a
   * company that is not a team, answers 404 so it reveals nothing.
   */
  async function membershipIn(companyId: string, userId: string) {
    const [row] = await db
      .select({
        memberId: companyMemberships.id, role: companyMemberships.membershipRole,
        team: companies.teamCreatorUserId, name: companies.name,
      })
      .from(companyMemberships)
      .innerJoin(companies, eq(companies.id, companyMemberships.companyId))
      .where(and(
        eq(companyMemberships.companyId, companyId),
        inArray(companies.status, ["active", "paused"]),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
      ));
    if (!row?.team) throw notFound("Team not found");
    return { memberId: row.memberId, role: teamRole(row.role), name: row.name };
  }

  async function targetIn(companyId: string, memberId: string) {
    const [row] = await db
      .select({ memberId: companyMemberships.id, userId: companyMemberships.principalId, role: companyMemberships.membershipRole })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.id, memberId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active"),
      ));
    if (!row) throw notFound("Member not found");
    return { ...row, role: teamRole(row.role) };
  }

  async function activeOwnerCount(companyId: string): Promise<number> {
    const [row] = await db.select({ count: sql<number>`count(*)::int` }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.status, "active"), eq(companyMemberships.membershipRole, "owner")));
    return row?.count ?? 0;
  }

  /** Owners and admins manage people; only an owner touches an owner. */
  function assertCanManage(actorRole: TeamRole, targetRole: TeamRole, nextRole?: TeamRole) {
    if (actorRole !== "owner" && actorRole !== "admin") throw forbidden("Only a team owner or admin can manage people", { code: "team_role_required" });
    if (actorRole !== "owner" && (targetRole === "owner" || nextRole === "owner")) {
      throw forbidden("Only a team owner can change an owner", { code: "team_owner_required" });
    }
  }

  async function log(companyId: string, userId: string, action: string, entityId: string, details: Record<string, unknown>) {
    await logActivity(db, { companyId, actorType: "user", actorId: userId, action, entityType: "company_membership", entityId, details });
  }

  /** Everyone active in the team. Any member may see who is in it. */
  async function members(companyId: string, userId: string): Promise<TeamMembersResponse> {
    const you = await membershipIn(companyId, userId);
    const rows = await db
      .select({
        memberId: companyMemberships.id, userId: companyMemberships.principalId, role: companyMemberships.membershipRole,
        name: authUsers.name, email: authUsers.email,
      })
      .from(companyMemberships)
      .leftJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
      .where(and(
        eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.status, "active")))
      .orderBy(asc(companyMemberships.createdAt));
    return {
      yourRole: you.role,
      members: rows.map((row) => ({
        memberId: row.memberId, userId: row.userId, name: row.name ?? null, email: row.email ?? null,
        role: teamRole(row.role), isYou: row.userId === userId,
      })),
    };
  }

  /** Changes a person's role and resets their permissions to that role's defaults. */
  async function setRole(companyId: string, userId: string, memberId: string, role: TeamRole) {
    const you = await membershipIn(companyId, userId);
    const target = await targetIn(companyId, memberId);
    assertCanManage(you.role, target.role, role);
    if (target.role === "owner" && role !== "owner" && (await activeOwnerCount(companyId)) <= 1) {
      throw conflict("A team needs an owner. Make someone else an owner first.", { code: "last_owner" });
    }
    await access.updateMemberAndPermissions(companyId, memberId, { membershipRole: role, grants: grantsForHumanRole(role) }, userId);
    await log(companyId, userId, "company_member.updated", memberId, { membershipRole: role, previousRole: target.role });
    return members(companyId, userId);
  }

  /** Removes another person. They keep their own workspace. */
  async function remove(companyId: string, userId: string, memberId: string) {
    const you = await membershipIn(companyId, userId);
    const target = await targetIn(companyId, memberId);
    if (target.userId === userId) throw conflict("Use Leave team to leave it yourself.", { code: "use_leave" });
    assertCanManage(you.role, target.role);
    if (target.role === "owner" && (await activeOwnerCount(companyId)) <= 1) {
      throw conflict("A team needs an owner.", { code: "last_owner" });
    }
    await access.archiveMember(companyId, memberId, { reassignment: null });
    await log(companyId, userId, "company_member.archived", memberId, { principalId: target.userId });
    return members(companyId, userId);
  }

  /** The caller leaves. The last owner must make someone else an owner first. */
  async function leave(companyId: string, userId: string) {
    const you = await membershipIn(companyId, userId);
    if (you.role === "owner" && (await activeOwnerCount(companyId)) <= 1) {
      throw conflict("Make someone else an owner before you leave.", { code: "transfer_ownership_first" });
    }
    await access.archiveMember(companyId, you.memberId, { reassignment: null });
    await log(companyId, userId, "team.left", you.memberId, { principalId: userId });
  }

  /**
   * An owner deletes the team: it is archived, not erased, so its history and
   * ledger stay for admins. Refused while work is running. Credits left in it
   * stay with it: nothing moves to anyone's workspace.
   */
  async function remove_(companyId: string, userId: string): Promise<void> {
    const you = await membershipIn(companyId, userId);
    if (you.role !== "owner") throw forbidden("Only a team owner can delete the team", { code: "team_owner_required" });
    const [busy] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]))).limit(1);
    if (busy) {
      throw conflict("Work is still running in this team. Wait for it to finish, then delete the team.", { code: "team_busy" });
    }
    await companyService(db).archive(companyId, { actorType: "user", actorId: userId, agentId: null, runId: null });
    await logActivity(db, {
      companyId, actorType: "user", actorId: userId, action: "team.deleted", entityType: "company", entityId: companyId,
      details: { name: you.name },
    });
  }

  return { listForUser, create, teamsCreatedBy, members, setRole, remove, leave, delete: remove_ };
}
