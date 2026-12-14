// @vitest-environment jsdom

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route, Routes } from "react-router-dom";
import { adminPageHarness } from "./admin-page-harness";
import { AdminProblemReportDetailPage } from "./AdminProblemReportDetail";
import { AdminProblemReportsPage } from "./AdminProblemReports";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

let page: ReturnType<typeof adminPageHarness>;
const row = (over: Record<string, unknown> = {}) => ({
  id: "r1", kind: "bad_result", status: "new", companyId: "c1", companyName: "Bakery team", reporter: { id: "u1", name: "Ada" },
  missionId: "m1", answered: false, createdAt: "2026-12-14T10:00:00Z", ...over,
});
const detail = (over: Record<string, unknown> = {}) => ({
  ...row(), message: "The menu is wrong\nPrices are missing", page: "/work/:missionId", appVersion: "1.2.3", answer: null, answeredAt: null,
  closedAt: null, updatedAt: "2026-12-14T10:00:00Z", ...over,
});
const READ = ["admin.support.read", "admin.workspaces.read", "admin.users.read", "admin.runs.read"];
const links = () => [...page.container.querySelectorAll("a")].map((link) => link.getAttribute("href"));

beforeEach(() => {
  page = adminPageHarness();
  mocks.permissions = [...READ, "admin.support.manage"];
});
afterEach(() => page.dispose());

describe("the problem reports list", () => {
  beforeEach(() => page.serve({
    "problem-reports/summary": () => Response.json({ new: 3, inProgress: 1, oldestOpenAt: "2026-12-10T10:00:00Z" }),
    "problem-reports": () => Response.json({ items: [row(), row({ id: "r2", reporter: { id: "u2", name: null }, status: "closed", answered: true })], nextCursor: null }),
  }));

  it("starts with open reports and links each to its page, the sender and the workspace", async () => {
    await page.render(<AdminProblemReportsPage />);
    expect(page.requests("problem-reports")[0]!.params.get("status")).toBe("open");
    expect(page.card("New")).toContain("3");
    for (const word of ["Bad result", "Bakery team", "Ada", "Unnamed person", "Answered"]) expect(page.container.textContent).toContain(word);
    expect(links()).toEqual(expect.arrayContaining(["/admin/problem-reports/r1", "/admin/users/u1", "/admin/workspaces/c1"]));
  });

  it("filters by status and kind in the URL", async () => {
    await page.render(<AdminProblemReportsPage />);
    await page.click(page.chip("Status", "Closed"));
    const select = page.container.querySelector("select")!;
    await act(async () => {
      select.value = "harmful";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await page.settle();
    expect(page.search()).toBe("?status=closed&kind=harmful");
    const last = page.requests("problem-reports").at(-1)!.params;
    expect([last.get("status"), last.get("kind")]).toEqual(["closed", "harmful"]);
  });

  it("narrows to a workspace from the URL, and starts with no date limit", async () => {
    await page.render(<AdminProblemReportsPage />, "/?companyId=c1");
    const first = page.requests("problem-reports")[0]!.params;
    expect([first.get("companyId"), first.get("from"), first.get("to")]).toEqual(["c1", null, null]);
    await page.click(page.chip("Sent", "7 days"));
    expect(page.requests("problem-reports").at(-1)!.params.get("from")).not.toBeNull();
  });

  it("leaves out links the role can't open", async () => {
    mocks.permissions = ["admin.support.read"];
    await page.render(<AdminProblemReportsPage />);
    expect(links()).not.toEqual(expect.arrayContaining(["/admin/users/u1"]));
    expect(links()).not.toEqual(expect.arrayContaining(["/admin/workspaces/c1"]));
  });
});

describe("one problem report", () => {
  const open = () => page.render(<Routes><Route path="/admin/problem-reports/:reportId" element={<AdminProblemReportDetailPage />} /></Routes>, "/admin/problem-reports/r1");
  const patches = () => page.requests("problem-reports/r1").filter(({ init }) => init?.method === "PATCH").map(({ init }) => JSON.parse(String(init!.body)));
  const answer = async (text: string) => {
    const box = document.querySelector("textarea")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("shows the message and changes the status from the one on screen", async () => {
    let current = detail();
    page.serve({ "problem-reports/r1": (_url, init) => {
      if (init?.method === "PATCH") current = detail({ ...JSON.parse(String(init.body)) });
      return Response.json(current);
    } });
    await open();
    expect(page.container.textContent).toContain("The menu is wrong");
    expect(links()).toContain("/admin/requests/m1");
    await page.click(page.button("Start looking"));
    await page.click(page.button("Answer or close"));
    expect(document.body.textContent).toContain("without your name");
    await answer("  Fixed today  ");
    await page.click(page.button("Answer and close"));
    expect(patches()).toEqual([
      { expectedStatus: "new", status: "in_progress" },
      { expectedStatus: "in_progress", status: "closed", answer: "Fixed today" },
    ]);
    expect(page.container.textContent).toContain("Fixed today");
    expect(page.button("Reopen")).toBeDefined();
    expect(page.button("Answer or close")).toBeUndefined();
  });

  it("closes without an answer, leaving the field out", async () => {
    page.serve({ "problem-reports/r1": () => Response.json(detail()) });
    await open();
    await page.click(page.button("Answer or close"));
    await page.click(page.button("Close report"));
    expect(patches()).toEqual([{ expectedStatus: "new", status: "closed" }]);
  });

  it("says so when someone else changed it first, and loads what it is now", async () => {
    let changed = false;
    page.serve({ "problem-reports/r1": (_url, init) => {
      if (init?.method !== "PATCH") return Response.json(detail(changed ? { status: "in_progress" } : {}));
      changed = true;
      return Response.json({ error: "Someone else changed this report. Reload to see its current status." }, { status: 409 });
    } });
    await open();
    await page.click(page.button("Start looking"));
    expect(page.container.querySelector("[role=alert]")).not.toBeNull();
    expect(page.container.textContent).toContain("Being looked at");
    expect(page.button("Start looking")).toBeUndefined();
  });

  it("offers no change to someone who can only read", async () => {
    mocks.permissions = READ;
    page.serve({ "problem-reports/r1": () => Response.json(detail()) });
    await open();
    for (const action of ["Start looking", "Answer or close", "Reopen"]) expect(page.button(action)).toBeUndefined();
  });
});
