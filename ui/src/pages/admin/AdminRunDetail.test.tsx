// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminRunDetailPage } from "./AdminRunDetail";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const RUN_ID = "aaaaaaaa-0000-4000-8000-000000000001";
const NEW_RUN_ID = "cccccccc-0000-4000-8000-000000000003";

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID, status: "running", agentId: "agent-1", agentName: "Pastry engineer", companyId: "c1", companyName: "Bakery team",
    issuePrefix: "BAK", issueId: "i1", invocationSource: "assignment", triggerDetail: null, errorCode: null,
    createdAt: "2026-12-12T09:59:00Z", startedAt: "2026-12-12T10:00:00Z", finishedAt: null, durationMs: null,
    costCents: 321, inputTokens: 12_000, outputTokens: 800,
    runtimeMode: "local_process", error: null, exitCode: null, retryOfRunId: null, cancelledBy: null,
    costs: [{ provider: "anthropic", model: "claude-sonnet", inputTokens: 12_000, outputTokens: 800, costCents: 321 }],
    events: [{ seq: 1, eventType: "tool_call", toolName: "write_file", level: "info", createdAt: "2026-12-12T10:00:10Z" }],
    canCancel: true, canRetry: false, retryBlockedReason: null,
    ...overrides,
  };
}

const fetchMock = vi.fn();
let current: ReturnType<typeof detail>;
let cancelResponse: () => Response;
let retryResponse: () => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  current = detail();
  cancelResponse = () => Response.json({ runId: RUN_ID }, { status: 202 });
  retryResponse = () => Response.json({ runId: NEW_RUN_ID }, { status: 202 });
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === `/api/instance/admin/runs/${RUN_ID}`) return Response.json(current);
    if (url.pathname === `/api/instance/admin/runs/${RUN_ID}/cancel`) return cancelResponse();
    if (url.pathname === `/api/instance/admin/runs/${RUN_ID}/retry`) return retryResponse();
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  mocks.permissions = ["admin.runs.read", "admin.runs.control"];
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
function button(text: string) {
  return [...document.querySelectorAll("button")].find((node) => node.textContent === text);
}
async function typeReason(value: string) {
  const textarea = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function runFetches() {
  return fetchMock.mock.calls.filter(([path]) => new URL(path as string, "http://localhost").pathname === `/api/instance/admin/runs/${RUN_ID}`).length;
}
async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/admin/runs/${RUN_ID}`]}>
        <Routes><Route path="/admin/runs/:runId" element={<AdminRunDetailPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin run detail page", () => {
  it("shows timing, cost lines, events and the privacy note, with no logs", async () => {
    current = detail({ status: "failed", error: "Token [REDACTED] rejected", exitCode: 1, finishedAt: "2026-12-12T10:02:05Z", durationMs: 125_000, canCancel: false });
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain(RUN_ID);
    expect(text).toContain("Failed");
    expect(text).toContain("2m 5s");
    expect(text).toContain("Local process");
    expect(container.querySelector("pre")?.textContent).toBe("Token [REDACTED] rejected");
    expect(container.querySelector("pre")?.className).toContain("font-mono");
    expect(container.querySelector('table[aria-label="Cost lines"]')!.textContent).toContain("claude-sonnet");
    const events = container.querySelector('table[aria-label="Run events"]')!;
    expect(events.textContent).toContain("Tool call");
    expect(events.textContent).toContain("write_file");
    expect(text).toContain("Logs, prompts and model output are not shown in the admin console.");
  });

  it("hides Cancel and Retry without admin.runs.control", async () => {
    mocks.permissions = ["admin.runs.read"];
    current = detail({ canCancel: true, canRetry: true });
    await render();
    expect(container.textContent).toContain("Pastry engineer");
    expect(button("Cancel run")).toBeUndefined();
    expect(button("Retry run")).toBeUndefined();
  });

  it("shows only the actions the run allows", async () => {
    await render();
    expect(button("Cancel run")).toBeDefined();
    expect(button("Retry run")).toBeUndefined();
  });

  it("cancels with a required reason, then refetches and says so", async () => {
    await render();
    await act(async () => { button("Cancel run")!.click(); });
    await settle();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain("Cancel run aaaaaaaa by Pastry engineer?");
    const submit = [...dialog.querySelectorAll("button")].find((node) => node.textContent === "Cancel run") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await typeReason("Stuck in a loop");
    expect(submit.disabled).toBe(false);
    const before = runFetches();
    await act(async () => { submit.click(); });
    await settle();
    const call = fetchMock.mock.calls.find(([path]) => String(path).endsWith(`/runs/${RUN_ID}/cancel`))!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ reason: "Stuck in a loop" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(runFetches()).toBeGreaterThan(before);
    expect(container.textContent).toContain("Cancel requested");
  });

  it("shows the server's refusal in the dialog and keeps it open", async () => {
    cancelResponse = () => Response.json({ error: "run_not_active" }, { status: 409 });
    await render();
    await act(async () => { button("Cancel run")!.click(); });
    await settle();
    await typeReason("Stuck in a loop");
    const submit = [...document.querySelectorAll('[role="dialog"] button')].find((node) => node.textContent === "Cancel run") as HTMLButtonElement;
    await act(async () => { submit.click(); });
    await settle();
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toContain("This run has already stopped");
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it("passes the server's own refusal text through", async () => {
    current = detail({ status: "failed", canCancel: false, canRetry: true });
    retryResponse = () => Response.json({ error: "The agent is paused, so the retry can't start." }, { status: 409 });
    await render();
    await act(async () => { button("Retry run")!.click(); });
    await settle();
    await typeReason("Transient outage");
    const submit = [...document.querySelectorAll('[role="dialog"] button')].find((node) => node.textContent === "Retry run") as HTMLButtonElement;
    await act(async () => { submit.click(); });
    await settle();
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe("The agent is paused, so the retry can't start.");
  });

  it("retries and links to the new run", async () => {
    current = detail({ status: "failed", canCancel: false, canRetry: true });
    await render();
    await act(async () => { button("Retry run")!.click(); });
    await settle();
    await typeReason("Transient outage");
    const submit = [...document.querySelectorAll('[role="dialog"] button')].find((node) => node.textContent === "Retry run") as HTMLButtonElement;
    await act(async () => { submit.click(); });
    await settle();
    const call = fetchMock.mock.calls.find(([path]) => String(path).endsWith(`/runs/${RUN_ID}/retry`))!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ reason: "Transient outage" });
    expect(container.textContent).toContain("Retry queued");
    expect(container.querySelector(`a[href="/admin/runs/${NEW_RUN_ID}"]`)).not.toBeNull();
  });

  it("says so when the retry started no new run", async () => {
    current = detail({ status: "failed", canCancel: false, canRetry: true });
    retryResponse = () => Response.json({ runId: null, skipped: "agent_paused" }, { status: 202 });
    await render();
    await act(async () => { button("Retry run")!.click(); });
    await settle();
    await typeReason("Transient outage");
    const submit = [...document.querySelectorAll('[role="dialog"] button')].find((node) => node.textContent === "Retry run") as HTMLButtonElement;
    await act(async () => { submit.click(); });
    await settle();
    expect(container.textContent).toContain("No new run started");
    expect(container.textContent).toContain("agent_paused");
    expect(container.querySelector('a[href^="/admin/runs/"]')).toBeNull();
  });

  it("says why Retry isn't available on a stopped run", async () => {
    current = detail({ status: "failed", canCancel: false, canRetry: false, retryBlockedReason: "chat_run" });
    await render();
    expect(button("Retry run")).toBeUndefined();
    expect(container.textContent).toContain("Retry isn't available");
    expect(container.textContent).toContain("Chat runs can't be retried from the admin console");
    expect(container.textContent).not.toContain("chat_run");
  });

  it("says the run didn't load and offers a retry", async () => {
    fetchMock.mockImplementation(async () => Response.json({ error: "Run not found" }, { status: 404 }));
    await render();
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Couldn't load this run");
    expect(button("Try again")).toBeDefined();
  });
});
