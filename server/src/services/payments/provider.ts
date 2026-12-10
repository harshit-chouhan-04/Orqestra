/**
 * The payments boundary (doc/plans/2026-12-10-orqestra-saas-step4-payments.md).
 * Billing code talks only to this interface. Each provider is one adapter file
 * that alone knows its API, field names and signature scheme. The deployment
 * picks the provider and supplies its keys through the environment.
 */

export interface ProviderOrder {
  providerOrderId: string;
}

export interface CreateOrderInput {
  /** Smallest currency unit, for example paise. */
  amountMinor: number;
  currency: string;
  /** Our order id; the provider echoes it back. */
  receipt: string;
  notes: Record<string, string>;
}

export type PaymentEvent =
  | { kind: "payment.succeeded"; eventId: string; providerOrderId: string; providerPaymentId: string; amountMinor: number; currency: string }
  | { kind: "payment.failed"; eventId: string; providerOrderId: string; providerPaymentId: string }
  | { kind: "refund.succeeded"; eventId: string; providerPaymentId: string; providerRefundId: string; amountMinor: number }
  /** A refund the provider could not make. No credits change. */
  | { kind: "refund.failed"; eventId: string; providerPaymentId: string; providerRefundId: string }
  /** A monthly plan's charge went through. Credits follow once per providerPaymentId. */
  | { kind: "subscription.charged"; eventId: string; providerSubscriptionId: string; providerPaymentId: string; amountMinor: number; currency: string; currentPeriodEnd: Date | null }
  /** A monthly plan changed state without a charge. */
  | { kind: "subscription.updated"; eventId: string; providerSubscriptionId: string; status: "active" | "halted" | "cancelled" | "completed"; currentPeriodEnd: Date | null }
  | { kind: "ignored"; eventId: string; type: string };

export interface PaymentProvider {
  /** Lowercase name stored on each order and event: `razorpay`. */
  readonly name: string;
  /** Public key id the checkout widget needs. Never a secret. */
  readonly publicKey: string;
  createOrder(input: CreateOrderInput): Promise<ProviderOrder>;
  refund(input: { providerPaymentId: string; amountMinor: number; notes: Record<string, string> }): Promise<{ providerRefundId: string }>;
  /** Start a monthly subscription to a plan that exists on the provider's side. */
  createSubscription(input: { providerPlanId: string; notes: Record<string, string> }): Promise<{ providerSubscriptionId: string }>;
  /** Stop renewing at the end of the current month. */
  cancelSubscription(providerSubscriptionId: string): Promise<void>;
  /** True only when `rawBody` carries a valid signature in `headers`. */
  verifyWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): boolean;
  /** Normalized events in a verified body. An unknown type becomes `ignored`. */
  parseWebhook(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): PaymentEvent;
}

/** Raised when the provider refuses or cannot be reached. The message is safe to show. */
export class PaymentProviderError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
    this.name = "PaymentProviderError";
  }
}
