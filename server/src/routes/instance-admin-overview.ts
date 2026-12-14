import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  adminApiKeyListQuerySchema,
  adminApprovalListQuerySchema,
  adminBudgetIncidentListQuerySchema,
  adminConnectionListQuerySchema,
  adminDeliveryListQuerySchema,
  adminHealthHistoryQuerySchema,
  adminOverviewQuerySchema,
} from "@paperclipai/shared";
import { adminHealthService, type AdminHealthOptions } from "../services/admin-health.js";
import { adminIntegrationsService } from "../services/admin-integrations.js";
import { adminOverviewService } from "../services/admin-overview.js";
import { adminSafetyService } from "../services/admin-safety.js";
import { hasInstancePermission } from "./authz.js";
import { guarded, parseQuery, requirePermission } from "./instance-admin-money.js";

/**
 * The Admin Console's overview, health, integrations and safety pages
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5 phase 5, §4.6). Every
 * route only reads, and returns metadata and SQL aggregates (§6). Money and
 * payment figures are null for a viewer without admin.billing.read.
 * Instance-wide by nature; see rules/company-scope-exceptions.mdc.
 */
export function instanceAdminOverviewRoutes(db: Db, opts: AdminHealthOptions = {}) {
  const router = Router();
  const overview = adminOverviewService(db);
  const health = adminHealthService(db, opts);
  const integrations = adminIntegrationsService(db);
  const safety = adminSafetyService(db);

  const attentionViewer = (req: Request) => ({
    canReadBilling: hasInstancePermission(req, "admin.billing.read"),
    canReadSupport: hasInstancePermission(req, "admin.support.read"),
  });

  router.get("/instance/admin/overview", async (req, res) => {
    requirePermission(req, "admin.analytics.read");
    const query = parseQuery(adminOverviewQuerySchema, req, "overview");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => overview.overview(query, attentionViewer(req))));
  });

  /* ---------------- Health ---------------- */

  router.get("/instance/admin/health", async (req, res) => {
    requirePermission(req, "admin.settings.read");
    res.set("Cache-Control", "no-store");
    res.json(await health.now());
  });

  router.get("/instance/admin/health/history", async (req, res) => {
    requirePermission(req, "admin.settings.read");
    const query = parseQuery(adminHealthHistoryQuerySchema, req, "health history");
    res.set("Cache-Control", "no-store");
    res.json(await health.history(query.window));
  });

  /* ---------------- Integrations ---------------- */

  router.get("/instance/admin/integrations/summary", async (req, res) => {
    requirePermission(req, "admin.settings.read");
    res.set("Cache-Control", "no-store");
    res.json(await integrations.summary());
  });

  router.get("/instance/admin/integrations/connections", async (req, res) => {
    requirePermission(req, "admin.settings.read");
    const query = parseQuery(adminConnectionListQuerySchema, req, "connection");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => integrations.listConnections(query)));
  });

  router.get("/instance/admin/integrations/deliveries", async (req, res) => {
    requirePermission(req, "admin.settings.read");
    const query = parseQuery(adminDeliveryListQuerySchema, req, "delivery");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => integrations.listFailedDeliveries(query)));
  });

  router.get("/instance/admin/integrations/api-keys", async (req, res) => {
    requirePermission(req, "admin.settings.read");
    const query = parseQuery(adminApiKeyListQuerySchema, req, "API key");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => integrations.listApiKeys(query)));
  });

  /* ---------------- Approvals and safety ---------------- */

  router.get("/instance/admin/safety/summary", async (req, res) => {
    requirePermission(req, "admin.runs.read");
    res.set("Cache-Control", "no-store");
    res.json(await safety.summary(attentionViewer(req)));
  });

  router.get("/instance/admin/safety/approvals", async (req, res) => {
    requirePermission(req, "admin.runs.read");
    const query = parseQuery(adminApprovalListQuerySchema, req, "approval");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => safety.listApprovals(query)));
  });

  router.get("/instance/admin/safety/budget-incidents", async (req, res) => {
    requirePermission(req, "admin.runs.read");
    const query = parseQuery(adminBudgetIncidentListQuerySchema, req, "budget incident");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => safety.listBudgetIncidents(query)));
  });

  return router;
}
