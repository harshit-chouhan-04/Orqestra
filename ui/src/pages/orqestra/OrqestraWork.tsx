import { useMemo, useState } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { FileText, Search, Trash2 } from "lucide-react";
import type { MissionSummary, MissionView } from "@paperclipai/shared";
import { missionsApi } from "../../api/missions";
import { useCompany } from "../../context/CompanyContext";
import { queryKeys } from "../../lib/queryKeys";
import { timeAgo } from "../../lib/timeAgo";
import { deleteDraft, readDrafts, type RequestDraft } from "../../lib/orqestra/drafts";
import { phaseStatus, requestStatus, sortRequests, type RequestStatus } from "../../lib/orqestra/status";
import { Link } from "@/lib/router";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { QueryErrorState, useQueryView } from "../../components/QueryView";
import { OrqestraFrame, OrqestraHeading } from "../../components/orqestra/OrqestraFrame";
import { RequestCard } from "../../components/orqestra/RequestCard";

/** Unfinished requests whose full state is read to sort them; finished ones are grouped by phase alone. */
const LIVE_DETAIL_LIMIT = 30;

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

/** Groups requests into tabs, using the full state when it is known. */
export function groupRequests(
  summaries: readonly MissionSummary[],
  details: ReadonlyMap<string, MissionView>,
): Record<Exclude<WorkTab, "drafts">, MissionSummary[]> {
  const groups: Record<Exclude<WorkTab, "drafts">, MissionSummary[]> = { attention: [], progress: [], completed: [], stopped: [] };
  for (const summary of sortRequests(summaries)) {
    const detail = details.get(summary.id);
    groups[TAB_FOR_STATUS[detail ? requestStatus(detail) : phaseStatus(summary.phase)]].push(summary);
  }
  return groups;
}

function DraftList({ companyId }: { companyId: string }) {
  const [drafts, setDrafts] = useState<RequestDraft[]>(() => readDrafts(companyId));
  if (!drafts.length) return <p className="py-8 text-base text-orq-ink-muted">No drafts. Requests you start typing but don't send are kept here, on this device.</p>;
  return (
    <div className="space-y-3">
      <p className="text-sm text-orq-ink-muted">Saved on this device only.</p>
      <ul className="space-y-3">
        {drafts.map((draft) => (
          <li key={draft.id} className="flex items-start gap-3 rounded-xl border border-orq-border bg-orq-raised p-4">
            <FileText className="mt-0.5 size-5 shrink-0 text-orq-ink-muted" aria-hidden="true" />
            <Link to="/orqestra" state={{ prompt: draft.prompt, draftId: draft.id }} className="orq-focus min-w-0 flex-1 rounded-md">
              <p className="line-clamp-2 text-base text-orq-ink">{draft.prompt}</p>
              <p className="text-sm text-orq-ink-muted">Edited {timeAgo(draft.updatedAt)}</p>
            </Link>
            <Button
              size="icon"
              variant="ghost"
              className="size-11 shrink-0"
              aria-label="Delete draft"
              onClick={() => setDrafts(deleteDraft(companyId, draft.id))}
            >
              <Trash2 aria-hidden="true" />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function WorkLists({ companyId }: { companyId: string }) {
  const [search, setSearch] = useState("");
  // Until the person picks a tab, open the first one with something in it.
  const [chosenTab, setTab] = useState<WorkTab | null>(null);
  const listQuery = useQuery({ queryKey: queryKeys.missions.list(companyId), queryFn: () => missionsApi.list(companyId) });
  const view = useQueryView(listQuery);
  const summaries = listQuery.data ?? [];
  const live = useMemo(
    () => summaries.filter((summary) => phaseStatus(summary.phase) !== "done" && phaseStatus(summary.phase) !== "stopped").slice(0, LIVE_DETAIL_LIMIT),
    [summaries],
  );
  const detailQueries = useQueries({
    queries: live.map((summary) => ({
      queryKey: queryKeys.missions.detail(companyId, summary.id),
      queryFn: () => missionsApi.get(companyId, summary.id),
      staleTime: 15_000,
    })),
  });
  const details = useMemo(() => {
    const map = new Map<string, MissionView>();
    for (const query of detailQueries) if (query.data) map.set(query.data.id, query.data);
    return map;
    // The array identity changes each render; the data objects are what matter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detailQueries.map((query) => query.dataUpdatedAt).join(",")]);
  const needle = search.trim().toLowerCase();
  const filtered = needle ? summaries.filter((summary) => summary.title.toLowerCase().includes(needle)) : summaries;
  const groups = groupRequests(filtered, details);
  const tab: WorkTab = chosenTab
    ?? (["attention", "progress", "completed", "stopped"] as const).find((key) => groups[key].length > 0)
    ?? "attention";

  if (listQuery.isLoading) return <div className="space-y-3">{[0, 1, 2].map((key) => <Skeleton key={key} className="h-28 rounded-xl" />)}</div>;
  if (view.kind === "error") return <QueryErrorState size="page" error={view.error} action="load your work" onRetry={view.retry} retrying={view.isFetching} />;

  const tabs: Array<{ value: Exclude<WorkTab, "drafts">; label: string }> = [
    { value: "attention", label: "Needs your attention" },
    { value: "progress", label: "In progress" },
    { value: "completed", label: "Completed" },
    { value: "stopped", label: "Stopped" },
  ];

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
              {entry.label} <span className="ml-1 font-mono text-xs text-orq-ink-muted">{groups[entry.value].length}</span>
            </TabsTrigger>
          ))}
          <TabsTrigger value="drafts" className="min-h-11">Drafts</TabsTrigger>
        </TabsList>
        {tabs.map((entry) => (
          <TabsContent key={entry.value} value={entry.value} className="pt-4">
            {groups[entry.value].length ? (
              <ul className="space-y-3">
                {groups[entry.value].map((summary) => <li key={summary.id}><RequestCard summary={summary} /></li>)}
              </ul>
            ) : (
              <p className="py-8 text-base text-orq-ink-muted">{needle ? "No requests match your search." : EMPTY_COPY[entry.value]}</p>
            )}
          </TabsContent>
        ))}
        <TabsContent value="drafts" className="pt-4">
          <DraftList companyId={companyId} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

export function OrqestraWork() {
  const { selectedCompanyId } = useCompany();
  return (
    <OrqestraFrame title="My Work">
      <OrqestraHeading
        title="My Work"
        lede="Everything you've asked for, with what needs you first."
        action={<Button asChild variant="orq" className="min-h-11"><Link to="/orqestra">New request</Link></Button>}
      />
      {selectedCompanyId ? <WorkLists companyId={selectedCompanyId} /> : null}
    </OrqestraFrame>
  );
}
