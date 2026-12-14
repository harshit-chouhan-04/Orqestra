// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INSTANCE_ADMIN_ROLES, instancePermissionsFor } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { AdminIndexRedirect, AdminShell, RequireAdminPermission } from "./AdminShell";

const mocks = vi.hoisted(() => ({ me: vi.fn(), signOut: vi.fn() }));
vi.mock("@/api/instanceAdmin", () => ({ instanceAdminApi: { me: mocks.me } }));
vi.mock("@/context/SidebarContext", () => ({ useSidebar: () => ({ isMobile: false, setSidebarOpen: vi.fn() }) }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [], selectedCompany: null }) }));
vi.mock("@/hooks/useSignOut", () => ({ useSignOut: () => ({ mutate: mocks.signOut, isPending: false }) }));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

function CurrentPath() {
  const location = useLocation();
  return <p data-testid="path">{location.pathname}</p>;
}

async function renderAt(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="admin" element={<AdminShell />}>
              <Route index element={<AdminIndexRedirect />} />
              <Route path="overview" element={<CurrentPath />} />
              <Route path="billing" element={<CurrentPath />} />
              <Route path="flags" element={<CurrentPath />} />
              <Route path="roles" element={<RequireAdminPermission permission="admin.roles.read"><CurrentPath /></RequireAdminPermission>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

const financeAdmin = {
  userId: "u1",
  roles: ["finance_admin"],
  permissions: ["admin.console.view", "admin.audit.read", "admin.workspaces.read", "admin.billing.read", "admin.billing.refund", "admin.credits.adjust"],
};

describe("the admin shell", () => {
  it("shows only the pages the viewer's role opens, grouped by area", async () => {
    mocks.me.mockResolvedValue(financeAdmin);
    await renderAt("/admin/billing");
    const nav = container.querySelector('nav[aria-label="Admin"]')!;
    const links = [...nav.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual([
      ["Workspaces", "/admin/workspaces"],
      ["Orders & billing", "/admin/billing"],
      ["Audit log", "/admin/audit"],
    ]);
    expect(nav.textContent).toContain("People");
    expect(nav.textContent).toContain("Governance");
    expect(nav.textContent).not.toContain("Platform");
    expect(nav.textContent).not.toContain("Roles");
    expect(container.textContent).toContain("Orqestra admin");
  });

  it("scrolls its own content, because the page body never scrolls", async () => {
    // index.css sets `body { overflow: hidden }` for the board, so a shell that
    // grows past the window would be cut off with no way to reach the rest.
    mocks.me.mockResolvedValue(financeAdmin);
    await renderAt("/admin/billing");
    const main = container.querySelector("main")!;
    expect(main.classList.contains("overflow-y-auto")).toBe(true);
    expect(main.parentElement!.classList.contains("h-dvh")).toBe(true);
    expect(main.parentElement!.classList.contains("overflow-hidden")).toBe(true);
  });

  it("lists Users first under People only for someone who may read users", async () => {
    mocks.me.mockResolvedValue({ ...financeAdmin, permissions: [...financeAdmin.permissions, "admin.users.read"] });
    await renderAt("/admin/billing");
    const links = [...container.querySelectorAll('nav[aria-label="Admin"] a')].map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links.slice(0, 2)).toEqual([["Users", "/admin/users"], ["Workspaces", "/admin/workspaces"]]);

    act(() => root.unmount());
    root = createRoot(container);
    mocks.me.mockResolvedValue(financeAdmin);
    await renderAt("/admin/billing");
    expect([...container.querySelectorAll('nav[aria-label="Admin"] a')].map((link) => link.textContent)).not.toContain("Users");
  });

  it("lists the Work pages between People and Money for someone who may read runs", async () => {
    mocks.me.mockResolvedValue({ ...financeAdmin, permissions: [...financeAdmin.permissions, "admin.runs.read"] });
    await renderAt("/admin/billing");
    const nav = container.querySelector('nav[aria-label="Admin"]')!;
    const links = [...nav.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual([
      ["Workspaces", "/admin/workspaces"],
      ["Requests", "/admin/requests"],
      ["AI workforce", "/admin/agents"],
      ["Runs", "/admin/runs"],
      ["Orders & billing", "/admin/billing"],
      ["Approvals & safety", "/admin/safety"],
      ["Audit log", "/admin/audit"],
    ]);
    expect(nav.textContent).toContain("Work");
  });

  it("lists Usage & cost under Money and Models under Platform only with their permissions", async () => {
    mocks.me.mockResolvedValue({ ...financeAdmin, permissions: [...financeAdmin.permissions, "admin.analytics.read", "admin.models.manage"] });
    await renderAt("/admin/billing");
    const links = [...container.querySelectorAll('nav[aria-label="Admin"] a')].map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual([
      ["Overview", "/admin/overview"],
      ["Workspaces", "/admin/workspaces"],
      ["Orders & billing", "/admin/billing"],
      ["Usage & cost", "/admin/usage"],
      ["Models", "/admin/models"],
      ["Audit log", "/admin/audit"],
    ]);

    act(() => root.unmount());
    root = createRoot(container);
    mocks.me.mockResolvedValue(financeAdmin);
    await renderAt("/admin/billing");
    const names = [...container.querySelectorAll('nav[aria-label="Admin"] a')].map((link) => link.textContent);
    expect(names).not.toContain("Usage & cost");
    expect(names).not.toContain("Models");
  });

  it("sends /admin to the first page the viewer may open, and keeps old tab links", async () => {
    mocks.me.mockResolvedValue({ ...financeAdmin, permissions: ["admin.console.view", "admin.billing.read"] });
    await renderAt("/admin");
    expect(container.querySelector('[data-testid="path"]')?.textContent).toBe("/admin/billing");

    act(() => root.unmount());
    root = createRoot(container);
    mocks.me.mockResolvedValue({ userId: "u1", roles: ["instance_admin"], permissions: ["admin.flags.manage", "admin.workspaces.read"] });
    await renderAt("/admin?tab=experimental");
    expect(container.querySelector('[data-testid="path"]')?.textContent).toBe("/admin/flags");
  });

  it.each(INSTANCE_ADMIN_ROLES)("opens /admin on the overview for %s", async (role) => {
    mocks.me.mockResolvedValue({ userId: "u1", roles: [role], permissions: instancePermissionsFor([role]) });
    await renderAt("/admin");
    expect(container.querySelector('[data-testid="path"]')?.textContent).toBe("/admin/overview");
  });

  it("lists Health, Integrations, Approvals & safety and Reports by role", async () => {
    const pages = async (role: string) => {
      act(() => root.unmount());
      root = createRoot(container);
      mocks.me.mockResolvedValue({ userId: "u1", roles: [role], permissions: instancePermissionsFor([role]) });
      await renderAt("/admin/billing");
      const names = [...container.querySelectorAll('nav[aria-label="Admin"] a')].map((link) => link.textContent);
      return ["Health", "Integrations", "Approvals & safety", "Reports"].filter((name) => names.includes(name));
    };
    expect(await pages("instance_admin")).toEqual(["Health", "Integrations", "Approvals & safety", "Reports"]);
    expect(await pages("operations_admin")).toEqual(["Health", "Integrations", "Approvals & safety"]);
    expect(await pages("finance_admin")).toEqual(["Reports"]);
    expect(await pages("support_admin")).toEqual(["Approvals & safety"]);
  });

  it("refuses a page the role doesn't include when reached by link", async () => {
    mocks.me.mockResolvedValue(financeAdmin);
    await renderAt("/admin/roles");
    expect(container.querySelector('[data-testid="path"]')).toBeNull();
    expect(container.textContent).toContain("You can't open this page");
  });

  it("tells someone with no admin role what to do", async () => {
    mocks.me.mockRejectedValue(new ApiError("Forbidden", 403, { error: "Forbidden" }));
    await renderAt("/admin");
    expect(container.querySelector("nav")).toBeNull();
    expect(container.textContent).toContain("No admin pages for this account");
  });
});
