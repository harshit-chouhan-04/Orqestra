import { useId, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { CheckCircle2, Inbox, Search, XCircle } from "lucide-react";
import { MISSION_PHASES, type AdminRequestRow, type AdminRequestSummary } from "@paperclipai/shared";
import { instanceAdminApi, type AdminRequestFilters } from "@/api/instanceAdmin";
import { BarChart } from "@/components/Charts";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { FilterBar, type FilterValue } from "@/components/FilterBar";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { missionPhaseBadge } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatCents, formatDateTime, formatNumber } from "@/lib/utils";
import { countPoints, FilterSelect, pickListed, SummaryError, useDebouncedUrlSearch, useUrlFilters, WORK_PAGE_SIZE } from "./admin-work";

/** A workspace name, linked to its admin page when the viewer may open it. */
export function WorkspaceLink({ companyId, name, linked }: { companyId: string; name: string; linked: boolean }) {
  if (!linked) return <>{name}</>;
  return <Link to={`/admin/workspaces/${encodeURIComponent(companyId)}`} className="underline-offset-4 hover:underline">{name}</Link>;
}

function requestColumns(linkWorkspaces: boolean): DataTableColumn<AdminRequestRow>[] {
  return [
    { id: "title", header: "Request", hideable: false, cell: (row) => row.title },
    {
      id: "workspace",
      header: "Workspace",
      cell: (row) => <WorkspaceLink companyId={row.companyId} name={row.companyName} linked={linkWorkspaces} />,
    },
    { id: "phase", header: "Phase", cell: (row) => <StatusBadge {...missionPhaseBadge(row.phase)} /> },
    {
      id: "createdBy",
      header: "Created by",
      cell: (row) => row.createdBy?.name ?? (row.createdBy ? <span className="font-mono text-xs">{row.createdBy.userId}</span> : <span className="text-muted-foreground">—</span>),
    },
    { id: "created", header: "Created", mono: true, cell: (row) => formatDateTime(row.createdAt) },
    { id: "cost", header: "AI cost", align: "end", mono: true, cell: (row) => formatCents(row.costCents) },
    { id: "id", header: "Request ID", mono: true, defaultHidden: true, cell: (row) => row.id },
  ];
}

function RequestSummaryCards({ data }: { data: AdminRequestSummary }) {
  const points = useMemo(() => countPoints(data.byPhase, MISSION_PHASES), [data.byPhase]);
  const total = points.reduce((sum, point) => sum + point.value, 0);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard appearance="card" icon={Inbox} value={formatNumber(total)} label="Requests" description="All time" />
        <MetricCard appearance="card" icon={Inbox} value={formatNumber(data.created30d)} label="Started in 30 days" />
        <MetricCard appearance="card" icon={CheckCircle2} value={formatNumber(data.completed30d)} label="Completed in 30 days" />
        <MetricCard appearance="card" icon={XCircle} value={formatNumber(data.failed30d)} label="Failed in 30 days" />
      </div>
      {total > 0 ? <BarChart title="Requests by phase" description={`${formatNumber(total)} requests, all time`} data={points} /> : null}
    </div>
  );
}

function RequestSummary() {
  const summary = useQuery({ queryKey: queryKeys.instanceAdmin.requestSummary, queryFn: () => instanceAdminApi.requestSummary() });
  if (summary.isLoading) return <Skeleton className="h-24 w-full" />;
  if (summary.isError || !summary.data) return <SummaryError error={summary.error} onRetry={() => summary.refetch()} />;
  return <RequestSummaryCards data={summary.data} />;
}

/** Work → Requests: every request across workspaces, by phase, searched and paged on the server. */
export function AdminRequestsPage() {
  const searchId = useId();
  const { can } = useAdminPermissions();
  const { searchParams, set, clear } = useUrlFilters();
  const urlQuery = searchParams.get("q") ?? "";
  const phase = pickListed(searchParams.get("phase"), MISSION_PHASES);
  const companyId = searchParams.get("companyId") ?? undefined;
  const [draft, setDraft] = useDebouncedUrlSearch(urlQuery, set);
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d"));
  const linkWorkspaces = can("admin.workspaces.read");
  const columns = useMemo(() => requestColumns(linkWorkspaces), [linkWorkspaces]);

  const filters = useMemo<AdminRequestFilters>(
    () => ({ query: urlQuery || undefined, phase, companyId, from: range.from, to: range.to }),
    [urlQuery, phase, companyId, range],
  );
  const requests = useInfiniteQuery({
    queryKey: queryKeys.instanceAdmin.requests(filters as Record<string, string | undefined>),
    queryFn: ({ pageParam }) => instanceAdminApi.requests(filters, pageParam, WORK_PAGE_SIZE),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = useMemo(() => requests.data?.pages.flatMap((page) => page.items), [requests.data]);
  const chips = useMemo<FilterValue[]>(() => (companyId
    ? [{ key: "companyId", label: "Workspace", value: rows?.[0]?.companyName ?? companyId }]
    : []), [companyId, rows]);
  const filtered = !!urlQuery || !!phase || !!companyId;

  function clearFilters() {
    setDraft("");
    clear();
  }

  return (
    <>
      <ResourceHeader title="Requests" description="What people asked their AI teams to do, across every workspace: phase, owner and cost. Prompts are not shown." />
      <RequestSummary />
      <DataTable
        label="Requests"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => row.title}
        rowHref={(row) => `/admin/requests/${encodeURIComponent(row.id)}`}
        isLoading={requests.isLoading}
        error={requests.error}
        onRetry={() => requests.refetch()}
        errorAction="load the requests"
        toolbar={(
          <div className="relative min-w-0 flex-1 sm:max-w-xs">
            <label htmlFor={searchId} className="sr-only">Search by title or workspace</label>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input id={searchId} type="search" className="pl-8" placeholder="Search by title or workspace" value={draft}
              onChange={(event) => setDraft(event.target.value)} />
          </div>
        )}
        filters={(
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <FilterSelect label="Phase" anyLabel="Any phase" value={phase} options={MISSION_PHASES} onChange={(value) => set("phase", value)} />
            <DateRangePicker value={range} onChange={setRange} label="Created" />
            <FilterBar filters={chips} onRemove={(key) => set(key, undefined)} onClear={clearFilters} />
          </div>
        )}
        empty={filtered
          ? { message: "No requests match these filters in this date range.", action: "Clear filters", onAction: clearFilters }
          : { message: "No requests in this date range. Requests show here once someone starts one; pick a longer range to look further back." }}
        pagination={{
          hasMore: !!requests.hasNextPage,
          isLoadingMore: requests.isFetchingNextPage,
          onLoadMore: () => { void requests.fetchNextPage(); },
        }}
      />
    </>
  );
}
