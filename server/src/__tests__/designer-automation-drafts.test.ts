import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_CREDITS_SETTINGS, type AutomationDraftInput } from "@paperclipai/shared";
import {
  checkAutomationDraft,
  draftHistoryText,
  estimateAutomationRun,
  resolveDraftApp,
} from "../services/designer-automation-drafts.js";
import { resetOpenRouterPricesForTests, setOpenRouterPricesForTests } from "../services/openrouter-prices.js";

const NOW = new Date("2026-12-11T10:00:00Z");

function input(over: Partial<AutomationDraftInput> = {}): AutomationDraftInput {
  return {
    name: "Morning AI news",
    summary: "Five bullets on the day's AI news.",
    trigger: { kind: "schedule", cron: "0 9 * * 1-5", label: "Every weekday at 9:00" },
    steps: [
      { title: "Find the news", instructions: "Search for today's AI news.", effort: "medium", apps: [] },
      { title: "Post it", instructions: "Post five bullets.", effort: "small", apps: ["Slack", "Gmailish"] },
    ],
    instructions: "Find the top AI news of the day and write five bullets.",
    ...over,
  };
}

describe("checking automation drafts", () => {
  it("keeps a weekday schedule in the person's time zone and counts its runs a month", () => {
    const check = checkAutomationDraft(input(), { timezone: "Asia/Kolkata", minIntervalMinutes: 60, now: NOW });
    expect(check.ok).toBe(true);
    if (!check.ok) return;
    expect(check.draft.trigger).toEqual({ kind: "schedule", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata", label: "Every weekday at 9:00" });
    // Five runs a week is about 21 in 30 days.
    expect(check.runsPerMonth).toBe(21);
  });

  it("names known apps by their catalog slug and keeps unknown ones without one", () => {
    expect(resolveDraftApp("slack")).toEqual({ name: "Slack", slug: "slack" });
    expect(resolveDraftApp("Gmailish")).toEqual({ name: "Gmailish", slug: null });
    const check = checkAutomationDraft(input(), { timezone: "UTC", minIntervalMinutes: 60, now: NOW });
    expect(check.ok && check.draft.steps[1]!.apps).toEqual([{ name: "Slack", slug: "slack" }, { name: "Gmailish", slug: null }]);
  });

  it("refuses a bad cron, a schedule more often than allowed, and falls back to UTC for an unknown zone", () => {
    const bad = checkAutomationDraft(input({ trigger: { kind: "schedule", cron: "every morning", label: "x" } }), { timezone: "UTC", minIntervalMinutes: 60, now: NOW });
    expect(bad).toMatchObject({ ok: false, errors: [expect.stringContaining("not valid")] });

    const often = checkAutomationDraft(input({ trigger: { kind: "schedule", cron: "*/15 * * * *", label: "Every 15 minutes" } }), { timezone: "UTC", minIntervalMinutes: 60, now: NOW });
    expect(often).toMatchObject({ ok: false, errors: [expect.stringContaining("more often than once every 60 minutes")] });

    const hourly = checkAutomationDraft(input({ trigger: { kind: "schedule", cron: "0 * * * *", label: "Hourly" } }), { timezone: "Mars/Olympus", minIntervalMinutes: 60, now: NOW });
    expect(hourly.ok && hourly.draft.trigger).toMatchObject({ timezone: "UTC" });
    expect(hourly.ok && hourly.runsPerMonth).toBe(720);
  });

  it("keeps a run-when-asked automation with no schedule", () => {
    const check = checkAutomationDraft(input({ trigger: { kind: "manual" } }), { timezone: "UTC", minIntervalMinutes: 60, now: NOW });
    expect(check).toMatchObject({ ok: true, runsPerMonth: null, draft: { trigger: { kind: "manual" } } });
  });

  it("writes a short text of the draft for the model's history", () => {
    const check = checkAutomationDraft(input(), { timezone: "UTC", minIntervalMinutes: 60, now: NOW });
    if (!check.ok) throw new Error("expected a draft");
    expect(draftHistoryText(check.draft)).toContain("Automation draft shown to the person: \"Morning AI news\"");
    expect(draftHistoryText(check.draft)).toContain("2. Post it [apps: Slack, Gmailish]");
  });
});

describe("estimating a run", () => {
  const credits = { ...DEFAULT_CREDITS_SETTINGS, enabled: true };
  // $1 / $4 per million tokens in and out.
  beforeEach(() => setOpenRouterPricesForTests({
    prices: { "openai/gpt-4o-mini": ["0.000001", "0.000004", "0", "0"] },
    retrievedAt: new Date(),
  }));
  afterEach(() => resetOpenRouterPricesForTests());

  it("gives a range in whole credits on Orqestra's key, and the run fee on the workspace's key", () => {
    const steps = [{ effort: "medium" as const }, { effort: "small" as const }];
    const priced = estimateAutomationRun(steps, { model: "openai/gpt-4o-mini", ownKey: false, credits, runsPerMonth: 21 });
    // M: 450k in, 37.5k out = $0.60; S: 180k in, 15k out = $0.24. $0.84 × 2 markup = 168 credits,
    // × 0.6 = 100.8 → 101 and × 1.8 = 302.4 → 303.
    expect(priced).toMatchObject({ lowCredits: 101, highCredits: 303 });
    expect(priced).toMatchObject({ runsPerMonth: 21, ownKey: false, model: "openai/gpt-4o-mini" });

    const larger = estimateAutomationRun([{ effort: "large" as const }, { effort: "large" as const }], { model: "openai/gpt-4o-mini", ownKey: false, credits, runsPerMonth: null });
    expect(larger.highCredits!).toBeGreaterThan(priced.highCredits!);

    expect(estimateAutomationRun(steps, { model: "openai/gpt-4o-mini", ownKey: true, credits, runsPerMonth: null }))
      .toMatchObject({ lowCredits: 2, highCredits: 2, ownKey: true, ownKeyRunCredits: 2 });
  });

  it("gives no number for a model without a price", () => {
    expect(estimateAutomationRun([{ effort: "small" }], { model: "nobody/unknown-model", ownKey: false, credits, runsPerMonth: null }))
      .toMatchObject({ lowCredits: null, highCredits: null });
    expect(estimateAutomationRun([{ effort: "small" }], { model: null, ownKey: false, credits, runsPerMonth: null }))
      .toMatchObject({ lowCredits: null, highCredits: null });
  });
});
