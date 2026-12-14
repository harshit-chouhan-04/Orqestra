// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { adminPageHarness } from "./admin-page-harness";
import { AdminReportsPage } from "./AdminReports";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

let page: ReturnType<typeof adminPageHarness>;

const csv = (body: string, headers: Record<string, string> = {}) => new Response(body, {
  headers: {
    "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="orqestra-users-2026-12-14.csv"',
    "X-Report-Rows": "2", ...headers,
  },
});
const ALL = ["admin.reports.export", "admin.users.read", "admin.workspaces.read", "admin.runs.read", "admin.billing.read", "admin.analytics.read"];
const row = (name: string) => page.container.querySelector(`[data-report="${name}"]`)!;

let saved: Array<{ name: string; blob: Blob }>;

beforeEach(() => {
  page = adminPageHarness();
  mocks.permissions = ALL;
  saved = [];
  let lastBlob: Blob;
  vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { lastBlob = blob as Blob; return "blob:report"; });
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ name: this.download, blob: lastBlob });
  });
  page.serve({ "reports/users/export": () => csv("name,email\nAda,ada@example.com\nBo,bo@example.com\n") });
});
afterEach(() => {
  page.dispose();
  vi.restoreAllMocks();
});

async function typeReason(value: string) {
  const input = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function exportPeople(reason = "Monthly board report") {
  await page.click(page.button("Export People"));
  await typeReason(reason);
  await page.click(page.button("Export file"));
}

describe("the admin reports page", () => {
  it("needs a reason, then sends the range and saves the server's file", async () => {
    await page.render(<AdminReportsPage />);
    await page.click(page.button("Export People"));
    expect(document.querySelector('[role="dialog"]')!.textContent).toContain("names and email addresses");
    const submit = page.button("Export file") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await typeReason("  ab ");
    expect(submit.disabled).toBe(true);
    await typeReason(" Monthly board report ");
    expect(submit.disabled).toBe(false);
    await page.click(submit);

    const init = page.requests("reports/users/export")[0]!.init!;
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("include");
    const body = JSON.parse(init.body as string);
    expect(Object.keys(body).sort()).toEqual(["from", "reason", "to"]);
    expect(body.reason).toBe("Monthly board report");
    expect(Date.parse(body.from)).toBeLessThan(Date.parse(body.to));

    expect(saved.map(({ name }) => name)).toEqual(["orqestra-users-2026-12-14.csv"]);
    expect(saved[0]!.blob.size).toBeGreaterThan(0);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(page.container.textContent).toContain("2 rows saved in orqestra-users-2026-12-14.csv");
  });

  it("says when the file stops at the row limit", async () => {
    page.serve({ "reports/users/export": () => csv("name\n", { "X-Report-Rows": "20000", "X-Report-Truncated": "true" }) });
    await page.render(<AdminReportsPage />);
    await exportPeople();
    expect(saved).toHaveLength(1);
    expect(page.container.textContent).toContain("The People file is not complete");
    expect(page.container.textContent).toContain("stops at the row limit of 20,000 rows");
    expect(page.container.textContent).toContain("Pick a shorter date range");
  });

  it("keeps the dialog open with the server's message, and saves nothing", async () => {
    page.serve({ "reports/users/export": () => Response.json({ error: "The range may span at most 366 days" }, { status: 400 }) });
    await page.render(<AdminReportsPage />);
    await exportPeople();
    expect(document.querySelector('[role="dialog"] [role="alert"]')!.textContent).toContain("at most 366 days");
    expect(saved).toEqual([]);
  });

  it("never saves a page that isn't a CSV", async () => {
    page.serve({ "reports/users/export": () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }) });
    await page.render(<AdminReportsPage />);
    await exportPeople();
    expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull();
    expect(saved).toEqual([]);
  });

  it("closes a report whose data the role can't read, and says why", async () => {
    mocks.permissions = ALL.filter((permission) => permission !== "admin.runs.read");
    await page.render(<AdminReportsPage />);
    expect(page.container.querySelectorAll("[data-report]")).toHaveLength(6);
    for (const name of ["requests", "runs"]) {
      const button = row(name).querySelector("button")!;
      expect(button.disabled).toBe(true);
      expect(document.getElementById(button.getAttribute("aria-describedby")!)!.textContent).toContain("Your role doesn't include reading requests and runs.");
    }
    expect(row("users").querySelector("button")!.disabled).toBe(false);
    expect(row("users").textContent).toContain("names and email addresses");
  });

  it("waits for both days of a custom range", async () => {
    await page.render(<AdminReportsPage />);
    await page.click(page.chip("Date range", "Custom"));
    const from = page.container.querySelector<HTMLInputElement>('input[type="date"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(from, "");
      from.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(page.container.textContent).toContain("Pick both days to export a report.");
    expect(row("users").querySelector("button")!.disabled).toBe(true);
  });
});
