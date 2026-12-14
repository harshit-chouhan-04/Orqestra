import type { ReactNode } from "react";
import type { AdminPaymentEventRow } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import type { DataTableColumn } from "@/components/DataTable";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";
import { labelFor, PAYMENT_EVENT_OUTCOME_LABEL } from "@/lib/admin-status";
import { formatDateTime, formatNumber } from "@/lib/utils";

/** Shared pieces of the Money and Platform → Models pages. */

function currencyLocale(currency: string): string {
  return currency.toUpperCase() === "INR" ? "en-IN" : "en-US";
}

/**
 * An amount in minor units (paise, cents) in its own currency. Whole amounts
 * drop the fraction: ₹499, ₹499.50. A code Intl doesn't accept still reads.
 */
export function formatMoney(amountMinor: number, currency: string): string {
  const major = amountMinor / 100;
  const fractionDigits = amountMinor % 100 === 0 ? 0 : 2;
  try {
    return new Intl.NumberFormat(currencyLocale(currency), {
      style: "currency",
      currency: currency.toUpperCase(),
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    }).format(major);
  } catch {
    return `${currency.toUpperCase()} ${major.toLocaleString("en-US", { minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits })}`;
  }
}

/** The symbol a currency is written with (₹, $), or its code. */
export function currencySymbol(currency: string): string {
  try {
    const part = new Intl.NumberFormat(currencyLocale(currency), { style: "currency", currency: currency.toUpperCase() })
      .formatToParts(0)
      .find((item) => item.type === "currency");
    return part?.value ?? currency.toUpperCase();
  } catch {
    return currency.toUpperCase();
  }
}

/** US dollars per million tokens, as the price list gives them. */
export function formatUsdPerMillion(value: number): string {
  return value.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

/** US cents that may be a fraction (a credit can be worth less than a cent). */
export function formatFractionalCents(cents: number): string {
  return (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

/** Credits from a decimal string, up to four decimals. `signed` adds + to gains; losses use a true minus sign. */
export function formatCredits(credits: string | number, signed = false): string {
  const value = typeof credits === "number" ? credits : Number(credits);
  if (!Number.isFinite(value)) return String(credits);
  const text = formatNumber(Math.abs(value), { maximumFractionDigits: 4 });
  if (value < 0) return `−${text}`;
  return signed && value > 0 ? `+${text}` : text;
}

/** How a figure moved against the period of equal length just before. */
export function changeVsPrevious(current: number, previous: number): string {
  if (previous === 0) return "None in the previous period";
  if (current === previous) return "Same as the previous period";
  const percent = Math.round((Math.abs(current - previous) / previous) * 100);
  const shown = percent === 0 ? "under 1%" : `${formatNumber(percent)}%`;
  return `${current > previous ? "Up" : "Down"} ${shown} on the previous period`;
}

/** A row of pressable choices: one is on at a time. */
export function ChoiceChips<T extends string>({ label, value, options, onChange }: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-xs text-muted-foreground" aria-hidden>{label}</span>
      <div role="group" aria-label={label} className="flex flex-wrap gap-1">
        {options.map((option) => (
          <Button
            key={option.value}
            type="button"
            size="sm"
            variant={option.value === value ? "default" : "outline"}
            aria-pressed={option.value === value}
            onClick={() => onChange(option.value)}
          >
            {option.label}
          </Button>
        ))}
      </div>
    </div>
  );
}

/** A person, linked to their admin page when the viewer may open it. Never a bare id when a name or email exists. */
export function BuyerLink({ buyer, linked }: { buyer: { userId: string; name: string | null; email: string | null }; linked: boolean }) {
  const name = buyer.name ?? buyer.email ?? "Unnamed person";
  const content = (
    <>
      <span>{name}</span>
      {buyer.name && buyer.email ? <span className="block text-xs text-muted-foreground">{buyer.email}</span> : null}
    </>
  );
  if (!linked) return <span>{content}</span>;
  return <Link to={`/admin/users/${encodeURIComponent(buyer.userId)}`} className="underline-offset-4 hover:underline">{content}</Link>;
}

/** A page that didn't load: what went wrong, a retry and a way back. */
export function PageError({ error, action, backTo, backLabel, onRetry }: {
  error: unknown;
  action: string;
  backTo?: string;
  backLabel?: string;
  onRetry: () => void;
}) {
  const description = describeError(error, { action });
  return (
    <div role="alert" className="flex flex-col items-start gap-2 rounded-md border border-border p-4">
      <p className="text-sm font-medium">{description.title}</p>
      <p className="text-sm text-muted-foreground">{description.body}</p>
      <div className="flex gap-2">
        <Button size="sm" variant="outline" onClick={onRetry}>Try again</Button>
        {backTo ? <Button size="sm" variant="ghost" asChild><Link to={backTo}>{backLabel}</Link></Button> : null}
      </div>
    </div>
  );
}

/** Secondary text: a missing value said in words. */
export function Muted({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground">{children}</span>;
}

/** Provider events as metadata only: the payload is never shown. */
export const PAYMENT_EVENT_COLUMNS: readonly DataTableColumn<AdminPaymentEventRow>[] = [
  { id: "type", header: "Event", mono: true, hideable: false, cell: (row) => row.type },
  { id: "outcome", header: "What happened", cell: (row) => labelFor(PAYMENT_EVENT_OUTCOME_LABEL, row.outcome) },
  { id: "received", header: "Received", mono: true, cell: (row) => formatDateTime(row.receivedAt) },
  { id: "eventId", header: "Provider event ID", mono: true, defaultHidden: true, cell: (row) => row.providerEventId },
];
