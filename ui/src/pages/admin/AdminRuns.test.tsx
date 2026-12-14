// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminRunsPage } from "./AdminRuns";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const AGENT_ID = "22222222-2222-4222-8222-222222222222";

function run(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, status: "succeeded", agentId: AGENT_ID, agentName: "Pastry engineer", companyId: "c1", companyName: "Bakery team",
    issuePrefix: "BAK", issueId: null, invocationSource: "assignment", triggerDetail: null, errorCode: null,
    createdAt: "2026-12-12T09:59:00Z", startedAt: "2026-12-12T10:00:00Z", finishedAt: "2026-12-12T10:02:05Z",
    durationMs: 125_000, costCents: 321, inputTokens: 12_000, outputTokens: 800,
    ...overrides,
  };
}

const summary = { queued: 2, running: 3, succeeded24h: 40, failed24h: 4, cancelled24h: 1, medianDurationMs24h: 90_000 };

const fetchMock = vi.fn();
let listResponse: () => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  listResponse = () => Response.json({
    items: [run("aaaaaaaa-0000-4000-8000-000000000001"), run("bbbbbbbb-0000-4000-8000-000000000002", { status: "failed", errorCode: "adapter_failed", durationMs: null, startedAt: null })],
    nextCursor: null,
  });
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/runs/summary") return Response.json(summary);
    if (url.pathname === "/api/instance/admin/runs") return listResponse();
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
    .filter((url) => url.pathname === "/api/instance/admin/runs")
    .map((url) => url.searchParams);
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
function Location() {
  const location = useLocation();
  return <p data-testid="search">{location.search}</p>;
}
async function render(path = "/admin/runs") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/admin/runs" element={<><AdminRunsPage /><Location /></>} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin runs page", () => {
  it("shows the run summary and the runs with short ids, timing, cost and tokens", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("Queued");
    expect(text).toContain("Median duration");
    expect(text).toContain("1m 30s");
    const table = container.querySelector('table[aria-label="Runs"]')!;
    expect(table.textContent).toContain("aaaaaaaa");
    expect(table.textContent).not.toContain("aaaaaaaa-0000");
    expect(table.textContent).toContain("Succeeded");
    expect(table.textContent).toContain("adapter_failed");
    expect(table.textContent).toContain("Not started");
    expect(table.textContent).toContain("2m 5s");
    expect(table.textContent).toContain("$3.21");
    expect(table.textContent).toContain("12.0k in · 800 out");
    expect(table.querySelector('a[href="/admin/runs/aaaaaaaa-0000-4000-8000-000000000001"]')).not.toBeNull();
    expect(table.querySelector('a[href="/admin/workspaces/c1"]')).not.toBeNull();
    expect(listQueries()[0]!.get("from")).toBeTruthy();
  });

  it("takes the agent and workspace filters from the query string, and the status from the select", async () => {
    await render(`/admin/runs?agentId=${AGENT_ID}&companyId=c1`);
    expect(listQueries()[0]!.get("agentId")).toBe(AGENT_ID);
    expect(listQueries()[0]!.get("companyId")).toBe("c1");
    expect(container.textContent).toContain("Agent:");
    expect(container.textContent).toContain("Workspace:");

    const select = container.querySelector("select")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "failed");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(listQueries().at(-1)!.get("status")).toBe("failed");
    expect(listQueries().at(-1)!.get("agentId")).toBe(AGENT_ID);
    expect(container.querySelector('[data-testid="search"]')!.textContent).toContain("status=failed");
  });

  it("says what to do when there are no runs, and offers to clear filters", async () => {
    listResponse = () => Response.json({ items: [], nextCursor: null });
    await render();
    expect(container.textContent).toContain("No runs in this date range.");
    expect(button("Clear filters")).toBeUndefined();
  });

  it("offers to clear filters when filtered to nothing", async () => {
    listResponse = () => Response.json({ items: [], nextCursor: null });
    await render(`/admin/runs?agentId=${AGENT_ID}`);
    expect(container.textContent).toContain("No runs match these filters");
    await act(async () => { button("Clear filters")!.click(); });
    await settle();
    expect(container.querySelector('[data-testid="search"]')!.textContent).toBe("");
  });

  it("says the list failed to load and offers a retry", async () => {
    listResponse = () => Response.json({ error: "boom" }, { status: 500 });
    await render();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain("Couldn't load the runs");
    expect(button("Try again")).toBeDefined();
  });
});
