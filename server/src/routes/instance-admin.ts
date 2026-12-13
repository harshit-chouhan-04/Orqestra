import { Router } from "express";
import { asc, eq, inArray } from "drizzle-orm";
import { authUsers, instanceUserRoles, type Db } from "@paperclipai/db";
import {
  INSTANCE_ADMIN_ROLES,
  instanceAuditQuerySchema,
  isInstanceAdminRole,
  setInstanceAdminRolesSchema,
  type InstanceAdminRole,
  type InstanceAdminRoleHolder,
  type SetInstanceAdminRoles,
} from "@paperclipai/shared";
import { badRequest, forbidden, HttpError, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import {
  InvalidInstanceAuditCursorError,
  instanceAuditService,
  recordInstanceAuditForRequest,
} from "../services/instance-audit.js";
import { getHiddenSettings } from "../services/settings-visibility.js";
import { assertInstancePermission, instanceAdminMe } from "./authz.js";

/**
 * The Admin Console's own API (doc/plans/2026-12-13-orqestra-admin-console.md
 * §4.1 and §4.4): who am I, who holds which admin role, and the instance audit
 * log. Instance-wide by nature; see rules/company-scope-exceptions.mdc.
 */

const ROLE_ORDER = new Map(INSTANCE_ADMIN_ROLES.map((role, index) => [role, index]));

function sortRoles(roles: Iterable<string>): InstanceAdminRole[] {
  return [...new Set([...roles].filter(isInstanceAdminRole))]
    .sort((a, b) => (ROLE_ORDER.get(a) ?? 0) - (ROLE_ORDER.get(b) ?? 0));
}

class RoleChangeRefused extends HttpError {
  constructor(message: string, readonly reasonCode: string) {
    super(409, message, { code: reasonCode });
  }
}

export function instanceAdminRoutes(db: Db) {
  const router = Router();
  const audit = instanceAuditService(db);

  async function loadHolders(userIds?: string[]): Promise<InstanceAdminRoleHolder[]> {
    const rows = await db.select({
      userId: instanceUserRoles.userId,
      role: instanceUserRoles.role,
      createdAt: instanceUserRoles.createdAt,
      name: authUsers.name,
      email: authUsers.email,
    }).from(instanceUserRoles)
      .leftJoin(authUsers, eq(authUsers.id, instanceUserRoles.userId))
      .where(userIds ? inArray(instanceUserRoles.userId, userIds) : undefined)
      .orderBy(asc(instanceUserRoles.createdAt), asc(instanceUserRoles.userId));
    const byUser = new Map<string, { name: string | null; email: string | null; roles: string[]; grantedAt: Date }>();
    for (const row of rows) {
      const entry = byUser.get(row.userId);
      if (entry) {
        entry.roles.push(row.role);
        if (row.createdAt < entry.grantedAt) entry.grantedAt = row.createdAt;
      } else {
        byUser.set(row.userId, { name: row.name ?? null, email: row.email ?? null, roles: [row.role], grantedAt: row.createdAt });
      }
    }
    const holders: InstanceAdminRoleHolder[] = [];
    for (const [userId, entry] of byUser) {
      const roles = sortRoles(entry.roles);
      if (roles.length === 0) continue;
      holders.push({ userId, name: entry.name, email: entry.email, roles, grantedAt: entry.grantedAt.toISOString() });
    }
    return holders;
  }

  router.get("/instance/admin/me", async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(instanceAdminMe(req));
  });

  router.get("/instance/admin/roles", async (req, res) => {
    assertInstancePermission(req, "admin.roles.read");
    res.set("Cache-Control", "no-store");
    res.json(await loadHolders());
  });

  router.put("/instance/admin/users/:userId/roles", validate(setInstanceAdminRolesSchema), async (req, res) => {
    assertInstancePermission(req, "admin.roles.manage");
    if (getHiddenSettings().has("instance.access")) {
      throw forbidden("Instance user administration is managed by the hosting operator on this instance", {
        code: "settings_operator_managed",
      });
    }
    const userId = req.params.userId as string;
    const input = req.body as SetInstanceAdminRoles;
    const after = sortRoles(input.roles);
    const [user] = await db.select({ id: authUsers.id, name: authUsers.name, email: authUsers.email }).from(authUsers).where(eq(authUsers.id, userId));
    if (!user) throw notFound("User not found");

    let before: InstanceAdminRole[] = [];
    try {
      await db.transaction(async (tx) => {
        // Lock every Super Admin row so two changes cannot each remove "another" last admin.
        const superAdmins = await tx.select({ userId: instanceUserRoles.userId }).from(instanceUserRoles)
          .where(eq(instanceUserRoles.role, "instance_admin")).for("update");
        const current = await tx.select({ id: instanceUserRoles.id, role: instanceUserRoles.role }).from(instanceUserRoles)
          .where(eq(instanceUserRoles.userId, userId)).for("update");
        before = sortRoles(current.map((row) => row.role));
        const removesSuperAdmin = before.includes("instance_admin") && !after.includes("instance_admin");
        if (removesSuperAdmin && req.actor.userId === userId) {
          throw new RoleChangeRefused("You cannot remove your own Super Admin role.", "self_demotion");
        }
        if (removesSuperAdmin && !superAdmins.some((row) => row.userId !== userId)) {
          throw new RoleChangeRefused("This is the last Super Admin. Give someone else Super Admin first.", "last_super_admin");
        }
        const toRemove = current.filter((row) => !(after as string[]).includes(row.role)).map((row) => row.id);
        const toAdd = after.filter((role) => !current.some((row) => row.role === role));
        if (toRemove.length) await tx.delete(instanceUserRoles).where(inArray(instanceUserRoles.id, toRemove));
        if (toAdd.length) {
          await tx.insert(instanceUserRoles).values(toAdd.map((role) => ({ userId, role })))
            .onConflictDoNothing();
        }
        await recordInstanceAuditForRequest(tx, req, {
          action: "admin.roles.changed",
          targetType: "user",
          targetId: userId,
          metadata: { before, after, reason: input.reason },
        });
      });
    } catch (err) {
      if (err instanceof RoleChangeRefused) {
        await recordInstanceAuditForRequest(db, req, {
          action: "admin.roles.changed",
          targetType: "user",
          targetId: userId,
          outcome: "refused",
          metadata: { before, after, reason: input.reason, refusal: err.reasonCode },
        });
      }
      throw err;
    }
    const [holder] = await loadHolders([userId]);
    // A user whose last role was removed holds none; grantedAt is then the time of removal.
    const body: InstanceAdminRoleHolder = holder
      ?? { userId, name: user.name ?? null, email: user.email ?? null, roles: [], grantedAt: new Date().toISOString() };
    res.json(body);
  });

  router.get("/instance/admin/audit", async (req, res) => {
    assertInstancePermission(req, "admin.audit.read");
    const parsed = instanceAuditQuerySchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("Invalid audit query", parsed.error.issues);
    try {
      res.set("Cache-Control", "no-store");
      res.json(await audit.list(parsed.data));
    } catch (err) {
      if (err instanceof InvalidInstanceAuditCursorError) throw badRequest("Invalid cursor");
      throw err;
    }
  });

  return router;
}
