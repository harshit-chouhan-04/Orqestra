import type { PaymentProvider } from "./provider.js";
import { razorpayFromEnv } from "./razorpay.js";

export type { PaymentEvent, PaymentProvider } from "./provider.js";
export { PaymentProviderError } from "./provider.js";

/**
 * The provider the deployment chose in `PAPERCLIP_PAYMENTS_PROVIDER`, with its
 * keys, or null when none is set or its keys are missing. Core names no
 * default provider.
 */
export function paymentProviderFromEnv(env: Record<string, string | undefined> = process.env): PaymentProvider | null {
  switch (env.PAPERCLIP_PAYMENTS_PROVIDER?.trim().toLowerCase()) {
    case "razorpay":
      return razorpayFromEnv(env);
    default:
      return null;
  }
}
