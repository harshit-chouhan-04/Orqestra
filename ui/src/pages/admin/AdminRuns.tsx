import { useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Ban, CheckCircle2, Clock, Hourglass, PlayCircle, XCircle } from "lucide-react";
import { ADMIN_RUN_STATUS_UNSUCCESSFUL, HEARTBEAT_RUN_STATUSES, type AdminRunRow, type AdminRunSummary } from "@paperclipai/shared";
import { instanceAdminApi, type AdminRunFilters } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { FilterBar, type FilterValue } from "@/components/FilterBar";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { runStatusBadge, sentenceCase } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { formatCents, formatDateTime, formatNumber } from "@/lib/utils";
import { WorkspaceLink } from "./AdminRequests";
import { FilterSelect, formatRunDuration, formatTokenPair, pickListed, shortId, SummaryError, useUrlFilters, WORK_PAGE_SIZE } from "./admin-work";

const RUN_STATUS_FILTERS = [...HEARTBEAT_RUN_STATUSES, ADMIN_RUN_STATUS_UNSUCCESSFUL];

function runColumns(linkWorkspaces: boolean): DataTableColumn<AdminRunRow>[] {
  return [
    { id: "id", header: "Run", mono: true, hideable: false, cell: (row) => <span title={row.id}>{shortId(row.id)}</span> },
    { id: "status", header: "Status", cell: (row) => <StatusBadge {...runStatusBadge(row.status)} /> },
    { id: "agent", header: "Agent", cell: (row) => row.agentName },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceLink companyId={row.companyId} name={row.companyName} linked={linkWorkspaces} /> },
    { id: "source", header: "Source", cell: (row) => sentenceCase(row.invocationSource) },
    { id: "error", header: "Error code", mono: true, cell: (row) => row.errorCode ?? <span className="text-muted-foreground">—</span> },
    { id: "started", header: "Started", mono: true, cell: (row) => (row.startedAt ? formatDateTime(row.startedAt) : <span className="text-muted-foreground">Not started</span>) },
    { id: "duration", header: "Duration", align: "end", mono: true, cell: (row) => formatRunDuration(row.durationMs) },
    { id: "cost", header: "AI cost", align: "end", mono: true, cell: (row) => formatCents(row.costCents) },
    { id: "tokens", header: "Tokens", align: "end", mono: true, cell: (row) => formatTokenPair(row.inputTokens, row.outputTokens) },
    { id: "created", header: "Queued", mono: true, defaultHidden: true, cell: (row) => formatDateTime(row.createdAt) },
  ];
}

function RunSummaryCards({ data }: { data: AdminRunSummary }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <MetricCard appearance="card" icon={Hourglass} value={formatNumber(data.queued)} label="Queued" description="Right now" />
      <MetricCard appearance="card" icon={PlayCircle} value={formatNumber(data.running)} label="Running" description="Right now" />
      <MetricCard appearance="card" icon={CheckCircle2} value={formatNumber(data.succeeded24h)} label="Succeeded" description="Last 24 hours" />
      <MetricCard appearance="card" icon={XCircle} value={formatNumber(data.failed24h)} label="Failed" description="Last 24 hours" />
      <MetricCard appearance="card" icon={Ban} value={formatNumber(data.cancelled24h)} label="Cancelled" description="Last 24 hours" />
      <MetricCard appearance="card" icon={Clock} value={data.medianDurationMs24h == null ? "—" : formatRunDuration(data.medianDurationMs24h)}
        label="Median duration" description={data.medianDurationMs24h == null ? "No runs finished in 24 hours" : "Runs finished in 24 hours"} />
    </div>
  );
}

function RunSummary() {
  const summary = useQuery({ queryKey: queryKeys.instanceAdmin.runSummary, queryFn: () => instanceAdminApi.runSummary() });
  if (summary.isLoading) return <Skeleton className="h-24 w-full" />;
  if (summary.isError || !summary.data) return <SummaryError error={summary.error} onRetry={() => summary.refetch()} />;
  return <RunSummaryCards data={summary.data} />;
}

/** Work → Runs: every agent run across workspaces, newest first. Logs and model output are not shown. */
export function AdminRunsPage() {
  const { can } = useAdminPermissions();
  const { searchParams, set, clear } = useUrlFilters();
  const status = pickListed(searchParams.get("status"), RUN_STATUS_FILTERS);
  const companyId = searchParams.get("companyId") ?? undefined;
  const agentId = searchParams.get("agentId") ?? undefined;
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d"));
  const linkWorkspaces = can("admin.workspaces.read");
  const columns = useMemo(() => runColumns(linkWorkspaces), [linkWorkspaces]);

  const filters = useMemo<AdminRunFilters>(
    () => ({ status, companyId, agentId, from: range.from, to: range.to }),
    [status, companyId, agentId, range],
  );
  const runs = useInfiniteQuery({
    queryKey: queryKeys.instanceAdmin.runs(filters as Record<string, string | undefined>),
    queryFn: ({ pageParam }) => instanceAdminApi.runs(filters, pageParam, WORK_PAGE_SIZE),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = useMemo(() => runs.data?.pages.flatMap((page) => page.items), [runs.data]);
  const chips = useMemo<FilterValue[]>(() => {
    const list: FilterValue[] = [];
    if (companyId) list.push({ key: "companyId", label: "Workspace", value: rows?.[0]?.companyName ?? companyId });
    if (agentId) list.push({ key: "agentId", label: "Agent", value: rows?.[0]?.agentName ?? agentId });
    return list;
  }, [companyId, agentId, rows]);
  const filtered = !!status || !!companyId || !!agentId;

  return (
    <>
      <ResourceHeader title="Runs" description="Every agent run across workspaces: status, timing, cost and tokens. Logs and model output are not shown in the admin console." />
      <RunSummary />
      <DataTable
        label="Runs"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => `Run ${shortId(row.id)} by ${row.agentName}`}
        rowHref={(row) => `/admin/runs/${encodeURIComponent(row.id)}`}
        density="compact"
        isLoading={runs.isLoading}
        error={runs.error}
        onRetry={() => runs.refetch()}
        errorAction="load the runs"
        filters={(
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <FilterSelect label="Status" anyLabel="Any status" value={status} options={RUN_STATUS_FILTERS} onChange={(value) => set("status", value)} />
            <DateRangePicker value={range} onChange={setRange} label="Queued" />
            <FilterBar filters={chips} onRemove={(key) => set(key, undefined)} onClear={clear} />
          </div>
        )}
        empty={filtered
          ? { message: "No runs match these filters in this date range.", action: "Clear filters", onAction: clear }
          : { message: "No runs in this date range. Runs show here once agents start work; pick a longer range to look further back." }}
        pagination={{
          hasMore: !!runs.hasNextPage,
          isLoadingMore: runs.isFetchingNextPage,
          onLoadMore: () => { void runs.fetchNextPage(); },
        }}
      />
    </>
  );
}
