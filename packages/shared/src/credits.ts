import { z } from "zod";

/**
 * Workspace credits (doc/plans/2026-12-09-orqestra-saas-step2-credits.md).
 * Amounts are exact: millionths of a credit ("micro-credits"), carried as
 * `bigint` on the server and as decimal strings in JSON.
 */

export const MICRO_PER_CREDIT = 1_000_000n;

export const CREDIT_LEDGER_KINDS = [
  "grant",
  "usage",
  "fee",
  "adjustment",
  // Step 6 (payments) writes these.
  "purchase",
  "plan_refill",
  "refund",
] as const;
export type CreditLedgerKind = (typeof CREDIT_LEDGER_KINDS)[number];

const nonNegativeCredits = z.number().finite().min(0).max(1_000_000_000);

/** Instance general setting `credits`: every key optional; see `resolveCreditsSettings`. */
export const creditsSettingsOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  /** What one credit is worth, in US cents of marked-up model cost. */
  creditValueUsdCents: z.number().finite().positive().max(1_000_000).optional(),
  /** List cost is multiplied by this before it becomes credits. */
  markup: z.number().finite().min(1).max(100).optional(),
  /** Credits a new personal workspace starts with. */
  signupGrantCredits: nonNegativeCredits.optional(),
  /** Credits a piece of work needs before it may start, when it has no hold of its own. */
  minimumToStartCredits: nonNegativeCredits.optional(),
  /** The most one run may spend on the platform key. */
  runCeilingCredits: nonNegativeCredits.optional(),
  /** Flat fees, in credits, for work on a workspace's own model key. */
  ownKeyFee: z.object({
    runCredits: nonNegativeCredits.optional(),
    chatReplyCredits: nonNegativeCredits.optional(),
  }).strict().optional(),
  /** Models allowed on the platform key, e.g. `openrouter/<vendor>/<model>`. */
  platformModels: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
}).strict();
export type CreditsSettingsOverride = z.infer<typeof creditsSettingsOverrideSchema>;

export interface CreditsSettings {
  enabled: boolean;
  creditValueUsdCents: number;
  markup: number;
  signupGrantCredits: number;
  minimumToStartCredits: number;
  runCeilingCredits: number;
  ownKeyFee: { runCredits: number; chatReplyCredits: number };
  platformModels: string[];
}

export const DEFAULT_CREDITS_SETTINGS: CreditsSettings = {
  enabled: false,
  creditValueUsdCents: 1,
  markup: 2,
  signupGrantCredits: 100,
  minimumToStartCredits: 5,
  runCeilingCredits: 2000,
  ownKeyFee: { runCredits: 2, chatReplyCredits: 1 },
  platformModels: [],
};

export function resolveCreditsSettings(override: CreditsSettingsOverride | undefined): CreditsSettings {
  const d = DEFAULT_CREDITS_SETTINGS;
  return {
    enabled: override?.enabled ?? d.enabled,
    creditValueUsdCents: override?.creditValueUsdCents ?? d.creditValueUsdCents,
    markup: override?.markup ?? d.markup,
    signupGrantCredits: override?.signupGrantCredits ?? d.signupGrantCredits,
    minimumToStartCredits: override?.minimumToStartCredits ?? d.minimumToStartCredits,
    runCeilingCredits: override?.runCeilingCredits ?? d.runCeilingCredits,
    ownKeyFee: {
      runCredits: override?.ownKeyFee?.runCredits ?? d.ownKeyFee.runCredits,
      chatReplyCredits: override?.ownKeyFee?.chatReplyCredits ?? d.ownKeyFee.chatReplyCredits,
    },
    platformModels: override?.platformModels ?? d.platformModels,
  };
}

/**
 * Whole or fractional credits to micro-credits. Up to six decimals are exact;
 * anything finer is rounded away from zero, so a charge is never smaller than asked.
 */
export function creditsToMicro(credits: number): bigint {
  if (!Number.isFinite(credits)) throw new RangeError("credits must be finite");
  const negative = credits < 0;
  const [whole, fraction = ""] = Math.abs(credits).toFixed(9).split(".");
  const micro = BigInt(whole!) * MICRO_PER_CREDIT + BigInt(fraction.slice(0, 6).padEnd(6, "0"));
  const rest = fraction.slice(6).replace(/0+$/, "");
  const rounded = rest.length > 0 ? micro + 1n : micro;
  return negative ? -rounded : rounded;
}

/** Micro-credits as a decimal string of credits with no trailing zeros, e.g. "12.5". */
export function formatMicroCredits(micro: bigint | string): string {
  const value = typeof micro === "string" ? BigInt(micro) : micro;
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / MICRO_PER_CREDIT;
  const fraction = (abs % MICRO_PER_CREDIT).toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** `POST /companies/:id/credits/adjustments` (instance admins). */
export const creditAdjustmentSchema = z.object({
  amountCredits: z.number().finite().min(-1_000_000_000).max(1_000_000_000)
    .refine((value) => value !== 0, "The amount must not be zero"),
  note: z.string().trim().min(1).max(500),
}).strict();
export type CreditAdjustment = z.infer<typeof creditAdjustmentSchema>;

/** `GET /companies/:id/credits`. Amounts are micro-credit decimal strings. */
export interface CompanyCreditsResponse {
  enabled: boolean;
  balanceMicro: string;
  /** What one credit is worth, in US cents of marked-up model cost. */
  creditValueUsdCents: number;
  signupGrantCredits: number;
}

export interface CreditLedgerEntryView {
  id: string;
  kind: CreditLedgerKind;
  amountMicro: string;
  issueId: string | null;
  issueTitle: string | null;
  heartbeatRunId: string | null;
  note: string | null;
  createdAt: string;
}

/** `GET /companies/:id/credits/ledger`: newest first. */
export interface CreditLedgerPage {
  entries: CreditLedgerEntryView[];
  nextCursor: string | null;
}
