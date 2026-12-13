// @vitest-environment jsdom

import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HomeOrLanding } from "../App";
import { RequireWorkspace, useWorkspace } from "../context/WorkspaceContext";
import { AuthPage } from "../pages/AuthPages";
import { OrqestraHome } from "../pages/OrqestraHome";
import { OrqestraWork } from "../pages/OrqestraWork";
import { RequestComposer } from "../components/RequestComposer";
import { TeamList } from "../components/WorkProgress";
import { RaiseLimit } from "../components/RaiseLimit";
import { byLabel, byText, click, fakeServer, locationOf, render, settle, type, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const WORKSPACE = { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", created: false };

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.unstubAllGlobals();
});

function WorkspaceName() {
  const workspace = useWorkspace();
  return <p>{`${workspace.name} for ${workspace.user.email}`}</p>;
}

describe("RequireWorkspace", () => {
  it("sends a signed-out visitor to sign-in, remembering where they were going", async () => {
    fakeServer({ "GET /api/auth/get-session": { status: 401, body: { error: "Unauthorized" } } });
    view = render(<RequireWorkspace><WorkspaceName /></RequireWorkspace>, { path: "/work?tab=done" });
    await settle();
    expect(locationOf(view.container)).toBe(`/sign-in?next=${encodeURIComponent("/work?tab=done")}`);
  });

  it("loads the signed-in person's workspace before the page", async () => {
    const server = fakeServer({
      "GET /api/auth/get-session": { body: SESSION },
      "POST /api/me/workspace/ensure": { body: WORKSPACE },
    });
    view = render(<RequireWorkspace><WorkspaceName /></RequireWorkspace>);
    await settle();
    expect(view.container.textContent).toContain("Ada's workspace for ada@example.com");
    expect(server.calls.filter((call) => call.path === "/api/me/workspace/ensure")).toHaveLength(1);
  });

  it("explains a missing workspace when personal workspaces are off", async () => {
    fakeServer({
      "GET /api/auth/get-session": { body: SESSION },
      "POST /api/me/workspace/ensure": { status: 404, body: { error: "off", code: "personal_workspace_disabled" } },
    });
    view = render(<RequireWorkspace><WorkspaceName /></RequireWorkspace>);
    await settle();
    expect(view.container.textContent).toContain("Ask your administrator to turn on personal workspaces");
  });
});

describe("AuthPage", () => {
  it("signs in with email and password, then goes where the person was headed", async () => {
    let signedIn = false;
    const server = fakeServer({
      "GET /api/auth/get-session": () => (signedIn ? { body: SESSION } : { status: 401, body: {} }),
      "GET /api/auth/sign-in-options": { body: { emailPassword: true, emailSignUp: true, google: false } },
      "POST /api/auth/sign-in/email": () => {
        signedIn = true;
        return { body: { token: "t" } };
      },
    });
    view = render(<AuthPage mode="sign-in" />, { path: "/sign-in?next=%2Fwork" });
    await settle();
    expect(byText(view.container, "Continue with Google")).toBeNull();

    await type(byLabel(view.container, "Email"), "ada@example.com");
    await type(byLabel(view.container, "Password"), "correct-horse");
    await click(byText(view.container, "Sign in", "button"));
    await settle();

    expect(server.calls.find((call) => call.path === "/api/auth/sign-in/email")?.body)
      .toEqual({ email: "ada@example.com", password: "correct-horse" });
    expect(locationOf(view.container)).toBe("/work");
  });

  it("shows why a sign-in failed, in plain words", async () => {
    fakeServer({
      "GET /api/auth/get-session": { status: 401, body: {} },
      "GET /api/auth/sign-in-options": { body: { emailPassword: true, emailSignUp: true, google: false } },
      "POST /api/auth/sign-in/email": { status: 401, body: { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" } },
    });
    view = render(<AuthPage mode="sign-in" />, { path: "/sign-in" });
    await settle();
    await type(byLabel(view.container, "Email"), "ada@example.com");
    await type(byLabel(view.container, "Password"), "wrong");
    await click(byText(view.container, "Sign in", "button"));
    await settle();
    expect(view.container.querySelector('[role="alert"]')?.textContent).toBe("That email and password don't match. Check them and try again.");
  });

  it("offers Google only when it is configured, and sends the person to Google", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign, origin: "http://localhost" });
    const server = fakeServer({
      "GET /api/auth/get-session": { status: 401, body: {} },
      "GET /api/auth/sign-in-options": { body: { emailPassword: true, emailSignUp: true, google: true } },
      "POST /api/auth/sign-in/social": { body: { url: "https://accounts.google.com/o/oauth2/auth?x=1", redirect: true } },
    });
    view = render(<AuthPage mode="sign-up" />, { path: "/sign-up" });
    await settle();
    await click(byText(view.container, "Continue with Google", "button"));
    await settle();
    expect(server.calls.find((call) => call.path === "/api/auth/sign-in/social")?.body).toEqual({
      provider: "google",
      callbackURL: "http://localhost/",
      errorCallbackURL: "http://localhost/sign-in",
    });
    expect(assign).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?x=1");
  });

  it("says to use the password when Google can't link to a password account", async () => {
    fakeServer({
      "GET /api/auth/get-session": { status: 401, body: {} },
      "GET /api/auth/sign-in-options": { body: { emailPassword: true, emailSignUp: true, google: true } },
    });
    view = render(<AuthPage mode="sign-in" />, { path: "/sign-in?error=account_not_linked" });
    await settle();
    expect(view.container.querySelector('[role="alert"]')?.textContent)
      .toBe("This email already has a password account. Sign in with your password.");
  });

  it("does not follow a next link to another site", async () => {
    fakeServer({ "GET /api/auth/get-session": { body: SESSION }, "GET /api/auth/sign-in-options": { body: {} } });
    view = render(<AuthPage mode="sign-in" />, { path: "/sign-in?next=%2F%2Fevil.example" });
    await settle();
    expect(locationOf(view.container)).toBe("/");
  });
});

describe("Home in the consumer app", () => {
  it("renders the request box and what Orqestra is for the workspace", async () => {
    const server = fakeServer({
      "GET /api/auth/get-session": { body: SESSION },
      "POST /api/me/workspace/ensure": { body: WORKSPACE },
      "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
      "GET /api/companies/c1/missions": { body: { items: [], nextCursor: null, counts: { active: 0, completed: 0, stopped: 0 } } },
    });
    view = render(<RequireWorkspace><OrqestraHome /></RequireWorkspace>);
    await settle();
    expect(view.container.textContent).toContain("What do you need done?");
    expect(view.container.textContent).toContain("How it works");
    expect(view.container.textContent).toContain("Nothing moves without you.");
    // No request needs you, so no reminder line.
    expect(view.container.textContent).not.toContain("needs you");
    expect(byText(view.container, "Sign out", "button")).not.toBeNull();
    // One page of the newest requests, shared by the sidebar and the reminder line: no request per card (M4).
    expect(new Set(server.calls.filter((call) => call.path.startsWith("/api/companies/c1/missions")).map((call) => call.path)))
      .toEqual(new Set(["/api/companies/c1/missions?limit=50"]));
  });
});

/** Settles until `text` shows (the page loads lazily), or gives up after a few seconds. */
async function settleUntil(container: HTMLElement, text: string) {
  for (let round = 0; round < 200 && !container.textContent?.includes(text); round += 1) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  }
  await settle();
}

describe("The landing page at /", () => {
  it("shows a signed-out visitor what Orqestra is, with the way in", async () => {
    fakeServer({ "GET /api/auth/get-session": { status: 401, body: { error: "Unauthorized" } } });
    view = render(<HomeOrLanding />);
    await settleUntil(view.container, "Nothing moves");
    expect(locationOf(view.container)).toBe("/");
    expect(view.container.textContent).toContain("Big ideas deserve a team.");
    expect(view.container.textContent).toContain("How it works");
    expect(view.container.textContent).toContain("Nothing moves without you.");
    const links = [...view.container.querySelectorAll("a")].map((link) => link.getAttribute("href"));
    expect(links).toContain("/sign-up");
    expect(links).toContain("/sign-in");
    // Nothing a signed-out visitor can't use: no request box, no sign-out.
    expect(view.container.textContent).not.toContain("What do you need done?");
    expect(byText(view.container, "Sign out", "button")).toBeNull();
  });

  it("shows a signed-in person their Home", async () => {
    fakeServer({
      "GET /api/auth/get-session": { body: SESSION },
      "POST /api/me/workspace/ensure": { body: WORKSPACE },
      "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
      "GET /api/companies/c1/missions": { body: { items: [], nextCursor: null, counts: { active: 0, completed: 0, stopped: 0 } } },
    });
    view = render(<HomeOrLanding />);
    await settleUntil(view.container, "What do you need done?");
    expect(view.container.textContent).toContain("What do you need done?");
    expect(byText(view.container, "Sign out", "button")).not.toBeNull();
  });
});

describe("Asking for changes on a finished request", () => {
  it("sends a follow-up round of the earlier request, not a new project", async () => {
    const server = fakeServer({
      "GET /api/auth/get-session": { body: SESSION },
      "POST /api/me/workspace/ensure": { body: WORKSPACE },
      "POST /api/companies/c1/missions": { body: { id: "m2" } },
    });
    view = render(
      <RequireWorkspace>
        <RequestComposer companyId="c1" seed={{ prompt: "", followUpOf: { id: "m1", title: "Spring landing page" } }} />
      </RequireWorkspace>,
    );
    await settle();
    expect(view.container.textContent).toContain("Following up on Spring landing page");
    await type(byLabel(view.container, "Describe what you need"), "Add a pricing section with three plans to the page");
    await click(byText(view.container, "Get started", "button"));
    await settle();
    const create = server.calls.find((call) => call.method === "POST" && call.path === "/api/companies/c1/missions");
    expect(create?.body).toMatchObject({ parentMissionId: "m1", prompt: "Add a pricing section with three plans to the page" });
    expect(create?.body).not.toHaveProperty("project");
    expect(create?.body).not.toHaveProperty("constraints");
    expect(locationOf(view.container)).toBe("/work/m2");
  });
});

/** A list row as the server sends it (M4): the phase and the digest. */
function summary(id: string, title: string, phase: string, digest: Record<string, unknown> = {}) {
  return {
    id, companyId: "c1", title, parentMissionId: null, round: 1, phase, phaseVersion: 1, rootIssueId: `r-${id}`, projectId: `p-${id}`,
    createdAt: "2026-12-10T00:00:00.000Z", updatedAt: "2026-12-11T00:00:00.000Z",
    digest: {
      openInteraction: null, revision: false, revisionPending: false, stopCode: null, requirementCodes: [], terminal: false,
      launched: false, budgetPaused: false, team: { total: 0, ready: 0, awaitingApproval: 0 },
      steps: { total: 0, withTask: 0, done: 0, active: 0, blocked: 0, activeTitle: null }, spentCents: "0", pendingConfirmations: 0, ...digest,
    },
  };
}

const COUNTS = (active: number, completed: number, stopped: number) => ({ active, completed, stopped });

describe("My Work", () => {
  const base = {
    "GET /api/auth/get-session": { body: SESSION },
    "POST /api/me/workspace/ensure": { body: WORKSPACE },
    "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
  };

  it("sorts active requests into Needs you and In progress from their digests, with no request per card", async () => {
    const hiring = summary("m1", "Spring landing page", "staffing", { launched: true, team: { total: 3, ready: 1, awaitingApproval: 1 }, spentCents: "37.2" });
    const working = summary("m2", "Bakery posts", "executing", {
      launched: true, steps: { total: 4, withTask: 4, done: 1, active: 1, blocked: 0, activeTitle: "Write captions" },
    });
    const server = fakeServer({
      ...base,
      "GET /api/companies/c1/missions": (call) => ({ body: call.path.includes("state=active")
        ? { items: [hiring, working], nextCursor: null, counts: COUNTS(2, 0, 0) }
        : { items: [], nextCursor: null, counts: COUNTS(2, 0, 0) } }),
    });
    view = render(<RequireWorkspace><OrqestraWork /></RequireWorkspace>);
    await settle();
    expect(byText(view.container, "Needs your attention 1", "button")).not.toBeNull();
    expect(byText(view.container, "In progress 1", "button")).not.toBeNull();
    expect(view.container.textContent).toContain("Approve one new team member so work can start.");
    expect(view.container.textContent).toContain("$0.37");
    // The sidebar's list, then three list reads, one per state, and nothing per card.
    expect(server.calls.filter((call) => call.path.startsWith("/api/companies/c1/missions")).map((call) => call.path).sort()).toEqual([
      "/api/companies/c1/missions?limit=50",
      "/api/companies/c1/missions?state=active",
      "/api/companies/c1/missions?state=completed",
      "/api/companies/c1/missions?state=stopped",
    ]);
  });

  it("shows finished requests a page at a time, and counts all of them", async () => {
    const first = summary("c1", "Menu redesign", "completed", { terminal: true });
    const second = summary("c2", "Holiday flyer", "completed", { terminal: true });
    const server = fakeServer({
      ...base,
      "GET /api/companies/c1/missions": (call) => ({ body: !call.path.includes("state=completed")
        ? { items: [], nextCursor: null, counts: COUNTS(0, 2, 0) }
        : call.path.includes("cursor=c1")
          ? { items: [second], nextCursor: null, counts: COUNTS(0, 2, 0) }
          : { items: [first], nextCursor: "c1", counts: COUNTS(0, 2, 0) } }),
    });
    view = render(<RequireWorkspace><OrqestraWork /></RequireWorkspace>);
    await settle();
    expect(byText(view.container, "Completed 2", "button")).not.toBeNull();
    expect(view.container.textContent).toContain("Menu redesign");
    expect(view.container.textContent).not.toContain("Holiday flyer");
    await click(byText(view.container, "Show more", "button"));
    await settle();
    expect(view.container.textContent).toContain("Holiday flyer");
    expect(byText(view.container, "Show more", "button")).toBeNull();
    expect(server.calls.some((call) => call.path === "/api/companies/c1/missions?state=completed&cursor=c1")).toBe(true);
  });
});

/** Lets the composer's autosave timer run. */
async function waitForAutosave() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 700));
  });
  await settle();
}

describe("Drafts on the server (M4)", () => {
  const base = {
    "GET /api/auth/get-session": { body: SESSION },
    "POST /api/me/workspace/ensure": { body: WORKSPACE },
  };

  it("autosaves what the person types and sends the draft's id with the request", async () => {
    const server = fakeServer({
      ...base,
      "PUT /api/companies/c1/mission-drafts/*": (call) => ({ body: { id: call.path.split("/").pop(), ...(call.body as object) } }),
      "POST /api/companies/c1/missions": { body: { id: "m2" } },
    });
    view = render(<RequireWorkspace><RequestComposer companyId="c1" seed={{ prompt: "", followUpOf: { id: "m1", title: "Spring landing page" } }} /></RequireWorkspace>);
    await settle();
    await type(byLabel(view.container, "Describe what you need"), "Add a pricing section with three plans");
    await waitForAutosave();
    const saves = server.calls.filter((call) => call.method === "PUT");
    expect(saves).toHaveLength(1);
    expect(saves[0]!.body).toEqual({ prompt: "Add a pricing section with three plans", parentMissionId: "m1" });
    const draftId = saves[0]!.path.split("/").pop();

    await click(byText(view.container, "Get started", "button"));
    await settle();
    const create = server.calls.find((call) => call.method === "POST" && call.path === "/api/companies/c1/missions");
    expect(create?.body).toMatchObject({ draftId, parentMissionId: "m1" });
  });

  it("deletes the saved draft when the box is emptied", async () => {
    const server = fakeServer({
      ...base,
      "PUT /api/companies/c1/mission-drafts/*": { body: {} },
      "DELETE /api/companies/c1/mission-drafts/*": { status: 204 },
    });
    view = render(<RequireWorkspace><RequestComposer companyId="c1" /></RequireWorkspace>);
    await settle();
    await type(byLabel(view.container, "Describe what you need"), "Plan a launch email");
    await waitForAutosave();
    await type(byLabel(view.container, "Describe what you need"), "  ");
    await waitForAutosave();
    expect(server.calls.map((call) => call.method).filter((method) => method === "PUT" || method === "DELETE")).toEqual(["PUT", "DELETE"]);
  });

  it("lists the person's drafts, moves drafts kept in this browser to the server once, and deletes one", async () => {
    window.localStorage.setItem("orqestra:drafts:c1", JSON.stringify([{ id: "8f1c8a52-1f9e-4a57-9d43-5d0b1c2e3f40", prompt: "Kept in the browser", updatedAt: "2026-12-01T00:00:00.000Z" }]));
    let drafts = [{ id: "d1", prompt: "Plan a launch email", parentMissionId: null, createdAt: "2026-12-10T00:00:00.000Z", updatedAt: "2026-12-11T00:00:00.000Z" }];
    const server = fakeServer({
      ...base,
      "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
      "GET /api/companies/c1/missions": { body: { items: [], nextCursor: null, counts: { active: 0, completed: 0, stopped: 0 } } },
      "GET /api/companies/c1/mission-drafts": () => ({ body: drafts }),
      "PUT /api/companies/c1/mission-drafts/*": (call) => {
        drafts = [{ id: call.path.split("/").pop()!, prompt: (call.body as { prompt: string }).prompt, parentMissionId: null, createdAt: "2026-12-12T00:00:00.000Z", updatedAt: "2026-12-12T00:00:00.000Z" }, ...drafts];
        return { body: drafts[0] };
      },
      "DELETE /api/companies/c1/mission-drafts/*": (call) => {
        drafts = drafts.filter((draft) => draft.id !== call.path.split("/").pop());
        return { status: 204 };
      },
    });
    view = render(<RequireWorkspace><OrqestraWork /></RequireWorkspace>, { path: "/work" });
    await settle();
    await settle();
    expect(window.localStorage.getItem("orqestra:drafts:c1")).toBeNull();
    expect(server.calls.filter((call) => call.method === "PUT").map((call) => call.path))
      .toEqual(["/api/companies/c1/mission-drafts/8f1c8a52-1f9e-4a57-9d43-5d0b1c2e3f40"]);

    // Radix tabs switch on mousedown.
    await act(async () => {
      byText(view!.container, "Drafts", "button")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
    });
    await settle();
    expect(view.container.textContent).toContain("Kept in the browser");
    expect(view.container.textContent).toContain("Plan a launch email");
    expect(view.container.textContent).not.toContain("on this device");

    await click(view.container.querySelector('[aria-label="Delete draft: Plan a launch email"]'));
    await settle();
    expect(server.calls.some((call) => call.method === "DELETE" && call.path === "/api/companies/c1/mission-drafts/d1")).toBe(true);
    expect(view.container.textContent).not.toContain("Plan a launch email");
  });
});

describe("Approving a new team (M4)", () => {
  const role = (roleKey: string, title: string, status: string, mode: string, hireApprovalId: string | null) =>
    ({ roleKey, title, kind: "worker", mode, status, agentId: `a-${roleKey}`, agentName: `${title} (new)`, hireApprovalId, failureCode: null });
  const mission = {
    id: "m1", companyId: "c1",
    team: [
      role("lead", "Lead", "ready", "reuse", null),
      role("writer", "Writer", "awaiting_approval", "hire", "ap1"),
      role("designer", "Designer", "awaiting_approval", "hire", "ap1"),
    ],
  } as unknown as Parameters<typeof TeamList>[0]["mission"];

  it("asks once for the whole team, naming each new member, and approves it with one call", async () => {
    const server = fakeServer({ "POST /api/approvals/ap1/approve": { body: { id: "ap1", status: "approved" } } });
    view = render(<TeamList mission={mission} />);
    await settle();
    expect([...view.container.querySelectorAll("button:not([role=checkbox])")].map((button) => button.textContent)).toEqual(["Approve the team", "Decline"]);
    expect(view.container.textContent).toContain("Approve your new team");
    expect(view.container.textContent).toContain("Writer (new)");
    expect(view.container.textContent).toContain("Designer (new)");
    await click(byText(view.container, "Approve the team", "button"));
    await settle();
    expect(server.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/approvals/ap1/approve"]);
    expect(view.container.textContent).toContain("Approved. Your team will be ready shortly.");
  });

  it("hires only the members left ticked (M6)", async () => {
    const server = fakeServer({ "POST /api/approvals/ap1/approve": { body: { id: "ap1", status: "approved" } } });
    view = render(<TeamList mission={mission} />);
    await settle();
    await click(view.container.querySelectorAll("[role=checkbox]")[1]!);
    await settle();
    expect(view.container.textContent).toContain("Your plan is then revised to do their work another way.");
    await click(byText(view.container, "Approve 1 of 2", "button"));
    await settle();
    expect(server.calls.map((call) => [call.path, call.body])).toEqual([["/api/approvals/ap1/approve", { decisions: { "a-designer": "declined" } }]]);
  });

  it("declines the whole team with one call", async () => {
    const server = fakeServer({ "POST /api/approvals/ap1/reject": { body: { id: "ap1", status: "rejected" } } });
    view = render(<TeamList mission={mission} />);
    await settle();
    await click(byText(view.container, "Decline", "button"));
    await settle();
    expect(server.calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /api/approvals/ap1/reject"]);
  });
});

describe("Working in an existing project (M4)", () => {
  const base = {
    "GET /api/auth/get-session": { body: SESSION },
    "POST /api/me/workspace/ensure": { body: WORKSPACE },
    "GET /api/companies/c1/projects": { body: { nextCursor: null, projects: [
      { id: "p1", name: "Website", status: "in_progress", description: null, descriptionTruncated: false },
      { id: "p2", name: "Old site", status: "archived", description: null, descriptionTruncated: false },
    ] } },
  };

  async function choose(select: HTMLElement | null, value: string) {
    await act(async () => {
      (select as HTMLSelectElement).value = value;
      select!.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  it("sends a new request into a project the person picks, and offers only open projects", async () => {
    const server = fakeServer({ ...base, "POST /api/companies/c1/missions": { body: { id: "m2" } }, "PUT /api/companies/c1/mission-drafts/*": { body: {} } });
    view = render(<RequireWorkspace><RequestComposer companyId="c1" /></RequireWorkspace>);
    await settle();
    await click(byText(view.container, "More options", "button"));
    const select = byLabel(view.container, "Where the work goes");
    expect([...(select as HTMLSelectElement).options].map((option) => option.textContent)).toEqual(["A new project", "Website"]);
    expect(server.calls.some((call) => call.path === "/api/companies/c1/projects?view=summary")).toBe(true);
    await choose(select, "p1");
    expect(view.container.textContent).toContain("Starting work adds this request's spending limit to that project's limit.");
    await type(byLabel(view.container, "Describe what you need"), "Add a pricing section with three plans to the page");
    await click(byText(view.container, "Get started", "button"));
    await settle();
    const create = server.calls.find((call) => call.method === "POST" && call.path === "/api/companies/c1/missions");
    expect(create?.body).toMatchObject({ project: { mode: "attach", projectId: "p1" } });
  });

  it("gives a request its own project by default", async () => {
    const server = fakeServer({ ...base, "POST /api/companies/c1/missions": { body: { id: "m2" } }, "PUT /api/companies/c1/mission-drafts/*": { body: {} } });
    view = render(<RequireWorkspace><RequestComposer companyId="c1" /></RequireWorkspace>);
    await settle();
    await type(byLabel(view.container, "Describe what you need"), "Add a pricing section with three plans to the page");
    await click(byText(view.container, "Get started", "button"));
    await settle();
    const create = server.calls.find((call) => call.method === "POST" && call.path === "/api/companies/c1/missions");
    expect(create?.body).toMatchObject({ project: { mode: "create" } });
  });

  it("continues a request that used its own limit, only with a larger one", async () => {
    const mission = { id: "m1", companyId: "c1", phaseVersion: 7, phase: "paused", stop: { code: "mission_budget_reached" },
      execution: { budgetCents: 2_000, spentCents: "2100" } } as unknown as Parameters<typeof RaiseLimit>[0]["mission"];
    const server = fakeServer({ "POST /api/companies/c1/missions/m1/resume": { body: { ...mission, phase: "executing" } } });
    view = render(<RaiseLimit mission={mission} />);
    await settle();
    const field = byLabel(view.container, "New spending limit for this request") as HTMLInputElement;
    expect(field.value).toBe("32.00");
    expect(view.container.textContent).toContain("Spent so far: $21.00 of $20.00.");
    await type(field, "21");
    expect(view.container.textContent).toContain("Enter more than $21.00");
    expect(byText(view.container, "Raise limit and continue", "button")).toHaveProperty("disabled", true);
    await type(field, "40");
    await click(byText(view.container, "Raise limit and continue", "button"));
    await settle();
    expect(server.calls.map((call) => [call.path, call.body])).toEqual([["/api/companies/c1/missions/m1/resume", { expectedPhaseVersion: 7, executionBudgetCents: 4_000 }]]);
  });
});

describe("Files on a request (M4)", () => {
  const base = {
    "GET /api/auth/get-session": { body: SESSION },
    "POST /api/me/workspace/ensure": { body: WORKSPACE },
    "GET /api/companies/c1/projects": { body: { nextCursor: null, projects: [] } },
    "PUT /api/companies/c1/mission-drafts/*": { body: {} },
    "POST /api/companies/c1/missions": { body: { id: "m2", rootIssueId: "r2" } },
    "POST /api/companies/c1/missions/m2/inputs-ready": { body: { id: "m2", rootIssueId: "r2" } },
  };

  async function addFiles(container: HTMLElement, files: File[]) {
    const input = container.querySelector<HTMLInputElement>('input[type="file"][aria-label="Add files"]')!;
    await act(async () => {
      Object.defineProperty(input, "files", { value: files, configurable: true });
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
  }

  const pdf = (name: string) => new File(["%PDF-1.4"], name, { type: "application/pdf" });

  it("sends the request, uploads each file to its root task, then starts planning", async () => {
    const server = fakeServer({ ...base, "POST /api/companies/c1/issues/r2/attachments": { status: 201, body: { id: "f1" } } });
    view = render(<RequireWorkspace><RequestComposer companyId="c1" /></RequireWorkspace>);
    await settle();
    await addFiles(view.container, [pdf("brief.pdf"), pdf("old.pdf")]);
    expect(view.container.textContent).toContain("brief.pdf");
    await click(view.container.querySelector('[aria-label="Remove file: old.pdf"]'));
    expect(view.container.textContent).not.toContain("old.pdf");
    await type(byLabel(view.container, "Describe what you need"), "Write a press release from the attached brief");
    await click(byText(view.container, "Get started", "button"));
    await settle();
    const posts = server.calls.filter((call) => call.method === "POST" && call.path.startsWith("/api/companies/")).map((call) => call.path);
    expect(posts).toEqual(["/api/companies/c1/missions", "/api/companies/c1/issues/r2/attachments", "/api/companies/c1/missions/m2/inputs-ready"]);
    expect(server.calls.find((call) => call.path === "/api/companies/c1/missions")?.body).toMatchObject({ attachmentsPending: true });
    const form = server.calls.find((call) => call.path.endsWith("/attachments"))!.body as FormData;
    expect(form.get("issueLevel")).toBe("true");
    expect((form.get("file") as File).name).toBe("brief.pdf");
    expect(locationOf(view.container)).toBe("/work/m2");
  });

  it("holds planning when a file fails, tries it again, and can send without it", async () => {
    let attempts = 0;
    const server = fakeServer({ ...base, "POST /api/companies/c1/issues/r2/attachments": () => {
      attempts += 1;
      return { status: 422, body: { error: "Attachment is larger than the 10 MB limit" } };
    } });
    view = render(<RequireWorkspace><RequestComposer companyId="c1" /></RequireWorkspace>);
    await settle();
    await addFiles(view.container, [pdf("huge.pdf")]);
    await type(byLabel(view.container, "Describe what you need"), "Write a press release from the attached brief");
    await click(byText(view.container, "Get started", "button"));
    await settle();
    expect(view.container.textContent).toContain("Your request was sent, but a file didn't upload.");
    expect(view.container.textContent).toContain("huge.pdf: Attachment is larger than the 10 MB limit");
    expect(server.calls.some((call) => call.path.endsWith("/inputs-ready"))).toBe(false);
    expect(locationOf(view.container)).not.toBe("/work/m2");

    await click(byText(view.container, "Try again", "button"));
    await settle();
    expect(attempts).toBe(2);
    // The request is not sent twice.
    expect(server.calls.filter((call) => call.method === "POST" && call.path === "/api/companies/c1/missions")).toHaveLength(1);

    await click(byText(view.container, "Send without them", "button"));
    await settle();
    expect(server.calls.filter((call) => call.path.endsWith("/inputs-ready"))).toHaveLength(1);
    expect(locationOf(view.container)).toBe("/work/m2");
  });

  it("sends a request with no files as before", async () => {
    const server = fakeServer(base);
    view = render(<RequireWorkspace><RequestComposer companyId="c1" /></RequireWorkspace>);
    await settle();
    await type(byLabel(view.container, "Describe what you need"), "Write a press release for the spring launch");
    await click(byText(view.container, "Get started", "button"));
    await settle();
    expect(server.calls.find((call) => call.path === "/api/companies/c1/missions")?.body).not.toHaveProperty("attachmentsPending");
    expect(server.calls.some((call) => call.path.endsWith("/inputs-ready"))).toBe(false);
  });
});
