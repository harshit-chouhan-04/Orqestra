// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminAgentsPage } from "./AdminAgents";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

function agent(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, name: `Agent ${id}`, role: "engineer", title: "Pastry engineer", status: "active", lifecycleState: "active",
    adapterType: "claude_local", model: "claude-sonnet", companyId: "c1", companyName: "Bakery team", issuePrefix: "BAK",
    budgetMonthlyCents: 10_000, lastHeartbeatAt: null, createdAt: "2026-11-01T00:00:00Z",
    runs30d: 42, failedRuns30d: 3, costCents30d: 9876,
    ...overrides,
  };
}

const summary = { byStatus: { active: 4, paused: 1 }, byModel: { "claude-sonnet": 3, unset: 2 } };

const fetchMock = vi.fn();
let listResponse: () => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  listResponse = () => Response.json({ items: [agent("a1"), agent("a2", { model: null, status: "paused" })], nextCursor: null });
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/agents/summary") return Response.json(summary);
    if (url.pathname === "/api/instance/admin/agents") return listResponse();
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  mocks.permissions = ["admin.runs.read"];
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
    .filter((url) => url.pathname === "/api/instance/admin/agents")
    .map((url) => url.searchParams);
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
function Location() {
  const location = useLocation();
  return <p data-testid="search">{location.search}</p>;
}
async function render(path = "/admin/agents") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/admin/agents" element={<><AdminAgentsPage /><Location /></>} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin AI workforce page", () => {
  it("shows status and model charts and the agents, each linking to its runs", async () => {
    await render();
    expect(container.querySelector('figure figcaption')?.textContent).toContain("Agents by status");
    expect(container.textContent).toContain("Not set");
    const table = container.querySelector('table[aria-label="Agents"]')!;
    expect(table.textContent).toContain("Agent a1");
    expect(table.textContent).toContain("Pastry engineer");
    expect(table.textContent).toContain("claude-sonnet");
    expect(table.textContent).toContain("Paused");
    expect(table.textContent).toContain("$98.76");
    expect(table.textContent).toContain("Never");
    expect([...table.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "/admin/runs?agentId=a1",
      "/admin/runs?agentId=a2",
    ]);
  });

  it("sends the status filter to the server", async () => {
    await render();
    const select = container.querySelector("select")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "error");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(container.querySelector('[data-testid="search"]')!.textContent).toBe("?status=error");
    expect(listQueries().at(-1)!.get("status")).toBe("error");
  });

  it("starts from the query string", async () => {
    await render("/admin/agents?q=pastry&status=paused");
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe("pastry");
    expect(listQueries()[0]!.get("query")).toBe("pastry");
    expect(listQueries()[0]!.get("status")).toBe("paused");
  });

  it("says what to do when there are no agents", async () => {
    listResponse = () => Response.json({ items: [], nextCursor: null });
    await render();
    expect(container.textContent).toContain("No agents yet.");
  });

  it("says the list failed to load and offers a retry", async () => {
    listResponse = () => Response.json({ error: "boom" }, { status: 500 });
    await render();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain("Couldn't load the agents");
    expect(button("Try again")).toBeDefined();
  });
});
