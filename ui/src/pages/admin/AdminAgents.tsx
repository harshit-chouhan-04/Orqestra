import { useId, useMemo } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Search } from "lucide-react";
import { AGENT_STATUSES, type AdminAgentRow, type AdminAgentSummary } from "@paperclipai/shared";
import { instanceAdminApi, type AdminAgentFilters } from "@/api/instanceAdmin";
import { BarChart } from "@/components/Charts";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { FilterBar, type FilterValue } from "@/components/FilterBar";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { agentStatusBadge, agentRoleLabel, sentenceCase } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { formatCents, formatDateTime, formatNumber, relativeTime } from "@/lib/utils";
import { WorkspaceLink } from "./AdminRequests";
import { countPoints, FilterSelect, pickListed, SummaryError, useDebouncedUrlSearch, useUrlFilters, WORK_PAGE_SIZE } from "./admin-work";

function LastHeartbeat({ at }: { at: string | null }) {
  if (!at) return <span className="text-muted-foreground">Never</span>;
  return <time dateTime={at} title={formatDateTime(at, { includeTimeZone: true })}>{relativeTime(at)}</time>;
}

function agentColumns(linkWorkspaces: boolean): DataTableColumn<AdminAgentRow>[] {
  return [
    {
      id: "agent",
      header: "Agent",
      hideable: false,
      cell: (row) => (
        <span className="flex flex-col">
          <span>{row.name}</span>
          {row.title ? <span className="text-xs font-normal text-muted-foreground">{row.title}</span> : null}
        </span>
      ),
    },
    { id: "role", header: "Role", cell: (row) => agentRoleLabel(row.role) },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceLink companyId={row.companyId} name={row.companyName} linked={linkWorkspaces} /> },
    { id: "model", header: "Model", mono: true, cell: (row) => row.model ?? <span className="text-muted-foreground">Not set</span> },
    { id: "status", header: "Status", cell: (row) => <StatusBadge {...agentStatusBadge(row.status)} /> },
    { id: "runs", header: "Runs, 30 days", align: "end", mono: true, cell: (row) => formatNumber(row.runs30d) },
    { id: "failed", header: "Failed, 30 days", align: "end", mono: true, cell: (row) => formatNumber(row.failedRuns30d) },
    { id: "cost", header: "AI cost, 30 days", align: "end", mono: true, cell: (row) => formatCents(row.costCents30d) },
    { id: "heartbeat", header: "Last heartbeat", cell: (row) => <LastHeartbeat at={row.lastHeartbeatAt} /> },
    { id: "adapter", header: "Adapter", mono: true, defaultHidden: true, cell: (row) => row.adapterType },
    { id: "id", header: "Agent ID", mono: true, defaultHidden: true, cell: (row) => row.id },
  ];
}

function AgentSummaryCharts({ data }: { data: AdminAgentSummary }) {
  const byStatus = useMemo(() => countPoints(data.byStatus, AGENT_STATUSES), [data.byStatus]);
  const byModel = useMemo(() => countPoints(data.byModel, undefined, (model) => (model === "unset" ? "Not set" : model)), [data.byModel]);
  const total = byStatus.reduce((sum, point) => sum + point.value, 0);
  if (total === 0) return null;
  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      <section aria-labelledby="agents-by-status" className="flex flex-col gap-2">
        <h2 id="agents-by-status" className="text-sm font-medium">Agents by status</h2>
        <BarChart title="Agents by status" description={`${formatNumber(total)} agents`} data={byStatus} />
      </section>
      <section aria-labelledby="agents-by-model" className="flex flex-col gap-2">
        <h2 id="agents-by-model" className="text-sm font-medium">Agents by model</h2>
        <BarChart title="Agents by model" data={byModel} tone={2} />
      </section>
    </div>
  );
}

function AgentSummary() {
  const summary = useQuery({ queryKey: queryKeys.instanceAdmin.agentSummary, queryFn: () => instanceAdminApi.agentSummary() });
  if (summary.isLoading) return <Skeleton className="h-24 w-full" />;
  if (summary.isError || !summary.data) return <SummaryError error={summary.error} onRetry={() => summary.refetch()} />;
  return <AgentSummaryCharts data={summary.data} />;
}

/** Work → AI workforce: every agent across workspaces, with its model, status and last 30 days of runs. */
export function AdminAgentsPage() {
  const searchId = useId();
  const { can } = useAdminPermissions();
  const { searchParams, set, clear } = useUrlFilters();
  const urlQuery = searchParams.get("q") ?? "";
  const status = pickListed(searchParams.get("status"), AGENT_STATUSES);
  const companyId = searchParams.get("companyId") ?? undefined;
  const [draft, setDraft] = useDebouncedUrlSearch(urlQuery, set);
  const linkWorkspaces = can("admin.workspaces.read");
  const columns = useMemo(() => agentColumns(linkWorkspaces), [linkWorkspaces]);

  const filters = useMemo<AdminAgentFilters>(() => ({ query: urlQuery || undefined, status, companyId }), [urlQuery, status, companyId]);
  const agents = useInfiniteQuery({
    queryKey: queryKeys.instanceAdmin.agents(filters as Record<string, string | undefined>),
    queryFn: ({ pageParam }) => instanceAdminApi.agents(filters, pageParam, WORK_PAGE_SIZE),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = useMemo(() => agents.data?.pages.flatMap((page) => page.items), [agents.data]);
  const chips = useMemo<FilterValue[]>(() => (companyId
    ? [{ key: "companyId", label: "Workspace", value: rows?.[0]?.companyName ?? companyId }]
    : []), [companyId, rows]);
  const filtered = !!urlQuery || !!status || !!companyId;

  function clearFilters() {
    setDraft("");
    clear();
  }

  return (
    <>
      <ResourceHeader title="AI workforce" description="Every agent across workspaces: its role, model, status and the last 30 days of runs. Open an agent to see its runs." />
      <AgentSummary />
      <DataTable
        label="Agents"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => row.name}
        rowHref={(row) => `/admin/runs?agentId=${encodeURIComponent(row.id)}`}
        isLoading={agents.isLoading}
        error={agents.error}
        onRetry={() => agents.refetch()}
        errorAction="load the agents"
        toolbar={(
          <div className="relative min-w-0 flex-1 sm:max-w-xs">
            <label htmlFor={searchId} className="sr-only">Search by name, title or workspace</label>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input id={searchId} type="search" className="pl-8" placeholder="Search by name, title or workspace" value={draft}
              onChange={(event) => setDraft(event.target.value)} />
          </div>
        )}
        filters={(
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <FilterSelect label="Status" anyLabel="Any status" value={status} options={AGENT_STATUSES} onChange={(value) => set("status", value)} />
            <FilterBar filters={chips} onRemove={(key) => set(key, undefined)} onClear={clearFilters} />
          </div>
        )}
        empty={filtered
          ? { message: "No agents match these filters.", action: "Clear filters", onAction: clearFilters }
          : { message: "No agents yet. Agents show here once a workspace hires its AI team." }}
        pagination={{
          hasMore: !!agents.hasNextPage,
          isLoadingMore: agents.isFetchingNextPage,
          onLoadMore: () => { void agents.fetchNextPage(); },
        }}
      />
    </>
  );
}
