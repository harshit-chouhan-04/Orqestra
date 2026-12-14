// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminUserDetailPage } from "./AdminUserDetail";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: "u1", name: "Ada Lovelace", email: "ada@example.com", emailVerified: true, status: "active",
    createdAt: "2026-11-01T00:00:00Z", lastActiveAt: "2026-12-12T10:00:00Z", workspaceCount: 1, instanceRoles: [],
    signInMethods: ["credential"], image: null, suspension: null,
    workspaces: [{ companyId: "c1", name: "Ada's workspace", issuePrefix: "ADA", kind: "personal", status: "active",
      membershipRole: "owner", membershipStatus: "active", joinedAt: "2026-11-01T00:00:00Z" }],
    requestsCreated30d: 7, aiCostCents30d: 1234, creditPurchases: { count: 2, amountMinor: 99_800, currency: "INR" },
    sessions: [
      { id: "s1", createdAt: "2026-12-10T10:00:00Z", updatedAt: "2026-12-12T10:00:00Z", expiresAt: "2026-12-20T10:00:00Z", device: "Chrome on macOS", current: true },
      { id: "s2", createdAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-02T10:00:00Z", expiresAt: "2026-12-15T10:00:00Z", device: null, current: false },
    ],
    ...overrides,
  };
}

const fetchMock = vi.fn();
let current: ReturnType<typeof detail>;
let suspendResponse: () => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  current = detail();
  suspendResponse = () => Response.json(detail({ status: "suspended" }));
  fetchMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/users/u1") return Response.json(current);
    if (url.pathname === "/api/instance/admin/users/u1/suspend" && init?.method === "POST") return suspendResponse();
    if (url.pathname === "/api/instance/admin/audit") return Response.json({ items: [], nextCursor: null });
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  mocks.permissions = ["admin.users.read", "admin.users.suspend", "admin.workspaces.read", "admin.audit.read"];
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
      <MemoryRouter initialEntries={["/admin/users/u1"]}>
        <Routes><Route path="/admin/users/:userId" element={<AdminUserDetailPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}
async function typeReason(value: string) {
  const textarea = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the admin user detail page", () => {
  it("shows the account, workspaces and sessions, with no IP address", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("Ada Lovelace");
    expect(text).toContain("Verified");
    expect(text).toContain("Email and password");
    expect(text).toContain("$12.34");
    expect(text).toContain("2 orders");
    expect(container.querySelector('table[aria-label="Workspaces"] a')?.getAttribute("href")).toBe("/admin/workspaces/c1");
    const sessions = container.querySelector('table[aria-label="Sessions"]')!;
    expect(sessions.textContent).toContain("Chrome on macOS");
    expect(sessions.textContent).toContain("This session");
    expect(sessions.textContent).toContain("Unknown device");
    expect(sessions.textContent).not.toMatch(/\bIP\b/);
    expect(sessions.textContent).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(fetchMock.mock.calls.some(([path]) => String(path).includes("targetType=user&targetId=u1"))).toBe(true);
  });

  it("offers no suspend action without the permission", async () => {
    mocks.permissions = ["admin.users.read"];
    await render();
    expect(container.textContent).toContain("Ada Lovelace");
    expect(button("Suspend")).toBeUndefined();
    expect(button("Unsuspend")).toBeUndefined();
    expect(container.querySelector('table[aria-label="Admin actions on this person"]')).toBeNull();
  });

  it("suspends with a required reason and shows a refusal inline", async () => {
    suspendResponse = () => Response.json({ error: "You can't suspend your own account." }, { status: 409 });
    await render();
    await act(async () => { button("Suspend")!.click(); });
    await settle();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Signs them out everywhere and blocks sign-in. Their workspaces keep running.");
    const submit = button("Suspend account") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await typeReason("Chargeback fraud");
    expect(submit.disabled).toBe(false);
    await act(async () => { submit.click(); });
    await settle();
    const call = fetchMock.mock.calls.find(([path]) => String(path).endsWith("/users/u1/suspend"))!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ reason: "Chargeback fraud" });
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe("You can't suspend your own account.");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("shows who suspended the person, when and why, and offers Unsuspend", async () => {
    current = detail({
      status: "suspended",
      suspension: { suspendedAt: "2026-12-11T09:00:00Z", suspendedBy: { id: "admin-1", name: "Grace" }, reason: "Chargeback fraud" },
      sessions: [],
    });
    await render();
    const banner = container.querySelector('[role="note"]')!;
    expect(banner.textContent).toContain("This account is suspended");
    expect(banner.textContent).toContain("by Grace");
    expect(banner.textContent).toContain("Reason: Chargeback fraud");
    expect(button("Unsuspend")).toBeDefined();
    expect(button("Suspend")).toBeUndefined();
    expect(container.textContent).toContain("Suspension signed them out everywhere.");
  });
});
