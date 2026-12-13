// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminWorkspacesPage, canAdjustCredits } from "./AdminWorkspaces";
import { CreditOrders, CreditPlans, FlaggedPaymentEvents, formatRupees, refundAmountMinor } from "./AdminBilling";

const mocks = vi.hoisted(() => ({
  workspaces: vi.fn(), adjust: vi.fn(), signOut: vi.fn(), navigate: vi.fn(), orders: vi.fn(), subscriptions: vi.fn(), refund: vi.fn(), flagged: vi.fn(),
  permissions: [] as string[],
}));
vi.mock("@/api/billing", () => ({ billingApi: { orders: mocks.orders, subscriptions: mocks.subscriptions, refund: mocks.refund, flaggedEvents: mocks.flagged, status: vi.fn() } }));
vi.mock("@/api/credits", () => ({ creditsApi: { workspaces: mocks.workspaces, adjust: mocks.adjust } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [{ id: "c2", issuePrefix: "BAK" }] }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a>,
  useNavigate: () => mocks.navigate,
}));
vi.mock("@/hooks/useSignOut", () => ({ useSignOut: () => ({ mutate: mocks.signOut, isPending: false }) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const ada = {
  companyId: "c1", name: "Ada's workspace", issuePrefix: "ADA", kind: "personal", status: "active",
  owner: { name: "Ada", email: "ada@example.com" }, balanceMicro: "97500000", requestCount: 3, memberCount: 1, createdAt: "2026-12-01T00:00:00Z",
};
const team = { ...ada, companyId: "c2", name: "Bakery team", issuePrefix: "BAK", kind: "team", owner: null, balanceMicro: "0", requestCount: 0 };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.workspaces.mockResolvedValue([ada, team]);
  mocks.adjust.mockResolvedValue({ balanceMicro: "122500000" });
  mocks.permissions = ["admin.workspaces.read", "admin.credits.adjust"];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function button(text: string) {
  return [...document.querySelectorAll("button")].find((element) => element.textContent === text);
}

function menuItem(text: string) {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === text);
}

async function openRowMenu(name: string) {
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="Actions for ${name}"]`);
  if (!trigger) return;
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  });
  await settle();
}

async function typeInto(label: string, value: string) {
  const labelNode = [...document.querySelectorAll("label")].find((node) => node.textContent === label);
  const input = document.getElementById(labelNode!.getAttribute("for")!) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the admin workspaces and billing pages", () => {
  it("needs a non-zero amount and a note to adjust credits", () => {
    expect(canAdjustCredits("25", "Welcome bonus")).toBe(true);
    expect(canAdjustCredits("0", "x")).toBe(false);
    expect(canAdjustCredits("25", "  ")).toBe(false);
    expect(canAdjustCredits("abc", "x")).toBe(false);
  });

  it("lists every workspace and adjusts one's credits, with no onboarding", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={client}><AdminWorkspacesPage /></QueryClientProvider>);
    });
    await settle();
    const text = container.textContent ?? "";
    expect(text).toContain("Ada's workspace");
    expect(text).toContain("Personal");
    expect(text).toContain("ada@example.com");
    expect(text).toContain("97.5");
    expect(text).toContain("Bakery team");
    expect(text).toContain("No owner");
    expect(text).not.toContain("organization");
    // Every row opens its admin detail page.
    expect([...container.querySelectorAll('table[aria-label="Workspaces"] a')].map((link) => link.getAttribute("href")))
      .toEqual(["/admin/workspaces/c1", "/admin/workspaces/c2"]);

    // Only a workspace the admin belongs to offers its board.
    await openRowMenu("Bakery team");
    expect(menuItem("Open board")).toBeDefined();
    await act(async () => { menuItem("Open board")!.click(); });
    await settle();
    expect(mocks.navigate).toHaveBeenCalledWith("/BAK/dashboard");

    await openRowMenu("Ada's workspace");
    expect(menuItem("Open board")).toBeUndefined();
    await act(async () => { menuItem("Adjust credits")!.click(); });
    await settle();
    await typeInto("Credits to add", "25");
    await typeInto("Note", "Welcome bonus");
    const submit = [...document.querySelectorAll("button[type=submit]")].find((node) => node.textContent === "Adjust credits") as HTMLButtonElement;
    await act(async () => { submit.click(); });
    await settle();
    expect(mocks.adjust).toHaveBeenCalledWith("c1", { amountCredits: 25, note: "Welcome bonus" });
    expect(mocks.workspaces).toHaveBeenCalledTimes(2);

    // The filter narrows the list to one kind.
    await act(async () => { [...document.querySelectorAll("button")].find((node) => node.textContent?.startsWith("Teams"))!.click(); });
    expect(container.textContent).toContain("Bakery team");
    expect(container.textContent).not.toContain("Ada's workspace");
  });

  it("offers no credit adjustment to an admin without that permission", async () => {
    mocks.permissions = ["admin.workspaces.read"];
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><AdminWorkspacesPage /></QueryClientProvider>));
    await settle();
    expect(container.textContent).toContain("Ada's workspace");
    await openRowMenu("Ada's workspace");
    expect(menuItem("Adjust credits")).toBeUndefined();
  });

  it("lists credit orders across workspaces with their status", async () => {
    mocks.orders.mockResolvedValue({ orders: [{
      orderId: "o1", status: "partly_refunded", packId: "starter", packName: "Starter", credits: 500, amountMinor: 49_900,
      currency: "INR", createdAt: "2026-12-10T10:00:00Z", paidAt: "2026-12-10T10:01:00Z",
      companyId: "c1", companyName: "Ada's workspace", buyerEmail: "ada@example.com", refundedMinor: 9_980,
    }] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><CreditOrders canRefund /></QueryClientProvider>));
    await settle();
    expect(container.textContent).toContain("Ada's workspace");
    expect(container.textContent).toContain("₹499");
    expect(container.textContent).toContain("−₹99.80 refunded");
    expect(container.textContent).toContain("Partly refunded");
    expect(formatRupees(49_950)).toBe("₹499.50");
    expect(button("Refund")).toBeDefined();

    // Without the refund permission the order shows but offers no refund.
    act(() => root.unmount());
    root = createRoot(container);
    const readOnly = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={readOnly}><CreditOrders canRefund={false} /></QueryClientProvider>));
    await settle();
    expect(container.textContent).toContain("Partly refunded");
    expect(button("Refund")).toBeUndefined();
  });

  it("lists monthly plans with their status, and nothing before the first one", async () => {
    mocks.subscriptions.mockResolvedValue({ subscriptions: [{
      subscriptionId: "s1", status: "active", planId: "monthly", planName: "Monthly", credits: 1200, amountMinor: 99_900,
      currency: "INR", currentPeriodEnd: "2027-01-10T12:00:00Z", cancelAtPeriodEnd: true, createdAt: "2026-12-10T10:00:00Z",
      companyId: "c1", companyName: "Ada's workspace", buyerEmail: "ada@example.com",
    }] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><CreditPlans /></QueryClientProvider>));
    await settle();
    expect(container.textContent).toContain("Monthly plans");
    expect(container.textContent).toContain("₹999");
    expect(container.textContent).toContain("Cancelled, ends with this month");

    mocks.subscriptions.mockResolvedValue({ subscriptions: [] });
    act(() => root.unmount());
    root = createRoot(container);
    const empty = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={empty}><CreditPlans /></QueryClientProvider>));
    await settle();
    expect(container.textContent).toBe("");
  });

  it("refunds a paid order from a dialog with an amount and a note", async () => {
    expect(refundAmountMinor("399.20", 39_920)).toBe(39_920);
    expect(refundAmountMinor("400", 39_920)).toBeNull();
    expect(refundAmountMinor("0", 39_920)).toBeNull();
    mocks.orders.mockResolvedValue({ orders: [{
      orderId: "o1", status: "partly_refunded", packId: "starter", packName: "Starter", credits: 500, amountMinor: 49_900,
      currency: "INR", createdAt: "2026-12-10T10:00:00Z", paidAt: "2026-12-10T10:01:00Z",
      companyId: "c1", companyName: "Ada's workspace", buyerEmail: "ada@example.com", refundedMinor: 9_980,
    }] });
    mocks.refund.mockResolvedValue({ orderId: "o1", status: "refund_pending" });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><CreditOrders canRefund /></QueryClientProvider>));
    await settle();
    await act(async () => { document.querySelector<HTMLButtonElement>('button[aria-label="Refund Starter for Ada\'s workspace"]')!.click(); });
    await settle();
    expect(document.body.textContent).toContain("Up to ₹399.20 can be refunded.");
    await typeInto("Note", "Didn't need them");
    await act(async () => { button("Refund ₹399.20")!.click(); });
    await settle();
    expect(mocks.refund).toHaveBeenCalledWith("o1", { amountMinor: 39_920, note: "Didn't need them" });
  });

  it("lists payment events that need a look", async () => {
    mocks.flagged.mockResolvedValue({ events: [{
      id: "e1", provider: "razorpay", providerEventId: "evt_1", type: "refund.processed", outcome: "unmatched_refund",
      companyId: null, companyName: null, orderId: null, subscriptionId: null, receivedAt: "2026-12-10T10:00:00Z",
    }] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><FlaggedPaymentEvents /></QueryClientProvider>));
    await settle();
    expect(container.textContent).toContain("Needs a look");
    expect(container.textContent).toContain("A refund for a payment Orqestra doesn't know · No workspace");
  });
});
