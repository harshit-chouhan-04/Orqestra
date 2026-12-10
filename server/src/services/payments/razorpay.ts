import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { PaymentProviderError, type PaymentEvent, type PaymentProvider } from "./provider.js";

/**
 * Razorpay. The only file that knows its API: orders and refunds over its REST
 * API with basic auth, and webhooks signed with HMAC-SHA256 of the raw body
 * (`X-Razorpay-Signature`), each carrying `X-Razorpay-Event-Id`.
 */

type Env = Record<string, string | undefined>;
type Headers = Record<string, string | string[] | undefined>;

const DEFAULT_BASE_URL = "https://api.razorpay.com/v1";
const TIMEOUT_MS = 20_000;
/** Monthly charges before Razorpay ends a subscription on its own: ten years. */
const SUBSCRIPTION_MONTHS = 120;

const SUBSCRIPTION_STATUS: Record<string, "active" | "halted" | "cancelled" | "completed"> = {
  "subscription.activated": "active",
  "subscription.resumed": "active",
  "subscription.pending": "halted",
  "subscription.halted": "halted",
  "subscription.cancelled": "cancelled",
  "subscription.completed": "completed",
};

function periodEnd(seconds: unknown): Date | null {
  return typeof seconds === "number" && seconds > 0 ? new Date(seconds * 1000) : null;
}

function readSecret(env: Env, name: string): string | null {
  const direct = env[name]?.trim();
  if (direct) return direct;
  const file = env[`${name}_FILE`]?.trim();
  if (!file) return null;
  try {
    return readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

function header(headers: Headers, name: string): string | null {
  const value = headers[name.toLowerCase()];
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

interface RazorpayConfig {
  keyId: string;
  keySecret: string;
  webhookSecret: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

/** Null unless the key id, key secret and webhook secret are all set. */
export function razorpayFromEnv(env: Env, fetchImpl?: typeof fetch): PaymentProvider | null {
  const keyId = readSecret(env, "PAPERCLIP_RAZORPAY_KEY_ID");
  const keySecret = readSecret(env, "PAPERCLIP_RAZORPAY_KEY_SECRET");
  const webhookSecret = readSecret(env, "PAPERCLIP_RAZORPAY_WEBHOOK_SECRET");
  if (!keyId || !keySecret || !webhookSecret) return null;
  return razorpayProvider({ keyId, keySecret, webhookSecret, baseUrl: env.PAPERCLIP_RAZORPAY_BASE_URL?.trim() || DEFAULT_BASE_URL, fetchImpl });
}

export function razorpaySignature(rawBody: Buffer | string, secret: string): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export function razorpayProvider(config: RazorpayConfig): PaymentProvider {
  const doFetch = config.fetchImpl ?? fetch;
  const auth = `Basic ${Buffer.from(`${config.keyId}:${config.keySecret}`).toString("base64")}`;

  async function call(path: string, body: unknown): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await doFetch(`${config.baseUrl}${path}`, {
        method: "POST",
        headers: { Authorization: auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      throw new PaymentProviderError("Couldn't reach the payment provider. Try again.");
    }
    const json = await res.json().catch(() => null) as Record<string, unknown> | null;
    if (!res.ok || !json) {
      const error = json?.error as { description?: unknown } | undefined;
      const description = typeof error?.description === "string" ? error.description : null;
      throw new PaymentProviderError(description ?? `The payment provider refused the request (${res.status}).`, res.status);
    }
    return json;
  }

  return {
    name: "razorpay",
    publicKey: config.keyId,

    async createOrder(input) {
      const order = await call("/orders", {
        amount: input.amountMinor, currency: input.currency, receipt: input.receipt, notes: input.notes,
      });
      if (typeof order.id !== "string") throw new PaymentProviderError("The payment provider returned no order id.");
      return { providerOrderId: order.id };
    },

    async refund(input) {
      const refund = await call(`/payments/${encodeURIComponent(input.providerPaymentId)}/refund`, {
        amount: input.amountMinor, notes: input.notes,
      });
      if (typeof refund.id !== "string") throw new PaymentProviderError("The payment provider returned no refund id.");
      return { providerRefundId: refund.id };
    },

    async createSubscription(input) {
      const subscription = await call("/subscriptions", {
        plan_id: input.providerPlanId, total_count: SUBSCRIPTION_MONTHS, customer_notify: 1, notes: input.notes,
      });
      if (typeof subscription.id !== "string") throw new PaymentProviderError("The payment provider returned no subscription id.");
      return { providerSubscriptionId: subscription.id };
    },

    async cancelSubscription(providerSubscriptionId) {
      await call(`/subscriptions/${encodeURIComponent(providerSubscriptionId)}/cancel`, { cancel_at_cycle_end: 1 });
    },

    verifyWebhook(rawBody, headers) {
      const given = header(headers, "x-razorpay-signature");
      if (!given || !/^[0-9a-f]{64}$/i.test(given)) return false;
      const expected = Buffer.from(razorpaySignature(rawBody, config.webhookSecret), "hex");
      return timingSafeEqual(expected, Buffer.from(given, "hex"));
    },

    parseWebhook(rawBody, headers): PaymentEvent {
      const body = JSON.parse(rawBody.toString("utf8")) as {
        event?: string;
        payload?: {
          payment?: { entity?: { id?: string; order_id?: string; amount?: number; currency?: string } };
          refund?: { entity?: { id?: string; payment_id?: string; amount?: number } };
          subscription?: { entity?: { id?: string; current_end?: number } };
        };
      };
      const type = body.event ?? "unknown";
      // Razorpay sends the id in a header; fall back to a hash so a replay of the same body still matches.
      const eventId = header(headers, "x-razorpay-event-id") ?? `body:${razorpaySignature(rawBody, "event-id")}`;
      const payment = body.payload?.payment?.entity;
      const refund = body.payload?.refund?.entity;
      const subscription = body.payload?.subscription?.entity;
      if (subscription?.id) {
        const currentPeriodEnd = periodEnd(subscription.current_end);
        if (type === "subscription.charged" && payment?.id && typeof payment.amount === "number" && payment.currency) {
          return {
            kind: "subscription.charged", eventId, providerSubscriptionId: subscription.id, providerPaymentId: payment.id,
            amountMinor: payment.amount, currency: payment.currency, currentPeriodEnd,
          };
        }
        const status = SUBSCRIPTION_STATUS[type];
        if (status) return { kind: "subscription.updated", eventId, providerSubscriptionId: subscription.id, status, currentPeriodEnd };
      }
      if ((type === "payment.captured" || type === "order.paid") && payment?.id && payment.order_id
        && typeof payment.amount === "number" && payment.currency) {
        return {
          kind: "payment.succeeded", eventId, providerOrderId: payment.order_id, providerPaymentId: payment.id,
          amountMinor: payment.amount, currency: payment.currency,
        };
      }
      if (type === "payment.failed" && payment?.id && payment.order_id) {
        return { kind: "payment.failed", eventId, providerOrderId: payment.order_id, providerPaymentId: payment.id };
      }
      if (type === "refund.processed" && refund?.id && refund.payment_id && typeof refund.amount === "number") {
        return { kind: "refund.succeeded", eventId, providerPaymentId: refund.payment_id, providerRefundId: refund.id, amountMinor: refund.amount };
      }
      if (type === "refund.failed" && refund?.id && refund.payment_id) {
        return { kind: "refund.failed", eventId, providerPaymentId: refund.payment_id, providerRefundId: refund.id };
      }
      return { kind: "ignored", eventId, type };
    },
  };
}
