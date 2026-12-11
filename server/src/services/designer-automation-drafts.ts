import {
  CONNECTABLE_APP_DEFINITIONS,
  MICRO_PER_CREDIT,
  costCentsToCreditMicro,
  type AutomationDraft,
  type AutomationDraftApp,
  type AutomationDraftEstimate,
  type AutomationDraftInput,
  type AutomationEffort,
  type CreditsSettings,
} from "@paperclipai/shared";
import { nodeTokenProfile } from "../modules/missions/domain/estimator.js";
import { validateCron } from "./cron.js";
import { pricePlatformCall } from "./platform-inference-meter.js";
import { nextCronTickInTimeZone } from "./routines.js";

/**
 * Checking and pricing automation drafts from the Designer
 * (doc/plans/2026-12-11-orqestra-saas-automations.md). Pure apart from the
 * clock: the chat service stores what passes.
 */

/** A step's effort, as a mission node's effort size: one run of one agent. */
const EFFORT_SIZE = { small: "S", medium: "M", large: "L" } as const satisfies Record<AutomationEffort, string>;
/** The spread the mission estimator uses around its expected cost. */
const LOW_FACTOR = 0.6;
const HIGH_FACTOR = 1.8;
const SCHEDULE_SAMPLE_DAYS = 7;

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

/** Finds an app by catalog slug or name, ignoring case and spacing. */
export function resolveDraftApp(name: string): AutomationDraftApp {
  const wanted = name.trim().toLowerCase().replace(/[\s_-]+/g, "");
  const match = CONNECTABLE_APP_DEFINITIONS.find((app) =>
    app.slug.toLowerCase().replace(/[\s_-]+/g, "") === wanted || app.name.toLowerCase().replace(/[\s_-]+/g, "") === wanted);
  return match ? { name: match.name, slug: match.slug } : { name: name.trim(), slug: null };
}

export type DraftCheck =
  | { ok: true; draft: Omit<AutomationDraft, "estimate">; runsPerMonth: number | null }
  | { ok: false; errors: string[] };

/**
 * Checks what the Designer proposed. A schedule must parse, be in a real time
 * zone, and run no more often than `minIntervalMinutes`.
 */
export function checkAutomationDraft(
  input: AutomationDraftInput,
  options: { timezone: string; minIntervalMinutes: number; now: Date },
): DraftCheck {
  const errors: string[] = [];
  let trigger: AutomationDraft["trigger"] = { kind: "manual" };
  let runsPerMonth: number | null = null;
  if (input.trigger.kind === "schedule") {
    const timezone = isValidTimeZone(options.timezone) ? options.timezone : "UTC";
    const cron = input.trigger.cron.trim().replace(/\s+/g, " ");
    const cronError = validateCron(cron);
    if (cronError) errors.push(`The cron expression "${cron}" is not valid: ${cronError}.`);
    else {
      const ticks: Date[] = [];
      const end = options.now.getTime() + SCHEDULE_SAMPLE_DAYS * 24 * 60 * 60 * 1000;
      let cursor = options.now;
      // Enough ticks to see the pace; a schedule more often than allowed stops early.
      while (ticks.length < 24 * SCHEDULE_SAMPLE_DAYS + 1) {
        const next = nextCronTickInTimeZone(cron, timezone, cursor);
        if (!next) break;
        const previous = ticks.at(-1);
        if (previous && next.getTime() - previous.getTime() < options.minIntervalMinutes * 60_000) {
          errors.push(`The schedule runs more often than once every ${options.minIntervalMinutes} minutes. Choose a slower schedule.`);
          break;
        }
        ticks.push(next);
        if (next.getTime() > end) break;
        cursor = next;
      }
      if (ticks.length === 0) errors.push(`The schedule "${cron}" never runs. Choose one that does.`);
      const inWindow = ticks.filter((tick) => tick.getTime() <= end).length;
      runsPerMonth = Math.round((inWindow * 30) / SCHEDULE_SAMPLE_DAYS);
      trigger = { kind: "schedule", cron, timezone, label: input.trigger.label.trim() };
    }
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    runsPerMonth,
    draft: {
      name: input.name.trim(),
      summary: input.summary.trim(),
      trigger,
      steps: input.steps.map((step) => ({
        title: step.title.trim(),
        instructions: step.instructions.trim(),
        effort: step.effort,
        apps: dedupeApps(step.apps.map(resolveDraftApp)),
      })),
      instructions: input.instructions.trim(),
    },
  };
}

function dedupeApps(apps: AutomationDraftApp[]): AutomationDraftApp[] {
  const seen = new Set<string>();
  return apps.filter((app) => {
    const key = app.slug ?? app.name.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * About how many credits one run uses: each step priced like a mission node of
 * the same effort on the runner's model, with the estimator's spread. On the
 * workspace's own key a run costs the run fee instead.
 */
export function estimateAutomationRun(
  steps: ReadonlyArray<{ effort: AutomationEffort }>,
  options: { model: string | null; ownKey: boolean; credits: CreditsSettings; runsPerMonth: number | null },
): AutomationDraftEstimate {
  const base = { runsPerMonth: options.runsPerMonth, ownKey: options.ownKey, ownKeyRunCredits: options.credits.ownKeyFee.runCredits, model: options.model };
  if (options.ownKey) {
    return { ...base, lowCredits: options.credits.ownKeyFee.runCredits, highCredits: options.credits.ownKeyFee.runCredits };
  }
  if (!options.model) return { ...base, lowCredits: null, highCredits: null };
  let expectedCents = 0;
  for (const step of steps) {
    const usage = nodeTokenProfile("production", EFFORT_SIZE[step.effort]);
    const priced = pricePlatformCall({
      model: options.model, providerRequestId: null,
      inputTokens: usage.inputTokens, cachedInputTokens: 0, outputTokens: usage.outputTokens, reportedCostUsd: null,
    });
    if (priced.costStatus === "unpriced") return { ...base, lowCredits: null, highCredits: null };
    expectedCents += Number(priced.costCents);
  }
  const credits = (cents: number) => {
    const micro = costCentsToCreditMicro(cents.toFixed(6), options.credits);
    return Number((micro + MICRO_PER_CREDIT - 1n) / MICRO_PER_CREDIT);
  };
  return { ...base, lowCredits: credits(expectedCents * LOW_FACTOR), highCredits: credits(expectedCents * HIGH_FACTOR) };
}

/** The text a draft message keeps, so the model sees the draft in later turns. */
export function draftHistoryText(draft: Omit<AutomationDraft, "estimate">): string {
  const when = draft.trigger.kind === "schedule" ? `${draft.trigger.label} (${draft.trigger.cron}, ${draft.trigger.timezone})` : "Only when run";
  const steps = draft.steps.map((step, index) => `${index + 1}. ${step.title}${step.apps.length ? ` [apps: ${step.apps.map((app) => app.name).join(", ")}]` : ""}`);
  return [`Automation draft shown to the person: "${draft.name}". ${draft.summary}`, `When: ${when}.`, "Steps:", ...steps].join("\n");
}
