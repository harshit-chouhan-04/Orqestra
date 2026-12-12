import { MICRO_PER_CREDIT, type CompanyCreditsResponse, type CreditLedgerEntryView, type CreditLedgerKind } from "@paperclipai/shared";

/** Whole credits for display, rounded down, with thousands separators: "1,240". */
export function formatCredits(micro: string | bigint): string {
  const value = typeof micro === "string" ? BigInt(micro) : micro;
  return Number(value / MICRO_PER_CREDIT).toLocaleString("en-US");
}

/**
 * A history amount with its sign and at most two decimals: "+100", "−2.35".
 * Rounded away from zero, so a charge never looks smaller than it was.
 */
export function formatCreditChange(micro: string): string {
  const value = BigInt(micro);
  const negative = value < 0n;
  const hundredths = ((negative ? -value : value) + 9_999n) / 10_000n;
  const whole = Number(hundredths / 100n).toLocaleString("en-US");
  const cents = hundredths % 100n;
  const shown = cents === 0n ? whole : `${whole}.${cents.toString().padStart(2, "0")}`;
  return `${negative ? "−" : "+"}${shown}`;
}

/** Credits a request used, in whole credits rounded up: "Used 37 credits". */
/** `rounds`: a request with follow-up rounds counts credits across all of them (M3). */
export function creditsUsedText(micro: string, rounds = 1): string {
  const value = BigInt(micro);
  const whole = (value + MICRO_PER_CREDIT - 1n) / MICRO_PER_CREDIT;
  return `Used ${Number(whole).toLocaleString("en-US")} ${whole === 1n ? "credit" : "credits"}${rounds > 1 ? " across all rounds" : ""}`;
}

/** Low when below 20 credits, or below 10% of the starting grant when that is larger. */
export function isLowBalance(credits: Pick<CompanyCreditsResponse, "balanceMicro" | "signupGrantCredits">): boolean {
  const threshold = Math.max(20, credits.signupGrantCredits * 0.1);
  return BigInt(credits.balanceMicro) < BigInt(Math.ceil(threshold)) * MICRO_PER_CREDIT;
}

export const CREDIT_KIND_LABEL: Record<CreditLedgerKind, string> = {
  grant: "Credits added",
  usage: "Used",
  fee: "Fee",
  adjustment: "Adjusted",
  purchase: "Bought",
  plan_refill: "Monthly credits",
  refund: "Refund",
  transfer_out: "Moved to a team",
  transfer_in: "Moved in",
};

/** Charges for work outside an agent's run, named for what the person saw happen. */
const SERVICE_USAGE_LABEL: Record<string, string> = {
  fast_response: "Quick reply",
  decision: "Decision",
  responsibility_summary: "Summary",
  prompt_injection: "Safety check",
  chat: "Chat reply",
};

/** One history line: "Used on “Launch post”", "Quick reply on “Launch post”", "Credits added". */
export function creditEntryTitle(entry: Pick<CreditLedgerEntryView, "kind" | "usageKind" | "issueTitle">): string {
  const label = (entry.kind === "usage" && entry.usageKind && SERVICE_USAGE_LABEL[entry.usageKind]) || CREDIT_KIND_LABEL[entry.kind];
  return entry.issueTitle ? `${label} on “${entry.issueTitle}”` : label;
}

/** "1 credit = $0.01" for the configured value. Not "of model cost": the markup applies first. */
export function creditValueLine(creditValueUsdCents: number): string {
  const dollars = (creditValueUsdCents / 100).toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 4 });
  return `1 credit = ${dollars}`;
}
