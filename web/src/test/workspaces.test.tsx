// @vitest-environment jsdom

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickWorkspace, RequireWorkspace, useWorkspace } from "../context/WorkspaceContext";
import { WorkspaceSwitcher } from "../components/WorkspaceSwitcher";
import { byLabel, byText, click, fakeServer, locationOf, render, settle, type, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const PERSONAL = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", kind: "personal", role: "owner" } as const;
const TEAM = { companyId: "c2", issuePrefix: "BAK", name: "Bakery team", kind: "team", role: "member" } as const;

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

function Current() {
  const workspace = useWorkspace();
  return <p data-testid="current">{`${workspace.name} (${workspace.kind}, ${workspace.role})`}</p>;
}

function current() {
  return document.querySelector('[data-testid="current"]')?.textContent;
}

function server(list: { status?: number; body?: unknown }, extra: Record<string, unknown> = {}) {
  return fakeServer({
    "GET /api/auth/get-session": { body: SESSION },
    "POST /api/me/workspace/ensure": { body: { ...PERSONAL, created: false } },
    "GET /api/me/workspaces": list,
    ...(extra as Record<string, { status?: number; body?: unknown }>),
  });
}

async function openMenu() {
  const trigger = document.querySelector<HTMLElement>('button[aria-label^="Workspace:"]');
  if (!trigger) throw new Error("no workspace menu");
  await act(async () => {
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  await settle(2);
}

function app(path = "/") {
  return render(<RequireWorkspace><WorkspaceSwitcher /><Current /></RequireWorkspace>, { path, route: "*" });
}

describe("choosing a workspace", () => {
  it("prefers the first wanted prefix the person can use, else the personal one", () => {
    const all = [PERSONAL, TEAM];
    expect(pickWorkspace([...all], [null, "bak"]).companyId).toBe("c2");
    expect(pickWorkspace([...all], ["NOPE", null]).companyId).toBe("c1");
  });

  it("shows no menu to someone who works alone and cannot create a team", async () => {
    server({ body: { workspaces: [PERSONAL], canCreateTeam: false, maxTeamsPerUser: 5 } });
    view = app();
    await settle();
    expect(current()).toBe("Ada's workspace (personal, owner)");
    expect(document.querySelector('button[aria-label^="Workspace:"]')).toBeNull();
  });

  it("switches to a team, remembers it, and opens a team from a link", async () => {
    server({ body: { workspaces: [PERSONAL, TEAM], canCreateTeam: false, maxTeamsPerUser: 5 } });
    view = app("/work");
    await settle();
    await openMenu();
    await click(byText(document.body, "Bakery team", "[role=menuitem]"));
    await settle();
    expect(current()).toBe("Bakery team (team, member)");
    expect(window.localStorage.getItem("orqestra:workspace:u1")).toBe("BAK");
    // An open page belongs to the old workspace, so switching goes Home.
    expect(locationOf(view.container)).toBe("/");
    view.unmount();

    window.localStorage.clear();
    view = app("/?w=bak");
    await settle();
    expect(current()).toBe("Bakery team (team, member)");
  });

  it("keeps the personal workspace when the team list fails, and offers a retry", async () => {
    server({ status: 500, body: { error: "boom" } });
    view = app();
    await settle();
    expect(current()).toBe("Ada's workspace (personal, owner)");
    await openMenu();
    expect(byText(document.body, "Your teams didn't load. Try again", "[role=menuitem]")).not.toBeNull();
  });

  it("creates a team and opens it", async () => {
    let created = false;
    const calls = server(
      { body: undefined },
      {
        "GET /api/me/workspaces": () => ({
          body: { workspaces: created ? [PERSONAL, { ...TEAM, role: "owner" }] : [PERSONAL], canCreateTeam: true, maxTeamsPerUser: 5 },
        }),
        "POST /api/me/workspaces/teams": () => {
          created = true;
          return { status: 201, body: { ...TEAM, role: "owner" } };
        },
      },
    );
    view = app();
    await settle();
    await openMenu();
    await click(byText(document.body, "Create a team", "[role=menuitem]"));
    await settle(2);
    await type(byLabel(document.body, "Team name"), "  Bakery team ");
    await click(byText(document.body, "Create team", "button"));
    await settle();

    expect(calls.calls.find((call) => call.path === "/api/me/workspaces/teams")?.body).toEqual({ name: "Bakery team" });
    expect(current()).toBe("Bakery team (team, owner)");
  });
});
