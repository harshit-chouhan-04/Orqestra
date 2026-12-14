// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminPageHarness } from "./admin-page-harness";
import { AdminIntegrationsPage } from "./AdminIntegrations";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

let page: ReturnType<typeof adminPageHarness>;

const summary = {
  connections: { total: 9, enabled: 7, needingAttention: 2 }, failedDeliveries7d: 3,
  apiKeys: { active: 5, expired: 1, revoked: 4 },
  plugins: [{ id: "p1", pluginKey: "acme.calendar", version: "1.2.0", status: "upgrade_pending", lastError: "Worker stopped", updatedAt: "2026-12-10T10:00:00Z" }],
};
const connection = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, name: "Team Slack", applicationName: "Slack", companyId: "c1", companyName: "Bakery team", status: "active", enabled: true,
  healthStatus: "missing_secret", needsAttention: true, healthMessage: "The key was removed", healthCheckedAt: null, createdAt: "2026-12-01T00:00:00Z", ...overrides,
});
const delivery = {
  id: "d1", source: "app_event", provider: "github", event: "issues.opened", companyId: null, companyName: null, attempts: 3, error: "Timed out", createdAt: "2026-12-10T10:00:00Z",
};
const key = {
  id: "k1", kind: "agent", name: "Nightly key", ownerId: "a1", ownerName: "Pastry engineer", companyId: "c1", companyName: "Bakery team",
  state: "expired", createdAt: "2026-12-01T00:00:00Z", lastUsedAt: null, expiresAt: "2026-12-05T00:00:00Z",
};
const LISTS = ["integrations/connections", "integrations/deliveries", "integrations/api-keys"];
const table = (label: string) => page.container.querySelector(`table[aria-label="${label}"]`)!;

beforeEach(() => {
  page = adminPageHarness();
  mocks.permissions = ["admin.settings.read", "admin.workspaces.read"];
  page.serve({
    "integrations/summary": () => Response.json(summary),
    "integrations/connections": (url) => Response.json(url.searchParams.get("cursor")
      ? { items: [connection("2", { name: "Second page" })], nextCursor: null }
      : { items: [connection("1")], nextCursor: "next" }),
    "integrations/deliveries": () => Response.json({ items: [delivery], nextCursor: null }),
    "integrations/api-keys": () => Response.json({ items: [key], nextCursor: null }),
  });
});
afterEach(() => page.dispose());

describe("the admin integrations page", () => {
  it("loads only the open section, and keeps the choice in the URL", async () => {
    await page.render(<AdminIntegrationsPage />, "/admin/integrations?attention=true");
    expect(page.card("App connections")).toContain("7 switched on");
    expect(LISTS.map((path) => page.requests(path).length)).toEqual([1, 0, 0]);

    await page.click(page.chip("Section", "Failed deliveries"));
    expect(LISTS.map((path) => page.requests(path).length)).toEqual([1, 1, 0]);
    // The connections filter doesn't follow to another section.
    expect(page.search()).toBe("?section=deliveries");

    await page.render(<AdminIntegrationsPage />, "/admin/integrations?section=keys");
    expect(LISTS.map((path) => page.requests(path).length)).toEqual([1, 1, 1]);

    await page.click(page.chip("Section", "Plugins"));
    expect(LISTS.map((path) => page.requests(path).length)).toEqual([1, 1, 1]);
    expect(table("Plugins").textContent).toContain("acme.calendar");
    expect(table("Plugins").textContent).toContain("Waiting for an upgrade");
    expect(table("Plugins").textContent).toContain("Worker stopped");
  });

  it("filters, searches and pages connections, with health in words", async () => {
    await page.render(<AdminIntegrationsPage />);
    expect(table("App connections").textContent).toContain("Key is missing");
    expect(table("App connections").textContent).toContain("The key was removed");
    expect(table("App connections").textContent).not.toContain("missing_secret");
    expect(table("App connections").querySelector('a[href="/admin/workspaces/c1"]')).not.toBeNull();

    await page.click(page.button("Load more"));
    expect(page.requests("integrations/connections").at(-1)!.params.get("cursor")).toBe("next");
    expect(table("App connections").textContent).toContain("Second page");

    await page.click(page.chip("Show", "Needs attention"));
    expect(page.requests("integrations/connections").at(-1)!.params.get("attention")).toBe("true");

    const input = page.container.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "slack");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 350));
    });
    await page.settle();
    const last = page.requests("integrations/connections").at(-1)!.params;
    expect([last.get("query"), last.get("attention")]).toEqual(["slack", "true"]);
  });

  it("shows failed deliveries by source without their content", async () => {
    await page.render(<AdminIntegrationsPage />, "/admin/integrations?section=deliveries");
    const text = table("Failed deliveries").textContent;
    for (const word of ["GitHub", "App event", "issues.opened", "No workspace", "Timed out"]) expect(text).toContain(word);
    await page.click(page.chip("Kind", "Plugin webhook"));
    expect(page.requests("integrations/deliveries").at(-1)!.params.get("source")).toBe("plugin_webhook");
  });

  it("filters API keys and says their values are never shown", async () => {
    await page.render(<AdminIntegrationsPage />, "/admin/integrations?section=keys");
    expect(page.container.textContent).toContain("Key values are never shown.");
    expect(table("API keys").textContent).toContain("Expired");
    expect(table("API keys").textContent).toContain("Pastry engineer");
    // No runs permission, so the owner is plain text.
    expect(table("API keys").querySelector('a[href^="/admin/runs"]')).toBeNull();
    await page.click(page.chip("Used by", "Person"));
    await page.click(page.chip("State", "Revoked"));
    const last = page.requests("integrations/api-keys").at(-1)!.params;
    expect([last.get("kind"), last.get("state")]).toEqual(["person", "revoked"]);
  });

  it("says why a section is empty, and retries one that fails", async () => {
    page.serve({
      "integrations/summary": () => Response.json({ ...summary, plugins: [] }),
      "integrations/connections": () => Response.json({ items: [], nextCursor: null }),
      "integrations/deliveries": () => Response.json({ error: "boom" }, { status: 500 }),
    });
    await page.render(<AdminIntegrationsPage />);
    expect(page.container.textContent).toContain("No app connections yet.");
    await page.render(<AdminIntegrationsPage />, "/admin/integrations?section=plugins");
    expect(page.container.textContent).toContain("No plugins are installed on this instance.");
    await page.render(<AdminIntegrationsPage />, "/admin/integrations?section=deliveries");
    expect(page.button("Try again")).toBeDefined();
  });
});
