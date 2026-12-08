import type { MissionEstimate, MissionView } from "@paperclipai/shared";
import { formatCents } from "../utils";

/** Ledger values arrive as decimal strings of cents; round them for display. */
export function ledgerCents(value: string | number | null | undefined): number {
  const cents = Number(value ?? 0);
  return Number.isFinite(cents) ? Math.round(cents) : 0;
}

export function money(cents: number): string {
  return formatCents(cents);
}

/** Warn at this share of the spending limit. */
export const SPEND_WARN_RATIO = 0.8;

export type SpendLevel = "ok" | "warn" | "reached";

export function spendLevel(spentCents: number, limitCents: number, paused = false): SpendLevel {
  if (paused) return "reached";
  if (limitCents <= 0) return "ok";
  if (spentCents >= limitCents) return "reached";
  if (spentCents >= limitCents * SPEND_WARN_RATIO) return "warn";
  return "ok";
}

/** Planning plus work spend so far, in cents. */
export function totalSpentCents(mission: Pick<MissionView, "planning" | "execution">): number {
  return ledgerCents(mission.planning.spentCents) + ledgerCents(mission.execution?.spentCents);
}

/** Whether any spend shown is incomplete: still being counted, or including usage with no price. */
export function spendCaveats(mission: Pick<MissionView, "planning" | "execution">) {
  return {
    pending: mission.planning.accountingPending || mission.execution?.accountingPending === true,
    unpriced: mission.planning.includesUnpricedUsage || mission.execution?.includesUnpricedUsage === true,
  };
}

/** The estimate as a person reads it: a range, and whether it covers everything. */
export function estimateText(estimate: MissionEstimate | null): { range: string | null; partial: boolean; unavailable: boolean } {
  if (!estimate || estimate.completeness === "unavailable" || !estimate.pricedPortion) {
    return { range: null, partial: estimate?.completeness === "partial", unavailable: true };
  }
  const { lowCents, highCents } = estimate.pricedPortion;
  const range = lowCents === highCents ? money(lowCents) : `${money(lowCents)} – ${money(highCents)}`;
  return { range, partial: estimate.completeness !== "complete", unavailable: false };
}

/** The default spending limit offered when starting work: the cap, else the top of the estimate. */
export function suggestedLimitCents(mission: Pick<MissionView, "executionBudgetCapCents" | "estimate">): number {
  return mission.executionBudgetCapCents ?? mission.estimate?.pricedPortion?.highCents ?? 0;
}

/** Parses a dollar amount typed by a person into cents, or null. */
export function parseDollars(input: string): number | null {
  const cleaned = input.replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{0,2})?$/.test(cleaned)) return null;
  const cents = Math.round(Number(cleaned) * 100);
  return Number.isFinite(cents) ? cents : null;
}

/** The honest note shown wherever a spending limit is set or shown. */
export const SPEND_LIMIT_NOTE =
  "Work pauses when spending reaches your limit. A step that is already running can go a little over, and costs covered by a subscription are not counted.";
