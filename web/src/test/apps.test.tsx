// @vitest-environment jsdom

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationDraft, ConsumerAppView, ConsumerAppsView, DesignerMessageView } from "@paperclipai/shared";
import { appErrorText, PopupBlockedError } from "../api/apps";
import { ApiError } from "../api/client";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { filterApps, OrqestraApps } from "../pages/OrqestraApps";
import { OrqestraChat } from "../pages/OrqestraChat";
import { byLabel, byText, click, fakeServer, render, settle, type, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const SIGNED_IN = {
  "GET /api/auth/get-session": { body: SESSION },
  "POST /api/me/workspace/ensure": { body: { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", created: false } },
  "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
  "GET /api/companies/c1/credits": { body: { enabled: true, balanceMicro: "50000000", creditValueUsdCents: 1, signupGrantCredits: 100, canStart: true } },
  "GET /api/companies/c1/missions": { body: { items: [], nextCursor: null, counts: { active: 0, completed: 0, stopped: 0 } } },
};

const app = (over: Partial<ConsumerAppView>): ConsumerAppView => ({
  slug: "demo", name: "Demo", description: "A demo app.", categories: ["productivity"], logoUrl: "/brands/apps/demo.svg",
  darkLogoUrl: null, featured: false, method: { methodKey: "public", kind: "none", fields: [], linkRequired: false }, connection: null, ...over,
});
const LINEAR = app({ slug: "linear", name: "Linear", featured: true, logoUrl: "/brands/apps/linear.svg", darkLogoUrl: "/brands/apps/linear-dark.svg", method: { methodKey: "mcp-oauth", kind: "oauth", fields: [], linkRequired: false } });
const EXA = app({ slug: "exa", name: "Exa", categories: ["data"], description: "Web search." });
const SLACK = app({ slug: "slack", name: "Slack", categories: ["communication"], method: null });
const AIRTABLE = app({ slug: "airtable", name: "Airtable", categories: ["data"], method: {
  methodKey: "mcp-pat", kind: "api_key", linkRequired: false,
  fields: [{ key: "authorization", label: "Airtable token", secret: true, required: true, helperMd: "Make one in Airtable." }],
} });
const NOTION = app({ slug: "notion", name: "Notion", connection: { id: "n1", needsAttention: true, connectedAt: "2026-12-10T10:00:00Z" } });

const list = (apps: ConsumerAppView[], canManage = true): ConsumerAppsView => ({ canManage, apps });

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openApps(apps: ConsumerAppsView, extra: Record<string, unknown> = {}) {
  const server = fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/apps": { body: apps }, ...extra });
  view = render(<RequireWorkspace><OrqestraApps /></RequireWorkspace>, { path: "/settings/apps" });
  await settle();
  return server;
}

describe("app wording", () => {
  it("explains a refusal plainly", () => {
    const refused = (status: number, details?: Record<string, unknown>) => new ApiError("Bad token", status, null, { error: "Bad token", details });
    expect(appErrorText(refused(422, { code: "app_not_available" }), "Slack")).toBe("Slack isn't available on this Orqestra yet.");
    expect(appErrorText(refused(409, { code: "app_already_connected" }), "Exa")).toBe("Exa is already connected.");
    expect(appErrorText(refused(403), "Exa")).toBe("Only a team owner or admin can connect or remove apps.");
    expect(appErrorText(refused(422), "Airtable")).toBe("Airtable refused the details: Bad token");
    expect(appErrorText(new PopupBlockedError(), "Linear")).toMatch(/blocked the sign-in window/);
  });

  it("lists apps to add: available first, then featured, then by name, by search and category", () => {
    const apps = [SLACK, EXA, AIRTABLE, LINEAR, NOTION];
    expect(filterApps(apps, "", null).map((entry) => entry.name)).toEqual(["Linear", "Airtable", "Exa", "Slack"]);
    expect(filterApps(apps, "search", null).map((entry) => entry.name)).toEqual(["Exa"]);
    expect(filterApps(apps, "", "communication").map((entry) => entry.name)).toEqual(["Slack"]);
  });
});

describe("the apps page", () => {
  it("shows an app's dark-theme logo in dark mode", async () => {
    window.localStorage.setItem("orqestra.theme", "dark");
    try {
      await openApps(list([LINEAR]));
      expect(view!.container.querySelector('section[aria-labelledby="orq-apps-add"] img')?.getAttribute("src")).toBe("/brands/apps/linear-dark.svg");
    } finally {
      window.localStorage.removeItem("orqestra.theme");
    }
  });

  it("shows connected apps with what needs attention, and the rest to add", async () => {
    await openApps(list([LINEAR, EXA, SLACK, NOTION]));
    const connected = view!.container.querySelector('section[aria-labelledby="orq-apps-connected"]')!;
    expect(connected.textContent).toContain("Notion");
    expect(connected.textContent).toContain("Needs signing in again");
    expect(byText(connected as HTMLElement, "Reconnect Notion", "button")).not.toBeNull();
    const add = view!.container.querySelector('section[aria-labelledby="orq-apps-add"]') as HTMLElement;
    expect(byText(add, "Connect Linear", "button")).not.toBeNull();
    expect(add.textContent).toContain("Not available on this Orqestra yet.");
    expect(byText(add, "Connect Slack", "button")).toBeNull();
    expect(Array.from(add.querySelectorAll("img")).map((img) => img.getAttribute("src"))).toContain("/brands/apps/demo.svg");

    await type(view!.container.querySelector('input[aria-label="Search apps"]'), "web");
    expect(byText(add, "Connect Exa", "button")).not.toBeNull();
    expect(byText(add, "Connect Linear", "button")).toBeNull();
  });

  it("connects an app with nothing to fill in, then lists it as connected", async () => {
    let connectedYet = false;
    const server = await openApps(list([EXA]), {
      "GET /api/companies/c1/apps": () => ({ body: list([connectedYet ? { ...EXA, connection: { id: "e1", needsAttention: false, connectedAt: "2026-12-11T10:00:00Z" } } : EXA]) }),
      "POST /api/companies/c1/apps/exa/connect": () => { connectedYet = true; return { status: 201, body: { status: "connected", app: EXA } }; },
    });
    await click(byText(view!.container, "Connect Exa", "button"));
    await settle();
    expect(server.calls.some((call) => call.method === "POST" && call.path === "/api/companies/c1/apps/exa/connect")).toBe(true);
    const connected = view!.container.querySelector('section[aria-labelledby="orq-apps-connected"]')!;
    expect(connected.textContent).toContain("Exa");
    expect(connected.textContent).toContain("Connected");
  });

  it("asks for a key in a form, and shows the app's refusal there", async () => {
    let attempts = 0;
    const server = await openApps(list([AIRTABLE]), {
      "POST /api/companies/c1/apps/airtable/connect": () => {
        attempts += 1;
        return attempts === 1
          ? { status: 422, body: { error: "The token was refused" } }
          : { status: 201, body: { status: "connected", app: AIRTABLE } };
      },
    });
    await click(byText(view!.container, "Connect Airtable", "button"));
    await settle();
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog.textContent).toContain("Make one in Airtable.");
    await type(byLabel(dialog, "Airtable token"), "  pat-123 ");
    await click(byText(dialog, "Connect Airtable", "button"));
    await settle();
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Airtable refused the details: The token was refused");
    await click(byText(dialog, "Connect Airtable", "button"));
    await settle();
    expect(server.calls.filter((call) => call.method === "POST").at(-1)?.body).toEqual({ credentialValues: { authorization: "pat-123" } });
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(view!.container.textContent).toContain("Airtable is connected.");
  });

  it("signs in to an app in a popup and reads the apps again when it reports back", async () => {
    const popup = { location: { href: "" }, closed: false, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(popup as unknown as Window);
    const server = await openApps(list([LINEAR]), {
      "POST /api/companies/c1/apps/linear/connect": { body: { status: "authorize", authorizeUrl: "https://linear.example/authorize?state=x", connectionId: "l1" } },
    });
    await click(byText(view!.container, "Connect Linear", "button"));
    await settle();
    expect(open).toHaveBeenCalledOnce();
    expect(popup.location.href).toBe("https://linear.example/authorize?state=x");
    const before = server.calls.filter((call) => call.path === "/api/companies/c1/apps").length;

    // A message from another window is ignored.
    await act(async () => {
      window.dispatchEvent(new MessageEvent("message", { data: { type: "paperclip.connection-intent.oauth", outcome: "connected" } }));
    });
    expect(byText(view!.container, "Connecting…", "button")).not.toBeNull();

    await act(async () => {
      const event = new MessageEvent("message", { data: { type: "paperclip.connection-intent.oauth", outcome: "connected" } });
      Object.defineProperty(event, "source", { value: popup });
      window.dispatchEvent(event);
    });
    await settle();
    expect(server.calls.filter((call) => call.path === "/api/companies/c1/apps").length).toBeGreaterThan(before);
    expect(view!.container.textContent).toContain("Linear is connected.");
  });

  it("says so when the browser blocks the sign-in window", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    const server = await openApps(list([LINEAR]));
    await click(byText(view!.container, "Connect Linear", "button"));
    await settle();
    expect(view!.container.querySelector('[role="alert"]')?.textContent).toMatch(/blocked the sign-in window/);
    expect(server.calls.some((call) => call.path.endsWith("/connect"))).toBe(false);
  });

  it("tells members who can't manage apps to ask an owner or admin", async () => {
    await openApps(list([LINEAR, NOTION], false));
    expect(view!.container.textContent).toContain("Only a team owner or admin can connect or remove apps.");
    expect(view!.container.querySelectorAll("button").length).toBeGreaterThan(0);
    expect(byText(view!.container, "Connect Linear", "button")).toBeNull();
    expect(byText(view!.container, "Remove", "button")).toBeNull();
    expect(byText(view!.container, "Reconnect Notion", "button")).toBeNull();
  });
});

describe("apps on a draft card", () => {
  const DRAFT: AutomationDraft = {
    name: "Weekly issues",
    summary: "Post last week's Linear issues.",
    trigger: { kind: "schedule", cron: "0 9 * * 1", timezone: "Asia/Kolkata", label: "Every Monday at 9:00" },
    steps: [{ title: "Read issues", instructions: "Read.", effort: "small", apps: [{ name: "Linear", slug: "linear" }, { name: "Exa", slug: "exa" }] }],
    instructions: "Summarise.",
    estimate: { lowCredits: 10, highCredits: 30, runsPerMonth: 4, ownKey: false, ownKeyRunCredits: 2, model: "openai/gpt-test" },
  };
  const draftMessage: DesignerMessageView = {
    id: "d1", role: "assistant", kind: "draft", content: "", status: "complete", errorCode: null, credits: null,
    createdAt: "2026-12-11T10:00:00Z", completedAt: null, draft: { ...DRAFT, state: "current" }, runResult: null,
  };
  const chat = (apps: ConsumerAppsView) => ({
    ...SIGNED_IN,
    "GET /api/companies/c1/chat/status": { body: { available: true, reason: null, ownKey: false, ownKeyReplyCredits: 1 } },
    "GET /api/companies/c1/chat/conversations": { body: [{ id: "k1", title: "Issues", createdAt: "2026-12-11T10:00:00Z", lastMessageAt: null }] },
    "GET /api/companies/c1/chat/conversations/k1": { body: { id: "k1", title: "Issues", createdAt: "2026-12-11T10:00:00Z", lastMessageAt: null, messages: [draftMessage] } },
    "GET /api/companies/c1/automations": { body: [] },
    "GET /api/companies/c1/apps": { body: apps },
  });

  it("offers to connect the apps a draft needs that aren't connected", async () => {
    fakeServer(chat(list([LINEAR, { ...EXA, connection: { id: "e1", needsAttention: false, connectedAt: "2026-12-11T10:00:00Z" } }])));
    view = render(<RequireWorkspace><OrqestraChat /></RequireWorkspace>, { path: "/chat/k1", route: "/chat/:conversationId" });
    // The apps load only once the draft is shown.
    await settle(12);
    const card = view.container.querySelector('article[aria-label="Automation draft: Weekly issues"]') as HTMLElement;
    const needs = card.querySelector('section[aria-label="Apps to connect"]') as HTMLElement;
    expect(needs.textContent).toContain("It needs Linear. Connect it for the workspace first.");
    expect(byText(needs, "Connect Linear", "button")).not.toBeNull();
    expect(byText(needs, "Connect Exa", "button")).toBeNull();
  });

  it("asks a member who can't connect apps to ask an owner or admin", async () => {
    fakeServer(chat(list([LINEAR, EXA], false)));
    view = render(<RequireWorkspace><OrqestraChat /></RequireWorkspace>, { path: "/chat/k1", route: "/chat/:conversationId" });
    // The apps load only once the draft is shown.
    await settle(12);
    const needs = view.container.querySelector('section[aria-label="Apps to connect"]') as HTMLElement;
    expect(needs.textContent).toContain("It needs Linear, Exa. Ask a team owner or admin to connect it.");
    expect(needs.querySelector("button")).toBeNull();
  });
});
