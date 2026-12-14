// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AdminModelsPage } from "./AdminModels";

const mocks = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/router", async () => ({ ...(await vi.importActual<typeof import("react-router-dom")>("react-router-dom")) }));
vi.mock("@/hooks/useAdminMe", () => ({
  useAdminPermissions: () => ({ can: (permission: string) => mocks.permissions.includes(permission), me: null, query: {} }),
}));

const usage = (costCents: number, runs: number) => ({ costCents, inputTokens: 1000, cachedInputTokens: 0, outputTokens: 100, events: runs, runs });

function overview(overrides: Record<string, unknown> = {}) {
  return {
    from: "2026-11-13T00:00:00Z", to: "2026-12-13T00:00:00Z",
    credits: { enabled: true, markup: 1.25, creditValueUsdCents: 1, runCeilingCredits: 500 },
    platformKeyConfigured: true,
    paymentProvider: "razorpay",
    priceList: { state: "fresh", version: "v-2026-12-13", modelCount: 312, retrievedAt: "2026-12-13T08:00:00Z", lastError: null },
    platformModels: [
      { model: "openrouter/anthropic/claude-sonnet", price: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 }, usage: usage(1234, 7) },
      { model: "openrouter/acme/new-model", price: null, usage: usage(0, 0) },
    ],
    topModels: [
      { model: "openrouter/anthropic/claude-sonnet", provider: "openrouter", usage: usage(1234, 7), onPlatformList: true },
      { model: "gpt-x", provider: "openai", usage: usage(500, 2), onPlatformList: false },
    ],
    providers: [{ provider: "openrouter", usage: usage(1234, 7), models: 1, lastUsedAt: "2026-12-12T10:00:00Z" }],
    ...overrides,
  };
}

const fetchMock = vi.fn();
let current: Record<string, unknown>;
let modelsResponse: () => Response;
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  current = overview();
  modelsResponse = () => Response.json(current);
  fetchMock.mockImplementation(async (path: string) => {
    const url = new URL(path, "http://localhost");
    if (url.pathname === "/api/instance/admin/models") return modelsResponse();
    if (url.pathname === "/api/instance/admin/models/prices/refresh") {
      return Response.json({ state: "fresh", version: "v2", modelCount: 320, retrievedAt: "2026-12-13T09:00:00Z", lastError: null });
    }
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  mocks.permissions = ["admin.models.manage", "admin.settings.manage"];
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
function modelFetches() {
  return fetchMock.mock.calls.filter(([path]) => new URL(path as string, "http://localhost").pathname === "/api/instance/admin/models").length;
}
async function typeReason(value: string) {
  const textarea = document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/admin/models"]}>
        <Routes><Route path="/admin/models" element={<AdminModelsPage />} /></Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  ));
  await settle();
}

describe("the admin models page", () => {
  it("says whether the platform key is set and names the payment provider, never a key", async () => {
    await render();
    const text = container.textContent ?? "";
    expect(text).toContain("Platform OpenRouter key");
    expect(text).toContain("Set");
    expect(text).not.toContain("Not set");
    expect(text).toContain("Razorpay");
    expect(text).toContain("×1.25");
    expect(text).toContain("500 credits");
    expect(container.querySelector('a[href="/admin/settings"]')).not.toBeNull();
    expect(text).toContain("Up to date");
    expect(text).toContain("v-2026-12-13");
    expect(text).toContain("312");

    act(() => root.unmount());
    root = createRoot(container);
    current = overview({ platformKeyConfigured: false, paymentProvider: null, priceList: { state: "stale", version: null, modelCount: 0, retrievedAt: null, lastError: "OpenRouter returned 503" } });
    mocks.permissions = ["admin.models.manage"];
    await render();
    const after = container.textContent ?? "";
    expect(after).toContain("Not set");
    expect(after).toContain("Not configured");
    expect(after).toContain("Never");
    expect(after).toContain("OpenRouter returned 503");
    expect(after).not.toContain("stale");
    expect(container.querySelector('a[href="/admin/settings"]')).toBeNull();
  });

  it("lists platform models with prices or No price, most used models and providers", async () => {
    await render();
    const platform = container.querySelector('table[aria-label="Platform models"]')!;
    expect(platform.textContent).toContain("$3.00");
    expect(platform.textContent).toContain("$15.00");
    expect(platform.textContent).toContain("No price");
    expect(platform.textContent).toContain("$12.34");
    const top = container.querySelector('table[aria-label="Most used models"]')!;
    expect(top.textContent).toContain("gpt-x");
    expect(top.textContent).toContain("OpenAI");
    expect(top.textContent).toContain("Yes");
    expect(top.textContent).toContain("No");
    const providers = container.querySelector('table[aria-label="Providers"]')!;
    expect(providers.textContent).toContain("OpenRouter");
  });

  it("refreshes prices only with a reason, then refetches", async () => {
    await render();
    await act(async () => { button("Refresh prices")!.click(); });
    await settle();
    const dialog = document.querySelector('[role="dialog"]')!;
    const confirm = [...dialog.querySelectorAll("button")].find((node) => node.textContent === "Refresh prices")!;
    expect(confirm.disabled).toBe(true);
    await typeReason("ok");
    expect(confirm.disabled).toBe(true);
    await typeReason("Provider changed prices today");
    expect(confirm.disabled).toBe(false);
    const before = modelFetches();
    await act(async () => { confirm.click(); });
    await settle();
    const call = fetchMock.mock.calls.find(([path]) => String(path).endsWith("/models/prices/refresh"))!;
    expect((call[1] as RequestInit).method).toBe("POST");
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ reason: "Provider changed prices today" });
    expect(modelFetches()).toBeGreaterThan(before);
    expect(container.textContent).toContain("320 models priced.");
  });

  it("says when nothing was used, and when the page fails to load", async () => {
    current = overview({ topModels: [], providers: [], platformModels: [] });
    await render();
    expect(container.textContent).toContain("No AI cost recorded in this range.");
    expect(container.textContent).toContain("No models are on the platform list");

    act(() => root.unmount());
    root = createRoot(container);
    modelsResponse = () => Response.json({ error: "boom" }, { status: 500 });
    await render();
    expect(container.querySelector('[role="alert"]')).not.toBeNull();
    expect(button("Try again")).toBeDefined();
  });
});
