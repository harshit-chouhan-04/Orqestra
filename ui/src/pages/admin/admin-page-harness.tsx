import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import { vi } from "vitest";

/** Test harness for admin pages: renders a page over a stubbed `fetch` keyed by admin API path. */

export type AdminRoutes = Record<string, (url: URL, init?: RequestInit) => Response | Promise<Response>>;

function Search() {
  return <p data-testid="search">{useLocation().search}</p>;
}

export function adminPageHarness() {
  const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
  vi.stubGlobal("fetch", fetchMock);
  const container = document.createElement("div");
  document.body.appendChild(container);
  let root: Root = createRoot(container);

  async function settle() {
    for (let i = 0; i < 6; i++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }

  return {
    container,
    settle,
    /** Answer admin API paths (without the `/api/instance/admin/` prefix). Any other request fails the test. */
    serve(routes: AdminRoutes) {
      fetchMock.mockImplementation(async (path, init) => {
        const url = new URL(path, "http://localhost");
        const route = routes[url.pathname.replace("/api/instance/admin/", "")];
        if (!route) throw new Error(`Unexpected request: ${path}`);
        return route(url, init);
      });
    },
    /** The query strings this admin API path was asked for, in order. */
    requests(path: string) {
      return fetchMock.mock.calls
        .filter(([called]) => new URL(called, "http://localhost").pathname === `/api/instance/admin/${path}`)
        .map(([called, init]) => ({ params: new URL(called, "http://localhost").searchParams, init }));
    },
    async render(page: ReactElement, path = "/") {
      act(() => root.unmount());
      root = createRoot(container);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      await act(async () => root.render(
        <QueryClientProvider client={client}>
          <MemoryRouter initialEntries={[path]}>{page}<Search /></MemoryRouter>
        </QueryClientProvider>,
      ));
      await settle();
    },
    async click(element: Element | null | undefined) {
      if (!element) throw new Error("Nothing to click");
      await act(async () => { (element as HTMLElement).click(); });
      await settle();
    },
    button(text: string) {
      return [...document.querySelectorAll("button")].find((node) => node.textContent === text || node.getAttribute("aria-label") === text);
    },
    chip(group: string, text: string) {
      return [...document.querySelectorAll(`[role="group"][aria-label="${group}"] button`)].find((node) => node.textContent === text);
    },
    /** A metric card's or state card's text, found by its label or heading. */
    card(label: string) {
      const node = [...container.querySelectorAll("p, h2")].find((item) => item.textContent === label);
      return node?.closest('[data-slot="card"]')?.textContent ?? null;
    },
    search: () => container.querySelector('[data-testid="search"]')!.textContent,
    dispose() {
      act(() => root.unmount());
      document.body.innerHTML = "";
      vi.unstubAllGlobals();
    },
  };
}
