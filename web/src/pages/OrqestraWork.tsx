import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText, Search, Trash2 } from "lucide-react";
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
import { OrqestraFrame, OrqestraHeading } from "../components/OrqestraFrame";
import { RequestCard } from "../components/RequestCard";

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

  if (active.isLoading) return <div className="space-y-3">{[0, 1, 2].map((key) => <Skeleton key={key} className="h-28 rounded-xl" />)}</div>;
  if (view.kind === "error") return <QueryErrorState size="page" error={view.error} action="load your work" onRetry={view.retry} retrying={view.isFetching} />;

  const tabs: Array<{ value: Exclude<WorkTab, "drafts">; label: string }> = [
    { value: "attention", label: "Needs your attention" },
    { value: "progress", label: "In progress" },
    { value: "completed", label: "Completed" },
    { value: "stopped", label: "Stopped" },
  ];
  const pagesFor = { completed, stopped } as const;

  return (
    <div className="space-y-6">
      <label className="relative block max-w-md">
        <span className="sr-only">Search your work</span>
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-orq-ink-muted" aria-hidden="true" />
        <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search your work" className="min-h-11 bg-orq-raised pl-9" />
      </label>
      <Tabs value={tab} onValueChange={(value) => setTab(value as WorkTab)}>
        <TabsList className="h-auto flex-wrap">
          {tabs.map((entry) => (
            <TabsTrigger key={entry.value} value={entry.value} className="min-h-11">
              {entry.label} <span className="ml-1 font-mono text-xs text-orq-ink-muted">{tabCount[entry.value]}</span>
            </TabsTrigger>
          ))}
          <TabsTrigger value="drafts" className="min-h-11">Drafts</TabsTrigger>
        </TabsList>
        {tabs.map((entry) => {
          const pages = entry.value === "completed" || entry.value === "stopped" ? pagesFor[entry.value] : null;
          return (
            <TabsContent key={entry.value} value={entry.value} className="space-y-4 pt-4">
              {pages?.isError ? (
                <QueryErrorState error={pages.error} action="load these requests" onRetry={() => void pages.refetch()} retrying={pages.isFetching} />
              ) : groups[entry.value].length ? (
                <ul className="space-y-3">
                  {groups[entry.value].map((summary) => <li key={summary.id}><RequestCard summary={summary} /></li>)}
                </ul>
              ) : pages?.isLoading ? (
                <Skeleton className="h-28 rounded-xl" />
              ) : (
                <p className="py-8 text-base text-orq-ink-muted">{q ? "No requests match your search." : EMPTY_COPY[entry.value]}</p>
              )}
              {pages ? <ShowMore pages={pages} /> : null}
            </TabsContent>
          );
        })}
        <TabsContent value="drafts" className="pt-4">
          <DraftList companyId={companyId} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

export function OrqestraWork() {
  const { companyId: selectedCompanyId } = useWorkspace();
  return (
    <OrqestraFrame title="My Work">
      <OrqestraHeading
        title="My Work"
        lede="Everything you've asked for, with what needs you first."
        action={<Button asChild variant="orq" className="min-h-11"><Link to="/">New request</Link></Button>}
      />
      {selectedCompanyId ? <WorkLists companyId={selectedCompanyId} /> : null}
    </OrqestraFrame>
  );
}
