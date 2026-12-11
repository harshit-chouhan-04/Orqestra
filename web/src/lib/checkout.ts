import type { CreditOrderCheckout, CreditSubscriptionCheckout } from "@paperclipai/shared";

/**
 * Opens the payment provider's own checkout for an order or a monthly plan. Card and UPI details
 * go to the provider, never to Orqestra. Resolves when the person finishes or
 * closes it; credits still arrive only through the provider's webhook.
 */
export type CheckoutResult = "paid" | "closed";

interface RazorpayOptions {
  key: string;
  amount?: number;
  currency?: string;
  /** A one-off order, or… */
  order_id?: string;
  /** …a monthly plan: the provider takes the plan's amount. */
  subscription_id?: string;
  name: string;
  description: string;
  prefill?: { name?: string; email?: string };
  handler: () => void;
  modal: { ondismiss: () => void };
}
interface RazorpayInstance {
  open: () => void;
}
declare global {
  interface Window {
    Razorpay?: new (options: RazorpayOptions) => RazorpayInstance;
  }
}

const RAZORPAY_SCRIPT = "https://checkout.razorpay.com/v1/checkout.js";

function loadScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${src}"]`);
    if (existing?.dataset.loaded === "true") return resolve();
    const script = existing ?? document.createElement("script");
    script.addEventListener("load", () => { script.dataset.loaded = "true"; resolve(); }, { once: true });
    script.addEventListener("error", () => reject(new Error("The payment page couldn't load. Check your connection and try again.")), { once: true });
    if (!existing) {
      script.src = src;
      script.async = true;
      document.head.appendChild(script);
    }
  });
}

export class CheckoutError extends Error {}

export async function openCheckout(
  checkout: CreditOrderCheckout | CreditSubscriptionCheckout,
  who: { name?: string | null; email?: string | null },
): Promise<CheckoutResult> {
  if (checkout.provider !== "razorpay") throw new CheckoutError("This payment provider isn't supported yet.");
  if (!window.Razorpay) {
    try {
      await loadScript(RAZORPAY_SCRIPT);
    } catch (error) {
      throw new CheckoutError((error as Error).message);
    }
  }
  const Razorpay = window.Razorpay;
  if (!Razorpay) throw new CheckoutError("The payment page couldn't load. Try again.");
  return new Promise<CheckoutResult>((resolve, reject) => {
    const credits = checkout.credits.toLocaleString("en-IN");
    const target = "providerSubscriptionId" in checkout
      ? { subscription_id: checkout.providerSubscriptionId, description: `${checkout.planName} plan · ${credits} credits a month` }
      : {
        amount: checkout.amountMinor, currency: checkout.currency, order_id: checkout.providerOrderId,
        description: `${checkout.packName} · ${credits} credits`,
      };
    const instance = new Razorpay({
      key: checkout.publicKey,
      ...target,
      name: "Orqestra",
      prefill: { name: who.name ?? undefined, email: who.email ?? undefined },
      handler: () => resolve("paid"),
      modal: { ondismiss: () => resolve("closed") },
    });
    // Razorpay lets the person retry inside its window after a failed attempt,
    // so only a success or closing the window ends the checkout.
    try {
      instance.open();
    } catch {
      reject(new CheckoutError("The payment page couldn't open. Try again."));
    }
  });
}

/** ₹499 for 49900 paise. */
export function formatPrice(amountMinor: number, currency: string): string {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency, maximumFractionDigits: amountMinor % 100 === 0 ? 0 : 2 })
    .format(amountMinor / 100);
}
