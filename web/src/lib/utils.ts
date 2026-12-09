export { cn } from "@paperclipai/ui-kit/utils";

/** Cents as money, "$12.34". An odd currency code stays readable instead of throwing. */
export function formatCents(cents: number, currency = "USD"): string {
  if (!/^[a-z]{3}$/i.test(currency)) {
    return `${currency} ${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
