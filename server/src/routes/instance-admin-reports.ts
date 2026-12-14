import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { ADMIN_REPORT_PERMISSIONS, ADMIN_REPORTS, adminReportExportSchema, type AdminReportName } from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { resolveMoneyRange } from "../services/admin-money.js";
import { adminReportFilename, adminReportsService } from "../services/admin-reports.js";
import { recordInstanceAuditForRequest } from "../services/instance-audit.js";
import { hasInstancePermission } from "./authz.js";
import { guarded, requirePermission } from "./instance-admin-money.js";

/**
 * The Admin Console's CSV exports
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5 phase 5, §6). An export
 * needs admin.reports.export and the permission that shows the same data on
 * screen. Every valid attempt writes one instance audit event with the reason,
 * before any file is sent: data never leaves without a record of it.
 */
export function instanceAdminReportRoutes(db: Db, opts: { maxRows?: number } = {}) {
  const router = Router();
  const reports = adminReportsService(db, opts);

  router.post("/instance/admin/reports/:name/export", async (req, res) => {
    requirePermission(req, "admin.reports.export");
    const name = req.params.name as AdminReportName;
    if (!ADMIN_REPORTS.includes(name)) throw notFound("Report not found");
    const parsed = adminReportExportSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest("Invalid export request", parsed.error.issues);
    const { reason } = parsed.data;
    const range = await guarded(async () => resolveMoneyRange(parsed.data));

    const audit = (outcome: "succeeded" | "refused" | "failed", result: { rows: number | null; truncated: boolean | null }) =>
      recordInstanceAuditForRequest(db, req, {
        action: "admin.report.export",
        targetType: "report",
        targetId: name,
        outcome,
        metadata: { reason, from: range.from.toISOString(), to: range.to.toISOString(), rows: result.rows, truncated: result.truncated },
      });

    const readPermission = ADMIN_REPORT_PERMISSIONS[name];
    if (!hasInstancePermission(req, readPermission)) {
      await audit("refused", { rows: null, truncated: null });
      requirePermission(req, readPermission);
    }

    let report: Awaited<ReturnType<typeof reports.exportCsv>>;
    try {
      report = await reports.exportCsv(name, range);
    } catch (err) {
      await audit("failed", { rows: null, truncated: null });
      throw err;
    }
    // Throws when the row cannot be written, so the file is never sent unrecorded.
    await audit("succeeded", { rows: report.rows, truncated: report.truncated });
    res.set("Cache-Control", "no-store");
    res.set("Content-Type", "text/csv; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename="${adminReportFilename(name, range)}"`);
    res.set("X-Content-Type-Options", "nosniff");
    res.set("X-Report-Rows", String(report.rows));
    res.set("X-Report-Truncated", String(report.truncated));
    res.send(report.csv);
  });

  return router;
}
