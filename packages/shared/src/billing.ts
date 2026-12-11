import { z } from "zod";

/**
 * Buying credits (doc/plans/2026-12-10-orqestra-saas-step4-payments.md).
 * Prices are integers in the currency's smallest unit (paise for INR). Packs
 * and prices are instance configuration; the provider and its keys come from
 * the deployment's environment, never from these settings.
 */

export const BILLING_CURRENCIES = ["INR"] as const;
export type BillingCurrency = (typeof BILLING_CURRENCIES)[number];

export const PAYMENT_ORDER_STATUSES = ["created", "paid", "failed", "refund_pending", "refunded", "partly_refunded"] as const;
export type PaymentOrderStatus = (typeof PAYMENT_ORDER_STATUSES)[number];

export const creditPackSchema = z.object({
  /** Stable id, kept on each order: `starter`, `team-500`. */
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use lowercase letters, digits and dashes"),
  name: z.string().trim().min(1).max(60),
  /** Price in the smallest currency unit, for example 49900 for ₹499. */
  priceMinor: z.number().int().positive().max(100_000_000),
  /** Whole credits the pack adds. */
  credits: z.number().int().positive().max(100_000_000),
}).strict();
export type CreditPack = z.infer<typeof creditPackSchema>;

export const CREDIT_SUBSCRIPTION_STATUSES = ["created", "active", "halted", "cancelled", "completed"] as const;
export type CreditSubscriptionStatus = (typeof CREDIT_SUBSCRIPTION_STATUSES)[number];

/**
 * A monthly plan: each month's charge adds `credits`. The provider needs the
 * plan to exist on its side too, so `providerPlanId` names it (Razorpay:
 * `plan_…`, created in its dashboard with the same monthly price).
 */
export const creditPlanSchema = z.object({
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Use lowercase letters, digits and dashes"),
  name: z.string().trim().min(1).max(60),
  /** Monthly price in the smallest currency unit. Must equal the provider plan's amount. */
  priceMinor: z.number().int().positive().max(100_000_000),
  /** Whole credits each monthly charge adds. */
  credits: z.number().int().positive().max(100_000_000),
  providerPlanId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/, "Use the plan id from the payment provider"),
}).strict();
export type CreditPlan = z.infer<typeof creditPlanSchema>;

/** Instance general setting `billing`: every key optional; see `resolveBillingSettings`. */
export const billingSettingsOverrideSchema = z.object({
  currency: z.enum(BILLING_CURRENCIES).optional(),
  packs: z.array(creditPackSchema).max(20)
    .refine((packs) => new Set(packs.map((pack) => pack.id)).size === packs.length, "Each pack needs its own id")
    .optional(),
  plans: z.array(creditPlanSchema).max(10)
    .refine((plans) => new Set(plans.map((plan) => plan.id)).size === plans.length, "Each plan needs its own id")
    .optional(),
}).strict();
export type BillingSettingsOverride = z.infer<typeof billingSettingsOverrideSchema>;

export interface BillingSettings {
  currency: BillingCurrency;
  packs: CreditPack[];
  plans: CreditPlan[];
}

export function resolveBillingSettings(override: BillingSettingsOverride | undefined): BillingSettings {
  return { currency: override?.currency ?? "INR", packs: override?.packs ?? [], plans: override?.plans ?? [] };
}

/** `POST /companies/:companyId/credits/orders`: start buying a pack. */
export const createCreditOrderSchema = z.object({ packId: z.string().trim().min(1).max(40) }).strict();
export type CreateCreditOrder = z.infer<typeof createCreditOrderSchema>;

/** `POST /companies/:companyId/credits/subscriptions`: start a monthly plan. */
export const createCreditSubscriptionSchema = z.object({ planId: z.string().trim().min(1).max(40) }).strict();
export type CreateCreditSubscription = z.infer<typeof createCreditSubscriptionSchema>;

/** What the browser needs to open the provider's checkout for a plan. Never a secret. */
export interface CreditSubscriptionCheckout {
  subscriptionId: string;
  provider: string;
  providerSubscriptionId: string;
  publicKey: string;
  amountMinor: number;
  currency: BillingCurrency;
  credits: number;
  planName: string;
}

export interface CreditSubscriptionView {
  subscriptionId: string;
  status: CreditSubscriptionStatus;
  planId: string;
  planName: string;
  /** Credits each monthly charge adds. */
  credits: number;
  amountMinor: number;
  currency: BillingCurrency;
  /** When the current month ends: the next charge, or the end of a cancelled plan. */
  currentPeriodEnd: string | null;
  /** True once someone cancelled; the plan keeps its credits until currentPeriodEnd. */
  cancelAtPeriodEnd: boolean;
  createdAt: string;
}

/** What the browser needs to open the provider's checkout. Never a secret. */
export interface CreditOrderCheckout {
  orderId: string;
  provider: string;
  providerOrderId: string;
  /** The provider's public key id, for its checkout widget. */
  publicKey: string;
  amountMinor: number;
  currency: BillingCurrency;
  credits: number;
  packName: string;
}

export interface CreditOrderView {
  orderId: string;
  status: PaymentOrderStatus;
  packId: string;
  packName: string;
  credits: number;
  amountMinor: number;
  currency: BillingCurrency;
  createdAt: string;
  paidAt: string | null;
}

/** `GET /companies/:companyId/credits/packs`: what this person may buy here. */
export interface CreditPacksResponse {
  /** False when no provider is configured or credits are off. */
  available: boolean;
  /** False when the person may see the packs but not buy (a team member who is not an owner or admin). */
  canBuy: boolean;
  currency: BillingCurrency;
  packs: CreditPack[];
  /** Monthly plans; empty when none is configured. */
  plans: CreditPlan[];
  /** This workspace's plan while it is active or retrying a failed charge; otherwise null. */
  subscription: CreditSubscriptionView | null;
}

/** `GET /instance/billing`: whether the deployment configured a payment provider. Instance admins only. */
export interface InstanceBillingStatus {
  /** The provider's name, or null when none is configured or its keys are missing. */
  provider: string | null;
}

/** `GET /instance/credit-orders`: recent orders across workspaces. Instance admins only. */
export interface InstanceCreditOrderRow extends CreditOrderView {
  companyId: string;
  companyName: string;
  buyerEmail: string | null;
  refundedMinor: number;
}

/** `GET /instance/credit-subscriptions`: monthly plans across workspaces. Instance admins only. */
export interface InstanceCreditSubscriptionRow extends CreditSubscriptionView {
  companyId: string;
  companyName: string;
  buyerEmail: string | null;
}

/** `POST /instance/credit-orders/:orderId/refund`: an instance admin refunds all or part of a paid order. */
export const creditRefundRequestSchema = z.object({
  /** Smallest currency unit. Omit to refund what is left of the order. */
  amountMinor: z.number().int().positive().max(100_000_000).optional(),
  note: z.string().trim().min(1).max(500),
}).strict();
export type CreditRefundRequest = z.infer<typeof creditRefundRequestSchema>;

/** Webhook outcomes an admin should look at: the money and the credits may not agree. */
export const FLAGGED_PAYMENT_OUTCOMES = ["amount_mismatch", "unmatched_refund", "refund_failed"] as const;
export type FlaggedPaymentOutcome = (typeof FLAGGED_PAYMENT_OUTCOMES)[number];

/** `GET /instance/payment-events/flagged`: provider events that need a person. Instance admins only. */
export interface InstancePaymentEventRow {
  id: string;
  provider: string;
  providerEventId: string;
  type: string;
  outcome: FlaggedPaymentOutcome;
  companyId: string | null;
  companyName: string | null;
  orderId: string | null;
  subscriptionId: string | null;
  receivedAt: string;
}
