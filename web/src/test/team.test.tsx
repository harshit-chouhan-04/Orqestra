// @vitest-environment jsdom

import { act, type ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RequireWorkspace, useWorkspace } from "../context/WorkspaceContext";
import { assignableRoles, TeamMembersPanel } from "../components/TeamPanels";
import { JoinTeam } from "../pages/JoinTeam";
import { byText, click, fakeServer, render, settle, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const PERSONAL = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", kind: "personal", role: "owner" } as const;
const TEAM = { companyId: "c2", issuePrefix: "BAK", name: "Bakery team", kind: "team", role: "admin" } as const;
const MEMBERS = {
  yourRole: "admin",
  members: [
    { memberId: "m0", userId: "u0", name: "Olga Owner", email: "olga@example.com", role: "owner", isYou: false },
    { memberId: "m1", userId: "u1", name: "Ada Lovelace", email: "ada@example.com", role: "admin", isYou: true },
    { memberId: "m2", userId: "u2", name: "Bob Baker", email: "bob@example.com", role: "operator", isYou: false },
  ],
};

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function Current() {
  return <p data-testid="current">{useWorkspace().name}</p>;
}

function server(role: "owner" | "admin" | "operator", extra: Record<string, unknown> = {}) {
  return fakeServer({
    "GET /api/auth/get-session": { body: SESSION },
    "POST /api/me/workspace/ensure": { body: { ...PERSONAL, created: false } },
    "GET /api/me/workspaces": { body: { workspaces: [PERSONAL, { ...TEAM, role }], canCreateTeam: false, maxTeamsPerUser: 5 } },
    "GET /api/me/workspaces/c2/members": { body: { ...MEMBERS, yourRole: role } },
    "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
    ...(extra as Record<string, { status?: number; body?: unknown }>),
  });
}

function inTeam(element: ReactElement, path = "/settings") {
  window.localStorage.setItem("orqestra:workspace:u1", "BAK");
  return render(<RequireWorkspace>{element}<Current /></RequireWorkspace>, { path, route: "*" });
}

describe("team roles", () => {
  it("lets owners give every role and admins every role but owner", () => {
    expect(assignableRoles("owner")).toEqual(["owner", "admin", "operator", "viewer"]);
    expect(assignableRoles("admin")).toEqual(["admin", "operator", "viewer"]);
    expect(assignableRoles("operator")).toEqual([]);
  });
});

describe("the team's people", () => {
  it("lets an admin change a member's role and create an invite link, but not touch the owner", async () => {
    const calls = server("admin", {
      "PATCH /api/me/workspaces/c2/members/m2": { body: MEMBERS },
      "POST /api/companies/c2/invites": { status: 201, body: { token: "tok123", expiresAt: "2026-12-20T00:00:00Z" } },
    });
    view = inTeam(<TeamMembersPanel />);
    await settle();

    expect(document.querySelector('select[aria-label="Role for Olga Owner"]')).toBeNull();
    const bobRole = document.querySelector<HTMLSelectElement>('select[aria-label="Role for Bob Baker"]')!;
    expect([...bobRole.options].map((option) => option.textContent)).toEqual(["Admin", "Member", "Viewer"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(bobRole, "viewer");
      bobRole.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(calls.calls.find((call) => call.method === "PATCH")?.body).toEqual({ role: "viewer" });

    await click(byText(document.body, "Create invite link", "button"));
    await settle();
    expect(calls.calls.find((call) => call.path === "/api/companies/c2/invites")?.body).toEqual({ allowedJoinTypes: "human", humanRole: "operator" });
    expect(document.querySelector<HTMLInputElement>('input[aria-label="Invite link"]')?.value).toBe(`${window.location.origin}/join/tok123`);
  });

  it("shows a member the people only, and lets them leave", async () => {
    const calls = server("operator", { "POST /api/me/workspaces/c2/leave": { status: 204 } });
    view = inTeam(<TeamMembersPanel />);
    await settle();
    expect(document.querySelector("select")).toBeNull();
    expect(byText(document.body, "Create invite link", "button")).toBeNull();
    expect(document.querySelector('[data-testid="current"]')?.textContent).toBe("Bakery team");

    await click(byText(document.body, "Leave team", "button"));
    await settle();
    expect(calls.calls.some((call) => call.path === "/api/me/workspaces/c2/leave")).toBe(true);
    expect(document.querySelector('[data-testid="current"]')?.textContent).toBe("Ada's workspace");
  });

  it("lets only an owner delete the team, after a confirmation, and opens their own workspace", async () => {
    server("admin");
    view = inTeam(<TeamMembersPanel />);
    await settle();
    expect(byText(document.body, "Delete team", "button")).toBeNull();
    view.unmount();

    const calls = server("owner", {
      "POST /api/me/workspaces/c2/delete": { status: 204 },
    });
    view = inTeam(<TeamMembersPanel />);
    await settle();
    await click(byText(document.body, "Delete team", "button"));
    await settle();
    expect(document.body.textContent).toContain("Delete Bakery team?");
    expect(calls.calls.some((call) => call.path === "/api/me/workspaces/c2/delete")).toBe(false);

    await click(byText(document.body, "Delete Bakery team", "button"));
    await settle();
    expect(calls.calls.some((call) => call.path === "/api/me/workspaces/c2/delete")).toBe(true);
    expect(document.querySelector('[data-testid="current"]')?.textContent).toBe("Ada's workspace");
  });

  it("explains why a team cannot be deleted yet", async () => {
    server("owner", {
      "POST /api/me/workspaces/c2/delete": {
        status: 409,
        body: { error: "Work is still running in this team. Wait for it to finish, then delete the team.", details: { code: "team_busy" } },
      },
    });
    view = inTeam(<TeamMembersPanel />);
    await settle();
    await click(byText(document.body, "Delete team", "button"));
    await settle();
    await click(byText(document.body, "Delete Bakery team", "button"));
    await settle();
    expect(document.body.textContent).toContain("Work is still running in this team.");
    expect(document.querySelector('[data-testid="current"]')?.textContent).toBe("Bakery team");
  });
});

describe("the join page", () => {
  it("joins the team from an invite link and opens it", async () => {
    let joined = false;
    const calls = fakeServer({
      "GET /api/auth/get-session": { body: SESSION },
      "POST /api/me/workspace/ensure": { body: { ...PERSONAL, created: false } },
      "GET /api/me/workspaces": () => ({ body: { workspaces: joined ? [PERSONAL, { ...TEAM, role: "operator" }] : [PERSONAL], canCreateTeam: false, maxTeamsPerUser: 5 } }),
      "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
      "GET /api/invites/tok123": { body: { companyId: "c2", companyName: "Bakery team", invitedByUserName: "Olga Owner", humanRole: "operator", expiresAt: "2026-12-20T00:00:00Z" } },
      "POST /api/invites/tok123/accept": () => {
        joined = true;
        return { status: 202, body: { companyId: "c2", status: "approved" } };
      },
    });
    view = render(<RequireWorkspace><JoinTeam /><Current /></RequireWorkspace>, { path: "/join/tok123", route: "/join/:token" });
    await settle();
    expect(document.body.textContent).toContain("Olga Owner invited you.");
    await click(byText(document.body, "Join Bakery team", "button"));
    await settle();
    expect(calls.calls.find((call) => call.path === "/api/invites/tok123/accept")?.body).toEqual({ requestType: "human" });
    expect(window.localStorage.getItem("orqestra:workspace:u1")).toBe("BAK");
  });

  it("says when a link has expired or was used", async () => {
    fakeServer({
      "GET /api/auth/get-session": { body: SESSION },
      "POST /api/me/workspace/ensure": { body: { ...PERSONAL, created: false } },
      "GET /api/me/workspaces": { body: { workspaces: [PERSONAL], canCreateTeam: false, maxTeamsPerUser: 5 } },
      "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
      "GET /api/invites/old": { status: 404, body: { error: "Invite not found" } },
    });
    view = render(<RequireWorkspace><JoinTeam /></RequireWorkspace>, { path: "/join/old", route: "/join/:token" });
    await settle();
    expect(document.body.textContent).toContain("This invite link has expired or was already used.");
  });
});
