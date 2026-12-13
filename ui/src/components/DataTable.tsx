import { useId, useMemo, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, ArrowUpDown, Columns3, MoreHorizontal, Search } from "lucide-react";
import { describeError } from "@/api/errors";
import { EmptyState } from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Link } from "@/lib/router";
import { cn } from "@/lib/utils";

export type SortDirection = "asc" | "desc";
export interface DataTableSort {
  columnId: string;
  direction: SortDirection;
}

export interface DataTableColumn<T> {
  id: string;
  header: string;
  cell: (row: T) => ReactNode;
  /** Makes the column sortable by this value. */
  sortValue?: (row: T) => string | number | null | undefined;
  /** Text the search box matches for this column. */
  searchValue?: (row: T) => string | null | undefined;
  align?: "start" | "end";
  /** IDs, money and timestamps render monospace. */
  mono?: boolean;
  /** Whether the Columns menu can hide it. The first column never hides. */
  hideable?: boolean;
  defaultHidden?: boolean;
}

export interface DataTableRowAction {
  label: string;
  onSelect: () => void;
  destructive?: boolean;
}

export interface DataTableProps<T> {
  /** Names the table for assistive technology. */
  label: string;
  /** Keep this array stable (module constant or memo): it keys the search and sort work. */
  columns: readonly DataTableColumn<T>[];
  rows: readonly T[] | undefined;
  rowKey: (row: T) => string;
  isLoading?: boolean;
  error?: unknown;
  onRetry?: () => void;
  /** What loading the rows is, as a verb phrase for the error title: "load the audit log". */
  errorAction?: string;
  /** Shown when there are no rows at all: say what to do first. */
  empty: { title?: string; message: string; action?: string; onAction?: () => void };
  /** Client-side text search across columns with `searchValue`. */
  searchPlaceholder?: string;
  /** Filter chips and other controls shown above the table. */
  filters?: ReactNode;
  toolbar?: ReactNode;
  /** The first column links to this page for each row. */
  rowHref?: (row: T) => string | undefined;
  /** The first column opens this row (a detail sheet, for example). */
  onRowOpen?: (row: T) => void;
  rowLabel?: (row: T) => string;
  rowActions?: (row: T) => DataTableRowAction[];
  density?: "default" | "compact";
  defaultSort?: DataTableSort;
  /** Cursor paging: a "Load more" button under the rows. */
  pagination?: { hasMore: boolean; isLoadingMore: boolean; onLoadMore: () => void };
}

const SKELETON_ROWS = 5;

function compareValues(a: string | number | null | undefined, b: string | number | null | undefined): number {
  if (a == null && b == null) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b));
}

/**
 * The admin collection table: typed columns, sort, search, column visibility,
 * row links and action menus, a sticky header and loading, empty, error and
 * paging states. Search and sort work over the rows already loaded; the caller
 * owns data loading and server-side filters.
 */
export function DataTable<T>({
  label,
  columns,
  rows,
  rowKey,
  isLoading = false,
  error,
  onRetry,
  errorAction,
  empty,
  searchPlaceholder,
  filters,
  toolbar,
  rowHref,
  onRowOpen,
  rowLabel,
  rowActions,
  density = "default",
  defaultSort,
  pagination,
}: DataTableProps<T>) {
  const searchId = useId();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<DataTableSort | null>(defaultSort ?? null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(
    () => new Set(columns.filter((column) => column.defaultHidden).map((column) => column.id)),
  );

  const visibleColumns = useMemo(() => columns.filter((column) => !hidden.has(column.id)), [columns, hidden]);
  const hideableColumns = useMemo(() => columns.filter((column, index) => index > 0 && column.hideable !== false), [columns]);

  // One normalized search string per row, built once per data change, never per keystroke.
  const searchIndex = useMemo(() => {
    if (!rows || !searchPlaceholder) return null;
    const searchable = columns.filter((column) => column.searchValue);
    return rows.map((row) => searchable.map((column) => column.searchValue!(row) ?? "").join("\u0000").toLowerCase());
  }, [rows, columns, searchPlaceholder]);

  const visibleRows = useMemo(() => {
    if (!rows) return [];
    const needle = query.trim().toLowerCase();
    let indexed = rows.map((row, index) => ({ row, index }));
    if (needle && searchIndex) indexed = indexed.filter(({ index }) => searchIndex[index]!.includes(needle));
    const sortColumn = sort ? columns.find((column) => column.id === sort.columnId && column.sortValue) : undefined;
    if (sortColumn && sort) {
      const factor = sort.direction === "asc" ? 1 : -1;
      const keyed = indexed.map((entry) => ({ ...entry, key: sortColumn.sortValue!(entry.row) }));
      keyed.sort((a, b) => factor * compareValues(a.key, b.key) || a.index - b.index);
      return keyed.map((entry) => entry.row);
    }
    return indexed.map((entry) => entry.row);
  }, [rows, query, searchIndex, sort, columns]);

  const cellPadding = density === "compact" ? "px-3 py-1.5" : "px-4 py-3";
  const hasActions = !!rowActions;
  const columnCount = visibleColumns.length + (hasActions ? 1 : 0);

  function toggleSort(columnId: string) {
    setSort((current) => {
      if (!current || current.columnId !== columnId) return { columnId, direction: "asc" };
      if (current.direction === "asc") return { columnId, direction: "desc" };
      return null;
    });
  }

  if (error && !rows?.length) {
    const description = describeError(error, errorAction ? { action: errorAction } : {});
    return (
      <div role="alert" className="flex flex-col items-start gap-2 rounded-md border border-border p-4">
        <p className="text-sm font-medium">{description.title}</p>
        <p className="text-sm text-muted-foreground">{description.body}</p>
        {onRetry ? <Button size="sm" variant="outline" onClick={onRetry}>Try again</Button> : null}
      </div>
    );
  }

  const showControls = !!searchPlaceholder || !!toolbar || hideableColumns.length > 0;

  return (
    <div className="flex flex-col gap-3">
      {showControls ? (
        <div className="flex flex-wrap items-center gap-2">
          {searchPlaceholder ? (
            <div className="relative min-w-0 flex-1 sm:max-w-xs">
              <label htmlFor={searchId} className="sr-only">Search</label>
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
              <Input
                id={searchId}
                type="search"
                className="pl-8"
                placeholder={searchPlaceholder}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
            </div>
          ) : null}
          {toolbar}
          {hideableColumns.length > 0 ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="ml-auto">
                  <Columns3 className="h-4 w-4" aria-hidden /> Columns
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuLabel>Show columns</DropdownMenuLabel>
                {hideableColumns.map((column) => (
                  <DropdownMenuCheckboxItem
                    key={column.id}
                    checked={!hidden.has(column.id)}
                    onSelect={(event) => event.preventDefault()}
                    onCheckedChange={(checked) => setHidden((current) => {
                      const next = new Set(current);
                      if (checked) next.delete(column.id);
                      else next.add(column.id);
                      return next;
                    })}
                  >
                    {column.header}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
        </div>
      ) : null}
      {filters}
      {!isLoading && rows && rows.length === 0 ? (
        <EmptyState
          placement="upper"
          title={empty.title}
          message={empty.message}
          action={empty.action}
          onAction={empty.onAction}
          hideActionIcon
        />
      ) : (
        <div className="max-h-dvh overflow-auto rounded-md border border-border">
          <table className="w-full text-sm" aria-label={label} aria-busy={isLoading || undefined}>
            <thead className="text-left text-muted-foreground">
              <tr>
                {visibleColumns.map((column) => {
                  const sorted = sort?.columnId === column.id ? sort.direction : null;
                  return (
                    <th
                      key={column.id}
                      scope="col"
                      aria-sort={sorted === "asc" ? "ascending" : sorted === "desc" ? "descending" : undefined}
                      className={cn(
                        "sticky top-0 z-10 border-b border-border bg-background font-medium",
                        cellPadding,
                        column.align === "end" && "text-right",
                      )}
                    >
                      {column.sortValue ? (
                        <button
                          type="button"
                          className={cn("inline-flex items-center gap-1 hover:text-foreground", column.align === "end" && "flex-row-reverse")}
                          onClick={() => toggleSort(column.id)}
                        >
                          {column.header}
                          {sorted === "asc" ? <ArrowUp className="h-3 w-3" aria-hidden />
                            : sorted === "desc" ? <ArrowDown className="h-3 w-3" aria-hidden />
                              : <ArrowUpDown className="h-3 w-3 opacity-50" aria-hidden />}
                        </button>
                      ) : column.header}
                    </th>
                  );
                })}
                {hasActions ? (
                  <th scope="col" className={cn("sticky top-0 z-10 border-b border-border bg-background", cellPadding)}>
                    <span className="sr-only">Actions</span>
                  </th>
                ) : null}
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {isLoading
                ? Array.from({ length: SKELETON_ROWS }, (_, rowIndex) => (
                  <tr key={`skeleton-${rowIndex}`} data-testid="data-table-skeleton-row">
                    {Array.from({ length: columnCount }, (_, cellIndex) => (
                      <td key={cellIndex} className={cellPadding}><Skeleton className="h-4 w-full" /></td>
                    ))}
                  </tr>
                ))
                : null}
              {!isLoading && visibleRows.length === 0 ? (
                <tr>
                  <td colSpan={columnCount} className="px-4 py-6 text-center text-muted-foreground">
                    Nothing matches “{query.trim()}”.{" "}
                    <Button variant="link" size="sm" className="h-auto p-0" onClick={() => setQuery("")}>Clear search</Button>
                  </td>
                </tr>
              ) : null}
              {!isLoading && visibleRows.map((row) => {
                const href = rowHref?.(row);
                const actions = rowActions?.(row) ?? [];
                return (
                  <tr
                    key={rowKey(row)}
                    className={cn((href || onRowOpen) && "hover:bg-accent/50", onRowOpen && !href && "cursor-pointer")}
                    // The whole row opens it for pointer users; the first cell's button stays the keyboard target.
                    onClick={onRowOpen && !href ? (event) => {
                      if ((event.target as HTMLElement).closest("button, a, [role=menuitem]")) return;
                      onRowOpen(row);
                    } : undefined}
                  >
                    {visibleColumns.map((column, index) => {
                      const content = column.cell(row);
                      const primary = index === 0;
                      return (
                        <td
                          key={column.id}
                          className={cn(cellPadding, column.align === "end" && "text-right", column.mono && "font-mono tabular-nums")}
                        >
                          {primary && href ? (
                            <Link to={href} className="font-medium underline-offset-4 hover:underline">{content}</Link>
                          ) : primary && onRowOpen ? (
                            <button
                              type="button"
                              className="text-left font-medium underline-offset-4 hover:underline"
                              onClick={() => onRowOpen(row)}
                            >
                              {content}
                            </button>
                          ) : content}
                        </td>
                      );
                    })}
                    {hasActions ? (
                      <td className={cn(cellPadding, "text-right")}>
                        {actions.length > 0 ? (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon-xs" aria-label={`Actions for ${rowLabel?.(row) ?? rowKey(row)}`}>
                                <MoreHorizontal aria-hidden />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              {actions.map((action) => (
                                <DropdownMenuItem
                                  key={action.label}
                                  variant={action.destructive ? "destructive" : "default"}
                                  onSelect={action.onSelect}
                                >
                                  {action.label}
                                </DropdownMenuItem>
                              ))}
                            </DropdownMenuContent>
                          </DropdownMenu>
                        ) : null}
                      </td>
                    ) : null}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {error && rows?.length ? (
        <p role="alert" className="text-sm text-destructive">
          {describeError(error).body}{" "}
          {onRetry ? <Button variant="link" size="sm" className="h-auto p-0" onClick={onRetry}>Try again</Button> : null}
        </p>
      ) : null}
      {pagination?.hasMore && !isLoading ? (
        <div className="flex justify-center">
          <Button variant="outline" size="sm" onClick={pagination.onLoadMore} disabled={pagination.isLoadingMore}>
            {pagination.isLoadingMore ? "Loading…" : "Load more"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
