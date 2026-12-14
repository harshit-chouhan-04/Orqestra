// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminOrderDetailPage } from "./AdminOrderDetail";
import { AdminPlanDetailPage } from "./AdminPlanDetail";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const ORDER_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const PLAN_ID = "cccccccc-0000-4000-8000-000000000003";

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID, companyId: "c1", companyName: "Bakery team", buyer: { userId: "u1", name: "Ada", email: "ada@example.com" },
    packId: "starter", packName: "Starter pack", credits: 500, amountMinor: 49_900, refundedMinor: 0, currency: "INR",
    status: "paid", provider: "razorpay", createdAt: "2026-12-10T10:00:00Z", paidAt: "2026-12-10T10:01:00Z",
    events: [
      { id: "e1", provider: "razorpay", providerEventId: "evt_1", type: "payment.captured", outcome: "credited", receivedAt: "2026-12-10T10:01:00Z" },
      { id: "e2", provider: "razorpay", providerEventId: "evt_2", type: "payment.captured", outcome: "amount_mismatch", receivedAt: "2026-12-10T10:02:00Z" },
    ],
    ledger: [{ id: "l1", kind: "purchase", credits: "500", note: null, createdAt: "2026-12-10T10:01:00Z" },
      { id: "l2", kind: "refund", credits: "-99.8", note: "Partial refund", createdAt: "2026-12-11T10:01:00Z" }],
    canRefund: true,
    ...overrides,
  };
}

function plan() {
  return {
    id: PLAN_ID, companyId: "c1", companyName: "Bakery team", buyer: { userId: "u1", name: null, email: "ada@example.com" },
    planId: "monthly", planName: "Monthly 1200", credits: 1200, amountMinor: 99_900, currency: "INR", provider: "razorpay",
    status: "halted", currentPeriodEnd: "2027-01-10T12:00:00Z", cancelAtPeriodEnd: false, createdAt: "2026-11-10T10:00:00Z",
    charges: [{ id: "ch1", amountMinor: 99_900, refundedMinor: 0, credits: 1200, chargedAt: "2026-12-10T10:00:00Z" }],
    events: [{ id: "e9", provider: "razorpay", providerEventId: "evt_9", type: "subscription.halted", outcome: "failed", receivedAt: "2026-12-11T10:00:00Z" }],
  };
}

const fetchMock = vi.fn();
let current: Record<string, unknown>;
let detailResponse: () => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  current = detail();
  detailResponse = () => Response.json(current);
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === `/api/instance/admin/orders/${ORDER_ID}`) return detailResponse();
    if (url.pathname === `/api/instance/admin/subscriptions/${PLAN_ID}`) return Response.json(plan());
    if (url.pathname === `/api/instance/credit-orders/${ORDER_ID}/refund`) return Response.json({ orderId: ORDER_ID, status: "refund_pending" });
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  mocks.permissions = ["admin.billing.read", "admin.billing.refund", "admin.workspaces.read", "admin.users.read"];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
function detailFetches() {
  return fetchMock.mock.calls.filter(([path]) => new URL(path as string, "http://localhost").pathname === `/api/instance/admin/orders/${ORDER_ID}`).length;
}
async function render(path = `/admin/billing/orders/${ORDER_ID}`) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/admin/billing/orders/:orderId" element={<AdminOrderDetailPage />} />
          <Route path="/admin/billing/plans/:subscriptionId" element={<AdminPlanDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin order detail page", () => {
  it("shows the order facts, provider events in words without payload, and the ledger", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("Starter pack");
    expect(text).toContain(ORDER_ID);
    expect(text).toContain("Paid");
    expect(text).toContain("₹499");
    expect(text).toContain("Nothing refunded");
    expect(text).toContain("Razorpay");
    expect(container.querySelector('a[href="/admin/workspaces/c1"]')).not.toBeNull();
    expect(container.querySelector('a[href="/admin/users/u1"]')).not.toBeNull();

    const events = container.querySelector('table[aria-label="Provider events"]')!;
    expect(events.textContent).toContain("payment.captured");
    expect(events.textContent).toContain("Credits added");
    expect(events.textContent).toContain("Amount didn't match");
    expect(events.textContent).not.toContain("amount_mismatch");
    expect(events.textContent?.toLowerCase()).not.toContain("payload");

    const ledger = container.querySelector('table[aria-label="Credit ledger"]')!;
    expect(ledger.textContent).toContain("Purchase");
    expect(ledger.textContent).toContain("+500");
    expect(ledger.textContent).toContain("−99.8");
    expect(ledger.textContent).toContain("Partial refund");
  });

  it("offers Refund only when the order can be refunded, and refreshes after refunding", async () => {
    await render();
    expect(button("Refund")).toBeDefined();
    const before = detailFetches();
    await act(async () => { button("Refund")!.click(); });
    await settle();
    expect(document.body.textContent).toContain("Up to ₹499 can be refunded.");
    const noteLabel = [...document.querySelectorAll("label")].find((node) => node.textContent === "Note")!;
    const note = document.getElementById(noteLabel.getAttribute("for")!) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note, "Charged twice");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { button("Refund ₹499")!.click(); });
    await settle();
    expect(fetchMock.mock.calls.some(([path]) => String(path).endsWith(`/credit-orders/${ORDER_ID}/refund`))).toBe(true);
    expect(detailFetches()).toBeGreaterThan(before);
    expect(container.textContent).toContain("Refund requested");
  });

  it("hides Refund when canRefund is false or without the permission", async () => {
    current = detail({ canRefund: false, status: "refunded", refundedMinor: 49_900 });
    await render();
    expect(container.textContent).toContain("Refunded");
    expect(button("Refund")).toBeUndefined();

    act(() => root.unmount());
    root = createRoot(container);
    current = detail();
    mocks.permissions = ["admin.billing.read"];
    await render();
    expect(container.textContent).toContain("Starter pack");
    expect(button("Refund")).toBeUndefined();
    expect(container.querySelector('a[href="/admin/users/u1"]')).toBeNull();
  });

  it("says the order failed to load and offers a retry", async () => {
    detailResponse = () => Response.json({ error: "Not found" }, { status: 404 });
    await render();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(button("Try again")).toBeDefined();
    expect(container.querySelector('a[href="/admin/billing"]')).not.toBeNull();
  });
});

describe("the admin plan detail page", () => {
  it("shows the plan, its charges and events in words", async () => {
    await render(`/admin/billing/plans/${PLAN_ID}`);
    const text = container.textContent ?? "";
    expect(text).toContain("Monthly 1200");
    expect(text).toContain("Payment failing");
    expect(text).toContain("ada@example.com");
    expect(text).toContain("₹999");
    const charges = container.querySelector('table[aria-label="Plan charges"]')!;
    expect(charges.textContent).toContain("₹999");
    expect(charges.textContent).toContain("1,200");
    const events = container.querySelector('table[aria-label="Provider events"]')!;
    expect(events.textContent).toContain("subscription.halted");
    expect(events.textContent).toContain("Payment failed");
  });
});
