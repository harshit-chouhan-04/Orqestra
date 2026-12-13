// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activityCaveat, AdminUsersPage } from "./AdminUsers";

vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));

function user(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, name: `Person ${id}`, email: `${id}@example.com`, emailVerified: true, status: "active",
    createdAt: "2026-11-01T00:00:00Z", lastActiveAt: null, workspaceCount: 1, instanceRoles: [], signInMethods: ["google"],
    ...overrides,
  };
}

const summary = {
  totalUsers: 12, newUsers7d: 2, newUsers30d: 5, activeUsers1d: 1, activeUsers7d: 3, activeUsers30d: 4,
  suspendedUsers: 1, activityTrackedSince: null as string | null,
};

const fetchMock = vi.fn();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/people/summary") return Response.json(summary);
    if (url.pathname !== "/api/instance/admin/users") throw new Error(`Unexpected request: ${path}`);
    if (url.searchParams.get("cursor") === "next") return Response.json({ items: [user("u3")], nextCursor: null });
    return Response.json({
      items: [user("u1", { instanceRoles: ["instance_admin"], lastActiveAt: "2026-12-12T10:00:00Z" }), user("u2", { status: "suspended" })],
      nextCursor: "next",
    });
  });
  vi.stubGlobal("fetch", fetchMock);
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
function userQueries() {
  return fetchMock.mock.calls
    .map(([path]) => new URL(path as string, "http://localhost"))
    .filter((url) => url.pathname === "/api/instance/admin/users")
    .map((url) => url.searchParams);
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
function Location() {
  const location = useLocation();
  return <p data-testid="search">{location.search}</p>;
}

async function render(path = "/admin/users") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <Routes><Route path="/admin/users" element={<><AdminUsersPage /><Location /></>} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin users page", () => {
  it("says the active count is not recorded yet, or since when it is counted", async () => {
    const now = new Date("2026-12-13T00:00:00Z").getTime();
    expect(activityCaveat(null, now)).toBe("Not recorded yet");
    expect(activityCaveat("2026-12-01T00:00:00Z", now)).toMatch(/^Counted since Dec 1, 2026$/);
    expect(activityCaveat("2026-01-01T00:00:00Z", now)).toBe("Seen in the last 30 days");

    await render();
    expect(container.textContent).toContain("Active in 30 days");
    expect(container.textContent).toContain("Not recorded yet");
    expect(container.textContent).toContain("Suspended");
  });

  it("lists people with status, roles and links, and loads more", async () => {
    await render();
    const table = container.querySelector('table[aria-label="Users"]')!;
    expect(table.textContent).toContain("Person u1");
    expect(table.textContent).toContain("Super Admin");
    expect(table.textContent).toContain("Google");
    expect(table.textContent).toContain("Not recorded");
    expect(table.querySelector("time")?.getAttribute("title")).toBeTruthy();
    expect([...table.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["/admin/users/u1", "/admin/users/u2"]);
    expect(userQueries()[0]!.get("limit")).toBe("50");

    await act(async () => { button("Load more")!.click(); });
    await settle();
    expect(userQueries().at(-1)!.get("cursor")).toBe("next");
    expect(container.querySelectorAll('table[aria-label="Users"] tbody tr')).toHaveLength(3);
    expect(button("Load more")).toBeUndefined();
  });

  it("writes the search and status to the query string and asks the server again", async () => {
    await render();
    const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "ada");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    // The search waits for typing to pause before it reaches the URL.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
    await settle();
    expect(container.querySelector('[data-testid="search"]')!.textContent).toBe("?q=ada");
    expect(userQueries().at(-1)!.get("query")).toBe("ada");

    await act(async () => { button("Suspended")!.click(); });
    await settle();
    expect(container.querySelector('[data-testid="search"]')!.textContent).toBe("?q=ada&status=suspended");
    expect(userQueries().at(-1)!.get("status")).toBe("suspended");
    expect(userQueries().at(-1)!.get("query")).toBe("ada");

    await act(async () => { button("All")!.click(); });
    await settle();
    expect(userQueries().at(-1)!.has("status")).toBe(false);
  });

  it("starts from the query string", async () => {
    await render("/admin/users?q=bob&status=active");
    expect(container.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe("bob");
    expect(userQueries()[0]!.get("query")).toBe("bob");
    expect(userQueries()[0]!.get("status")).toBe("active");
  });
});
