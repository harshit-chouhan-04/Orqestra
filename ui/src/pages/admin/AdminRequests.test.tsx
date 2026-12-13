// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminRequestsPage } from "./AdminRequests";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const COMPANY_ID = "11111111-1111-4111-8111-111111111111";

function request(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, title: `Launch ${id}`, phase: "executing", companyId: COMPANY_ID, companyName: "Bakery team", issuePrefix: "BAK",
    createdBy: { userId: "u1", name: "Ada" }, createdAt: "2026-12-10T10:00:00Z", phaseEnteredAt: "2026-12-11T10:00:00Z",
    planningBudgetCents: 500, executionBudgetCapCents: 5000, costCents: 1234, stopCode: null,
    ...overrides,
  };
}

const summary = { byPhase: { executing: 3, completed: 7, planning: 0 }, created30d: 9, completed30d: 6, failed30d: 1 };

const fetchMock = vi.fn();
let listResponse: (url: URL) => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  listResponse = (url) => (url.searchParams.get("cursor") === "next"
    ? Response.json({ items: [request("r3")], nextCursor: null })
    : Response.json({ items: [request("r1"), request("r2", { phase: "failed", createdBy: null })], nextCursor: "next" }));
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/requests/summary") return Response.json(summary);
    if (url.pathname === "/api/instance/admin/requests") return listResponse(url);
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  mocks.permissions = ["admin.runs.read", "admin.workspaces.read"];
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
function listQueries() {
  return fetchMock.mock.calls
    .map(([path]) => new URL(path as string, "http://localhost"))
    .filter((url) => url.pathname === "/api/instance/admin/requests")
    .map((url) => url.searchParams);
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
function Location() {
  const location = useLocation();
  return <p data-testid="search">{location.search}</p>;
}
async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}

async function render(path = "/admin/requests") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/admin/requests" element={<><AdminRequestsPage /><Location /></>} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin requests page", () => {
  it("shows the summary, the phase chart and the requests with links", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("Started in 30 days");
    expect(text).toContain("Failed in 30 days");
    expect(container.querySelectorAll("figure [data-bar]")).toHaveLength(2);
    const table = container.querySelector('table[aria-label="Requests"]')!;
    expect(table.textContent).toContain("Launch r1");
    expect(table.textContent).toContain("Executing");
    expect(table.textContent).toContain("Failed");
    expect(table.textContent).toContain("Ada");
    expect(table.textContent).toContain("$12.34");
    const hrefs = [...table.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(hrefs).toContain("/admin/requests/r1");
    expect(hrefs).toContain(`/admin/workspaces/${COMPANY_ID}`);
    const first = listQueries()[0]!;
    expect(first.get("limit")).toBe("50");
    expect(first.get("from")).toBeTruthy();
    expect(first.get("to")).toBeTruthy();

    await act(async () => { button("Load more")!.click(); });
    await settle();
    expect(listQueries().at(-1)!.get("cursor")).toBe("next");
    expect(container.querySelectorAll('table[aria-label="Requests"] tbody tr')).toHaveLength(3);
  });

  it("names the workspace without a link when the viewer can't open workspaces", async () => {
    mocks.permissions = ["admin.runs.read"];
    await render();
    const table = container.querySelector('table[aria-label="Requests"]')!;
    expect(table.textContent).toContain("Bakery team");
    expect(table.querySelector(`a[href="/admin/workspaces/${COMPANY_ID}"]`)).toBeNull();
  });

  it("sends the search, phase and date range to the server", async () => {
    await render();
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "launch");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    await settle();
    expect(listQueries().at(-1)!.get("query")).toBe("launch");

    await choose(container.querySelector("select")!, "completed");
    expect(container.querySelector('[data-testid="search"]')!.textContent).toBe("?q=launch&phase=completed");
    expect(listQueries().at(-1)!.get("phase")).toBe("completed");

    const before = listQueries().at(-1)!.get("from");
    await act(async () => { button("90 days")!.click(); });
    await settle();
    const after = listQueries().at(-1)!.get("from");
    expect(after).toBeTruthy();
    expect(new Date(after!).getTime()).toBeLessThan(new Date(before!).getTime());
  });

  it("filters to one workspace from the query string and names it", async () => {
    await render(`/admin/requests?companyId=${COMPANY_ID}`);
    expect(listQueries()[0]!.get("companyId")).toBe(COMPANY_ID);
    expect(container.textContent).toContain("Workspace:");
    expect(container.textContent).toContain("Bakery team");
  });

  it("says what to do when there are no requests, and offers to clear filters", async () => {
    listResponse = () => Response.json({ items: [], nextCursor: null });
    await render();
    expect(container.textContent).toContain("No requests in this date range.");
    expect(button("Clear filters")).toBeUndefined();

    await choose(container.querySelector("select")!, "failed");
    expect(container.textContent).toContain("No requests match these filters");
    await act(async () => { button("Clear filters")!.click(); });
    await settle();
    expect(container.querySelector('[data-testid="search"]')!.textContent).toBe("");
  });

  it("says the list failed to load and offers a retry", async () => {
    listResponse = () => Response.json({ error: "boom" }, { status: 500 });
    await render();
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Couldn't load the requests");
    expect(button("Try again")).toBeDefined();
  });
});
