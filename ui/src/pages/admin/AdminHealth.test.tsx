// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminPageHarness } from "./admin-page-harness";
import { AdminHealthPage } from "./AdminHealth";

vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));

let page: ReturnType<typeof adminPageHarness>;

function health(overrides: Record<string, unknown> = {}) {
  return {
    checkedAt: "2026-12-12T10:05:00Z", version: "1.4.2", startedAt: "2026-12-12T08:00:00Z",
    database: { state: "ok", latencyMs: 3.24 },
    servers: { state: "ok", live: 1 },
    backups: { state: "warning", enabled: true, warningCodes: ["database_backup_stale", "some_new_code"] },
    runs: { running: 2, queued: 3, oldestQueuedAt: "2026-12-12T10:00:00Z", failed24h: 2, finished24h: 40 },
    pluginJobs: { state: "problem", failed24h: 5, finished24h: 6 },
    ...overrides,
  };
}
const point = (at: string, value: number | null) => ({
  at, databaseLatencyMs: value, runsRunning: value, runsQueued: value, serversLive: value, requests: value, serverErrors: value === null ? null : 0,
});
function history(overrides: Record<string, unknown> = {}) {
  return {
    window: "24h", from: "2026-12-11T10:00:00Z", to: "2026-12-12T10:00:00Z", bucketMinutes: 15, firstSampleAt: "2026-12-11T10:00:00Z",
    points: [point("2026-12-12T09:00:00Z", 4), point("2026-12-12T09:05:00Z", null), point("2026-12-12T09:10:00Z", 8)],
    ...overrides,
  };
}

beforeEach(() => {
  page = adminPageHarness();
  page.serve({ health: () => Response.json(health()), "health/history": () => Response.json(history()) });
});
afterEach(() => {
  vi.useRealTimers();
  page.dispose();
});

describe("the admin health page", () => {
  it("gives each part's state in words", async () => {
    await page.render(<AdminHealthPage />);
    expect(page.card("Database")).toBe("DatabaseWorkingAnswered in 3.2 ms");
    expect(page.card("Servers with work")).toContain("1 server has work in progress");
    expect(page.card("Backups")).toContain("Needs a look");
    expect(page.card("Backups")).toContain("The last backup is too old");
    expect(page.card("Backups")).toContain("Some new code");
    expect(page.card("Queue")).toContain("3 runs queued, 2 running");
    expect(page.card("Queue")).toContain("Longest wait: 5m");
    expect(page.card("Failed runs, last 24 hours")).toContain("2 of 40 finished runs failed");
    expect(page.card("Plugin jobs, last 24 hours")).toContain("Problem");
    expect(page.container.textContent).toContain("1.4.2");
  });

  it("doesn't call an idle instance a fault", async () => {
    page.serve({ health: () => Response.json(health({ servers: { state: "ok", live: 0 } })), "health/history": () => Response.json(history()) });
    await page.render(<AdminHealthPage />);
    expect(page.card("Servers with work")).toContain("WorkingNo work in progress. Idle servers aren't counted.");
  });

  it("says what couldn't be read instead of showing zero", async () => {
    page.serve({
      health: () => Response.json(health({
        database: { state: "problem", latencyMs: null }, servers: { state: "unknown", live: null }, runs: null,
        pluginJobs: { state: "unknown", failed24h: null, finished24h: null },
      })),
      "health/history": () => Response.json(history()),
    });
    await page.render(<AdminHealthPage />);
    expect(page.card("Database")).toContain("It didn't answer.");
    for (const title of ["Servers with work", "Queue", "Failed runs, last 24 hours", "Plugin jobs, last 24 hours"]) {
      expect(page.card(title)).toContain("Not known");
      expect(page.card(title)).toContain("Couldn't be read");
      expect(page.card(title)!.replace(title, "")).not.toMatch(/\d/);
    }
  });

  it("draws gaps as gaps and explains them", async () => {
    await page.render(<AdminHealthPage />);
    const svg = [...page.container.querySelectorAll("svg[role=img]")].find((node) => node.querySelector("title")?.textContent === "Database response time")!;
    // Two lone points, not one line through a zero.
    expect(svg.querySelector("path")!.getAttribute("d")!.match(/M/g)).toHaveLength(2);
    const table = svg.closest("figure")!.querySelector("table")!;
    expect([...table.querySelectorAll("td")].map((cell) => cell.textContent)).toEqual(["4 ms", "No data", "8 ms"]);
    expect(page.container.textContent).toContain("a gap in a line means it was idle or down, not zero");
    // A recorded zero is still zero.
    expect(page.container.textContent).toContain("Server errors: 0 throughout");
  });

  it("says when no sample was taken, at all or in this window", async () => {
    page.serve({ health: () => Response.json(health()), "health/history": () => Response.json(history({ firstSampleAt: null, points: [] })) });
    await page.render(<AdminHealthPage />);
    expect(page.container.textContent).toContain("No samples yet.");
    expect(page.container.querySelector("figure")).toBeNull();

    page.serve({ health: () => Response.json(health()), "health/history": () => Response.json(history({ points: [point("2026-12-12T09:00:00Z", null)] })) });
    await page.render(<AdminHealthPage />);
    expect(page.container.textContent).toContain("No samples in this window.");
    expect(page.container.querySelector("figure")).toBeNull();
  });

  it("changes the window, and loads again only on Refresh", async () => {
    await page.render(<AdminHealthPage />, "/admin/health");
    expect(page.requests("health/history").map(({ params }) => params.get("window"))).toEqual(["24h"]);
    await page.click(page.chip("Window", "7 days"));
    expect(page.requests("health/history").at(-1)!.params.get("window")).toBe("7d");
    expect(page.search()).toBe("?window=7d");
    expect(page.requests("health")).toHaveLength(1);

    await page.click(page.button("Refresh"));
    expect(page.requests("health")).toHaveLength(2);
    expect(page.requests("health/history")).toHaveLength(3);
  });

  it("never polls", async () => {
    // Faked before the page mounts, so an interval it started would be on this clock.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await page.render(<AdminHealthPage />);
    await act(async () => { await vi.advanceTimersByTimeAsync(30 * 60_000); });
    expect(page.requests("health")).toHaveLength(1);
    expect(page.requests("health/history")).toHaveLength(1);
  });

  it("keeps the history when the current state doesn't load", async () => {
    page.serve({ health: () => Response.json({ error: "boom" }, { status: 500 }), "health/history": () => Response.json(history()) });
    await page.render(<AdminHealthPage />);
    expect(page.container.querySelector('[role="alert"]')).not.toBeNull();
    expect(page.button("Try again")).toBeDefined();
    expect(page.container.querySelectorAll("figure")).toHaveLength(4);
  });
});
