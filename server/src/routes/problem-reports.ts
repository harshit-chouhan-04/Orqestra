import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { adminProblemReportListQuerySchema, createProblemReportSchema, isUuidLike, updateProblemReportSchema } from "@paperclipai/shared";
import { forbidden, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/index.js";
import { recordInstanceAuditForRequest } from "../services/instance-audit.js";
import { problemReportsService } from "../services/problem-reports.js";
import { assertCompanyAccess, getActorInfo } from "./authz.js";
import { guarded, parseQuery, requirePermission } from "./instance-admin-money.js";

/**
 * Problem reports (doc/plans/2026-12-14-orqestra-problem-reports.md). People
 * send reports and read their own; staff work through every report in the Admin
 * Console. See rules/company-scope-exceptions.mdc for the instance-wide part.
 */
export function problemReportRoutes(db: Db) {
  const router = Router();
  const reports = problemReportsService(db);

  /** A report belongs to a person: an agent, even on someone's behalf, cannot send or read one. */
  function reporter(req: Request): { companyId: string; userId: string } {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("Sign in to report a problem");
    return { companyId, userId: req.actor.userId };
  }

  router.post("/companies/:companyId/problem-reports", validate(createProblemReportSchema), async (req, res) => {
    const { companyId, userId } = reporter(req);
    const report = await reports.create({ companyId, userId, body: req.body });
    const actor = getActorInfo(req);
    // The report's ID only: every member can read the activity log.
    await logActivity(db, {
      companyId,
      actorType: actor.actorType,
      actorId: actor.actorId,
      agentId: actor.agentId,
      runId: actor.runId,
      agentApiKeyId: actor.agentApiKeyId,
      action: "problem_report.created",
      entityType: "problem_report",
      entityId: report.id,
      details: {},
    });
    res.status(201).json(report);
  });

  router.get("/companies/:companyId/problem-reports/mine", async (req, res) => {
    const { companyId, userId } = reporter(req);
    res.set("Cache-Control", "no-store");
    res.json({ items: await reports.listMine(companyId, userId) });
  });

  /* ---------------- Staff ---------------- */

  function reportId(req: Request): string {
    const id = req.params.id as string;
    if (!isUuidLike(id)) throw notFound("Problem report not found");
    return id;
  }

  router.get("/instance/admin/problem-reports/summary", async (req, res) => {
    requirePermission(req, "admin.support.read");
    res.set("Cache-Control", "no-store");
    res.json(await reports.summary());
  });

  router.get("/instance/admin/problem-reports", async (req, res) => {
    requirePermission(req, "admin.support.read");
    const query = parseQuery(adminProblemReportListQuerySchema, req, "problem report");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => reports.list(query)));
  });

  router.get("/instance/admin/problem-reports/:id", async (req, res) => {
    requirePermission(req, "admin.support.read");
    res.set("Cache-Control", "no-store");
    res.json(await reports.detail(reportId(req)));
  });

  router.patch("/instance/admin/problem-reports/:id", (req, _res, next) => {
    // Before the body is checked, so a refusal says nothing about the request.
    requirePermission(req, "admin.support.manage");
    next();
  }, validate(updateProblemReportSchema), async (req, res) => {
    const id = reportId(req);
    const staffUserId = req.actor.type === "board" ? req.actor.userId ?? null : null;
    res.json(await reports.update({ id, staffUserId, body: req.body }, (tx, { companyId, from, to, answered }) =>
      recordInstanceAuditForRequest(tx, req, {
        action: "admin.problem_report.update",
        targetType: "problem_report",
        targetId: id,
        companyId,
        metadata: { from, to, answered },
      })));
  });

  return router;
}
