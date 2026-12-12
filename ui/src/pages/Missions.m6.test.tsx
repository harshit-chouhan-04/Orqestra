// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionView } from "@paperclipai/shared";

const undoAgentChange = vi.fn();
const roleOptions = vi.fn();
const changeRole = vi.fn();
vi.mock("../api/missions", () => ({ missionsApi: {
  undoAgentChange: (...args: unknown[]) => undoAgentChange(...args),
  roleOptions: (...args: unknown[]) => roleOptions(...args),
  changeRole: (...args: unknown[]) => changeRole(...args),
} }));
vi.mock("../api/projects", () => ({ projectsApi: {} }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useParams: () => ({}),
}));

import { AgentChangesList, RoleChangeForm } from "./Missions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  undoAgentChange.mockReset();
  roleOptions.mockReset();
  changeRole.mockReset();
});

function mount(element: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<QueryClientProvider client={new QueryClient()}>{element}</QueryClientProvider>));
  return container;
}

describe("Missions page, agent edits (M6)", () => {
  const mission = (agentChanges: MissionView["agentChanges"]) => ({ companyId: "c1", id: "m1", phaseVersion: 7, agentChanges });

  it("names each edit, and undoes one the mission can put back", async () => {
    undoAgentChange.mockResolvedValue({});
    const list = mount(<AgentChangesList mission={mission([
      { roleKey: "dev", agentId: "a1", fromClass: "subscription", toClass: "live_priced", canUndo: true },
      { roleKey: "lead", agentId: "a2", fromClass: "subscription", toClass: "live_priced", canUndo: false },
    ])} />);
    expect(list.textContent).toContain("Role dev was subscription, cost not known and is now priced.");
    expect(list.textContent).toContain("This agent was not hired by the mission; change it on its own page.");
    const buttons = [...list.querySelectorAll("button")];
    expect(buttons.map((button) => button.textContent)).toEqual(["Undo the edit"]);
    await act(async () => buttons[0]!.click());
    expect(undoAgentChange).toHaveBeenCalledWith("c1", "m1", 7, "dev");
  });

  it("shows nothing without an edit", () => {
    expect(mount(<AgentChangesList mission={mission([])} />).textContent).toBe("");
  });
});

describe("Missions page, changing a role (M6)", () => {
  const flush = () => act(async () => { for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); });

  it("offers the role's own harness, and sends the skills picked", async () => {
    roleOptions.mockResolvedValue({
      roleKey: "dev", canChange: true, reason: null,
      current: { adapterType: "claude_local", model: "sonnet", spendingClass: "subscription", skills: [] },
      models: [
        { adapterType: "claude_local", model: "sonnet", spendingClass: "subscription", connection: null },
        { adapterType: "codex_local", model: "gpt", spendingClass: "subscription", connection: null },
      ],
      catalogSkills: [{ id: "planning", name: "Task planning", description: "" }],
    });
    changeRole.mockResolvedValue({});
    const onDone = vi.fn();
    const form = mount(<RoleChangeForm mission={{ companyId: "c1", id: "m1", phaseVersion: 3 }} roleKey="dev" onDone={onDone} />);
    await flush();
    expect(form.textContent).toContain("Task planning");
    expect(form.textContent).not.toContain("gpt");
    await act(async () => (form.querySelector("[role=checkbox]") as HTMLElement).click());
    const submit = [...form.querySelectorAll("button")].find((button) => button.textContent === "Change the role")!;
    await act(async () => submit.click());
    await flush();
    expect(changeRole).toHaveBeenCalledWith("c1", "m1", "dev", { expectedPhaseVersion: 3, adapterType: "claude_local", model: "sonnet", connectionId: null, skills: ["planning"] });
    expect(onDone).toHaveBeenCalled();
  });

  it("says why a role cannot change", async () => {
    roleOptions.mockResolvedValue({ roleKey: "lead", canChange: false, reason: "This agent was not hired by the mission; change it on its own page",
      current: { adapterType: null, model: null, spendingClass: null, skills: [] }, models: [], catalogSkills: [] });
    const form = mount(<RoleChangeForm mission={{ companyId: "c1", id: "m1", phaseVersion: 3 }} roleKey="lead" onDone={vi.fn()} />);
    await flush();
    expect(form.textContent).toBe("This agent was not hired by the mission; change it on its own page");
  });
});
