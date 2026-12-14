import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Inbox, Search, Timer } from "lucide-react";
import { PROBLEM_REPORT_KINDS, type AdminProblemReportRow } from "@paperclipai/shared";
import { instanceAdminApi, type AdminProblemReportFilters } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { DateRangePicker, type DateRangeValue } from "@/components/DateRangePicker";
import { FilterBar, type FilterValue } from "@/components/FilterBar";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { PROBLEM_REPORT_STATUS_LABEL, problemReportStatusBadge, sentenceCase } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatDateTime, formatNumber, relativeTime } from "@/lib/utils";
import { WorkspaceLink } from "./AdminRequests";
import { ChoiceChips, Muted } from "./admin-money";
import { FilterSelect, pickListed, SummaryError, usePagedTable, useUrlFilters, WORK_PAGE_SIZE } from "./admin-work";

function Summary() {
  const summary = useQuery({ queryKey: queryKeys.instanceAdmin.problemReportSummary, queryFn: () => instanceAdminApi.problemReportSummary() });
  if (summary.isLoading) return <Skeleton className="h-24 w-full" />;
  if (summary.isError || !summary.data) return <SummaryError error={summary.error} onRetry={() => summary.refetch()} />;
  const { new: fresh, inProgress, oldestOpenAt } = summary.data;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
      <MetricCard appearance="card" icon={Inbox} value={formatNumber(fresh)} label="New" description="Nobody has looked yet" />
      <MetricCard appearance="card" icon={Search} value={formatNumber(inProgress)} label="Being looked at" />
      <MetricCard appearance="card" icon={Timer} value={oldestOpenAt ? relativeTime(oldestOpenAt) : "None open"} label="Oldest open report" />
    </div>
  );
}

/** The person who sent a report, linked to their admin page when the viewer may open it. */
export function ReporterLink({ reporter, linked }: { reporter: AdminProblemReportRow["reporter"]; linked: boolean }) {
  const name = reporter.name || "Unnamed person";
  if (!linked) return <span>{name}</span>;
  return <Link to={`/admin/users/${encodeURIComponent(reporter.id)}`} className="underline-offset-4 hover:underline">{name}</Link>;
}

function reportColumns(linkWorkspaces: boolean, linkUsers: boolean): DataTableColumn<AdminProblemReportRow>[] {
  return [
    { id: "kind", header: "About", hideable: false, cell: (row) => sentenceCase(row.kind) },
    { id: "status", header: "Status", cell: (row) => <StatusBadge {...problemReportStatusBadge(row.status)} /> },
    { id: "reporter", header: "Sent by", cell: (row) => <ReporterLink reporter={row.reporter} linked={linkUsers} /> },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceLink companyId={row.companyId} name={row.companyName} linked={linkWorkspaces} /> },
    { id: "request", header: "Request", cell: (row) => (row.missionId ? "Named" : <Muted>None</Muted>) },
    { id: "answered", header: "Answer", cell: (row) => (row.answered ? "Answered" : <Muted>None</Muted>) },
    { id: "created", header: "Sent", mono: true, cell: (row) => formatDateTime(row.createdAt) },
  ];
}

const STATUS_FILTERS = ["open", "new", "in_progress", "closed", "all"] as const;
const STATUS_CHOICES: ReadonlyArray<{ value: (typeof STATUS_FILTERS)[number]; label: string }> = STATUS_FILTERS.map((value) => ({
  value,
  label: value === "open" ? "Open" : value === "all" ? "All" : PROBLEM_REPORT_STATUS_LABEL[value]!,
}));

/** No dates: reports from any time, so an old open one is never hidden by default. */
const ANY_TIME: DateRangeValue = { preset: "custom" };

/** People → Problem reports: what people told us is wrong. The message is only on the report's own page. */
export function AdminProblemReportsPage() {
  const { can } = useAdminPermissions();
  const { searchParams, set, clear } = useUrlFilters();
  const status = pickListed(searchParams.get("status"), STATUS_FILTERS) ?? "open";
  const kind = pickListed(searchParams.get("kind"), PROBLEM_REPORT_KINDS);
  const companyId = searchParams.get("companyId") ?? undefined;
  const [range, setRange] = useState(ANY_TIME);
  const linkWorkspaces = can("admin.workspaces.read");
  const linkUsers = can("admin.users.read");
  const columns = useMemo(() => reportColumns(linkWorkspaces, linkUsers), [linkWorkspaces, linkUsers]);
  const filters: AdminProblemReportFilters = { status, kind, companyId, from: range.from, to: range.to };
  const table = usePagedTable<AdminProblemReportRow>(
    queryKeys.instanceAdmin.problemReports(filters as Record<string, string | undefined>),
    (cursor) => instanceAdminApi.problemReports(filters, cursor, WORK_PAGE_SIZE),
  );
  const companyName = table.rows?.[0]?.companyName;
  const chips = useMemo<FilterValue[]>(() => (companyId ? [{ key: "companyId", label: "Workspace", value: companyName ?? companyId }] : []), [companyId, companyName]);
  const filtered = !!kind || !!companyId || !!range.from || !!range.to || (status !== "open" && status !== "all");

  function clearFilters() {
    setRange(ANY_TIME);
    clear();
  }

  return (
    <>
      <ResourceHeader title="Problem reports"
        description="What people reported from the app, across every workspace. Open a report to read it, change its status or answer it." />
      <Summary />
      <DataTable
        {...table}
        label="Problem reports"
        columns={columns}
        rowKey={(row) => row.id}
        rowLabel={(row) => `${sentenceCase(row.kind)}, ${row.companyName}, ${formatDateTime(row.createdAt)}`}
        rowHref={(row) => `/admin/problem-reports/${encodeURIComponent(row.id)}`}
        errorAction="load the problem reports"
        filters={(
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <ChoiceChips label="Status" value={status} options={STATUS_CHOICES} onChange={(value) => set("status", value === "open" ? undefined : value)} />
            <FilterSelect label="About" anyLabel="Anything" value={kind} options={PROBLEM_REPORT_KINDS} onChange={(value) => set("kind", value)} />
            <DateRangePicker value={range} onChange={setRange} label="Sent" />
            <FilterBar filters={chips} onRemove={(key) => set(key, undefined)} onClear={clearFilters} />
          </div>
        )}
        empty={filtered
          ? { message: "No reports match these filters.", action: "Clear filters", onAction: clearFilters }
          : { message: status === "open" ? "No reports are open. New ones show here when someone uses Report a problem in the app." : "Nobody has reported a problem yet." }}
      />
    </>
  );
}
