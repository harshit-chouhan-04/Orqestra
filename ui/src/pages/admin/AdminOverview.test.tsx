// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminPageHarness } from "./admin-page-harness";
import { AdminOverviewPage, runSuccessRate } from "./AdminOverview";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

let page: ReturnType<typeof adminPageHarness>;

const figures = (overrides: Record<string, number> = {}) => ({
  newUsers: 6, newWorkspaces: 3, requestsCreated: 20, requestsCompleted: 12,
  runsSucceeded: 90, runsFailed: 10, runsCancelled: 50, aiCostCents: 1234, ...overrides,
});
const money = {
  totals: [
    { currency: "INR", grossMinor: 99_900, refundedMinor: 0, netMinor: 99_900, paidOrders: 1, planCharges: 0 },
    { currency: "USD", grossMinor: 5_000, refundedMinor: 1_000, netMinor: 4_000, paidOrders: 1, planCharges: 0 },
  ],
  previousTotals: [],
};
function overview(overrides: Record<string, unknown> = {}) {
  return {
    from: "2026-11-13T00:00:00Z", to: "2026-12-13T00:00:00Z",
    figures: figures(), previousFigures: figures({ newUsers: 4, runsSucceeded: 0, runsFailed: 0 }),
    now: { users: 120, workspaces: 40, activeUsers1d: 11, activeUsers7d: 22, activeUsers30d: 33, activityTrackedSince: "2026-12-01T00:00:00Z", runsRunning: 2, runsQueued: 5 },
    money,
    attention: { pendingApprovals: 1, openBudgetIncidents: 0, connectionsNeedingAttention: 2, failedDeliveries7d: 3, flaggedPaymentEvents: 4, newProblemReports: 1 },
    days: [
      { date: "2026-12-11", newUsers: 2, requestsCreated: 4, runsSucceeded: 8, runsFailed: 3, aiCostCents: 400 },
      { date: "2026-12-12", newUsers: 4, requestsCreated: 1, runsSucceeded: 5, runsFailed: 0, aiCostCents: 834 },
    ],
    ...overrides,
  };
}

const ALL = ["admin.analytics.read", "admin.runs.read", "admin.settings.read", "admin.billing.read", "admin.support.read"];
const attention = () => page.container.querySelector('section[aria-labelledby="section-needs-attention"]')!;

beforeEach(() => {
  page = adminPageHarness();
  mocks.permissions = ALL;
  page.serve({ overview: () => Response.json(overview()) });
});
afterEach(() => page.dispose());

describe("the admin overview", () => {
  it("asks for 30 days and shows figures against the period before", async () => {
    await page.render(<AdminOverviewPage />);
    const { params } = page.requests("overview")[0]!;
    const days = (Date.parse(params.get("to")!) - Date.parse(params.get("from")!)) / 86_400_000;
    expect(Math.floor(days)).toBeGreaterThanOrEqual(30);
    expect(Math.floor(days)).toBeLessThan(32);
    expect(page.card("New people")).toContain("6");
    expect(page.card("New people")).toContain("Up 50% on the previous period");
    expect(page.card("AI cost")).toContain("$12.34");
    expect(page.card("Active in 7 days")).toContain("22");
    expect(page.card("Runs queued")).toContain("5");
  });

  it("lists only what needs attention, linked where the role can go and plain text elsewhere", async () => {
    mocks.permissions = ["admin.analytics.read", "admin.runs.read"];
    await page.render(<AdminOverviewPage />);
    expect([...attention().querySelectorAll("li")].map((item) => item.textContent)).toEqual([
      "1 approval is waiting for a decision",
      "2 app connections need attention",
      "3 deliveries from apps or plugins failed in the last 7 days",
      "4 payment events need a look",
      "1 new problem report hasn't been looked at",
    ]);
    expect([...attention().querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["/admin/safety"]);

    mocks.permissions = ALL;
    await page.render(<AdminOverviewPage />);
    expect([...attention().querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual([
      "/admin/safety", "/admin/integrations?attention=true", "/admin/integrations?section=deliveries", "/admin/billing", "/admin/problem-reports?status=new",
    ]);
  });

  it("says calmly when nothing needs attention", async () => {
    page.serve({ overview: () => Response.json(overview({
      attention: { pendingApprovals: 0, openBudgetIncidents: 0, connectionsNeedingAttention: 0, failedDeliveries7d: 0, flaggedPaymentEvents: 0, newProblemReports: 0 },
    })) });
    await page.render(<AdminOverviewPage />);
    expect(attention().textContent).toContain("Nothing needs attention right now.");
    expect(attention().querySelector("li")).toBeNull();
  });

  it("shows money per currency, and none of it when the server sends null", async () => {
    await page.render(<AdminOverviewPage />);
    expect(page.card("Net in INR")).toContain("₹999");
    expect(page.card("Net in USD")).toContain("$40");
    expect(page.container.textContent).not.toMatch(/margin|profit/i);

    page.serve({ overview: () => Response.json(overview({ money: null, attention: { ...overview().attention, flaggedPaymentEvents: null, newProblemReports: null } })) });
    await page.render(<AdminOverviewPage />);
    expect(page.container.textContent).not.toContain("Money in this range");
    expect(page.container.textContent).not.toContain("₹");
    expect(attention().textContent).not.toContain("need a look");
    expect(attention().textContent).not.toContain("problem report");
    expect(attention().textContent).toContain("your role doesn't include billing");
  });

  it("counts the success rate over finished runs only, and says when there were none", async () => {
    expect(runSuccessRate({ runsSucceeded: 0, runsFailed: 0 })).toBeNull();
    await page.render(<AdminOverviewPage />);
    // 90 of 100 finished; the 50 cancelled runs don't count.
    expect(page.card("Run success rate")).toContain("90%");
    expect(page.card("Run success rate")).toContain("No finished runs in the previous period");

    page.serve({ overview: () => Response.json(overview({ figures: figures({ runsSucceeded: 0, runsFailed: 0 }) })) });
    await page.render(<AdminOverviewPage />);
    expect(page.card("Run success rate")).toContain("No finished runs");
    expect(page.card("Run success rate")).not.toContain("0%");

    // One failure in 10,000 is not a perfect record.
    page.serve({ overview: () => Response.json(overview({ figures: figures({ runsSucceeded: 9_999, runsFailed: 1 }) })) });
    await page.render(<AdminOverviewPage />);
    expect(page.card("Run success rate")).toContain("99.9%");
  });

  it("says activity isn't recorded yet instead of showing zero", async () => {
    page.serve({ overview: () => Response.json(overview({ now: { ...overview().now, activeUsers1d: 0, activeUsers7d: 0, activeUsers30d: 0, activityTrackedSince: null } })) });
    await page.render(<AdminOverviewPage />);
    for (const label of ["Active in 1 day", "Active in 7 days", "Active in 30 days"]) expect(page.card(label)).toContain("Not recorded yet");
  });

  it("charts cost, runs and new people by day", async () => {
    await page.render(<AdminOverviewPage />);
    const rows = (caption: string) => [...page.container.querySelectorAll(".sr-only table")]
      .find((table) => table.querySelector("caption")?.textContent === caption)!.querySelectorAll("tbody tr");
    expect([...rows("AI cost per day")].map((row) => row.textContent)).toEqual(["Dec 11, 2026$4.00", "Dec 12, 2026$8.34"]);
    expect([...rows("Runs per day")].map((row) => row.textContent)).toEqual(["Dec 11, 202683", "Dec 12, 202650"]);
    expect(rows("New people per day")).toHaveLength(2);
    expect(page.container.textContent).toContain("Failed: highest 3, Dec 11, 2026");
  });

  it("offers a retry when it doesn't load", async () => {
    page.serve({ overview: () => Response.json({ error: "boom" }, { status: 500 }) });
    await page.render(<AdminOverviewPage />);
    expect(page.container.querySelector('[role="alert"]')).not.toBeNull();
    page.serve({ overview: () => Response.json(overview()) });
    await page.click(page.button("Try again"));
    expect(page.card("New people")).toContain("6");
  });
});
