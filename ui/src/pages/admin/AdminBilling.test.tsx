// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminBillingPage } from "./AdminBilling";
import { changeVsPrevious, formatMoney } from "./admin-money";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const ORDER_ID = "aaaaaaaa-0000-4000-8000-000000000001";

function order(overrides: Record<string, unknown> = {}) {
  return {
    id: ORDER_ID, companyId: "c1", companyName: "Bakery team", buyer: { userId: "u1", name: "Ada", email: "ada@example.com" },
    packId: "starter", packName: "Starter", credits: 500, amountMinor: 49_900, refundedMinor: 9_980, currency: "INR",
    status: "partly_refunded", provider: "razorpay", createdAt: "2026-12-10T10:00:00Z", paidAt: "2026-12-10T10:01:00Z",
    ...overrides,
  };
}

const summary = {
  from: "2026-11-13T00:00:00Z", to: "2026-12-13T00:00:00Z",
  byStatus: { created: 1, paid: 3, failed: 0, refund_pending: 0, refunded: 0, partly_refunded: 1 },
  totals: [
    { currency: "INR", grossMinor: 249_500, refundedMinor: 9_980, netMinor: 239_520, paidOrders: 4, planCharges: 1 },
    { currency: "USD", grossMinor: 1_000, refundedMinor: 0, netMinor: 1_000, paidOrders: 1, planCharges: 0 },
  ],
  previousTotals: [{ currency: "INR", grossMinor: 200_000, refundedMinor: 0, netMinor: 200_000, paidOrders: 2, planCharges: 1 }],
  activePlans: 2,
  flaggedEvents: 0,
};

const fetchMock = vi.fn();
let ordersResponse: () => Response;
let summaryResponse: () => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  ordersResponse = () => Response.json({ items: [order(), order({ id: "bbbbbbbb-0000-4000-8000-000000000002", status: "created", refundedMinor: 0, paidAt: null })], nextCursor: null });
  summaryResponse = () => Response.json(summary);
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/orders/summary") return summaryResponse();
    if (url.pathname === "/api/instance/admin/orders") return ordersResponse();
    if (url.pathname === "/api/instance/payment-events/flagged") return Response.json({ events: [] });
    if (url.pathname === "/api/instance/credit-subscriptions") return Response.json({ subscriptions: [] });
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
function queries(pathname: string) {
  return fetchMock.mock.calls
    .map(([path]) => new URL(path as string, "http://localhost"))
    .filter((url) => url.pathname === pathname)
    .map((url) => url.searchParams);
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
function Location() {
  const location = useLocation();
  return <p data-testid="search">{location.search}</p>;
}
async function render(path = "/admin/billing") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/admin/billing" element={<><AdminBillingPage /><Location /></>} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("money formatting", () => {
  it("formats minor units in the row's currency and describes change", () => {
    expect(formatMoney(49_950, "INR")).toBe("₹499.50");
    expect(formatMoney(49_900, "INR")).toBe("₹499");
    expect(formatMoney(1_234, "USD")).toBe("$12.34");
    expect(formatMoney(500, "XX1")).toBe("XX1 5");
    expect(changeVsPrevious(150, 100)).toBe("Up 50% on the previous period");
    expect(changeVsPrevious(50, 100)).toBe("Down 50% on the previous period");
    expect(changeVsPrevious(10, 0)).toBe("None in the previous period");
    expect(changeVsPrevious(100, 100)).toBe("Same as the previous period");
  });
});

describe("the admin orders and billing page", () => {
  it("shows gross, refunded and net per currency with change, and the counts", async () => {
    await render();
    const summaryNode = container.querySelector('section[aria-label="Money in this range"]')!;
    const inr = summaryNode.querySelector('[data-currency="INR"]')!;
    expect(inr.textContent).toContain("Gross in INR");
    expect(inr.textContent).toContain("₹2,495");
    expect(inr.textContent).toContain("₹99.80");
    expect(inr.textContent).toContain("₹2,395.20");
    expect(inr.textContent).toContain("Up 25% on the previous period");
    const usd = summaryNode.querySelector('[data-currency="USD"]')!;
    expect(usd.textContent).toContain("Gross in USD");
    expect(usd.textContent).toContain("$10");
    expect(usd.textContent).toContain("None in the previous period");
    expect(summaryNode.textContent).toContain("Paid orders");
    expect(summaryNode.textContent).toContain("Active plans");
    expect(summaryNode.textContent).toContain("Nothing needs a look");
    expect(queries("/api/instance/admin/orders/summary")[0]!.get("from")).toBeTruthy();
  });

  it("says when no money came in", async () => {
    summaryResponse = () => Response.json({ ...summary, totals: [], previousTotals: [] });
    await render();
    expect(container.textContent).toContain("No money came in during this range.");
  });

  it("lists orders in words with links, and the status chips change the request", async () => {
    await render();
    const table = container.querySelector('table[aria-label="Orders"]')!;
    expect(table.textContent).toContain("Starter");
    expect(table.textContent).toContain("₹499");
    expect(table.textContent).toContain("−₹99.80 refunded");
    expect(table.textContent).toContain("Partly refunded");
    expect(table.textContent).toContain("Not paid");
    expect(table.textContent).not.toContain("partly_refunded");
    expect(table.textContent).toContain("Razorpay");
    expect(table.querySelector(`a[href="/admin/billing/orders/${ORDER_ID}"]`)).not.toBeNull();
    expect(table.querySelector('a[href="/admin/workspaces/c1"]')).not.toBeNull();
    expect(table.querySelector('a[href="/admin/users/u1"]')).not.toBeNull();
    expect(queries("/api/instance/admin/orders")[0]!.get("status")).toBeNull();

    await act(async () => { button("Refunded")!.click(); });
    await settle();
    expect(queries("/api/instance/admin/orders").at(-1)!.get("status")).toBe("refunded");
    expect(container.querySelector('[data-testid="search"]')!.textContent).toContain("status=refunded");
  });

  it("sends the search and workspace filters from the URL", async () => {
    await render("/admin/billing?q=bakery&companyId=c1");
    const params = queries("/api/instance/admin/orders")[0]!;
    expect(params.get("query")).toBe("bakery");
    expect(params.get("companyId")).toBe("c1");
    expect(params.get("from")).toBeTruthy();
  });

  it("offers Refund only on orders with money left, and refunds from the dialog", async () => {
    await render();
    expect(document.querySelector('button[aria-label="Actions for Starter for Bakery team"]')).not.toBeNull();
    expect(document.querySelectorAll('button[aria-label="Actions for Starter for Bakery team"]').length).toBe(1);
    const trigger = document.querySelector<HTMLButtonElement>('button[aria-label="Actions for Starter for Bakery team"]')!;
    await act(async () => { trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 })); });
    await settle();
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === "Refund")!;
    await act(async () => { item.click(); });
    await settle();
    expect(document.body.textContent).toContain("Up to ₹399.20 can be refunded. Razorpay returns the money");
    const noteLabel = [...document.querySelectorAll("label")].find((node) => node.textContent === "Note")!;
    const note = document.getElementById(noteLabel.getAttribute("for")!) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(note, "Didn't need them");
      note.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { button("Refund ₹399.20")!.click(); });
    await settle();
    const refundCall = fetchMock.mock.calls.find(([path]) => String(path).endsWith(`/credit-orders/${ORDER_ID}/refund`))!;
    expect(JSON.parse(String((refundCall[1] as RequestInit).body))).toEqual({ amountMinor: 39_920, note: "Didn't need them" });
  });

  it("offers no refund without the refund permission", async () => {
    mocks.permissions = ["admin.billing.read"];
    await render();
    expect(container.textContent).toContain("Starter");
    expect(document.querySelector('button[aria-label^="Actions for"]')).toBeNull();
    expect(container.querySelector('table[aria-label="Orders"] a[href="/admin/workspaces/c1"]')).toBeNull();
  });

  it("says what to do when there are no orders, and when the list fails", async () => {
    ordersResponse = () => Response.json({ items: [], nextCursor: null });
    await render();
    expect(container.textContent).toContain("No orders in this range.");

    act(() => root.unmount());
    root = createRoot(container);
    ordersResponse = () => Response.json({ error: "boom" }, { status: 500 });
    await render();
    expect(container.textContent).toContain("Couldn't load the orders");
    expect(button("Try again")).toBeDefined();
  });
});
