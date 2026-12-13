// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { AdminRolesPage, canSaveRoles } from "./AdminRoles";

const mocks = vi.hoisted(() => ({ roles: vi.fn(), setRoles: vi.fn(), search: vi.fn(), permissions: [] as string[] }));
vi.mock("@/api/instanceAdmin", () => ({ instanceAdminApi: { roles: mocks.roles, setRoles: mocks.setRoles } }));
vi.mock("@/api/access", () => ({ accessApi: { searchAdminUsers: mocks.search } }));
vi.mock("@/lib/router", () => ({ Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a> }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const ada = { userId: "u1", name: "Ada", email: "ada@example.com", roles: ["instance_admin"], grantedAt: "2026-12-01T10:00:00Z" };

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  // Radix checkboxes measure themselves.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.roles.mockResolvedValue([ada]);
  mocks.permissions = ["admin.roles.read", "admin.roles.manage"];
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
async function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}><AdminRolesPage /></QueryClientProvider>));
  await settle();
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
function fieldFor(label: string) {
  const node = [...document.querySelectorAll("label")].find((item) => item.textContent === label)!;
  return document.getElementById(node.getAttribute("for")!)!;
}
async function type(element: HTMLElement, value: string) {
  const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function openRowMenu(name: string) {
  const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="Actions for ${name}"]`)!;
  await act(async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  });
  await settle();
}

describe("the roles page", () => {
  it("needs a reason, and a role for someone new", () => {
    expect(canSaveRoles(["analyst"], "Joined the data team", true)).toBe(true);
    expect(canSaveRoles(["analyst"], "  ", false)).toBe(false);
    expect(canSaveRoles([], "Left the company", false)).toBe(true);
    expect(canSaveRoles([], "New hire", true)).toBe(false);
  });

  it("lists role holders with role labels and explains each role", async () => {
    await renderPage();
    const table = container.querySelector('table[aria-label="Admin role holders"]')!;
    expect(table.textContent).toContain("Ada");
    expect(table.textContent).toContain("ada@example.com");
    expect(table.textContent).toContain("Super Admin");
    expect(container.textContent).toContain("What each role can do");
    expect(container.textContent).toContain("Billing, orders, refunds, credits and cost reports.");
  });

  it("changes roles with a reason and shows the server's refusal", async () => {
    await renderPage();
    await openRowMenu("Ada");
    await act(async () => { [...document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent === "Change roles")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    await settle();
    expect(document.body.textContent).toContain("Roles for Ada");
    await act(async () => { fieldFor("Finance Admin").click(); });
    await type(fieldFor("Reason"), "Moving to finance");

    mocks.setRoles.mockRejectedValueOnce(new ApiError("This would remove the last Super Admin.", 409, { error: "This would remove the last Super Admin." }));
    await act(async () => { button("Save roles")!.click(); });
    await settle();
    expect(mocks.setRoles).toHaveBeenCalledWith("u1", { roles: ["instance_admin", "finance_admin"], reason: "Moving to finance" });
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe("This would remove the last Super Admin.");

    mocks.setRoles.mockResolvedValueOnce({ ...ada, roles: ["instance_admin", "finance_admin"] });
    await act(async () => { button("Save roles")!.click(); });
    await settle();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mocks.roles).toHaveBeenCalledTimes(2);
  });

  it("adds an admin found by searching people", async () => {
    mocks.search.mockResolvedValue([{ id: "u2", name: "Grace", email: "grace@example.com", image: null, isInstanceAdmin: false, activeCompanyMembershipCount: 1 }]);
    mocks.setRoles.mockResolvedValue({ userId: "u2", name: "Grace", email: "grace@example.com", roles: ["support_admin"], grantedAt: "2026-12-13T10:00:00Z" });
    await renderPage();
    await act(async () => { button("Add admin")!.click(); });
    await settle();
    await type(fieldFor("Find a person"), "gr");
    await settle();
    expect(mocks.search).toHaveBeenCalledWith("gr");
    await act(async () => { button("Choose")!.click(); });
    expect(document.body.textContent).toContain("Roles for Grace");
    expect(button("Save roles")!.disabled).toBe(true);
    await act(async () => { fieldFor("Support Admin").click(); });
    await type(fieldFor("Reason"), "Joins support");
    await act(async () => { button("Save roles")!.click(); });
    await settle();
    expect(mocks.setRoles).toHaveBeenCalledWith("u2", { roles: ["support_admin"], reason: "Joins support" });
  });

  it("offers no changes to a viewer who can only read roles", async () => {
    mocks.permissions = ["admin.roles.read"];
    await renderPage();
    expect(container.textContent).toContain("Ada");
    expect(button("Add admin")).toBeUndefined();
    expect(document.querySelector('button[aria-label^="Actions for"]')).toBeNull();
  });
});
