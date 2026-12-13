// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminAuditPage, auditMetadataEntries } from "./AdminAudit";

vi.mock("@/lib/router", () => ({ Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a> }));

function event(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id, actorType: "user", actorId: "u1", actorName: "Ada", action: "billing.refund", targetType: "credit_order",
    targetId: `order-${id}`, companyId: "c1", outcome: "succeeded", requestId: "req-1",
    metadata: { amountMinor: 9_980, refundToken: "rfnd_live_secret", provider: { name: "razorpay", apiKey: "key_live" } },
    createdAt: "2026-12-12T10:00:00Z", ...overrides,
  };
}

const fetchMock = vi.fn();
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname !== "/api/instance/admin/audit") throw new Error(`Unexpected request: ${path}`);
    return url.searchParams.get("cursor") === "c1"
      ? Response.json({ items: [event("e2", { outcome: "refused", actorName: null })], nextCursor: null })
      : Response.json({ items: [event("e1")], nextCursor: "c1" });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

async function settle() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
function lastQuery() {
  const [path] = fetchMock.mock.calls.at(-1)!;
  return new URL(path as string, "http://localhost").searchParams;
}
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
async function type(label: string, value: string) {
  const node = [...document.querySelectorAll("label")].find((item) => item.textContent === label)!;
  const input = document.getElementById(node.getAttribute("for")!) as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("the audit log page", () => {
  it("hides secret-looking metadata at any depth", () => {
    expect(auditMetadataEntries({ amountMinor: 5, refundToken: "x", provider: { name: "razorpay", apiKey: "k" }, note: null })).toEqual([
      { key: "amountMinor", value: "5" },
      { key: "refundToken", value: "Hidden" },
      { key: "provider", value: '{"name":"razorpay","apiKey":"Hidden"}' },
      { key: "note", value: "—" },
    ]);
  });

  it("applies filters and the date range to the query string, and loads more", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><AdminAuditPage /></QueryClientProvider>));
    await settle();
    let query = lastQuery();
    expect(query.get("limit")).toBe("50");
    expect(query.get("from")).toBeTruthy();
    expect(query.get("to")).toBeTruthy();
    expect(query.has("action")).toBe(false);
    const table = container.querySelector('table[aria-label="Audit events"]')!;
    expect(table.textContent).toContain("billing.refund");
    expect(table.textContent).toContain("Succeeded");

    await type("Action", "billing.refund");
    await type("Target type", "credit_order");
    await act(async () => { button("Apply filters")!.click(); });
    await settle();
    query = lastQuery();
    expect(query.get("action")).toBe("billing.refund");
    expect(query.get("targetType")).toBe("credit_order");

    await act(async () => { button("Refused")!.click(); });
    await settle();
    expect(lastQuery().get("outcome")).toBe("refused");
    expect(container.textContent).toContain("Outcome:");

    const before = lastQuery().get("from")!;
    await act(async () => { button("Today")!.click(); });
    await settle();
    expect(new Date(lastQuery().get("from")!).getTime()).toBeGreaterThan(new Date(before).getTime());

    await act(async () => { button("Load more")!.click(); });
    await settle();
    query = lastQuery();
    expect(query.get("cursor")).toBe("c1");
    expect(query.get("outcome")).toBe("refused");
    expect(container.querySelectorAll('table[aria-label="Audit events"] tbody tr')).toHaveLength(2);
    expect(button("Load more")).toBeUndefined();
  });

  it("opens an event's details without showing secret values", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => root.render(<QueryClientProvider client={client}><AdminAuditPage /></QueryClientProvider>));
    await settle();
    const open = container.querySelector<HTMLButtonElement>('table[aria-label="Audit events"] tbody td button')!;
    await act(async () => { open.click(); });
    await settle();
    const sheet = document.querySelector('[role="dialog"]')!;
    expect(sheet.textContent).toContain("order-e1");
    expect(sheet.textContent).toContain("amountMinor");
    expect(sheet.textContent).toContain("refundToken");
    expect(sheet.textContent).not.toContain("rfnd_live_secret");
    expect(sheet.textContent).not.toContain("key_live");
  });
});
