import { z } from "zod";
import { centsToUnits, MONEY_SCALE, type MoneyInput } from "./money.js";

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
  // Moving credits from a personal workspace into a team (SaaS step 3): one of
  // each, written together under the same idempotency key.
  "transfer_out",
  "transfer_in",
] as const;
export type CreditLedgerKind = (typeof CREDIT_LEDGER_KINDS)[number];

/**
 * Who paid for a cost row (`cost_events.paid_by`). Only `platform` (Orqestra's
 * own model key) is charged in credits; the server sets it, never the reporter.
 */
export const COST_PAID_BY = ["platform", "workspace", "subscription", "unknown"] as const;
export type CostPaidBy = (typeof COST_PAID_BY)[number];

/** The rate a charge used, kept on its ledger entry so later changes never rewrite history. */
export interface CreditRate {
  markup: number;
  creditValueUsdCents: number;
}

const RATE_SCALE = 1_000_000n;

function rateUnits(value: number): bigint {
  return BigInt(Math.round(value * Number(RATE_SCALE)));
}

/**
 * Micro-credits for a model cost in US cents: cost × markup ÷ credit value.
 * Exact integer arithmetic, rounded up to a whole micro-credit, never down.
 */
export function costCentsToCreditMicro(costCents: MoneyInput, rate: CreditRate): bigint {
  const units = centsToUnits(costCents);
  if (units < 0n) throw new RangeError("cost must not be negative");
  const value = rateUnits(rate.creditValueUsdCents);
  if (value <= 0n) throw new RangeError("credit value must be positive");
  const numerator = units * rateUnits(rate.markup) * MICRO_PER_CREDIT;
  const denominator = value * MONEY_SCALE;
  return (numerator + denominator - 1n) / denominator;
}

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

/**
 * `POST /companies/:companyId/credits/transfers`: move credits from the
 * caller's personal workspace (`:companyId`) into a team they belong to.
 * `requestId` makes a retry safe: the same id never moves credits twice.
 */
export const creditTransferSchema = z.object({
  toCompanyId: z.string().uuid(),
  amountCredits: z.number().finite().positive().max(1_000_000_000),
  requestId: z.string().uuid(),
}).strict();
export type CreditTransfer = z.infer<typeof creditTransferSchema>;

export interface CreditTransferResponse {
  fromBalanceMicro: string;
  toBalanceMicro: string;
  /** False when this `requestId` had already moved the credits. */
  moved: boolean;
}

/** `GET /companies/:id/credits`. Amounts are micro-credit decimal strings. */
export interface CompanyCreditsResponse {
  enabled: boolean;
  balanceMicro: string;
  /** What one credit is worth, in US cents of marked-up model cost. */
  creditValueUsdCents: number;
  signupGrantCredits: number;
  /**
   * Whether work on Orqestra's key can start now: the balance, less work already
   * holding credits, covers the minimum to start. Always true while credits are off
   * and for team workspaces, which run on their own keys.
   */
  canStart: boolean;
}

/**
 * `GET /companies/:id/model-key`: the workspace's own OpenRouter key, if any.
 * Adding and removing it use the AI connection routes; this only reads it.
 */
export interface WorkspaceModelKeyResponse {
  key: null | {
    connectionId: string;
    name: string;
    /** `refused` once OpenRouter turned the key down; work stops until it is replaced. */
    status: "ok" | "refused";
    message: string | null;
    addedAt: string;
  };
  /** Credits charged for each run on the workspace's key, while credits are on. */
  runFeeCredits: number;
  creditsEnabled: boolean;
}

/** `GET /instance/workspaces`: one workspace on the instance, for the admin app's home. */
export interface InstanceWorkspaceRow {
  companyId: string;
  name: string;
  issuePrefix: string;
  /** `personal`: a person's own workspace. `team`: one a person created to work with others. `company`: one an admin created. */
  kind: "personal" | "team" | "company";
  status: string;
  /** The personal owner, or the earliest active owner of a team. */
  owner: { name: string; email: string } | null;
  balanceMicro: string;
  requestCount: number;
  /** Active people in it. */
  memberCount: number;
  createdAt: string;
}

export interface CreditLedgerEntryView {
  id: string;
  kind: CreditLedgerKind;
  amountMicro: string;
  issueId: string | null;
  issueTitle: string | null;
  heartbeatRunId: string | null;
  /** For usage: what the model cost was for (`agent`, `fast_response`, `decision`, ...). */
  usageKind: string | null;
  note: string | null;
  createdAt: string;
}

/** `GET /companies/:id/credits/ledger`: newest first. */
export interface CreditLedgerPage {
  entries: CreditLedgerEntryView[];
  nextCursor: string | null;
}

/**
 * An agent runs on Orqestra's own model key, through the platform inference
 * proxy, when its runtime configuration says `platformInference: true`.
 */
export function isAgentUsingPlatformInference(runtimeConfig: unknown): boolean {
  return Boolean(runtimeConfig && typeof runtimeConfig === "object" && !Array.isArray(runtimeConfig)
    && (runtimeConfig as Record<string, unknown>).platformInference === true);
}

/** Where runs on the platform key send their model calls (an internal server route). */
export const PLATFORM_INFERENCE_PROXY_PATH = "/api/internal/platform-inference/v1";
