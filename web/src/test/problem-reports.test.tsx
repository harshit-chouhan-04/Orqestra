// @vitest-environment jsdom

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import type { MissionView } from "@paperclipai/shared";
import { MyReports, ReportProblem } from "../components/ReportProblem";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { openRequestId, reportPage } from "../lib/problemReports";
import { queryKeys } from "../lib/queryKeys";
import { byLabel, byText, click, fakeServer, settle, type } from "./harness";

const MISSION = "11111111-1111-4111-8111-111111111111";
const URL_PATH = "/api/companies/c1/problem-reports";
const SIGNED_IN = {
  "GET /api/auth/get-session": { body: { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada", email: "ada@example.com" } } },
  "POST /api/me/workspace/ensure": { body: { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", created: false } },
};
const report = (over: Record<string, unknown> = {}) => ({
  id: "r1", kind: "broken", status: "new", message: "The button does nothing", missionId: null, answer: null, answeredAt: null,
  createdAt: new Date().toISOString(), ...over,
});

let root: Root | null = null;
let container: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  vi.unstubAllGlobals();
});

async function open(path: string, handlers: Parameters<typeof fakeServer>[0] = {}, element = <ReportProblem>Report a problem</ReportProblem>) {
  const server = fakeServer({ ...SIGNED_IN, ...handlers });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(queryKeys.missions.detail("c1", MISSION), { id: MISSION, title: "Launch page" } as MissionView);
  const host = document.body.appendChild(document.createElement("div"));
  container = host;
  act(() => {
    root = createRoot(host);
    root.render(<QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><RequireWorkspace>{element}</RequireWorkspace></MemoryRouter></QueryClientProvider>);
  });
  await settle();
  return server;
}
const body = () => document.body;
const button = (text: string) => byText(body(), text, "button");
async function choose(kind: string) {
  const select = byLabel(body(), "What is it about?") as HTMLSelectElement;
  await act(async () => {
    select.value = kind;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}
async function fill(message: string, kind = "broken") {
  await click(button("Report a problem"));
  await choose(kind);
  await type(byLabel(body(), "What happened?"), message);
}
const posted = (server: Awaited<ReturnType<typeof open>>) => server.calls.filter((call) => call.path === URL_PATH);

describe("which page a report comes from", () => {
  it("is a pattern, never an address with an ID", () => {
    expect(reportPage("/")).toBe("/");
    expect(reportPage(`/work/${MISSION}`)).toBe("/work/:missionId");
    expect(reportPage("/settings/apps")).toBe("/settings/apps");
    expect(reportPage("/join/secret-token")).toBeUndefined();
    expect(openRequestId(`/work/${MISSION}`)).toBe(MISSION);
    expect(openRequestId("/work")).toBeNull();
  });
});

describe("reporting a problem", () => {
  it("sends the words, the page pattern and the open request, then says where to follow it", async () => {
    const server = await open(`/work/${MISSION}`, { [`POST ${URL_PATH}`]: { status: 201, body: report() } });
    await fill("  The button does nothing  ");
    expect(body().textContent).toContain("Don't include passwords, keys or card details.");
    expect(body().textContent).toContain("Launch page");
    await click(button("Send report"));
    await settle();
    expect(posted(server).map((call) => call.body)).toEqual([
      { kind: "broken", message: "The button does nothing", missionId: MISSION, page: "/work/:missionId" },
    ]);
    expect(body().textContent).toContain("Report sent");
  });

  it("leaves the request out when the person unticks it", async () => {
    const server = await open(`/work/${MISSION}`, { [`POST ${URL_PATH}`]: { status: 201, body: report() } });
    await fill("The button does nothing");
    await click(body().querySelector("input[type=checkbox]"));
    await click(button("Send report"));
    await settle();
    expect(posted(server)[0]!.body).toEqual({ kind: "broken", message: "The button does nothing", page: "/work/:missionId" });
  });

  it("asks for what is missing instead of sending", async () => {
    const server = await open("/");
    await click(button("Report a problem"));
    expect(body().textContent).not.toContain("Choose what it's about.");
    await type(byLabel(body(), "What happened?"), "short");
    await click(button("Send report"));
    expect(body().textContent).toContain("Choose what it's about.");
    expect(body().textContent).toContain("at least 10 characters");
    expect(posted(server)).toHaveLength(0);
  });

  it("keeps the text when sending fails and when the form is closed", async () => {
    await open("/", { [`POST ${URL_PATH}`]: { status: 500, body: { error: "boom" } } });
    await fill("The button does nothing");
    await click(button("Send report"));
    await settle();
    expect(body().querySelector("[role=alert]")?.textContent).toContain("Your report is still here");
    await click(button("Cancel"));
    await click(button("Report a problem"));
    expect((byLabel(body(), "What happened?") as HTMLTextAreaElement).value).toBe("The button does nothing");
    expect(body().querySelector("[role=alert]")).toBeNull();
  });

  it("says when the daily limit is reached", async () => {
    await open("/", { [`POST ${URL_PATH}`]: { status: 429, body: { error: "You've sent 10 reports in the last 24 hours. Try again later." } } });
    await fill("The button does nothing");
    await click(button("Send report"));
    await settle();
    expect(body().querySelector("[role=alert]")?.textContent).toContain("10 reports in the last 24 hours");
  });

  it("shows no button to someone who can only view the workspace", async () => {
    const workspaces = (role: string) => ({
      "GET /api/me/workspaces": { body: { canCreateTeam: false, maxTeamsPerUser: 5, workspaces: [
        { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", kind: "personal", role: "owner" },
        { companyId: "c2", issuePrefix: "BAK", name: "Bakery", kind: "team", role },
      ] } },
    });
    await open("/?w=BAK", workspaces("operator"));
    expect(button("Report a problem")).not.toBeNull();
    act(() => root?.unmount());
    container?.remove();
    await open("/?w=BAK", workspaces("viewer"));
    expect(button("Report a problem")).toBeNull();
  });
});

describe("your reports", () => {
  it("shows each report's status and answer", async () => {
    await open("/settings", {
      [`GET ${URL_PATH}/mine`]: { body: { items: [report({ status: "in_progress" }), report({ id: "r2", status: "closed", answer: "Fixed today", missionId: MISSION })] } },
    }, <MyReports />);
    expect(container!.textContent).toContain("Being looked at");
    expect(container!.textContent).toContain("Closed");
    expect(container!.textContent).toContain("Fixed today");
    expect(container!.querySelector(`a[href="/work/${MISSION}"]`)).not.toBeNull();
  });

  it("says so when there are none, and shows an error with a retry", async () => {
    await open("/settings", { [`GET ${URL_PATH}/mine`]: { body: { items: [] } } }, <MyReports />);
    expect(container!.textContent).toContain("You haven't reported a problem");
    act(() => root?.unmount());
    container?.remove();
    await open("/settings", { [`GET ${URL_PATH}/mine`]: { status: 500, body: { error: "boom" } } }, <MyReports />);
    expect(container!.querySelector("button")).not.toBeNull();
  });
});
