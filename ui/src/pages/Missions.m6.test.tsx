// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionView } from "@paperclipai/shared";

const undoAgentChange = vi.fn();
vi.mock("../api/missions", () => ({ missionsApi: { undoAgentChange: (...args: unknown[]) => undoAgentChange(...args) } }));
vi.mock("../api/projects", () => ({ projectsApi: {} }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useParams: () => ({}),
}));

import { AgentChangesList } from "./Missions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  undoAgentChange.mockReset();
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
