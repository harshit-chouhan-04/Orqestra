import { Router, type Request } from "express";
import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import {
  ADMIN_WORKSPACE_PAUSE_REASON,
  adminSuspendSchema,
  adminUserListQuerySchema,
  type AdminSuspendInput,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import {
  AdminActionRefused,
  InvalidUserCursorError,
  adminPeopleService,
} from "../services/admin-people.js";
import { companyService } from "../services/companies.js";
import { recordInstanceAuditForRequest } from "../services/instance-audit.js";
import { assertInstancePermission, getActorInfo, instanceAdminRoles } from "./authz.js";

/**
 * The Admin Console's people and workspace pages (doc/plans/2026-12-13-orqestra-admin-console.md
 * §4.2, §4.3, §4.5, phase 2): the user directory and detail, account
 * suspension, and workspace detail and suspension. Metadata only (§6).
 * Instance-wide by nature; see rules/company-scope-exceptions.mdc.
 */
export function instanceAdminPeopleRoutes(db: Db) {
  const router = Router();
  const people = adminPeopleService(db);
  const companiesSvc = companyService(db);

  async function userDetailOr404(req: Request, userId: string) {
    const detail = await people.getUserDetail(userId, { currentSessionId: req.actor.sessionId ?? null });
    if (!detail) throw notFound("User not found");
    return detail;
  }

  async function workspaceDetailOr404(companyId: string) {
    const detail = await people.getWorkspaceDetail(companyId);
    if (!detail) throw notFound("Workspace not found");
    return detail;
  }

  async function refuse(req: Request, err: AdminActionRefused, event: {
    action: string; targetType: string; targetId: string; companyId?: string | null; metadata: Record<string, unknown>;
  }): Promise<never> {
    if (err.code === "not_found") throw notFound(event.targetType === "user" ? "User not found" : "Workspace not found");
    await recordInstanceAuditForRequest(db, req, {
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      companyId: event.companyId ?? null,
      outcome: "refused",
      metadata: { ...event.metadata, refusal: err.code },
    });
    throw conflict(err.message, { code: err.code, ...err.details });
  }

  function isUuid(value: string) {
    return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
  }

  router.get("/instance/admin/people/summary", async (req, res) => {
    assertInstancePermission(req, "admin.users.read");
    res.set("Cache-Control", "no-store");
    res.json(await people.summary());
  });

  router.get("/instance/admin/users", async (req, res) => {
    assertInstancePermission(req, "admin.users.read");
    const parsed = adminUserListQuerySchema.safeParse(req.query);
    if (!parsed.success) throw badRequest("Invalid user query", parsed.error.issues);
    try {
      res.set("Cache-Control", "no-store");
      res.json(await people.listUsers(parsed.data));
    } catch (err) {
      if (err instanceof InvalidUserCursorError) throw badRequest("Invalid cursor");
      throw err;
    }
  });

  router.get("/instance/admin/users/:userId", async (req, res) => {
    assertInstancePermission(req, "admin.users.read");
    res.set("Cache-Control", "no-store");
    res.json(await userDetailOr404(req, req.params.userId as string));
  });

  router.post("/instance/admin/users/:userId/suspend", validate(adminSuspendSchema), async (req, res) => {
    assertInstancePermission(req, "admin.users.suspend");
    const userId = req.params.userId as string;
    const { reason } = req.body as AdminSuspendInput;
    try {
      await db.transaction(async (tx) => {
        const result = await people.suspendUser(tx, {
          userId,
          actorUserId: req.actor.userId ?? null,
          actorIsSuperAdmin: instanceAdminRoles(req).includes("instance_admin"),
          reason,
        });
        await recordInstanceAuditForRequest(tx, req, {
          action: "admin.user.suspended",
          targetType: "user",
          targetId: userId,
          metadata: { reason, sessionsRevoked: result.sessionsRevoked, keysRevoked: result.keysRevoked },
        });
      });
    } catch (err) {
      if (err instanceof AdminActionRefused) {
        await refuse(req, err, { action: "admin.user.suspended", targetType: "user", targetId: userId, metadata: { reason } });
      }
      throw err;
    }
    res.json(await userDetailOr404(req, userId));
  });

  router.post("/instance/admin/users/:userId/unsuspend", validate(adminSuspendSchema), async (req, res) => {
    assertInstancePermission(req, "admin.users.suspend");
    const userId = req.params.userId as string;
    const { reason } = req.body as AdminSuspendInput;
    try {
      await db.transaction(async (tx) => {
        const result = await people.unsuspendUser(tx, userId);
        await recordInstanceAuditForRequest(tx, req, {
          action: "admin.user.unsuspended",
          targetType: "user",
          targetId: userId,
          metadata: { reason, previousReason: result.previousReason },
        });
      });
    } catch (err) {
      if (err instanceof AdminActionRefused) {
        await refuse(req, err, { action: "admin.user.unsuspended", targetType: "user", targetId: userId, metadata: { reason } });
      }
      throw err;
    }
    res.json(await userDetailOr404(req, userId));
  });

  router.get("/instance/admin/workspaces/:companyId", async (req, res) => {
    assertInstancePermission(req, "admin.workspaces.read");
    const companyId = req.params.companyId as string;
    if (!isUuid(companyId)) throw notFound("Workspace not found");
    res.set("Cache-Control", "no-store");
    res.json(await workspaceDetailOr404(companyId));
  });

  async function loadCompanyState(companyId: string) {
    if (!isUuid(companyId)) return null;
    const [row] = await db.select({ status: companies.status, pauseReason: companies.pauseReason })
      .from(companies).where(eq(companies.id, companyId));
    return row ?? null;
  }

  /**
   * Pause or resume through the company service's own status path, the one
   * PATCH /companies/:id uses: it fences running agents, cancels in-flight
   * work, and wakes or quiets every scheduler. Then the company's normal
   * `company.updated` activity row, as that route writes it.
   */
  async function changeCompanyStatus(req: Request, companyId: string, patch: {
    status: "paused" | "active"; pauseReason: string | null; pausedAt: Date | null;
  }) {
    const actor = getActorInfo(req);
    const updated = await companiesSvc.update(companyId, patch, actor);
    if (!updated) throw notFound("Workspace not found");
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "company.updated",
      entityType: "company",
      entityId: companyId,
      details: { status: patch.status, pauseReason: patch.pauseReason, source: "instance_admin" },
    });
  }

  router.post("/instance/admin/workspaces/:companyId/suspend", validate(adminSuspendSchema), async (req, res) => {
    assertInstancePermission(req, "admin.workspaces.suspend");
    const companyId = req.params.companyId as string;
    const { reason } = req.body as AdminSuspendInput;
    const company = await loadCompanyState(companyId);
    if (!company) throw notFound("Workspace not found");
    const event = { action: "admin.workspace.suspended", targetType: "company", targetId: companyId, companyId, metadata: { reason } };
    if (company.status === "archived") {
      await refuse(req, new AdminActionRefused("This workspace is archived.", "workspace_archived"), event);
    }
    if (company.status === "paused") {
      if (company.pauseReason === ADMIN_WORKSPACE_PAUSE_REASON) {
        await refuse(req, new AdminActionRefused("This workspace is already suspended.", "already_suspended"), event);
      }
      await refuse(req, new AdminActionRefused(
        "This workspace is already paused for another reason. Resolve that first.",
        "already_paused",
        { pauseReason: company.pauseReason ?? "manual" },
      ), { ...event, metadata: { reason, pauseReason: company.pauseReason ?? "manual" } });
    }
    await changeCompanyStatus(req, companyId, { status: "paused", pauseReason: ADMIN_WORKSPACE_PAUSE_REASON, pausedAt: new Date() });
    await recordInstanceAuditForRequest(db, req, {
      action: "admin.workspace.suspended",
      targetType: "company",
      targetId: companyId,
      companyId,
      metadata: { reason },
    });
    res.json(await workspaceDetailOr404(companyId));
  });

  router.post("/instance/admin/workspaces/:companyId/unsuspend", validate(adminSuspendSchema), async (req, res) => {
    assertInstancePermission(req, "admin.workspaces.suspend");
    const companyId = req.params.companyId as string;
    const { reason } = req.body as AdminSuspendInput;
    const company = await loadCompanyState(companyId);
    if (!company) throw notFound("Workspace not found");
    if (company.status !== "paused" || company.pauseReason !== ADMIN_WORKSPACE_PAUSE_REASON) {
      await refuse(req, new AdminActionRefused(
        "This workspace was not suspended by an admin.",
        "not_admin_suspended",
        { status: company.status, pauseReason: company.pauseReason },
      ), { action: "admin.workspace.unsuspended", targetType: "company", targetId: companyId, companyId, metadata: { reason } });
    }
    await changeCompanyStatus(req, companyId, { status: "active", pauseReason: null, pausedAt: null });
    await recordInstanceAuditForRequest(db, req, {
      action: "admin.workspace.unsuspended",
      targetType: "company",
      targetId: companyId,
      companyId,
      metadata: { reason },
    });
    res.json(await workspaceDetailOr404(companyId));
  });

  return router;
}
