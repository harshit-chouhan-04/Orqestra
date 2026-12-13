import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { createCreditOrderSchema, createCreditSubscriptionSchema, creditRefundRequestSchema, type CreditRefundRequest } from "@paperclipai/shared";
import { forbidden, unauthorized } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { billingService } from "../services/billing.js";
import { paymentProviderFromEnv, type PaymentProvider } from "../services/payments/index.js";
import { auditContextFromRequest } from "../services/instance-audit.js";
import { assertCompanyAccess, assertInstancePermission, getActorInfo } from "./authz.js";

/**
 * Buying credits (doc/plans/2026-12-10-orqestra-saas-step4-payments.md). The
 * provider comes from the environment unless a test passes one.
 */
export function billingRoutes(db: Db, opts: { provider?: PaymentProvider | null } = {}) {
  const router = Router();
  const billing = billingService(db, opts.provider === undefined ? paymentProviderFromEnv() : opts.provider);

  function signedInUserId(req: Request): string {
    if (req.actor.type === "none") throw unauthorized("Sign in first");
    if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("Only a signed-in person can buy credits");
    return req.actor.userId;
  }

  router.get("/companies/:companyId/credits/packs", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.set("Cache-Control", "no-store");
    res.json(await billing.packs(companyId, signedInUserId(req)));
  });

  router.get("/companies/:companyId/credits/orders", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.set("Cache-Control", "no-store");
    res.json({ orders: await billing.orders(companyId, signedInUserId(req)) });
  });

  router.post("/companies/:companyId/credits/orders", validate(createCreditOrderSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.status(201).json(await billing.createOrder(companyId, signedInUserId(req), (req.body as { packId: string }).packId));
  });

  router.get("/companies/:companyId/credits/orders/:orderId", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.set("Cache-Control", "no-store");
    res.json(await billing.order(companyId, signedInUserId(req), req.params.orderId as string));
  });

  router.post("/companies/:companyId/credits/subscriptions", validate(createCreditSubscriptionSchema), async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.status(201).json(await billing.createSubscription(companyId, signedInUserId(req), (req.body as { planId: string }).planId));
  });

  router.get("/companies/:companyId/credits/subscriptions/:subscriptionId", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.set("Cache-Control", "no-store");
    res.json(await billing.subscription(companyId, signedInUserId(req), req.params.subscriptionId as string));
  });

  router.post("/companies/:companyId/credits/subscriptions/:subscriptionId/cancel", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    res.json(await billing.cancelSubscription(companyId, signedInUserId(req), req.params.subscriptionId as string));
  });

  /** Admins with admin.billing.read: whether the deployment configured a payment provider. */
  router.get("/instance/billing", async (req, res) => {
    assertInstancePermission(req, "admin.billing.read");
    res.set("Cache-Control", "no-store");
    res.json({ provider: billing.providerName() });
  });

  /** Instance admins: recent credit orders across every workspace. */
  router.get("/instance/credit-orders", async (req, res) => {
    assertInstancePermission(req, "admin.billing.read");
    res.set("Cache-Control", "no-store");
    res.json({ orders: await billing.instanceOrders() });
  });

  /** Instance admins: refund all or part of a paid order. Credits change only when the refund webhook arrives. */
  router.post("/instance/credit-orders/:orderId/refund", validate(creditRefundRequestSchema), async (req, res) => {
    assertInstancePermission(req, "admin.billing.refund");
    res.json(await billing.requestRefund(req.params.orderId as string, getActorInfo(req), req.body as CreditRefundRequest,
      auditContextFromRequest(req)));
  });

  /** Instance admins: provider events whose money and credits may not agree. */
  router.get("/instance/payment-events/flagged", async (req, res) => {
    assertInstancePermission(req, "admin.billing.read");
    res.set("Cache-Control", "no-store");
    res.json({ events: await billing.flaggedEvents() });
  });

  /** Instance admins: recent monthly plans across every workspace. */
  router.get("/instance/credit-subscriptions", async (req, res) => {
    assertInstancePermission(req, "admin.billing.read");
    res.set("Cache-Control", "no-store");
    res.json({ subscriptions: await billing.instanceSubscriptions() });
  });

  /**
   * The provider's webhook: no sign-in; the provider's signature over the raw
   * body is the only proof. Always answers 200 for a verified event, even one
   * it ignores, so the provider stops retrying.
   */
  router.post("/payments/webhooks/:provider", async (req, res) => {
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody;
    const outcome = await billing.handleWebhook(req.params.provider as string, rawBody, req.headers);
    res.json({ received: true, outcome });
  });

  return router;
}
