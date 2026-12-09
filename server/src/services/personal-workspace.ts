import { eq, sql } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import { resolveCreditsSettings, resolveSignupSettings, type PersonalWorkspaceResponse, type SignupWorkspaceMode } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { instanceSettingsService } from "./instance-settings.js";
import { accessService } from "./access.js";
import { logActivity } from "./activity-log.js";
import { companyService } from "./companies.js";
import { ensureSignupGrant } from "./credits.js";

/**
 * Personal workspaces (instance setting `signup.workspace` = "personal"; see
 * doc/plans/2026-12-08-orqestra-saas-step1-accounts.md, section 3). Each user
 * owns at most one, marked by `companies.personal_owner_user_id` (unique).
 *
 * `ensure` is idempotent and safe to call from several tabs at once: a per-user
 * advisory lock serializes creation, and the unique index backs it up. Company
 * creation provisions environments and agents through `companyService.create`,
 * which is not transactional, so membership and grants are re-applied on every
 * call: a call that failed half way is repaired by the next one.
 */

export interface PersonalWorkspaceUser {
  userId: string;
  userName?: string | null;
  userEmail?: string | null;
}

/** "‹First name›'s workspace", else the email's local part, else "My workspace". */
export function personalWorkspaceName(user: { name?: string | null; email?: string | null }): string {
  const firstName = user.name?.trim().split(/\s+/)[0];
  const label = firstName || user.email?.trim().split("@")[0];
  return label ? `${label}'s workspace` : "My workspace";
}

export function personalWorkspaceService(db: Db) {
  const access = accessService(db);

  async function findForUser(userId: string) {
    return db
      .select({ id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix })
      .from(companies)
      .where(eq(companies.personalOwnerUserId, userId))
      .then((rows) => rows[0] ?? null);
  }

  async function ensureUnderLock(user: PersonalWorkspaceUser): Promise<PersonalWorkspaceResponse> {
    return db.transaction(async (tx) => {
      // Held until this transaction ends: a second request for the same user waits,
      // then finds the workspace. Membership and grants run under it too, because
      // their own find-then-insert is not safe to run twice at once.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`paperclip:personal-workspace:${user.userId}`}, 0))`);
      let company = await tx
        .select({ id: companies.id, name: companies.name, issuePrefix: companies.issuePrefix })
        .from(companies)
        .where(eq(companies.personalOwnerUserId, user.userId))
        .then((rows) => rows[0] ?? null);
      const created = !company;
      if (!company) {
        const row = await companyService(db).create({
          name: personalWorkspaceName({ name: user.userName, email: user.userEmail }),
          personalOwnerUserId: user.userId,
          defaultResponsibleUserId: user.userId,
        });
        company = { id: row.id, name: row.name, issuePrefix: row.issuePrefix };
        await logActivity(db, {
          companyId: company.id,
          actorType: "user",
          actorId: user.userId,
          action: "company.created",
          entityType: "company",
          entityId: company.id,
          details: { name: company.name, personalWorkspace: true },
        });
      }
      await access.ensureMembership(company.id, "user", user.userId, "owner", "active");
      await access.ensureRoleDefaultGrants(company.id, user.userId, "owner", user.userId);
      // Starting credits, once per workspace (the key makes it idempotent). Like
      // membership it is re-applied on every call, so a workspace whose first
      // call failed half way, or that existed before credits were turned on,
      // still gets it on its next visit.
      const credits = resolveCreditsSettings((await instanceSettingsService(db).getGeneral()).credits);
      await ensureSignupGrant(tx, company.id, credits);
      return { companyId: company.id, issuePrefix: company.issuePrefix, name: company.name, created };
    });
  }

  return {
    findForUser,

    ensure: (user: PersonalWorkspaceUser): Promise<PersonalWorkspaceResponse> => ensureUnderLock(user),
  };
}

export interface AfterSignUpDeps {
  mode: () => Promise<SignupWorkspaceMode>;
  ensure: (user: PersonalWorkspaceUser) => Promise<unknown>;
  onError: (error: unknown, userId: string) => void;
}

/**
 * The sign-up hook's speed-up: create the workspace right away so the user
 * usually finds it ready. Never throws, so a failure here cannot fail the
 * sign-up; `POST /api/me/workspace/ensure` remains the guarantee.
 */
export async function ensurePersonalWorkspaceAfterSignUp(
  user: { id: string; name?: string | null; email?: string | null },
  deps: AfterSignUpDeps,
): Promise<void> {
  try {
    if ((await deps.mode()) !== "personal") return;
    await deps.ensure({ userId: user.id, userName: user.name, userEmail: user.email });
  } catch (error) {
    deps.onError(error, user.id);
  }
}

/** The real dependencies of the sign-up hook. */
export function afterSignUpDeps(db: Db): AfterSignUpDeps {
  return {
    mode: async () => isCloudManagedInstance()
      ? "none"
      : resolveSignupSettings((await instanceSettingsService(db).getGeneral()).signup).workspace,
    ensure: (user) => personalWorkspaceService(db).ensure(user),
    onError: (error, userId) => logger.warn({ err: error, userId }, "personal workspace was not created at sign-up; the app will create it on first load"),
  };
}
