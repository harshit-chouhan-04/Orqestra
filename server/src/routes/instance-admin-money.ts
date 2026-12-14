import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import {
  adminModelsQuerySchema,
  adminOrderListQuerySchema,
  adminPriceRefreshSchema,
  adminUsageQuerySchema,
  type AdminPriceRefreshInput,
  type InstancePermission,
} from "@paperclipai/shared";
import { badRequest, notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { adminMoneyService, adminPriceListView, InvalidMoneyRangeError } from "../services/admin-money.js";
import { InvalidWorkCursorError } from "../services/admin-work.js";
import { recordInstanceAuditForRequest } from "../services/instance-audit.js";
import type { OpenRouterPriceService } from "../services/openrouter-prices.js";
import { paymentProviderFromEnv } from "../services/payments/index.js";
import { assertAuthenticated, assertInstancePermission, hasInstancePermission } from "./authz.js";

export interface InstanceAdminMoneyOptions {
  /** The OpenRouter price list service app.ts also gives instanceModelPriceRoutes. */
  prices: Pick<OpenRouterPriceService, "status" | "refresh">;
  /** Where the platform key variables are looked up; only whether one is set is used. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** The configured payment provider's name; defaults to the provider the environment configures. */
  paymentProvider?: string | null;
}

/** 401 signed out, 403 without the permission. */
export function requirePermission(req: Request, permission: InstancePermission) {
  assertAuthenticated(req);
  assertInstancePermission(req, permission);
}

export function parseQuery<T>(schema: { safeParse: (input: unknown) => { success: true; data: T } | { success: false; error: { issues: unknown } } }, req: Request, label: string): T {
  const parsed = schema.safeParse(req.query);
  if (!parsed.success) throw badRequest(`Invalid ${label} query`, parsed.error.issues);
  return parsed.data;
}

/** Turn a bad cursor or range into a 400. */
export async function guarded<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (err instanceof InvalidWorkCursorError) throw badRequest("Invalid cursor");
    if (err instanceof InvalidMoneyRangeError) throw badRequest(err.message, { code: "invalid_range" });
    throw err;
  }
}

/**
 * The Admin Console's money and models pages
 * (doc/plans/2026-12-13-orqestra-admin-console.md §4.5, phase 4): orders and
 * plans (admin.billing.read), usage and cost (admin.analytics.read), and
 * providers and models (admin.models.manage). Metadata and SQL aggregates
 * only (§6). Instance-wide by nature; see rules/company-scope-exceptions.mdc.
 * The one write, a price list refresh, writes one instance audit row.
 */
export function instanceAdminMoneyRoutes(db: Db, opts: InstanceAdminMoneyOptions) {
  const router = Router();
  const money = adminMoneyService(db);
  const env = opts.env ?? process.env;
  const paymentProvider = opts.paymentProvider === undefined ? paymentProviderFromEnv(env)?.name ?? null : opts.paymentProvider;

  /* ---------------- Orders and plans ---------------- */

  router.get("/instance/admin/orders/summary", async (req, res) => {
    requirePermission(req, "admin.billing.read");
    const query = parseQuery(adminModelsQuerySchema, req, "order summary");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => money.orderSummary(query)));
  });

  router.get("/instance/admin/orders", async (req, res) => {
    requirePermission(req, "admin.billing.read");
    const query = parseQuery(adminOrderListQuerySchema, req, "order");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => money.listOrders(query)));
  });

  router.get("/instance/admin/orders/:id", async (req, res) => {
    requirePermission(req, "admin.billing.read");
    const detail = await money.getOrderDetail(req.params.id as string, {
      viewerCanRefund: hasInstancePermission(req, "admin.billing.refund"),
    });
    if (!detail) throw notFound("Order not found");
    res.set("Cache-Control", "no-store");
    res.json(detail);
  });

  router.get("/instance/admin/subscriptions/:id", async (req, res) => {
    requirePermission(req, "admin.billing.read");
    const detail = await money.getSubscriptionDetail(req.params.id as string);
    if (!detail) throw notFound("Plan not found");
    res.set("Cache-Control", "no-store");
    res.json(detail);
  });

  /* ---------------- Usage and cost ---------------- */

  router.get("/instance/admin/usage", async (req, res) => {
    requirePermission(req, "admin.analytics.read");
    const query = parseQuery(adminUsageQuerySchema, req, "usage");
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => money.usageReport(query)));
  });

  /* ---------------- Providers and models ---------------- */

  router.get("/instance/admin/models", async (req, res) => {
    requirePermission(req, "admin.models.manage");
    const query = parseQuery(adminModelsQuerySchema, req, "models");
    const priceStatus = await opts.prices.status();
    res.set("Cache-Control", "no-store");
    res.json(await guarded(() => money.modelsOverview(query, { env, paymentProvider, priceStatus })));
  });

  router.post("/instance/admin/models/prices/refresh", validate(adminPriceRefreshSchema), async (req, res) => {
    requirePermission(req, "admin.models.manage");
    const { reason } = req.body as AdminPriceRefreshInput;
    const audit = (outcome: "succeeded" | "failed", metadata: Record<string, unknown>) => recordInstanceAuditForRequest(db, req, {
      action: "admin.model_prices.refresh",
      targetType: "model_price_list",
      targetId: "openrouter",
      outcome,
      metadata: { reason, ...metadata },
    });
    let view: ReturnType<typeof adminPriceListView>;
    try {
      view = adminPriceListView(await opts.prices.refresh());
    } catch (err) {
      await audit("failed", { state: null, version: null, modelCount: null });
      throw err;
    }
    await audit(view.lastError ? "failed" : "succeeded", { state: view.state, version: view.version, modelCount: view.modelCount });
    res.set("Cache-Control", "no-store");
    res.json(view);
  });

  return router;
}
