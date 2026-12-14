import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { ChartPoint } from "@/components/Charts";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { sentenceCase } from "@/lib/admin-status";
import { useSearchParams } from "@/lib/router";
import { formatDurationMs, formatNumber, formatTokens } from "@/lib/utils";

/** Shared pieces of the Work pages (requests, AI workforce, runs). */

export const WORK_PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;

/** Counts as chart points, largest first, leaving out zeros. `order` sorts known keys first, in that order. */
export function countPoints(counts: Record<string, number>, order?: readonly string[], label: (key: string) => string = sentenceCase): ChartPoint[] {
  const rank = new Map(order?.map((key, index) => [key, index]));
  return Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort(([a, countA], [b, countB]) => {
      if (order) return (rank.get(a) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b);
      return countB - countA || a.localeCompare(b);
    })
    .map(([key, count]) => ({ label: label(key), value: count }));
}

/** A count with its noun: "1 run", "3 runs". */
export function counted(count: number, one: string, many = `${one}s`): string {
  return `${formatNumber(count)} ${count === 1 ? one : many}`;
}

/** A run duration, or a dash while it has none. */
export function formatRunDuration(durationMs: number | null): string {
  return durationMs == null ? "—" : formatDurationMs(durationMs);
}

/** Input and output tokens as one compact cell. */
export function formatTokenPair(inputTokens: number, outputTokens: number): string {
  return `${formatTokens(inputTokens)} in · ${formatTokens(outputTokens)} out`;
}

/** The first eight characters of an ID, for dense tables. */
export function shortId(id: string): string {
  return id.slice(0, 8);
}

/** A summary that didn't load: what went wrong and a retry. */
export function SummaryError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-destructive">The summary didn't load: {describeError(error).body}</span>
      <Button size="sm" variant="outline" onClick={onRetry}>Try again</Button>
    </div>
  );
}

/**
 * URL-backed list filters. `set` replaces one key (or removes it when empty),
 * `clear` drops every key. The URL is the source of truth so links and the back
 * button keep the filter.
 */
export function useUrlFilters() {
  const [searchParams, setSearchParams] = useSearchParams();
  const set = useCallback((key: string, value: string | undefined) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (value) next.set(key, value);
      else next.delete(key);
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const clear = useCallback(() => setSearchParams(new URLSearchParams(), { replace: true }), [setSearchParams]);
  return { searchParams, set, clear };
}

/** A search box draft written to the URL's `q` once typing pauses. */
export function useDebouncedUrlSearch(urlQuery: string, set: (key: string, value: string | undefined) => void) {
  const [draft, setDraft] = useState(urlQuery);
  // Keep the box in step when the URL changes from outside (back button, a link).
  useEffect(() => { setDraft((current) => (current.trim() === urlQuery ? current : urlQuery)); }, [urlQuery]);
  useEffect(() => {
    if (draft.trim() === urlQuery) return;
    const timer = setTimeout(() => set("q", draft.trim() || undefined), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draft, urlQuery, set]);
  return [draft, setDraft] as const;
}

/** A value from a fixed list, or undefined when the URL holds something else. */
export function pickListed<T extends string>(value: string | null, list: readonly T[]): T | undefined {
  return (list as readonly string[]).includes(value ?? "") ? (value as T) : undefined;
}

/** A labelled native select for one server-side list filter. The empty value means "any". */
export function FilterSelect({ label, anyLabel, value, options, onChange }: {
  label: string;
  anyLabel: string;
  value: string | undefined;
  options: readonly string[];
  onChange: (value: string | undefined) => void;
}) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <Label htmlFor={id} className="text-xs text-muted-foreground">{label}</Label>
      <select
        id={id}
        className="h-8 rounded-md border border-input bg-background px-2 text-sm"
        value={value ?? ""}
        onChange={(event) => onChange(event.target.value || undefined)}
      >
        <option value="">{anyLabel}</option>
        {options.map((option) => <option key={option} value={option}>{sentenceCase(option)}</option>)}
      </select>
    </div>
  );
}

/**
 * A cursor-paged admin list as the rows and the loading, error and paging props
 * its `DataTable` takes. `fetchPage` gets the cursor of the page to load.
 */
export function usePagedTable<T>(queryKey: readonly unknown[], fetchPage: (cursor: string | null) => Promise<{ items: T[]; nextCursor: string | null }>) {
  const list = useInfiniteQuery({
    queryKey,
    queryFn: ({ pageParam }) => fetchPage(pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = useMemo(() => list.data?.pages.flatMap((page) => page.items), [list.data]);
  return {
    rows,
    isLoading: list.isLoading,
    error: list.error,
    onRetry: () => { void list.refetch(); },
    pagination: {
      hasMore: !!list.hasNextPage,
      isLoadingMore: list.isFetchingNextPage,
      onLoadMore: () => { void list.fetchNextPage(); },
    },
  };
}
