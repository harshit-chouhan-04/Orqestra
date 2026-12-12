import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { vi } from "vitest";
import { ThemeProvider } from "../context/ThemeContext";
import { ToastProvider } from "../context/ToastContext";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export interface FakeCall {
  method: string;
  path: string;
  body: unknown;
}

type Handler = (call: FakeCall) => { status?: number; body?: unknown } | undefined;

/**
 * A fake same-origin server: each request goes to the first handler that
 * answers it. Unanswered requests fail loudly with 599 so a test can't pass
 * by accident.
 */
export function fakeServer(handlers: Record<string, Handler | { status?: number; body?: unknown }>) {
  const calls: FakeCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body instanceof FormData ? init.body : undefined;
    const call = { method, path: `${url.pathname}${url.search}`, body };
    calls.push(call);
    // A key ending in "/*" answers any one last path segment, such as an id the page made.
    const parent = `${method} ${url.pathname.slice(0, url.pathname.lastIndexOf("/"))}/*`;
    const entry = handlers[`${method} ${url.pathname}`] ?? handlers[parent];
    const answer = typeof entry === "function" ? entry(call) : entry;
    if (!answer) return new Response(JSON.stringify({ error: `unhandled ${method} ${url.pathname}` }), { status: 599 });
    // No body at all when none is given: a 204 may not carry one.
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

export function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{`${location.pathname}${location.search}`}</output>;
}

export interface Rendered {
  container: HTMLElement;
  unmount: () => void;
}

/**
 * Mounts `element` on `route` (by default the path's own pathname). Every other
 * path renders nothing, so a redirect away from the page can't loop back into it.
 */
export function render(element: ReactNode, { path = "/", route }: { path?: string; route?: string } = {}): Rendered {
  const mountedOn = route ?? new URL(path, "http://localhost").pathname;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  let root: Root;
  act(() => {
    root = createRoot(container);
    root.render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <ToastProvider>
            <MemoryRouter initialEntries={[path]}>
              <Routes>
                <Route path={mountedOn} element={element} />
                <Route path="*" element={null} />
              </Routes>
              <LocationProbe />
            </MemoryRouter>
          </ToastProvider>
        </ThemeProvider>
      </QueryClientProvider>,
    );
  });
  return {
    container,
    unmount: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

/** Lets pending fetches and React Query settle. */
export async function settle(rounds = 6) {
  for (let index = 0; index < rounds; index += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

export function locationOf(container: HTMLElement): string {
  return container.querySelector('[data-testid="location"]')?.textContent ?? "";
}

export async function click(element: Element | null | undefined) {
  if (!element) throw new Error("nothing to click");
  await act(async () => {
    (element as HTMLElement).click();
  });
}

/** Types into a React-controlled input the way a person would. */
export async function type(element: Element | null | undefined, value: string) {
  if (!element) throw new Error("nothing to type into");
  const input = element as HTMLInputElement | HTMLTextAreaElement;
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function byText(container: HTMLElement, text: string, selector = "*"): HTMLElement | null {
  return Array.from(container.querySelectorAll<HTMLElement>(selector)).find((node) => node.textContent?.trim() === text) ?? null;
}

export function byLabel(container: HTMLElement, label: string): HTMLElement | null {
  const labelNode = Array.from(container.querySelectorAll("label")).find((node) => node.textContent?.trim().startsWith(label));
  const id = labelNode?.getAttribute("for");
  return id ? container.querySelector(`#${CSS.escape(id)}`) : null;
}
