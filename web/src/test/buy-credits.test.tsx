// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { BuyCreditsPanel } from "../components/BuyCredits";
import { OutOfCreditsNotice, outOfCreditsCopy, topUpAdvice } from "../components/CreditBalance";
import { formatPrice } from "../lib/checkout";
import { click, fakeServer, render, settle, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const PERSONAL = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", kind: "personal", role: "owner" } as const;
const TEAM = { companyId: "c2", issuePrefix: "BAK", name: "Bakery team", kind: "team", role: "operator" } as const;
const PACKS = { available: true, canBuy: true, currency: "INR", packs: [{ id: "starter", name: "Starter", priceMinor: 49_900, credits: 500 }] };
const CHECKOUT = {
  orderId: "o1", provider: "razorpay", providerOrderId: "order_1", publicKey: "rzp_test_x",
  amountMinor: 49_900, currency: "INR", credits: 500, packName: "Starter",
};

const packButton = () => document.querySelector<HTMLElement>('button[aria-label^="Buy Starter"]');

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  window.localStorage.clear();
  vi.unstubAllGlobals();
  delete window.Razorpay;
});

function server(extra: Record<string, unknown> = {}, { team = false } = {}) {
  return fakeServer({
    "GET /api/auth/get-session": { body: SESSION },
    "POST /api/me/workspace/ensure": { body: { ...PERSONAL, created: false } },
    "GET /api/me/workspaces": { body: { workspaces: team ? [PERSONAL, TEAM] : [PERSONAL], canCreateTeam: false, maxTeamsPerUser: 5 } },
    "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
    "GET /api/companies/c1/credits": { body: { enabled: true, balanceMicro: "0", creditValueUsdCents: 1, signupGrantCredits: 0, canStart: false } },
    "GET /api/companies/c2/credits": { body: { enabled: true, balanceMicro: "0", creditValueUsdCents: 1, signupGrantCredits: 0, canStart: false } },
    "GET /api/companies/c1/credits/packs": { body: PACKS },
    ...(extra as Record<string, { status?: number; body?: unknown }>),
  });
}

/** A stand-in for Razorpay's widget that finishes the way `outcome` says. */
function stubRazorpay(outcome: "paid" | "closed") {
  const opened: Array<Record<string, unknown>> = [];
  window.Razorpay = class {
    constructor(private options: { handler: () => void; modal: { ondismiss: () => void } } & Record<string, unknown>) {}
    open() {
      opened.push(this.options);
      if (outcome === "paid") this.options.handler();
      else this.options.modal.ondismiss();
    }
  } as unknown as typeof window.Razorpay;
  return opened;
}

describe("buying credits", () => {
  it("formats prices in rupees", () => {
    expect(formatPrice(49_900, "INR")).toBe("₹499");
    expect(formatPrice(49_950, "INR")).toBe("₹499.50");
  });

  it("tells each person how to get credits", () => {
    expect(outOfCreditsCopy("personal", "buy")).toMatchObject({ link: "Buy credits", body: expect.stringContaining("Buy credits to keep going.") });
    expect(topUpAdvice("team", "ask_team")).toBe("Ask a team owner or admin to buy credits.");
    expect(topUpAdvice("personal", "ask_admin")).toBe("Ask your administrator to add credits.");
  });

  it("opens checkout for a pack and shows the credits once the payment lands", async () => {
    let polls = 0;
    const calls = server({
      "POST /api/companies/c1/credits/orders": { status: 201, body: CHECKOUT },
      "GET /api/companies/c1/credits/orders/o1": () => ({ body: { orderId: "o1", status: ++polls < 2 ? "created" : "paid" } }),
    });
    const opened = stubRazorpay("paid");
    view = render(<RequireWorkspace><BuyCreditsPanel pollMs={1} /></RequireWorkspace>);
    await settle();
    await click(packButton());
    await settle(20);

    expect(calls.calls.find((call) => call.path === "/api/companies/c1/credits/orders")?.body).toEqual({ packId: "starter" });
    expect(opened[0]).toMatchObject({ key: "rzp_test_x", order_id: "order_1", amount: 49_900, currency: "INR", prefill: { email: "ada@example.com" } });
    expect(document.body.textContent).toContain("Added 500 credits.");
  });

  it("says nothing was charged when checkout is closed", async () => {
    server({ "POST /api/companies/c1/credits/orders": { status: 201, body: CHECKOUT } });
    stubRazorpay("closed");
    view = render(<RequireWorkspace><BuyCreditsPanel pollMs={1} /></RequireWorkspace>);
    await settle();
    await click(packButton());
    await settle();
    expect(document.body.textContent).toContain("Checkout closed. You weren't charged.");
  });

  it("points a team member who can't buy to an owner or admin", async () => {
    server({ "GET /api/companies/c2/credits/packs": { body: { ...PACKS, canBuy: false } } }, { team: true });
    window.localStorage.setItem("orqestra:workspace:u1", "BAK");
    view = render(<RequireWorkspace><BuyCreditsPanel /><OutOfCreditsNotice /></RequireWorkspace>);
    await settle();
    expect(packButton()).toBeNull();
    expect(document.body.textContent).toContain("A team owner or admin can buy credits for the team.");
    expect(document.body.textContent).toContain("Ask a team owner or admin to buy credits.");
  });
});
