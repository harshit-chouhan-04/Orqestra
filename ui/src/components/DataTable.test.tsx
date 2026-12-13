// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/api/client";
import { DataTable, type DataTableColumn } from "./DataTable";

vi.mock("@/lib/router", () => ({ Link: ({ to, children }: { to: string; children: React.ReactNode }) => <a href={to}>{children}</a> }));

interface Row { id: string; name: string; credits: number }
const COLUMNS: readonly DataTableColumn<Row>[] = [
  { id: "name", header: "Name", cell: (row) => row.name, sortValue: (row) => row.name, searchValue: (row) => row.name },
  { id: "credits", header: "Credits", cell: (row) => row.credits, sortValue: (row) => row.credits, align: "end", mono: true },
];
const ROWS: Row[] = [
  { id: "a", name: "Bakery", credits: 30 },
  { id: "b", name: "Atelier", credits: 5 },
  { id: "c", name: "Cafe", credits: 12 },
];

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(element: React.ReactElement) {
  act(() => root.render(element));
}
function bodyNames() {
  return [...container.querySelectorAll("tbody tr")].map((row) => row.querySelector("td")?.textContent);
}
function click(text: string) {
  const target = [...container.querySelectorAll("button")].find((node) => node.textContent === text);
  act(() => target!.click());
}
function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("DataTable", () => {
  it("sorts by a column, ascending then descending then unsorted", () => {
    render(<DataTable label="Workspaces" columns={COLUMNS} rows={ROWS} rowKey={(row) => row.id} empty={{ message: "None" }} />);
    expect(bodyNames()).toEqual(["Bakery", "Atelier", "Cafe"]);
    click("Credits");
    expect(bodyNames()).toEqual(["Atelier", "Cafe", "Bakery"]);
    expect(container.querySelector("th[aria-sort]")?.getAttribute("aria-sort")).toBe("ascending");
    click("Credits");
    expect(bodyNames()).toEqual(["Bakery", "Cafe", "Atelier"]);
    click("Credits");
    expect(bodyNames()).toEqual(["Bakery", "Atelier", "Cafe"]);
  });

  it("searches the loaded rows and offers to clear a search with no match", () => {
    render(<DataTable label="Workspaces" columns={COLUMNS} rows={ROWS} rowKey={(row) => row.id}
      searchPlaceholder="Search" empty={{ message: "None" }} />);
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;
    type(search, "caf");
    expect(bodyNames()).toEqual(["Cafe"]);
    type(search, "zzz");
    expect(container.textContent).toContain("Nothing matches “zzz”.");
    click("Clear search");
    expect(bodyNames()).toEqual(["Bakery", "Atelier", "Cafe"]);
  });

  it("says what to do first when there are no rows", () => {
    const onAction = vi.fn();
    render(<DataTable label="Workspaces" columns={COLUMNS} rows={[]} rowKey={(row) => row.id}
      empty={{ message: "No workspaces yet.", action: "Invite someone", onAction }} />);
    expect(container.querySelector("table")).toBeNull();
    expect(container.textContent).toContain("No workspaces yet.");
    click("Invite someone");
    expect(onAction).toHaveBeenCalledOnce();
  });

  it("shows skeleton rows while loading", () => {
    render(<DataTable label="Workspaces" columns={COLUMNS} rows={undefined} isLoading rowKey={(row) => row.id} empty={{ message: "None" }} />);
    expect(container.querySelectorAll('[data-testid="data-table-skeleton-row"]').length).toBe(5);
    expect(container.querySelector("table")?.getAttribute("aria-busy")).toBe("true");
  });

  it("explains a failed load and retries it", () => {
    const onRetry = vi.fn();
    render(<DataTable label="Workspaces" columns={COLUMNS} rows={undefined} rowKey={(row) => row.id}
      error={new ApiError("Forbidden", 403, { error: "Your role can't read workspaces." })} onRetry={onRetry}
      errorAction="load the workspaces" empty={{ message: "None" }} />);
    const alert = container.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain("Couldn't load the workspaces");
    expect(alert.textContent).toContain("Your role can't read workspaces.");
    click("Try again");
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("links the first column, and loads the next page", () => {
    const onLoadMore = vi.fn();
    render(<DataTable label="Workspaces" columns={COLUMNS} rows={ROWS} rowKey={(row) => row.id} rowHref={(row) => `/w/${row.id}`}
      pagination={{ hasMore: true, isLoadingMore: false, onLoadMore }} empty={{ message: "None" }} />);
    expect([...container.querySelectorAll("tbody a")].map((link) => link.getAttribute("href"))).toEqual(["/w/a", "/w/b", "/w/c"]);
    click("Load more");
    expect(onLoadMore).toHaveBeenCalledOnce();
  });

  it("opens a row from any cell, once, when the table has no row links", () => {
    const onRowOpen = vi.fn();
    render(<DataTable label="Workspaces" columns={COLUMNS} rows={ROWS} rowKey={(row) => row.id} empty={{ message: "None" }} onRowOpen={onRowOpen} />);
    const creditsCell = [...container.querySelectorAll("tbody td")].find((cell) => cell.textContent === "5")!;
    act(() => (creditsCell as HTMLElement).click());
    expect(onRowOpen).toHaveBeenCalledWith(ROWS[1]);
    click("Atelier");
    expect(onRowOpen).toHaveBeenCalledTimes(2);
  });
});
