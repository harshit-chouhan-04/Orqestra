// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { BuyCreditsPanel } from "../components/BuyCredits";
import { OutOfCreditsNotice, outOfCreditsCopy, topUpAdvice } from "../components/CreditBalance";
import { formatPrice } from "../lib/checkout";
import { byText, click, fakeServer, render, settle, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const PERSONAL = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", kind: "personal", role: "owner" } as const;
const TEAM = { companyId: "c2", issuePrefix: "BAK", name: "Bakery team", kind: "team", role: "operator" } as const;
const PLAN = { id: "monthly", name: "Monthly", priceMinor: 99_900, credits: 1_200, providerPlanId: "plan_monthly" };
const PACKS = {
  available: true, canBuy: true, currency: "INR", packs: [{ id: "starter", name: "Starter", priceMinor: 49_900, credits: 500 }],
  plans: [PLAN], subscription: null,
};
const RUNNING = {
  subscriptionId: "s1", status: "active", planId: "monthly", planName: "Monthly", credits: 1_200, amountMinor: 99_900, currency: "INR",
  currentPeriodEnd: "2027-01-10T12:00:00.000Z", cancelAtPeriodEnd: false, createdAt: "2026-12-10T00:00:00.000Z",
};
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

  it("starts a monthly plan in checkout and says so once its first payment lands", async () => {
    let polls = 0;
    const calls = server({
      "POST /api/companies/c1/credits/subscriptions": { status: 201, body: {
        subscriptionId: "s1", provider: "razorpay", providerSubscriptionId: "sub_1", publicKey: "rzp_test_x",
        amountMinor: 99_900, currency: "INR", credits: 1_200, planName: "Monthly",
      } },
      "GET /api/companies/c1/credits/subscriptions/s1": () => ({ body: { ...RUNNING, status: ++polls < 2 ? "created" : "active" } }),
    });
    const opened = stubRazorpay("paid");
    view = render(<RequireWorkspace><BuyCreditsPanel pollMs={1} /></RequireWorkspace>);
    await settle();
    await click(document.querySelector<HTMLElement>('button[aria-label^="Start Monthly"]'));
    await settle(20);
    expect(calls.calls.find((call) => call.path === "/api/companies/c1/credits/subscriptions")?.body).toEqual({ planId: "monthly" });
    expect(opened[0]).toMatchObject({ key: "rzp_test_x", subscription_id: "sub_1" });
    expect(opened[0]).not.toHaveProperty("order_id");
    expect(document.body.textContent).toContain("Your Monthly plan is on.");
  });

  it("shows the running plan instead of the plans, and cancels it after a confirmation", async () => {
    let cancelled = false;
    const calls = server({
      "GET /api/companies/c1/credits/packs": () => ({ body: { ...PACKS, subscription: { ...RUNNING, cancelAtPeriodEnd: cancelled } } }),
      "POST /api/companies/c1/credits/subscriptions/s1/cancel": () => { cancelled = true; return { body: { ...RUNNING, cancelAtPeriodEnd: true } }; },
    });
    view = render(<RequireWorkspace><BuyCreditsPanel /></RequireWorkspace>);
    await settle();
    expect(document.body.textContent).toContain("Renews on 10 January 2027.");
    expect(document.querySelector('button[aria-label^="Start Monthly"]')).toBeNull();
    await click(byText(document.body, "Cancel plan", "button"));
    await settle();
    expect(document.body.textContent).toContain("Cancel the Monthly plan?");
    const confirm = [...document.querySelectorAll<HTMLElement>("[role=alertdialog] button")].find((node) => node.textContent === "Cancel plan");
    await click(confirm ?? null);
    await settle();
    expect(calls.calls.some((call) => call.path === "/api/companies/c1/credits/subscriptions/s1/cancel")).toBe(true);
    expect(document.body.textContent).toContain("Cancelled. It ends on 10 January 2027, and you keep the credits you have.");
  });
});
