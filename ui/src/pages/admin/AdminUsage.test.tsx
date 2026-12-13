// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminUsagePage, usageRowLabel } from "./AdminUsage";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const figures = (costCents: number, runs = 2) => ({ costCents, inputTokens: 10_000, cachedInputTokens: 0, outputTokens: 2_000, events: runs * 2, runs });
const row = (key: string | null, label: string | null, costCents: number, extra: Record<string, unknown> = {}) => ({
  key, label, companyId: null, companyName: null, ...figures(costCents), ...extra,
});

function report(groupBy: string, overrides: Record<string, unknown> = {}) {
  const rowsByGroup: Record<string, unknown[]> = {
    day: [row("2026-12-11", null, 400), row("2026-12-12", null, 600)],
    agent: [
      row("agent-1", "Pastry engineer", 700, { companyId: "c1", companyName: "Bakery team" }),
      row("agent-2", null, 200, { companyId: "c1", companyName: "Bakery team" }),
      row(null, null, 100),
    ],
    user: [row("u1", "Ada", 800), row(null, null, 200)],
    workspace: [row("c1", "Bakery team", 1000, { companyId: "c1", companyName: "Bakery team" })],
  };
  return {
    from: "2026-11-13T00:00:00Z", to: "2026-12-13T00:00:00Z", groupBy,
    totals: figures(1_000, 10), previousTotals: figures(800, 5),
    byPaidBy: { platform: 600, workspace: 300, subscription: 0, unknown: 100 },
    creditsCharged: "1250.5",
    previousCreditsCharged: "1000",
    rows: rowsByGroup[groupBy] ?? [],
    truncated: false,
    ...overrides,
  };
}

const fetchMock = vi.fn();
let usageResponse: (groupBy: string) => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  usageResponse = (groupBy) => Response.json(report(groupBy));
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/usage") return usageResponse(url.searchParams.get("groupBy") ?? "day");
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  mocks.permissions = ["admin.analytics.read", "admin.workspaces.read", "admin.users.read", "admin.runs.read"];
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
function usageQueries() {
  return fetchMock.mock.calls
    .map(([path]) => new URL(path as string, "http://localhost"))
    .filter((url) => url.pathname === "/api/instance/admin/usage")
    .map((url) => url.searchParams);
}
function chip(group: string, text: string) {
  return [...document.querySelectorAll(`[role="group"][aria-label="${group}"] button`)].find((node) => node.textContent === text) as HTMLButtonElement | undefined;
}
function Location() {
  const location = useLocation();
  return <p data-testid="search">{location.search}</p>;
}
async function render(path = "/admin/usage") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/admin/usage" element={<><AdminUsagePage /><Location /></>} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("usage row labels", () => {
  it("never shows a raw id or null", () => {
    expect(usageRowLabel({ key: null, label: null }, "user")).toBe("No person");
    expect(usageRowLabel({ key: "agent-2", label: null }, "agent")).toBe("Deleted AI worker");
    expect(usageRowLabel({ key: null, label: null }, "project")).toBe("No project");
    expect(usageRowLabel({ key: "openrouter", label: null }, "provider")).toBe("OpenRouter");
    expect(usageRowLabel({ key: "2026-12-12", label: null }, "day")).toBe("Dec 12, 2026");
  });
});

describe("the admin usage and cost page", () => {
  it("shows totals with change, cost by who paid, and cost by day as a chart", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("AI cost");
    expect(text).toContain("$10.00");
    expect(text).toContain("Up 25% on the previous period");
    expect(text).toContain("Tokens in");
    expect(text).toContain("Runs with cost");
    expect(text).toContain("1,250.5");
    expect(text).toContain("Platform key");
    expect(text).toContain("Workspace key");
    expect(text).toContain("$6.00");
    expect(text).toContain("Dec 12, 2026");
    expect(container.querySelector('table[aria-label^="AI cost by"]')).toBeNull();
    const params = usageQueries()[0]!;
    expect(params.get("groupBy")).toBe("day");
    expect(params.get("from")).toBeTruthy();
  });

  it("switches the grouping, and shows plain words for rows with no name", async () => {
    await render();
    await act(async () => { chip("Group by", "AI worker")!.click(); });
    await settle();
    expect(usageQueries().at(-1)!.get("groupBy")).toBe("agent");
    expect(container.querySelector('[data-testid="search"]')!.textContent).toContain("groupBy=agent");
    const table = container.querySelector('table[aria-label="AI cost by AI worker"]')!;
    expect(table.textContent).toContain("Pastry engineer");
    expect(table.textContent).toContain("Deleted AI worker");
    expect(table.textContent).toContain("No AI worker");
    expect(table.textContent).not.toContain("agent-2");
    expect(table.textContent).not.toContain("null");
    expect(table.textContent).toContain("70%");
    expect(table.querySelector('a[href="/admin/runs?agentId=agent-1"]')).not.toBeNull();
    expect(table.querySelector('a[href="/admin/workspaces/c1"]')).not.toBeNull();

    await act(async () => { chip("Group by", "Person")!.click(); });
    await settle();
    const people = container.querySelector('table[aria-label="AI cost by person"]')!;
    expect(people.textContent).toContain("No person");
    expect(people.querySelector('a[href="/admin/users/u1"]')).not.toBeNull();
  });

  it("filters by who paid", async () => {
    await render("/admin/usage?groupBy=workspace");
    await act(async () => { chip("Paid by", "Subscription")!.click(); });
    await settle();
    expect(usageQueries().at(-1)!.get("paidBy")).toBe("subscription");
    expect(usageQueries().at(-1)!.get("groupBy")).toBe("workspace");
  });

  it("says when only the top groups are shown", async () => {
    usageResponse = (groupBy) => Response.json(report(groupBy, { truncated: true }));
    await render("/admin/usage?groupBy=workspace");
    expect(container.textContent).toContain("Showing the top 1, by cost.");
  });

  it("says what to do when there is no cost, and when it fails", async () => {
    usageResponse = (groupBy) => Response.json(report(groupBy, { totals: { ...figures(0, 0), events: 0 }, rows: [] }));
    await render();
    expect(container.textContent).toContain("No AI cost recorded in this range.");

    act(() => root.unmount());
    root = createRoot(container);
    usageResponse = () => Response.json({ error: "boom" }, { status: 500 });
    await render();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect([...document.querySelectorAll("button")].some((node) => node.textContent === "Try again")).toBe(true);
  });
});
