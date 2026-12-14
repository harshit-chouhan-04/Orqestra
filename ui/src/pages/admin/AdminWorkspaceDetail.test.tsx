// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminWorkspaceDetailPage, requestPhasePoints } from "./AdminWorkspaceDetail";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

function workspace(overrides: Record<string, unknown> = {}) {
  return {
    companyId: "c1", name: "Bakery team", issuePrefix: "BAK", kind: "team", status: "active", pauseReason: null, pausedAt: null,
    createdAt: "2026-11-01T00:00:00Z", owner: { userId: "u1", name: "Ada", email: "ada@example.com" },
    members: [{ userId: "u2", name: "Bob", email: "bob@example.com", membershipRole: "member", status: "active", joinedAt: "2026-11-02T00:00:00Z", userStatus: "suspended" }],
    balanceMicro: "97500000", requestsByPhase: { executing: 2, completed: 5 }, agentCount: 3,
    runs30d: { succeeded: 9, failed: 1 }, aiCostCents30d: 4200,
    recentLedger: [{ id: "l1", kind: "admin_adjustment", amountMicro: "25000000", note: "Welcome bonus", createdAt: "2026-12-01T00:00:00Z" }],
    orders: [{ id: "o1", status: "paid", credits: 500, amountMinor: 49_900, currency: "INR", createdAt: "2026-12-10T10:00:00Z", paidAt: "2026-12-10T10:01:00Z" }],
    ...overrides,
  };
}

const fetchMock = vi.fn();
let current: ReturnType<typeof workspace>;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  current = workspace();
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/workspaces/c1") return Response.json(current);
    if (url.pathname === "/api/instance/admin/audit") return Response.json({ items: [], nextCursor: null });
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  mocks.permissions = ["admin.workspaces.read", "admin.workspaces.suspend", "admin.credits.adjust", "admin.users.read", "admin.audit.read"];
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
async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/admin/workspaces/c1"]}>
        <Routes><Route path="/admin/workspaces/:companyId" element={<AdminWorkspaceDetailPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin workspace detail page", () => {
  it("orders request phases as missions move and drops empty ones", () => {
    expect(requestPhasePoints({ completed: 5, planning: 0, executing: 2, mystery: 1 })).toEqual([
      { label: "Executing", value: 2 },
      { label: "Completed", value: 5 },
      { label: "Mystery", value: 1 },
    ]);
  });

  it("shows the overview, members, credits and orders, and offers Suspend on an active workspace", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("Bakery team");
    expect(text).toContain("97.5");
    expect(text).toContain("$42.00");
    expect(container.querySelector("figure [data-bar]")).not.toBeNull();
    expect(text).toContain("Succeeded");
    expect(container.querySelector('a[href="/admin/users/u1"]')?.textContent).toBe("Ada");
    const members = container.querySelector('table[aria-label="Members"]')!;
    expect(members.querySelector("a")?.getAttribute("href")).toBe("/admin/users/u2");
    expect(members.textContent).toContain("Suspended");
    expect(container.querySelector('table[aria-label="Recent credit changes"]')!.textContent).toContain("Welcome bonus");
    expect(container.querySelector('table[aria-label="Orders"]')!.textContent).toContain("Paid");
    expect(button("Suspend")).toBeDefined();
    expect(button("Resume")).toBeUndefined();
    expect(button("Adjust credits")).toBeDefined();
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("targetType=company&targetId=c1"))).toBe(true);
  });

  it("offers Resume only for an admin suspension", async () => {
    current = workspace({ status: "paused", pauseReason: "admin", pausedAt: "2026-12-12T00:00:00Z" });
    await render();
    expect(container.textContent).toContain("Suspended by an admin");
    expect(button("Resume")).toBeDefined();
    expect(button("Suspend")).toBeUndefined();
  });

  it("names another pause reason and offers no Resume", async () => {
    current = workspace({ status: "paused", pauseReason: "budget", pausedAt: "2026-12-12T00:00:00Z" });
    await render();
    expect(container.textContent).toContain("Paused by budget");
    expect(container.textContent).toContain("can't be resumed here");
    expect(button("Resume")).toBeUndefined();
    expect(button("Suspend")).toBeUndefined();
  });

  it("gates credit adjustment and suspension on permissions", async () => {
    mocks.permissions = ["admin.workspaces.read"];
    await render();
    expect(container.textContent).toContain("Bakery team");
    expect(button("Adjust credits")).toBeUndefined();
    expect(button("Suspend")).toBeUndefined();
    // Without user access the owner is named, not linked.
    expect(container.querySelector('a[href="/admin/users/u1"]')).toBeNull();
  });

  it("hides the chart and says what comes next when there are no requests", async () => {
    current = workspace({ requestsByPhase: {}, runs30d: {} });
    await render();
    expect(container.querySelector("figure [data-bar]")).toBeNull();
    expect(container.textContent).toContain("No requests yet.");
    expect(container.textContent).toContain("No runs in the last 30 days.");
  });
});
