// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MissionView } from "@paperclipai/shared";

vi.mock("../api/missions", () => ({ missionsApi: {} }));
vi.mock("../api/projects", () => ({ projectsApi: {} }));
vi.mock("../context/ToastContext", () => ({ useToastActions: () => ({ pushToast: vi.fn() }) }));
vi.mock("@/lib/router", () => ({
  Link: ({ to, children }: { to: string; children?: ReactNode }) => <a href={to}>{children}</a>,
  useParams: () => ({}),
}));

import { BillingMismatchLine, DeliverablesSection, PendingConfirmationsSection } from "./Missions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
});

function mount(element: ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(element));
  return container;
}

describe("Missions page, billing check (M5)", () => {
  const mismatch = (roleKey: string | null, observed: Partial<NonNullable<MissionView["billingMismatch"]>["observed"]>) => ({
    runId: "0f1e2d3c-aaaa-bbbb-cccc-000000000000", agentId: "a1", roleKey, expectedClass: "subscription" as const,
    observed: { unpricedMeteredEvents: 0, pricedMeteredEvents: 0, subscriptionEvents: 0, ...observed }, checkedAt: "2026-12-12T00:00:00.000Z",
  });

  it("names the role, the approved class and what the run recorded", () => {
    const line = mount(<BillingMismatchLine mismatch={mismatch("dev", { pricedMeteredEvents: 2 })} />);
    expect(line.textContent).toBe("Role dev was approved as subscription, cost not known, but run 0f1e2d3c recorded priced API usage.");
  });

  it("names the Strategist when no role owns the run", () => {
    const line = mount(<BillingMismatchLine mismatch={mismatch(null, { unpricedMeteredEvents: 1 })} />);
    expect(line.textContent).toContain("The Strategist was approved as");
    expect(line.textContent).toContain("recorded unpriced API usage");
  });
});

describe("Missions page, step confirmations (M5)", () => {
  it("lists each confirmation a step waits on and links its task", () => {
    const page = mount(<PendingConfirmationsSection confirmations={[
      { interactionId: "x1", issueId: "i9", nodeKey: "post", prompt: "Publish the launch post?", createdAt: "2026-12-12T00:00:00.000Z" },
    ]} />);
    expect(page.textContent).toContain("Waiting for your OK");
    expect(page.textContent).toContain("Publish the launch post?");
    expect(page.querySelector("a")?.getAttribute("href")).toBe("/issues/i9");
    expect(mount(<PendingConfirmationsSection confirmations={[]} />).textContent).toBe("");
  });
});

describe("Missions page, deliverables (M5)", () => {
  it("lists each deliverable's outputs, says which are not produced, and links the download", () => {
    const page = mount(<DeliverablesSection mission={{ companyId: "c1", id: "m1", deliverables: [
      { key: "site", title: "Site", kind: "deployed_app", required: true, outputs: [
        { type: "link", issueId: "i1", workProductId: "w1", title: "Preview", url: "https://preview.example.test" },
        { type: "file", issueId: "i1", workProductId: "w2", title: "Hero", attachmentId: "a1", filename: "hero.png", contentType: "image/png" },
      ] },
      { key: "notes", title: "Notes", kind: "document", required: false, outputs: [] },
    ] }} />);
    const links = [...page.querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual([
      ["Preview (link)", "https://preview.example.test"],
      ["Hero (file)", "/api/attachments/a1/content?download=true"],
      ["Download all deliverables (.zip)", "/api/companies/c1/missions/m1/deliverables.zip"],
    ]);
    expect(page.textContent).toContain("Not produced yet.");
  });
});

