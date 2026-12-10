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

/** Instance general setting `billing`: every key optional; see `resolveBillingSettings`. */
export const billingSettingsOverrideSchema = z.object({
  currency: z.enum(BILLING_CURRENCIES).optional(),
  packs: z.array(creditPackSchema).max(20)
    .refine((packs) => new Set(packs.map((pack) => pack.id)).size === packs.length, "Each pack needs its own id")
    .optional(),
}).strict();
export type BillingSettingsOverride = z.infer<typeof billingSettingsOverrideSchema>;

export interface BillingSettings {
  currency: BillingCurrency;
  packs: CreditPack[];
}

export function resolveBillingSettings(override: BillingSettingsOverride | undefined): BillingSettings {
  return { currency: override?.currency ?? "INR", packs: override?.packs ?? [] };
}

/** `POST /companies/:companyId/credits/orders`: start buying a pack. */
export const createCreditOrderSchema = z.object({ packId: z.string().trim().min(1).max(40) }).strict();
export type CreateCreditOrder = z.infer<typeof createCreditOrderSchema>;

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
