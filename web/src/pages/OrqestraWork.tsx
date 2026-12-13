import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, Plus, Search, Trash2 } from "lucide-react";
import type { MissionListState, MissionSummary } from "@paperclipai/shared";
import { missionsApi } from "../api/missions";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { keepBrowserDrafts, readBrowserDrafts, type BrowserDraft } from "../lib/drafts";
import { requestStatus, sortRequests, type RequestStatus } from "../lib/status";
import { Link } from "react-router-dom";
import { Input } from "@paperclipai/ui-kit/input";
import { Button } from "@paperclipai/ui-kit/button";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@paperclipai/ui-kit/tabs";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { RequestCard } from "../components/RequestCard";
import { FeaturedRequest } from "../components/work/FeaturedRequest";
import { RecentlyUpdated } from "../components/work/RecentlyUpdated";

/** Wait this long after the last keystroke before searching. */
const SEARCH_DELAY_MS = 300;

type WorkTab = "attention" | "progress" | "completed" | "stopped" | "drafts";

const TAB_FOR_STATUS: Record<RequestStatus, Exclude<WorkTab, "drafts">> = {
  needs_you: "attention",
  planning: "progress",
  working: "progress",
  done: "completed",
  stopped: "stopped",
};

const EMPTY_COPY: Record<Exclude<WorkTab, "drafts">, string> = {
  attention: "Nothing needs you right now.",
  progress: "Nothing in progress. Start a request from Home.",
  completed: "Finished requests and their results show up here.",
  stopped: "No cancelled or failed requests.",
};

/** Groups requests into tabs by each one's digest, what needs you first. */
export function groupRequests<T extends Pick<MissionSummary, "phase" | "digest" | "updatedAt">>(
  summaries: readonly T[],
): Record<Exclude<WorkTab, "drafts">, T[]> {
  const groups: Record<Exclude<WorkTab, "drafts">, T[]> = { attention: [], progress: [], completed: [], stopped: [] };
  for (const summary of sortRequests(summaries)) groups[TAB_FOR_STATUS[requestStatus(summary)]].push(summary);
  return groups;
}

/** One state of the list, a page at a time (M4 decision 15). */
function useRequestPages(companyId: string, state: MissionListState, q: string) {
  const query = q ? { state, q } : { state };
  return useInfiniteQuery({
    queryKey: queryKeys.missions.page(companyId, query),
    queryFn: ({ pageParam }) => missionsApi.list(companyId, pageParam ? { ...query, cursor: pageParam } : query),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
}

/** The search text, once the person stops typing. */
function useSettled(value: string) {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [value]);
  return settled;
}

/**
 * Drafts this browser kept before they moved to the server (M4): saved to the
 * server once, then removed here. A draft that fails to save stays for next time.
 */
function useBrowserDraftImport(companyId: string) {
  const queryClient = useQueryClient();
  useEffect(() => {
    const local = readBrowserDrafts(companyId);
    if (!local.length) return;
    let cancelled = false;
    void (async () => {
      const kept: BrowserDraft[] = [];
      for (const draft of local) {
        try {
          await missionsApi.saveDraft(companyId, draft.id, { prompt: draft.prompt.trim() });
        } catch {
          kept.push(draft);
        }
      }
      keepBrowserDrafts(companyId, kept);
      if (!cancelled) void queryClient.invalidateQueries({ queryKey: queryKeys.missions.drafts(companyId) });
    })();
    return () => {
      cancelled = true;
    };
  }, [companyId, queryClient]);
}

function DraftList({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const draftsQuery = useQuery({ queryKey: queryKeys.missions.drafts(companyId), queryFn: () => missionsApi.drafts(companyId) });
  const view = useQueryView(draftsQuery);
  const remove = useMutation({
    mutationFn: (draftId: string) => missionsApi.deleteDraft(companyId, draftId),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.missions.drafts(companyId) }),
  });

  if (view.kind === "error") return <QueryErrorState error={view.error} action="load your drafts" onRetry={view.retry} retrying={view.isFetching} />;
  if (!draftsQuery.data) return <Skeleton className="h-20 rounded-xl" />;
  const drafts = draftsQuery.data.filter((draft) => !(remove.isPending && remove.variables === draft.id));
  if (!drafts.length) return <p className="py-8 text-base text-orq-ink-muted">No drafts. Requests you start typing but don't send are kept here.</p>;
  return (
    <div className="space-y-3">
      {remove.isError ? (
        <p role="alert" className="rounded-lg bg-orq-danger-soft px-3 py-2 text-sm text-orq-danger">That draft wasn't deleted. Try again.</p>
      ) : null}
      <ul className="space-y-3">
        {drafts.map((draft) => (
          <li key={draft.id} className="flex items-start gap-3 rounded-xl border border-orq-border bg-orq-raised p-4">
            <FileText className="mt-0.5 size-5 shrink-0 text-orq-ink-muted" aria-hidden="true" />
            <Link
              to="/"
              state={{
                prompt: draft.prompt,
                draftId: draft.id,
                ...(draft.parentMissionId ? { followUpOf: { id: draft.parentMissionId, title: "your earlier request" } } : {}),
              }}
              className="orq-focus min-w-0 flex-1 rounded-md"
            >
              <p className="line-clamp-2 text-base text-orq-ink">{draft.prompt}</p>
              <p className="text-sm text-orq-ink-muted">{draft.parentMissionId ? "Follow-up · " : ""}Edited {timeAgo(draft.updatedAt)}</p>
            </Link>
            <Button
              size="icon"
              variant="ghost"
              className="size-11 shrink-0"
              aria-label={`Delete draft: ${draft.prompt.slice(0, 60)}`}
              onClick={() => remove.mutate(draft.id)}
            >
              <Trash2 aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ShowMore({ pages }: { pages: ReturnType<typeof useRequestPages> }) {
  if (!pages.hasNextPage) return null;
  return (
    <Button variant="outline" className="min-h-11" onClick={() => void pages.fetchNextPage()} disabled={pages.isFetchingNextPage}>
      {pages.isFetchingNextPage ? "Loading…" : "Show more"}
    </Button>
  );
}

/** The page title, with the counts sentence once the lists have loaded. */
function WorkHeader({ summary }: { summary?: ReactNode }) {
  return (
    <header className="grid items-end gap-6 lg:grid-cols-12">
      <h1 className="orq-display text-6xl leading-none text-orq-ink sm:text-7xl lg:col-span-7 lg:text-8xl">
        My <em className="italic">work</em>
      </h1>
      {summary ? <p className="text-lg text-orq-ink-soft lg:col-span-5 lg:text-xl">{summary}</p> : null}
    </header>
  );
}

// The "line" tab list forces transparent backgrounds and an underline; the chips override both.
const CHIP =
  "orq-focus min-h-11 flex-none gap-2 rounded-full border-orq-border-strong bg-orq-raised! px-4 text-sm font-normal text-orq-ink after:hidden hover:border-orq-ink hover:text-orq-ink"
  + " data-[state=active]:border-orq-ink! data-[state=active]:bg-orq-ink! data-[state=active]:text-orq-surface"
  + " dark:text-orq-ink dark:data-[state=active]:text-orq-surface";

function WorkLists({ companyId }: { companyId: string }) {
  const [search, setSearch] = useState("");
  const q = useSettled(search.trim());
  // Until the person picks a tab, open the first one with something in it.
  const [chosenTab, setTab] = useState<WorkTab | null>(null);
  const active = useRequestPages(companyId, "active", q);
  const completed = useRequestPages(companyId, "completed", q);
  const stopped = useRequestPages(companyId, "stopped", q);
  useBrowserDraftImport(companyId);
  // Needs you and In progress split the active requests in the browser, so every active page is read.
  useEffect(() => {
    if (active.hasNextPage && !active.isFetchingNextPage) void active.fetchNextPage();
  }, [active.hasNextPage, active.isFetchingNextPage, active.fetchNextPage]);
  const view = useQueryView(active);
  const counts = active.data?.pages[0]?.counts;
  const groups = useMemo(() => {
    const liveGroups = groupRequests(active.data?.pages.flatMap((page) => page.items) ?? []);
    return {
      attention: liveGroups.attention,
      progress: liveGroups.progress,
      completed: completed.data?.pages.flatMap((page) => page.items) ?? [],
      stopped: stopped.data?.pages.flatMap((page) => page.items) ?? [],
    };
  }, [active.data, completed.data, stopped.data]);
  const tabCount: Record<Exclude<WorkTab, "drafts">, number> = {
    attention: groups.attention.length,
    progress: groups.progress.length,
    completed: counts?.completed ?? groups.completed.length,
    stopped: counts?.stopped ?? groups.stopped.length,
  };
  const tab: WorkTab = chosenTab
    ?? (["attention", "progress", "completed", "stopped"] as const).find((key) => tabCount[key] > 0)
    ?? "attention";

  if (active.isLoading) {
    return (
      <>
        <WorkHeader />
        <div className="mt-10 grid gap-6 sm:grid-cols-2">{[0, 1, 2, 3].map((key) => <Skeleton key={key} className="h-48 rounded-xl" />)}</div>
      </>
    );
  }
  if (view.kind === "error") {
    return (
      <>
        <WorkHeader />
        <div className="mt-10"><QueryErrorState size="page" error={view.error} action="load your work" onRetry={view.retry} retrying={view.isFetching} /></div>
      </>
    );
  }

  const tabs: Array<{ value: Exclude<WorkTab, "drafts">; label: string }> = [
    { value: "attention", label: "Needs your attention" },
    { value: "progress", label: "In progress" },
    { value: "completed", label: "Completed" },
    { value: "stopped", label: "Stopped" },
  ];
  const pagesFor = { completed, stopped } as const;
  // Shown large above the list while not searching; the list then holds the rest.
  const featured = q ? undefined : groups.attention[0];
  const everything = [...groups.attention, ...groups.progress, ...groups.completed, ...groups.stopped];

  return (
    <>
      <WorkHeader
        summary={
          <>
            <span className="tabular-nums">{tabCount.progress}</span> in progress,{" "}
            <span className="tabular-nums">{tabCount.attention}</span> waiting on you,{" "}
            <span className="tabular-nums">{tabCount.completed}</span> completed.
          </>
        }
      />
      <Tabs value={tab} onValueChange={(value) => setTab(value as WorkTab)} className="gap-0">
        <div className="mt-9 flex flex-wrap items-center justify-between gap-4 border-b border-orq-ink pb-5">
          <TabsList variant="line" className="h-auto! flex-wrap justify-start gap-2 p-0">
            {tabs.map((entry) => (
              <TabsTrigger key={entry.value} value={entry.value} className={CHIP}>
                {entry.label} <span className="tabular-nums opacity-70">{tabCount[entry.value]}</span>
              </TabsTrigger>
            ))}
            <TabsTrigger value="drafts" className={CHIP}>Drafts</TabsTrigger>
          </TabsList>
          <div className="flex w-full flex-wrap items-center gap-3 sm:w-auto">
            <label className="relative block min-w-0 flex-1 sm:w-60 sm:flex-none">
              <span className="sr-only">Search your work</span>
              <Search className="pointer-events-none absolute left-4 top-1/2 size-4 -translate-y-1/2 text-orq-ink-muted" aria-hidden="true" />
              <Input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search your requests"
                className="min-h-11 rounded-full border-orq-border-strong bg-orq-raised pl-10"
              />
            </label>
            <Link
              to="/"
              className="orq-focus inline-flex min-h-11 flex-none items-center gap-2 rounded-full bg-orq-ink px-4 text-sm font-medium text-orq-surface transition-colors hover:bg-orq-ink-soft"
            >
              <Plus className="size-4" aria-hidden="true" /> New request
            </Link>
          </div>
        </div>

        {featured ? <section aria-label="Needs you first" className="pt-10"><FeaturedRequest summary={featured} /></section> : null}

        <div className="grid gap-12 pt-12 xl:grid-cols-12">
          <div className="xl:col-span-8">
            {tabs.map((entry) => {
              const pages = entry.value === "completed" || entry.value === "stopped" ? pagesFor[entry.value] : null;
              const items = entry.value === "attention" && featured ? groups.attention.slice(1) : groups[entry.value];
              return (
                <TabsContent key={entry.value} value={entry.value} className="space-y-6">
                  {pages?.isError ? (
                    <QueryErrorState error={pages.error} action="load these requests" onRetry={() => void pages.refetch()} retrying={pages.isFetching} />
                  ) : items.length ? (
                    <ul className="grid gap-6 sm:grid-cols-2">
                      {items.map((summary) => <li key={summary.id}><RequestCard summary={summary} /></li>)}
                    </ul>
                  ) : pages?.isLoading ? (
                    <div className="grid gap-6 sm:grid-cols-2"><Skeleton className="h-48 rounded-xl" /></div>
                  ) : (
                    <p className="border-t border-orq-border py-12 text-base text-orq-ink-muted">
                      {q ? "No requests match your search." : featured && entry.value === "attention" ? "Nothing else needs you right now." : EMPTY_COPY[entry.value]}
                    </p>
                  )}
                  {pages ? <ShowMore pages={pages} /> : null}
                </TabsContent>
              );
            })}
            <TabsContent value="drafts">
              <DraftList companyId={companyId} />
            </TabsContent>
          </div>
          <div className="xl:col-span-4">
            <RecentlyUpdated summaries={everything} />
          </div>
        </div>
      </Tabs>
    </>
  );
}

export function OrqestraWork() {
  const { companyId: selectedCompanyId } = useWorkspace();
  return (
    <OrqestraFrame title="My Work">
      {selectedCompanyId ? <WorkLists companyId={selectedCompanyId} /> : <WorkHeader />}
    </OrqestraFrame>
  );
}
