// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionView } from "@paperclipai/shared";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { OrqestraRequest } from "../pages/OrqestraRequest";
import { byLabel, byText, click, fakeServer, locationOf, render, settle, type, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const WORKSPACE = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", created: false };
const DIGEST = {
  openInteraction: null, revision: false, revisionPending: false, stopCode: null, requirementCodes: [], terminal: false,
  launched: false, budgetPaused: false, team: { total: 0, ready: 0, awaitingApproval: 0 },
  steps: { total: 0, withTask: 0, done: 0, active: 0, blocked: 0, activeTitle: null }, spentCents: "0", pendingConfirmations: 0,
};

function mission(overrides: Partial<MissionView> = {}): MissionView {
  return {
    id: "m1", companyId: "c1", title: "Bakery social plan", phase: "understanding", phaseVersion: 3, rootIssueId: "i1",
    projectId: "p1", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z",
    prompt: "Plan a month of posts for my bakery", stop: null, requirements: [], brief: null, plan: null, estimate: null,
    planning: { currency: "USD", budgetCents: 500, spentCents: "0", includesUnpricedUsage: false, accountingPending: false, softCap: false },
    executionBudgetCapCents: null, openInteraction: null, currency: "USD", approvedAt: null, terminalAt: null, team: [], nodes: [],
    execution: null, report: null, launchBlockers: [], digest: DIGEST, rounds: [], round: 1, pendingConfirmations: [],
    revision: null, revisionPending: false, changeRequest: null, canRequestChanges: false, replans: { count: 0, max: 3 },
    ...overrides,
  } as unknown as MissionView;
}

function serve(view: MissionView | (() => MissionView), extra: Parameters<typeof fakeServer>[0] = {}) {
  const current = typeof view === "function" ? view : () => view;
  return fakeServer({
    "GET /api/auth/get-session": { body: SESSION },
    "POST /api/me/workspace/ensure": { body: WORKSPACE },
    "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
    "GET /api/companies/c1/credits": { body: { enabled: false } },
    "GET /api/companies/c1/missions": {
      body: { items: [{ id: "m1", title: "Bakery social plan", phase: current().phase, updatedAt: current().updatedAt, digest: DIGEST }], nextCursor: null, counts: { active: 1, completed: 0, stopped: 0 } },
    },
    "GET /api/companies/c1/missions/m1": () => ({ body: current() }),
    ...extra,
  });
}

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.unstubAllGlobals();
});

function open(path = "/work/m1") {
  return render(<RequireWorkspace><OrqestraRequest /></RequireWorkspace>, { path, route: "/work/:missionId" });
}

describe("A request as a conversation", () => {
  it("shows what you asked and what the Planner is doing, without inventing replies", async () => {
    serve(mission());
    view = open();
    await settle();
    const thread = view.container.querySelector('[aria-label="Conversation"]')!;
    expect(thread.textContent).toContain("Plan a month of posts for my bakery");
    expect(thread.textContent).toContain("Reading your request.");
    // The sidebar lists the workspace's requests.
    expect(view.container.querySelector('nav[aria-label="Your requests"]')?.textContent).toContain("Bakery social plan");
    // Changes can't be asked for before work starts, and the page says why.
    expect(byLabel(view.container, "Ask for changes")).toBeNull();
    expect(view.container.textContent).toContain("You can ask for changes once your plan is approved and work has started.");
  });

  it("asks a running request for changes from the composer", async () => {
    const running = mission({ phase: "executing", execution: {} as MissionView["execution"], canRequestChanges: true, approvedAt: "2026-12-02T00:00:00.000Z" });
    // The server holds the request; asking for changes moves it to replanning.
    let state = running;
    const server = serve(() => state, {
      "POST /api/companies/c1/missions/m1/changes": () => {
        state = { ...running, phase: "replanning", phaseVersion: 4, changeRequest: "Add a Diwali week" } as MissionView;
        return { body: state };
      },
    });
    view = open();
    await settle();
    expect(view.container.textContent).toContain("0 of 0 steps done");
    await type(byLabel(view.container, "Ask for changes"), "Add a Diwali week");
    await click(view.container.querySelector('button[aria-label="Send changes"]'));
    await settle();
    expect(server.calls.find((call) => call.method === "POST" && call.path.endsWith("/changes"))?.body)
      .toEqual({ expectedPhaseVersion: 3, text: "Add a Diwali week" });
    // The thread now shows your change and the Planner working on it.
    const thread = view.container.querySelector('[aria-label="Conversation"]')!;
    expect(thread.textContent).toContain("Add a Diwali week");
    expect(thread.textContent).toContain("Updating the plan.");
  });

  it("opens and closes the details panel from the header, and keeps it in the address", async () => {
    serve(mission());
    view = open();
    await settle();
    await click(view.container.querySelector('nav[aria-label="Request views"] button[aria-pressed="false"]'));
    await settle();
    expect(locationOf(view.container)).toBe("/work/m1?panel=progress");
    expect(view.container.textContent).toContain("Steps appear here once work starts.");
    await click(byText(view.container, "Spending", 'button[role="tab"]'));
    await settle();
    expect(locationOf(view.container)).toBe("/work/m1?panel=spending");
    await click(view.container.querySelector('button[aria-label="Close details"]'));
    await settle();
    expect(locationOf(view.container)).toBe("/work/m1");
  });
});
