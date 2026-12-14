// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminRequestDetailPage } from "./AdminRequestDetail";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: "r1", title: "Launch the spring menu", phase: "executing", companyId: "c1", companyName: "Bakery team", issuePrefix: "BAK",
    createdBy: { userId: "u1", name: "Ada" }, createdAt: "2026-12-10T10:00:00Z", phaseEnteredAt: "2026-12-11T10:00:00Z",
    planningBudgetCents: 500, executionBudgetCapCents: null, costCents: 1234, stopCode: null,
    projectId: "p1", rootIssueId: "i1", currentStep: "draft_copy", stepAttempts: 2,
    approvedAt: "2026-12-10T12:00:00Z", launchedAt: "2026-12-10T13:00:00Z", completedAt: null, cancelledAt: null,
    nodesByStatus: { done: 3, in_progress: 1 }, runsByStatus: { succeeded: 5, failed: 1 },
    timeline: [{ kind: "phase", label: "awaiting_approval", at: "2026-12-10T11:00:00Z" }, { kind: "approval", label: "approved", at: "2026-12-10T12:00:00Z" }],
    ...overrides,
  };
}

const fetchMock = vi.fn();
let response: () => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  response = () => Response.json(detail());
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/requests/r1") return response();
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
async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/admin/requests/r1"]}>
        <Routes><Route path="/admin/requests/:requestId" element={<AdminRequestDetailPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin request detail page", () => {
  it("shows the phase, facts, plan and run counts, timeline and a link to the workspace's runs", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(container.querySelector("h1")?.textContent).toBe("Launch the spring menu");
    expect(text).toContain("r1");
    expect(text).toContain("Executing");
    expect(text).toContain("$5.00");
    expect(text).toContain("No cap");
    expect(text).toContain("$12.34");
    expect(text).toContain("Draft copy");
    expect(text).toContain("prompt and documents are not shown");
    expect(container.querySelector('[aria-label="Plan steps by status"]')!.textContent).toContain("Done");
    expect(container.querySelector('[aria-label="Runs by status"]')!.textContent).toContain("Succeeded");
    expect(container.querySelector('table[aria-label="Request timeline"]')!.textContent).toContain("Awaiting approval");
    expect(container.querySelector('a[href="/admin/runs?companyId=c1"]')).not.toBeNull();
    expect(container.querySelector('a[href="/admin/workspaces/c1"]')?.textContent).toBe("Bakery team");
  });

  it("says what comes next when nothing has run yet", async () => {
    response = () => Response.json(detail({ nodesByStatus: {}, runsByStatus: {}, timeline: [] }));
    await render();
    expect(container.textContent).toContain("No plan steps yet.");
    expect(container.textContent).toContain("No runs yet.");
    expect(container.textContent).toContain("Nothing recorded yet.");
  });

  it("says the request didn't load and offers a retry", async () => {
    response = () => Response.json({ error: "Request not found" }, { status: 404 });
    await render();
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Couldn't load this request");
    expect(alert.querySelector('a[href="/admin/requests"]')).not.toBeNull();
  });
});
