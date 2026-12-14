// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminPageHarness } from "./admin-page-harness";
import { AdminSafetyPage, formatBudgetAmount } from "./AdminSafety";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

let page: ReturnType<typeof adminPageHarness>;

const summary = {
  pendingApprovals: 2, oldestPendingApprovalAt: "2026-12-10T10:00:00Z", openBudgetIncidents: 3, openHardStops: 1,
  failedRuns24h: 4, suspendedUsers: 5, flaggedPaymentEvents: 6, newProblemReports: 7,
};
const approval = (id: string, overrides: Record<string, unknown> = {}) => ({
  id, type: "hire_agent", status: "pending", companyId: "c1", companyName: "Bakery team",
  requestedBy: { kind: "agent", id: "a1", name: "Pastry engineer" }, createdAt: "2026-12-10T10:00:00Z", decidedAt: null, ...overrides,
});
const incident = {
  id: "b1", companyId: "c1", companyName: "Bakery team", scopeType: "agent", scopeId: "a1", scopeName: null, metric: "billed_cents",
  windowKind: "calendar_month_utc", thresholdType: "hard", amountLimit: 5_000, amountObserved: 5_250, status: "open", createdAt: "2026-12-10T10:00:00Z", resolvedAt: null,
};
const table = (label: string) => page.container.querySelector(`table[aria-label="${label}"]`)!;
const links = () => [...page.container.querySelectorAll("a")].map((link) => link.getAttribute("href"));

beforeEach(() => {
  page = adminPageHarness();
  mocks.permissions = ["admin.runs.read", "admin.workspaces.read", "admin.users.read", "admin.billing.read"];
  page.serve({
    "safety/summary": () => Response.json(summary),
    "safety/approvals": () => Response.json({ items: [approval("1"), approval("2", { type: "new_kind", requestedBy: null })], nextCursor: null }),
    "safety/budget-incidents": () => Response.json({ items: [incident], nextCursor: null }),
  });
});
afterEach(() => page.dispose());

describe("the admin approvals and safety page", () => {
  it("starts with waiting approvals and open alerts, and offers no decision", async () => {
    await page.render(<AdminSafetyPage />);
    expect(page.requests("safety/approvals")[0]!.params.get("status")).toBe("pending");
    expect(page.requests("safety/budget-incidents")[0]!.params.get("status")).toBe("open");
    expect(page.container.textContent).toContain("decisions are made in the workspace");
    const text = table("Approvals").textContent;
    for (const word of ["Hire an AI worker", "Waiting", "Pastry engineer", "New kind", "Not recorded"]) expect(text).toContain(word);
    for (const action of ["Approve", "Decline", "Reject"]) expect(page.button(action)).toBeUndefined();
  });

  it("changes the two filters apart from each other", async () => {
    await page.render(<AdminSafetyPage />);
    await page.click(page.chip("Status", "Declined"));
    await page.click(page.chip("Show", "All"));
    expect(page.requests("safety/approvals").map(({ params }) => params.get("status"))).toEqual(["pending", "rejected"]);
    expect(page.requests("safety/budget-incidents").map(({ params }) => params.get("status"))).toEqual(["open", "all"]);
    expect(page.search()).toBe("?status=rejected&budgets=all");
  });

  it("shows budget amounts in the metric's unit", async () => {
    expect(formatBudgetAmount(5_250, "billed_cents")).toBe("$52.50");
    expect(formatBudgetAmount(5_250, "some_count")).toBe("5,250");
    await page.render(<AdminSafetyPage />);
    const text = table("Budget alerts").textContent;
    for (const word of ["$52.50", "$50.00", "Reached the limit", "Calendar month (UTC)", "Deleted AI worker"]) expect(text).toContain(word);
  });

  it("links to runs, people and payments only where the role can go", async () => {
    await page.render(<AdminSafetyPage />);
    expect(links()).toEqual(expect.arrayContaining(["/admin/runs?status=failed_or_timed_out", "/admin/users?status=suspended", "/admin/billing", "/admin/problem-reports?status=new"]));

    mocks.permissions = ["admin.runs.read"];
    page.serve({
      "safety/summary": () => Response.json({ ...summary, flaggedPaymentEvents: null, newProblemReports: null }),
      "safety/approvals": () => Response.json({ items: [approval("1")], nextCursor: null }),
      "safety/budget-incidents": () => Response.json({ items: [], nextCursor: null }),
    });
    await page.render(<AdminSafetyPage />);
    expect(page.card("Suspended people")).toContain("5");
    expect(page.card("Payment events to check")).toBeNull();
    expect(page.card("New problem reports")).toBeNull();
    expect(links()).toEqual(["/admin/runs?status=failed_or_timed_out", "/admin/runs?agentId=a1"]);
    expect(page.container.textContent).toContain("No budget alerts are open.");
  });

  it("keeps the rest of the page when one part fails", async () => {
    page.serve({
      "safety/summary": () => Response.json(summary),
      "safety/approvals": () => Response.json({ error: "boom" }, { status: 500 }),
      "safety/budget-incidents": () => Response.json({ items: [incident], nextCursor: null }),
    });
    await page.render(<AdminSafetyPage />);
    expect(page.button("Try again")).toBeDefined();
    expect(table("Budget alerts")).not.toBeNull();
  });
});
