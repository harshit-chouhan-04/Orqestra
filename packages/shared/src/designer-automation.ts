import { z } from "zod";

/**
 * Automation drafts from the Designer (doc/plans/2026-12-11-orqestra-saas-automations.md).
 * The Designer proposes a draft through a tool; the server checks it and
 * stores it as a chat message of kind `draft`.
 */

export const DESIGNER_MESSAGE_KINDS = ["text", "draft", "run_result"] as const;
export type DesignerMessageKind = (typeof DESIGNER_MESSAGE_KINDS)[number];

export const AUTOMATION_EFFORTS = ["small", "medium", "large"] as const;
export type AutomationEffort = (typeof AUTOMATION_EFFORTS)[number];

export const AUTOMATION_NAME_MAX = 80;
export const AUTOMATION_MAX_STEPS = 8;
export const AUTOMATION_MAX_APPS_PER_STEP = 5;

/** Instance general setting `automations`: every key optional; see `resolveAutomationsSettings`. */
export const automationsSettingsOverrideSchema = z.object({
  /** Absent: on whenever chat is on. */
  enabled: z.boolean().optional(),
  /** OpenRouter model id (`vendor/model`) for the runner agent. Absent: the first allowed, priced platform model. */
  model: z.string().trim().min(1).max(200).optional(),
  /** The shortest time between two scheduled runs. */
  minIntervalMinutes: z.number().int().min(60).max(10_080).optional(),
}).strict();
export type AutomationsSettingsOverride = z.infer<typeof automationsSettingsOverrideSchema>;

export interface AutomationsSettings {
  enabled: boolean | null;
  model: string | null;
  minIntervalMinutes: number;
}

export const DEFAULT_AUTOMATIONS_SETTINGS: AutomationsSettings = { enabled: null, model: null, minIntervalMinutes: 60 };

export function resolveAutomationsSettings(override: AutomationsSettingsOverride | undefined): AutomationsSettings {
  const d = DEFAULT_AUTOMATIONS_SETTINGS;
  return {
    enabled: override?.enabled ?? d.enabled,
    model: override?.model ?? d.model,
    minIntervalMinutes: override?.minIntervalMinutes ?? d.minIntervalMinutes,
  };
}

/** What the Designer's `propose_automation` tool accepts. */
export const automationDraftInputSchema = z.object({
  name: z.string().trim().min(1).max(AUTOMATION_NAME_MAX).describe("A short name, for example \"Morning AI news digest\"."),
  summary: z.string().trim().min(1).max(400).describe("One or two sentences on what it does and for whom."),
  trigger: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("schedule"),
      cron: z.string().trim().min(1).max(100).describe("Five-field cron: minute hour day-of-month month day-of-week."),
      label: z.string().trim().min(1).max(120).describe("The schedule in plain words, for example \"Every weekday at 9:00\"."),
    }),
    z.object({ kind: z.literal("manual") }),
  ]),
  steps: z.array(z.object({
    title: z.string().trim().min(1).max(120),
    instructions: z.string().trim().min(1).max(2_000),
    effort: z.enum(AUTOMATION_EFFORTS).describe("small: a quick lookup or short text; medium: research or a page of writing; large: many sources or a long document."),
    apps: z.array(z.string().trim().min(1).max(60)).max(AUTOMATION_MAX_APPS_PER_STEP)
      .describe("Apps this step needs, by name (for example \"Slack\"). Empty when it needs none."),
  })).min(1).max(AUTOMATION_MAX_STEPS),
  instructions: z.string().trim().min(1).max(8_000).describe("The full brief the agent gets on every run, including what a good result looks like."),
});
export type AutomationDraftInput = z.infer<typeof automationDraftInputSchema>;

/** An app a step names: `slug` is null when Orqestra has no such app. */
export interface AutomationDraftApp {
  name: string;
  slug: string | null;
}

export interface AutomationDraftEstimate {
  /** Whole credits one run is likely to use, low and high, rounded up; null when the model has no price. */
  lowCredits: number | null;
  highCredits: number | null;
  /** Scheduled runs in 30 days, or null for an automation that only runs when asked. */
  runsPerMonth: number | null;
  /** True when runs use the workspace's own key: then a run costs `ownKeyRunCredits`. */
  ownKey: boolean;
  ownKeyRunCredits: number;
  model: string | null;
}

/** A checked draft, stored as a draft message's payload. */
export interface AutomationDraft {
  name: string;
  summary: string;
  trigger:
    | { kind: "schedule"; cron: string; timezone: string; label: string }
    | { kind: "manual" };
  steps: Array<{ title: string; instructions: string; effort: AutomationEffort; apps: AutomationDraftApp[] }>;
  instructions: string;
  estimate: AutomationDraftEstimate;
}

/** A draft as the chat shows it. `replaced` once a newer draft is in the conversation. */
export interface AutomationDraftView extends AutomationDraft {
  state: "current" | "replaced";
}

/** IANA time zone, as browsers report it (`Intl.DateTimeFormat().resolvedOptions().timeZone`). */
export const timezoneSchema = z.string().trim().min(1).max(100);

/** What an automation made from a chat draft is doing now. */
export const DESIGNER_AUTOMATION_STATES = ["tried", "active", "paused", "archived"] as const;
export type DesignerAutomationState = (typeof DESIGNER_AUTOMATION_STATES)[number];

export interface DesignerAutomationRunView {
  id: string;
  status: string;
  triggeredAt: string;
  completedAt: string | null;
  failureReason: string | null;
}

/** An automation made from a chat draft, as its owner and the Automations page see it. */
export interface DesignerAutomationView {
  id: string;
  routineId: string;
  conversationId: string | null;
  draftMessageId: string | null;
  ownerUserId: string;
  /** The signed-in person may run, pause, resume and delete it: its owner, or a team owner or admin. */
  canManage: boolean;
  name: string;
  state: DesignerAutomationState;
  /** `credits_exhausted` when it paused because the workspace ran out of credits. */
  pausedReason: string | null;
  draft: AutomationDraft | null;
  /** Apps the steps need that the workspace has not connected. Try and approve wait for them. */
  missingApps: AutomationDraftApp[];
  nextRunAt: string | null;
  lastRun: DesignerAutomationRunView | null;
  approvedAt: string | null;
  createdAt: string;
}

export const AUTOMATION_RUN_OUTCOMES = ["completed", "failed", "credits_exhausted"] as const;
export type AutomationRunOutcome = (typeof AUTOMATION_RUN_OUTCOMES)[number];

/** A chat message that reports one automation run. */
export interface DesignerRunResultView {
  automationId: string;
  routineRunId: string;
  outcome: AutomationRunOutcome;
}

export interface DesignerAutomationDetail extends DesignerAutomationView {
  runs: DesignerAutomationRunView[];
}

export const DESIGNER_AUTOMATION_ACTIONS = ["try", "approve", "pause", "resume", "run", "archive"] as const;
export type DesignerAutomationAction = (typeof DESIGNER_AUTOMATION_ACTIONS)[number];
