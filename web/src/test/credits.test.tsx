// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { OrqestraHome } from "../pages/OrqestraHome";
import { OrqestraSettings } from "../pages/OrqestraSettings";
import { StartWorkDialog } from "../components/StartWorkDialog";
import { outOfCreditsCopy } from "../components/CreditBalance";
import type { MissionView } from "@paperclipai/shared";
import { creditEntryTitle, creditsUsedText, formatCreditChange, formatCredits, isLowBalance } from "../lib/credits";
import { byLabel, byText, click, fakeServer, render, settle, type, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const WORKSPACE = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", created: false };
const SIGNED_IN = {
  "GET /api/auth/get-session": { body: SESSION },
  "POST /api/me/workspace/ensure": { body: WORKSPACE },
  "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
  "GET /api/companies/c1/missions": { body: [] },
  "GET /api/companies/c1/mission-settings": { status: 404, body: { error: "off" } },
};
const credits = (balanceMicro: string, enabled = true, canStart = true) => ({
  body: { enabled, balanceMicro, creditValueUsdCents: 1, signupGrantCredits: 100, canStart },
});

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.unstubAllGlobals();
});

describe("credit amounts in the consumer app", () => {
  it("shows whole credits, and history changes with a sign", () => {
    expect(formatCredits("1240999999")).toBe("1,240");
    expect(formatCreditChange("100000000")).toBe("+100");
    expect(formatCreditChange("-2341000")).toBe("−2.35");
    expect(formatCreditChange("-2340000")).toBe("−2.34");
    expect(formatCreditChange("500000")).toBe("+0.50");
  });

  it("says how many credits a request used, rounded up so a charge never looks smaller", () => {
    expect(creditsUsedText("0")).toBe("Used 0 credits");
    expect(creditsUsedText("1")).toBe("Used 1 credit");
    expect(creditsUsedText("1000000", 2)).toBe("Used 1 credit across all rounds");
    expect(creditsUsedText("36000001")).toBe("Used 37 credits");
    expect(creditsUsedText("1240000000")).toBe("Used 1,240 credits");
  });

  it("calls a balance low below 20 credits or 10% of the starting grant", () => {
    expect(isLowBalance({ balanceMicro: "19999999", signupGrantCredits: 100 })).toBe(true);
    expect(isLowBalance({ balanceMicro: "20000000", signupGrantCredits: 100 })).toBe(false);
    expect(isLowBalance({ balanceMicro: "40000000", signupGrantCredits: 500 })).toBe(true);
  });
});

describe("history lines", () => {
  it("names what a charge was for", () => {
    const base = { kind: "usage" as const, issueTitle: "Launch post" };
    expect(creditEntryTitle({ ...base, usageKind: "agent" })).toBe("Used on “Launch post”");
    expect(creditEntryTitle({ ...base, usageKind: "fast_response" })).toBe("Quick reply on “Launch post”");
    expect(creditEntryTitle({ kind: "usage", usageKind: "responsibility_summary", issueTitle: null })).toBe("Summary");
    expect(creditEntryTitle({ kind: "grant", usageKind: null, issueTitle: null })).toBe("Credits added");
  });
});

describe("the balance in the top bar", () => {
  it("shows the balance when credits are on", async () => {
    fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/credits": credits("1240000000") });
    view = render(<RequireWorkspace><OrqestraHome /></RequireWorkspace>);
    await settle();
    const link = view.container.querySelector('a[href="/settings#credits"]');
    expect(link?.textContent).toBe("1,240credits");
    expect(link?.getAttribute("aria-label")).toBe("1,240 credits. Open your credits.");
  });

  it("says when the balance is running low", async () => {
    fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/credits": credits("5000000") });
    view = render(<RequireWorkspace><OrqestraHome /></RequireWorkspace>);
    await settle();
    expect(view.container.querySelector('a[href="/settings#credits"]')?.getAttribute("aria-label")).toContain("running low");
  });

  it("shows nothing when credits are off", async () => {
    fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/credits": credits("0", false) });
    view = render(<RequireWorkspace><OrqestraHome /></RequireWorkspace>);
    await settle();
    expect(view.container.querySelector('a[href="/settings#credits"]')).toBeNull();
  });
});

describe("Settings → Credits", () => {
  it("shows the balance, its value and the history, with older entries on request", async () => {
    const server = fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/credits": credits("97650000"),
      "GET /api/companies/c1/credits/ledger": (call) => call.path.includes("cursor=")
        ? { body: { entries: [{ id: "e2", kind: "grant", amountMicro: "100000000", issueId: null, issueTitle: null, heartbeatRunId: null, usageKind: null, note: "Starting credits", createdAt: new Date().toISOString() }], nextCursor: null } }
        : { body: { entries: [{ id: "e1", kind: "usage", amountMicro: "-2350000", issueId: "i1", issueTitle: "Write the launch post", heartbeatRunId: "r1", usageKind: "agent", note: null, createdAt: new Date().toISOString() }], nextCursor: "11111111-1111-1111-1111-111111111111" } },
    });
    view = render(<RequireWorkspace><OrqestraSettings /></RequireWorkspace>, { path: "/settings" });
    await settle();
    const text = view.container.textContent ?? "";
    expect(text).toContain("97 credits");
    expect(text).toContain("1 credit = $0.01");
    expect(text).toContain("Used on “Write the launch post”");
    expect(text).toContain("−2.35");

    await click(byText(view.container, "Show older", "button"));
    await settle();
    expect(view.container.textContent).toContain("Starting credits");
    expect(server.calls.some((call) => call.path === "/api/companies/c1/credits/ledger?cursor=11111111-1111-1111-1111-111111111111")).toBe(true);
  });
});

describe("out of credits", () => {
  it("tells a team how to get credits back", () => {
    expect(outOfCreditsCopy("team")).toEqual({
      title: "This team is out of credits",
      body: "New work can't start until the team has credits again. Ask your administrator to add credits to the team.",
      link: "See the team's credits",
    });
    expect(outOfCreditsCopy("personal").title).toBe("You're out of credits");
  });

  const button = (label: string) => [...view!.container.querySelectorAll("button")].find((node) => node.textContent?.includes(label));
  const mission = {
    id: "m1", companyId: "c1", phaseVersion: 3, plan: null, estimate: null, launchBlockers: [], executionBudgetCapCents: null,
  } as unknown as MissionView;

  it("says so in the composer and keeps a request from being sent", async () => {
    fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/credits": credits("2000000", true, false) });
    view = render(<RequireWorkspace><OrqestraHome /></RequireWorkspace>);
    await settle();
    expect(view.container.textContent).toContain("You're out of credits");
    expect(view.container.textContent).toContain("Ask your administrator to add credits.");
    expect(button("Get started")?.hasAttribute("disabled")).toBe(true);
  });

  it("replaces Start work with the notice, and shows Start work while credits cover it", async () => {
    fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/credits": credits("2000000", true, false) });
    view = render(<RequireWorkspace><StartWorkDialog mission={mission} /></RequireWorkspace>);
    await settle();
    expect(view.container.textContent).toContain("You're out of credits");
    expect(button("Start work")).toBeUndefined();
    view.unmount();

    fakeServer({ ...SIGNED_IN, "GET /api/companies/c1/credits": credits("50000000") });
    view = render(<RequireWorkspace><StartWorkDialog mission={mission} /></RequireWorkspace>);
    await settle();
    expect(view.container.textContent).not.toContain("out of credits");
    expect(button("Start work")).toBeDefined();
  });
});

describe("Settings → Model key", () => {
  const noKey = { body: { key: null, runFeeCredits: 2, creditsEnabled: true } };
  const withKey = (status: "ok" | "refused", message: string | null = null) => ({ body: {
    key: { connectionId: "k1", name: "My OpenRouter key", status, message, addedAt: new Date().toISOString() },
    runFeeCredits: 2, creditsEnabled: true,
  } });

  it("adds a key as a shared OpenRouter connection, with the fee explained", async () => {
    let added = false;
    const server = fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/credits": credits("50000000"),
      "GET /api/companies/c1/credits/ledger": { body: { entries: [], nextCursor: null } },
      "GET /api/companies/c1/model-key": () => (added ? withKey("ok") : noKey),
      "POST /api/companies/c1/ai-connections": () => { added = true; return { status: 201, body: { connectionId: "k1", grantId: "g1" } }; },
    });
    view = render(<RequireWorkspace><OrqestraSettings /></RequireWorkspace>, { path: "/settings" });
    await settle();
    expect(view.container.textContent).toContain("You pay OpenRouter directly. Orqestra charges 2 credits for each run.");

    await type(byLabel(view.container, "Your OpenRouter key"), "sk-or-test");
    await click(byText(view.container, "Add key", "button"));
    await settle();
    expect(server.calls.find((call) => call.method === "POST" && call.path === "/api/companies/c1/ai-connections")?.body).toEqual({
      provider: "openrouter", method: "api_key", name: "My OpenRouter key", ownership: "shared", apiKey: "sk-or-test", agentIds: [], allAgents: true,
    });
    expect(view.container.textContent).toContain("Your team uses My OpenRouter key.");
  });

  it("says when OpenRouter refuses a key, at saving and during work", async () => {
    fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/credits": credits("50000000"),
      "GET /api/companies/c1/credits/ledger": { body: { entries: [], nextCursor: null } },
      "GET /api/companies/c1/model-key": noKey,
      "POST /api/companies/c1/ai-connections": { status: 422, body: { error: "The provider rejected this API key.", code: "ai_connection_api_key_rejected" } },
    });
    view = render(<RequireWorkspace><OrqestraSettings /></RequireWorkspace>, { path: "/settings" });
    await settle();
    await type(byLabel(view.container, "Your OpenRouter key"), "sk-or-bad");
    await click(byText(view.container, "Add key", "button"));
    await settle();
    expect(view.container.textContent).toContain("Your OpenRouter key was refused: The provider rejected this API key.");
    view.unmount();

    fakeServer({
      ...SIGNED_IN,
      "GET /api/companies/c1/credits": credits("50000000"),
      "GET /api/companies/c1/credits/ledger": { body: { entries: [], nextCursor: null } },
      "GET /api/companies/c1/model-key": withKey("refused", "Sign in again to restore this AI connection."),
    });
    view = render(<RequireWorkspace><OrqestraSettings /></RequireWorkspace>, { path: "/settings" });
    await settle();
    expect(view.container.textContent).toContain("Your OpenRouter key was refused: Sign in again to restore this AI connection.");
    expect(view.container.textContent).toContain("it never moves to Orqestra's key on its own");
  });
});
