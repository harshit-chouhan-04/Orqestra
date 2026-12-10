// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminHome, canAdjustCredits } from "./AdminHome";

const mocks = vi.hoisted(() => ({ workspaces: vi.fn(), adjust: vi.fn(), signOut: vi.fn() }));
vi.mock("@/api/credits", () => ({ creditsApi: { workspaces: mocks.workspaces, adjust: mocks.adjust } }));
vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ companies: [{ id: "c2", issuePrefix: "BAK" }] }) }));
vi.mock("@/lib/router", () => ({ Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a> }));
vi.mock("@/hooks/useSignOut", () => ({ useSignOut: () => ({ mutate: mocks.signOut, isPending: false }) }));
vi.mock("./InstanceGeneralSettings", () => ({ InstanceGeneralSettings: () => <div>General settings</div> }));
vi.mock("./InstanceExperimentalSettings", () => ({ InstanceExperimentalSettings: () => <div>Experimental settings</div> }));

const ada = {
  companyId: "c1", name: "Ada's workspace", issuePrefix: "ADA", kind: "personal", status: "active",
  owner: { name: "Ada", email: "ada@example.com" }, balanceMicro: "97500000", requestCount: 3, memberCount: 1, createdAt: "2026-12-01T00:00:00Z",
};
const team = { ...ada, companyId: "c2", name: "Bakery team", issuePrefix: "BAK", kind: "team", owner: null, balanceMicro: "0", requestCount: 0 };

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  mocks.workspaces.mockResolvedValue([ada, team]);
  mocks.adjust.mockResolvedValue({ balanceMicro: "122500000" });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function button(text: string) {
  return [...document.querySelectorAll("button")].find((element) => element.textContent === text);
}

async function typeInto(label: string, value: string) {
  const labelNode = [...document.querySelectorAll("label")].find((node) => node.textContent === label);
  const input = document.getElementById(labelNode!.getAttribute("for")!) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the admin home", () => {
  it("needs a non-zero amount and a note to adjust credits", () => {
    expect(canAdjustCredits("25", "Welcome bonus")).toBe(true);
    expect(canAdjustCredits("0", "x")).toBe(false);
    expect(canAdjustCredits("25", "  ")).toBe(false);
    expect(canAdjustCredits("abc", "x")).toBe(false);
  });

  it("lists every workspace and adjusts one's credits, with no onboarding", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(<QueryClientProvider client={client}><AdminHome /></QueryClientProvider>);
    });
    await settle();
    const text = container.textContent ?? "";
    expect(text).toContain("Ada's workspace");
    expect(text).toContain("Personal");
    expect(text).toContain("ada@example.com");
    expect(text).toContain("97.5");
    expect(text).toContain("Bakery team");
    expect(text).toContain("No owner");
    expect(text).not.toContain("organization");
    // Only a workspace the admin belongs to links to its board.
    expect([...container.querySelectorAll("a")].map((link) => link.getAttribute("href"))).toEqual(["/BAK/dashboard"]);

    await act(async () => { button("Adjust credits")!.click(); });
    await settle();
    await typeInto("Credits to add", "25");
    await typeInto("Note", "Welcome bonus");
    const submit = [...document.querySelectorAll("button[type=submit]")].find((node) => node.textContent === "Adjust credits") as HTMLButtonElement;
    await act(async () => { submit.click(); });
    await settle();
    expect(mocks.adjust).toHaveBeenCalledWith("c1", { amountCredits: 25, note: "Welcome bonus" });
    expect(mocks.workspaces).toHaveBeenCalledTimes(2);

    // The filter narrows the list to one kind.
    await act(async () => { [...document.querySelectorAll("button")].find((node) => node.textContent?.startsWith("Teams"))!.click(); });
    expect(container.textContent).toContain("Bakery team");
    expect(container.textContent).not.toContain("Ada's workspace");
  });
});
