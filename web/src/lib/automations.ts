import type { AutomationDraft, AutomationDraftEstimate, DesignerAutomationState } from "@paperclipai/shared";

/** When an automation runs, in words. */
export function scheduleText(trigger: AutomationDraft["trigger"]): string {
  return trigger.kind === "schedule" ? trigger.label || trigger.cron : "Only when you run it";
}

const credits = (value: number) => `${value} ${value === 1 ? "credit" : "credits"}`;

/** What one run is likely to cost, and how often it runs. */
export function estimateText(estimate: AutomationDraftEstimate): string {
  let text: string;
  if (estimate.ownKey) text = `Uses your OpenRouter key, ${credits(estimate.ownKeyRunCredits)} a run`;
  else if (estimate.lowCredits === null || estimate.highCredits === null) text = "Costs credits for what each run uses";
  else if (estimate.lowCredits === estimate.highCredits) text = `About ${credits(estimate.lowCredits)} a run`;
  else text = `About ${estimate.lowCredits}–${credits(estimate.highCredits)} a run`;
  if (estimate.runsPerMonth) text += `, about ${estimate.runsPerMonth} ${estimate.runsPerMonth === 1 ? "run" : "runs"} a month`;
  return text;
}

export const AUTOMATION_STATE_LABEL: Record<DesignerAutomationState, string> = {
  tried: "Not approved",
  active: "On",
  paused: "Paused",
  archived: "Deleted",
};

/** A run's routine status, in words. */
export function runStatusText(status: string): string {
  if (status === "completed") return "Finished";
  if (status === "failed") return "Didn't finish";
  if (status === "issue_created" || status === "received") return "Running";
  if (status === "skipped" || status === "coalesced") return "Skipped";
  return status;
}

export function formatWhen(iso: string): string {
  return new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}
