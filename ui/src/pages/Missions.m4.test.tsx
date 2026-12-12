// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionView } from "@paperclipai/shared";

const api = vi.hoisted(() => ({
  create: vi.fn(),
  resumeWithBudget: vi.fn(),
  list: vi.fn(),
}));
vi.mock("../api/missions", () => ({ missionsApi: { create: api.create, resumeWithBudget: api.resumeWithBudget } }));
vi.mock("../api/projects", () => ({ projectsApi: { list: api.list } }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useParams: () => ({}),
}));

import { NewMissionForm, RaiseMissionBudget } from "./Missions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  vi.clearAllMocks();
});

async function mount(element: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root!.render(<QueryClientProvider client={client}>{element}</QueryClientProvider>));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return container;
}

async function setValue(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Missions page, existing projects (M4)", () => {
  it("offers a project choice and creates a new project by default", async () => {
    api.list.mockResolvedValue([{ id: "p1", name: "Website" }]);
    api.create.mockResolvedValue({ id: "m1", title: "Pricing" });
    const page = await mount(<NewMissionForm companyId="c1" />);
    expect(api.list).toHaveBeenCalledWith("c1");
    expect(page.querySelector('[aria-label="Mission project"]')?.textContent).toContain("A new project");
    expect(page.textContent).toContain("The mission creates its own project.");
    await setValue(page.querySelector("textarea")!, "Add a pricing section with three plans");
    await act(async () => page.querySelector("form")!.requestSubmit());
    expect(api.create).toHaveBeenCalledWith("c1", expect.objectContaining({ project: { mode: "create" } }));
  });

  it("resumes a mission stopped at its own budget only with a larger budget", async () => {
    const mission = { id: "m1", companyId: "c1", phaseVersion: 4, phase: "paused", stop: { code: "mission_budget_reached" },
      execution: { budgetCents: 2_000, spentCents: "2100" } } as unknown as MissionView;
    api.resumeWithBudget.mockResolvedValue({ ...mission, phase: "executing" });
    const page = await mount(<RaiseMissionBudget mission={mission} />);
    const field = page.querySelector<HTMLInputElement>('[aria-label="New execution budget in dollars"]')!;
    const button = [...page.querySelectorAll("button")].find((item) => item.textContent === "Raise budget and resume")!;
    expect(field.value).toBe("32.00");
    await setValue(field, "21");
    expect(button.disabled).toBe(true);
    await setValue(field, "40");
    await act(async () => page.querySelector("form")!.requestSubmit());
    expect(api.resumeWithBudget).toHaveBeenCalledWith("c1", "m1", 4, 4_000);
  });
});
