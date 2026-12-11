// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationDraft, DesignerAutomationView, DesignerMessageView, DesignerStreamEvent } from "@paperclipai/shared";
import { automationErrorText } from "../api/automations";
import { ApiError } from "../api/client";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { estimateText, scheduleText } from "../lib/automations";
import { OrqestraAutomations } from "../pages/OrqestraAutomations";
import { OrqestraChat } from "../pages/OrqestraChat";
import { byLabel, byText, click, fakeServer, locationOf, render, settle, type, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const WORKSPACE = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", created: false };
const SIGNED_IN = {
  "GET /api/auth/get-session": { body: SESSION },
  "POST /api/me/workspace/ensure": { body: WORKSPACE },
  "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
  "GET /api/companies/c1/credits": { body: { enabled: true, balanceMicro: "50000000", creditValueUsdCents: 1, signupGrantCredits: 100, canStart: true } },
  "GET /api/companies/c1/chat/status": { body: { available: true, reason: null, ownKey: false, ownKeyReplyCredits: 1 } },
  "GET /api/companies/c1/chat/conversations": { body: [{ id: "k1", title: "News", createdAt: "2026-12-11T10:00:00Z", lastMessageAt: null }] },
};

const DRAFT: AutomationDraft = {
  name: "Morning AI news",
  summary: "Five bullets on the day's AI news.",
  trigger: { kind: "schedule", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata", label: "Every weekday at 9:00" },
  steps: [
    { title: "Find the news", instructions: "Search.", effort: "medium", apps: [] },
    { title: "Post it", instructions: "Post.", effort: "small", apps: [{ name: "Slack", slug: "slack" }, { name: "Gmailish", slug: null }] },
  ],
  instructions: "Find the top AI news.",
  estimate: { lowCredits: 101, highCredits: 303, runsPerMonth: 21, ownKey: false, ownKeyRunCredits: 2, model: "openai/gpt-test" },
};

const message = (over: Partial<DesignerMessageView>): DesignerMessageView => ({
  id: "m", role: "assistant", kind: "text", content: "", status: "complete", errorCode: null, credits: null,
  createdAt: "2026-12-11T10:00:00Z", completedAt: null, draft: null, runResult: null, ...over,
});

const automation = (over: Partial<DesignerAutomationView> = {}): DesignerAutomationView => ({
  id: "a1", routineId: "r1", conversationId: "k1", draftMessageId: "d2", ownerUserId: "u1", canManage: true,
  name: "Morning AI news", state: "active", pausedReason: null, draft: DRAFT, missingApps: [],
  nextRunAt: "2026-12-12T03:30:00Z", lastRun: null, approvedAt: "2026-12-11T10:00:00Z", createdAt: "2026-12-11T10:00:00Z", ...over,
});

const conversation = (messages: DesignerMessageView[]) => ({ id: "k1", title: "News", createdAt: "2026-12-11T10:00:00Z", lastMessageAt: null, messages });

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.unstubAllGlobals();
});

describe("automation wording", () => {
  it("says when it runs and what a run costs", () => {
    expect(scheduleText(DRAFT.trigger)).toBe("Every weekday at 9:00");
    expect(scheduleText({ kind: "manual" })).toBe("Only when you run it");
    expect(estimateText(DRAFT.estimate)).toBe("About 101–303 credits a run, about 21 runs a month");
    expect(estimateText({ ...DRAFT.estimate, ownKey: true, runsPerMonth: null })).toBe("Uses your OpenRouter key, 2 credits a run");
    expect(estimateText({ ...DRAFT.estimate, lowCredits: null, highCredits: null, runsPerMonth: null })).toBe("Costs credits for what each run uses");
  });

  it("explains a refused action from the server's details", () => {
    const refused = (details: Record<string, unknown>) => new ApiError("no", 409, null, { error: "no", details });
    expect(automationErrorText(refused({ code: "apps_not_connected", missingApps: [{ name: "Slack", slug: "slack" }, { name: "Gmailish", slug: null }] })))
      .toBe("Connect Slack and Gmailish first. Connecting apps is coming soon.");
    expect(automationErrorText(refused({ code: "automations_unavailable" }))).toMatch(/own OpenRouter key in Settings, or ask your administrator/);
    expect(automationErrorText(refused({ code: "draft_replaced" }))).toMatch(/newer draft/);
    expect(automationErrorText(new ApiError("no", 403, null, null))).toMatch(/team owner or admin/);
  });
});

describe("drafts and results in the chat", () => {
  it("shows the current draft with Try once and Approve, an older one as replaced, and a run result", async () => {
    const server = fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/chat/conversations/k1": { body: conversation([
        message({ id: "d1", kind: "draft", content: "old", draft: { ...DRAFT, name: "Old news", state: "replaced" } }),
        message({ id: "d2", kind: "draft", content: "new", draft: { ...DRAFT, state: "current" } }),
        message({ id: "rr", kind: "run_result", content: "1. Big model news.", runResult: { automationId: "a1", routineRunId: "run1", outcome: "completed" } }),
      ]) },
      "GET /api/companies/c1/automations": { body: [] },
      "POST /api/companies/c1/chat/conversations/k1/drafts/d2/try": { body: automation({ state: "tried", approvedAt: null }) },
      "POST /api/companies/c1/chat/conversations/k1/drafts/d2/approve": {
        status: 409, body: { error: "Connect Slack first", details: { code: "apps_not_connected", missingApps: [{ name: "Slack", slug: "slack" }] } },
      },
    });
    view = render(<RequireWorkspace><OrqestraChat /></RequireWorkspace>, { path: "/chat/k1", route: "/chat/:conversationId" });
    await settle(12);

    const current = view.container.querySelector('[aria-label="Automation draft: Morning AI news"]') as HTMLElement;
    expect(current.textContent).toContain("Every weekday at 9:00");
    expect(current.textContent).toContain("About 101–303 credits a run, about 21 runs a month");
    expect(current.textContent).toContain("Gmailish · not on Orqestra");
    const old = view.container.querySelector('[aria-label="Automation draft: Old news"]') as HTMLElement;
    expect(old.textContent).toContain("A newer draft replaced this one.");
    expect(byText(old, "Approve", "button")).toBeNull();
    expect(view.container.textContent).toContain("1. Big model news.");

    await click(byText(current, "Try once", "button"));
    await settle(8);
    expect(server.calls.some((call) => call.method === "POST" && call.path.endsWith("/drafts/d2/try"))).toBe(true);
    expect(current.textContent).toContain("Running it once now.");

    await click(byText(current, "Approve", "button"));
    await settle(8);
    expect(current.querySelector('[role="alert"]')?.textContent).toBe("Connect Slack first. Connecting apps is coming soon.");
  });

  it("shows a draft card as soon as the Designer proposes it, and an approved draft's state", async () => {
    let detailCalls = 0;
    const draftMessage = message({ id: "d9", kind: "draft", content: "draft", draft: { ...DRAFT, state: "current" } });
    const reply = message({ id: "r9", status: "streaming" });
    const server = fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/chat/conversations/k1": () => {
        detailCalls += 1;
        return { body: conversation(detailCalls === 1 ? [] : [message({ id: "u9", role: "user", content: "News please" }), { ...reply, status: "complete", content: "Here it is." }, draftMessage]) };
      },
      "GET /api/companies/c1/automations": { body: [automation({ draftMessageId: "d9" })] },
    });
    const events: DesignerStreamEvent[] = [
      { type: "message", message: message({ id: "u9", role: "user", content: "News please" }) },
      { type: "start", message: reply },
      { type: "draft", message: draftMessage },
      { type: "delta", text: "Here it is." },
      { type: "done", message: { ...reply, status: "complete", content: "Here it is." } },
    ];
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST" && String(input).endsWith("/messages")) {
        return Promise.resolve(new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "Content-Type": "text/event-stream" } }));
      }
      return server.fetchMock(input, init);
    });
    view = render(<RequireWorkspace><OrqestraChat /></RequireWorkspace>, { path: "/chat/k1", route: "/chat/:conversationId" });
    await settle(10);
    await type(byLabel(view.container, "Message the Designer"), "News please");
    await click(byText(view.container, "Send", "button"));
    await settle(14);

    const card = view.container.querySelector('[aria-label="Automation draft: Morning AI news"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("On");
    expect(byText(card, "Open automation", "a")?.getAttribute("href")).toBe("/automations/a1");
    expect(byText(card, "Approve", "button")).toBeNull();
  });
});

describe("the Automations pages", () => {
  it("invites you to Chat when there are none, and lists them when there are", async () => {
    fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/automations": { body: [] } });
    view = render(<RequireWorkspace><OrqestraAutomations /></RequireWorkspace>, { path: "/automations" });
    await settle(10);
    expect(view.container.textContent).toContain("Nothing set up yet.");
    await click(byText(view.container, "Open Chat", "button"));
    expect(locationOf(view.container)).toBe("/chat");
    view.unmount();
    vi.unstubAllGlobals();

    fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/automations": { body: [
      automation({ state: "paused", pausedReason: "credits_exhausted", nextRunAt: null, lastRun: { id: "run1", status: "failed", triggeredAt: "2026-12-11T03:30:00Z", completedAt: "2026-12-11T03:31:00Z", failureReason: null } }),
    ] } });
    view = render(<RequireWorkspace><OrqestraAutomations /></RequireWorkspace>, { path: "/automations" });
    await settle(10);
    const item = byText(view.container, "Morning AI news", "h2")?.closest("a") as HTMLElement;
    expect(item.getAttribute("href")).toBe("/automations/a1");
    expect(item.textContent).toContain("Paused");
    expect(item.textContent).toContain("Last run: Didn't finish");
    expect(item.textContent).toContain("Paused because your credits ran out.");
  });

  it("pauses, resumes and deletes an automation from its page", async () => {
    let state: DesignerAutomationView["state"] = "active";
    const server = fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/automations/a1": () => ({ body: { ...automation({ state }), runs: [
        { id: "run1", status: "completed", triggeredAt: "2026-12-11T03:30:00Z", completedAt: "2026-12-11T03:31:00Z", failureReason: null },
      ] } }),
      "GET /api/companies/c1/automations": { body: [] },
      "POST /api/companies/c1/automations/a1/pause": () => { state = "paused"; return { body: automation({ state }) }; },
      "POST /api/companies/c1/automations/a1/resume": () => { state = "active"; return { body: automation({ state }) }; },
      "DELETE /api/companies/c1/automations/a1": { body: automation({ state: "archived" }) },
    });
    view = render(<RequireWorkspace><OrqestraAutomations /></RequireWorkspace>, { path: "/automations/a1", route: "/automations/:automationId" });
    await settle(10);
    expect(view.container.textContent).toContain("Every weekday at 9:00");
    expect(view.container.textContent).toContain("Finished");
    expect(byText(view.container, "In the chat it came from", "a")?.getAttribute("href")).toBe("/chat/k1");

    await click(byText(view.container, "Pause", "button"));
    await settle(10);
    expect(byText(view.container, "Resume", "button")).not.toBeNull();
    await click(byText(view.container, "Resume", "button"));
    await settle(10);
    expect(byText(view.container, "Pause", "button")).not.toBeNull();

    await click(byText(view.container, "Delete", "button"));
    await settle(6);
    await click(byText(document.body, "Delete automation", "button"));
    await settle(10);
    expect(server.calls.some((call) => call.method === "DELETE")).toBe(true);
    expect(locationOf(view.container)).toBe("/automations");
  });

  it("shows a member that they can't change someone else's automation", async () => {
    fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/automations/a1": { body: { ...automation({ canManage: false }), runs: [] } },
    });
    view = render(<RequireWorkspace><OrqestraAutomations /></RequireWorkspace>, { path: "/automations/a1", route: "/automations/:automationId" });
    await settle(10);
    expect(byText(view.container, "Run now", "button")).toBeNull();
    expect(view.container.textContent).toContain("Only the person who set it up");
  });
});
