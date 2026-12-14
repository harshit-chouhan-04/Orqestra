import { useMemo, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowDownToLine, ArrowUpFromLine, Coins, DollarSign, PlayCircle } from "lucide-react";
import {
  ADMIN_USAGE_GROUPS,
  ADMIN_USAGE_PAID_BY,
  type AdminUsageGroup,
  type AdminUsagePaidBy,
  type AdminUsageReport,
  type AdminUsageRow,
} from "@paperclipai/shared";
import { instanceAdminApi, type AdminUsageFilters } from "@/api/instanceAdmin";
import { BarChart } from "@/components/Charts";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { FilterBar, type FilterValue } from "@/components/FilterBar";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { PAID_BY_LABEL, providerLabel } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useSearchParams } from "@/lib/router";
import { formatCents, formatNumber, formatTokens } from "@/lib/utils";
import { DetailSection } from "./AdminUserDetail";
import { changeVsPrevious, ChoiceChips, formatCredits, PageError } from "./admin-money";
import { formatTokenPair, pickListed, useUrlFilters } from "./admin-work";

/** The "group by" choices in words. */
export const USAGE_GROUP_LABEL: Record<AdminUsageGroup, string> = {
  day: "Day",
  workspace: "Workspace",
  user: "Person",
  project: "Project",
  agent: "AI worker",
  model: "Model",
  provider: "Provider",
};

/** The grouping inside a sentence: "Cost by AI worker". */
const USAGE_GROUP_PHRASE: Record<AdminUsageGroup, string> = {
  day: "day",
  workspace: "workspace",
  user: "person",
  project: "project",
  agent: "AI worker",
  model: "model",
  provider: "provider",
};

/** What a row with no value is called (no person ran it, no project). */
const NO_VALUE_LABEL: Record<AdminUsageGroup, string> = {
  day: "Unknown day",
  workspace: "No workspace",
  user: "No person",
  project: "No project",
  agent: "No AI worker",
  model: "Unknown model",
  provider: "Unknown provider",
};

/** What a row is called when its id exists but its name is gone. */
const NO_NAME_LABEL: Record<AdminUsageGroup, string> = {
  day: "Unknown day",
  workspace: "Deleted workspace",
  user: "Deleted person",
  project: "Deleted project",
  agent: "Deleted AI worker",
  model: "Unknown model",
  provider: "Unknown provider",
};

/** A UTC day key (YYYY-MM-DD) as people read it. */
export function formatDay(key: string): string {
  const date = new Date(`${key}T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return key;
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

/** A row's name in words: never a raw id or null. */
export function usageRowLabel(row: Pick<AdminUsageRow, "key" | "label">, groupBy: AdminUsageGroup): string {
  if (groupBy === "day") return row.key ? formatDay(row.key) : NO_VALUE_LABEL.day;
  if (groupBy === "provider") return row.label ?? (row.key ? providerLabel(row.key) : NO_VALUE_LABEL.provider);
  if (groupBy === "model") return row.label ?? row.key ?? NO_VALUE_LABEL.model;
  if (row.key == null) return NO_VALUE_LABEL[groupBy];
  return row.label ?? NO_NAME_LABEL[groupBy];
}

/** Which admin pages the viewer may open, for links in the table. */
interface UsageLinks {
  workspaces: boolean;
  users: boolean;
  runs: boolean;
}

function usageLink(row: AdminUsageRow, groupBy: AdminUsageGroup, links: UsageLinks): string | null {
  if (!row.key) return null;
  if (groupBy === "workspace" && links.workspaces) return `/admin/workspaces/${encodeURIComponent(row.key)}`;
  if (groupBy === "user" && links.users) return `/admin/users/${encodeURIComponent(row.key)}`;
  // An AI worker has no admin page of its own; its runs list is the closest one.
  if (groupBy === "agent" && links.runs && row.label) return `/admin/runs?agentId=${encodeURIComponent(row.key)}`;
  return null;
}

function MaybeLink({ to, children }: { to: string | null; children: ReactNode }) {
  if (!to) return <>{children}</>;
  return <Link to={to} className="underline-offset-4 hover:underline">{children}</Link>;
}

function sharePercent(costCents: number, totalCents: number): string {
  if (totalCents <= 0) return "—";
  const share = (costCents / totalCents) * 100;
  return share > 0 && share < 0.1 ? "<0.1%" : `${formatNumber(share, { maximumFractionDigits: 1 })}%`;
}

function usageColumns(groupBy: AdminUsageGroup, totalCents: number, links: UsageLinks): DataTableColumn<AdminUsageRow>[] {
  const columns: DataTableColumn<AdminUsageRow>[] = [
    {
      id: "label",
      header: USAGE_GROUP_LABEL[groupBy],
      hideable: false,
      mono: groupBy === "model",
      cell: (row) => <MaybeLink to={usageLink(row, groupBy, links)}>{usageRowLabel(row, groupBy)}</MaybeLink>,
    },
  ];
  if (groupBy === "project" || groupBy === "agent" || groupBy === "user") {
    columns.push({
      id: "workspace",
      header: "Workspace",
      cell: (row) => (row.companyId && row.companyName
        ? <MaybeLink to={links.workspaces ? `/admin/workspaces/${encodeURIComponent(row.companyId)}` : null}>{row.companyName}</MaybeLink>
        : <span className="text-muted-foreground">{groupBy === "user" ? "More than one" : "—"}</span>),
    });
  }
  columns.push(
    { id: "cost", header: "AI cost", align: "end", mono: true, cell: (row) => formatCents(row.costCents) },
    { id: "share", header: "Share", align: "end", mono: true, cell: (row) => sharePercent(row.costCents, totalCents) },
    { id: "tokens", header: "Tokens", align: "end", mono: true, cell: (row) => formatTokenPair(row.inputTokens, row.outputTokens) },
    { id: "runs", header: "Runs", align: "end", mono: true, cell: (row) => formatNumber(row.runs) },
  );
  return columns;
}

const GROUP_CHOICES = ADMIN_USAGE_GROUPS.map((group) => ({ value: group, label: USAGE_GROUP_LABEL[group] }));
const PAID_BY_CHOICES: ReadonlyArray<{ value: AdminUsagePaidBy | "all"; label: string }> = [
  { value: "all", label: "All" },
  ...ADMIN_USAGE_PAID_BY.map((value) => ({ value, label: PAID_BY_LABEL[value] })),
];

function UsageTotals({ report }: { report: AdminUsageReport }) {
  const { totals, previousTotals } = report;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <MetricCard appearance="card" icon={DollarSign} value={formatCents(totals.costCents)} label="AI cost"
        description={changeVsPrevious(totals.costCents, previousTotals.costCents)} />
      <MetricCard appearance="card" icon={ArrowDownToLine} value={formatTokens(totals.inputTokens)} label="Tokens in"
        description={changeVsPrevious(totals.inputTokens, previousTotals.inputTokens)} />
      <MetricCard appearance="card" icon={ArrowUpFromLine} value={formatTokens(totals.outputTokens)} label="Tokens out"
        description={changeVsPrevious(totals.outputTokens, previousTotals.outputTokens)} />
      <MetricCard appearance="card" icon={PlayCircle} value={formatNumber(totals.runs)} label="Runs with cost"
        description={changeVsPrevious(totals.runs, previousTotals.runs)} />
      <MetricCard appearance="card" icon={Coins} value={formatCredits(report.creditsCharged)} label="Credits charged"
        description={changeVsPrevious(Number(report.creditsCharged), Number(report.previousCreditsCharged))} />
    </div>
  );
}

function UsageBody({ report, groupBy, links, filtered, onClear }: {
  report: AdminUsageReport;
  groupBy: AdminUsageGroup;
  links: UsageLinks;
  filtered: boolean;
  onClear: () => void;
}) {
  const columns = useMemo(() => usageColumns(groupBy, report.totals.costCents, links), [groupBy, report.totals.costCents, links]);
  const paidByPoints = useMemo(
    () => ADMIN_USAGE_PAID_BY.map((key) => ({ label: PAID_BY_LABEL[key], value: report.byPaidBy[key] ?? 0 })),
    [report.byPaidBy],
  );
  const dayPoints = useMemo(
    () => (groupBy === "day" ? report.rows.map((row) => ({ label: usageRowLabel(row, "day"), value: row.costCents })) : []),
    [groupBy, report.rows],
  );
  const nothing = report.totals.costCents === 0 && report.totals.events === 0 && report.rows.length === 0;

  if (nothing) {
    return (
      <div className="flex flex-col items-start gap-2 rounded-md border border-border p-4 text-sm">
        <p>{filtered ? "No AI cost matches these filters in this range." : "No AI cost recorded in this range."}</p>
        <p className="text-muted-foreground">
          {filtered ? "Clear the filters to see all usage." : "Cost shows here once AI workers call models; pick a longer range to look further back."}
        </p>
        {filtered ? <Button size="sm" variant="outline" onClick={onClear}>Clear filters</Button> : null}
      </div>
    );
  }

  return (
    <>
      <UsageTotals report={report} />
      <DetailSection title="Cost by who paid">
        <BarChart title="AI cost by who paid" description={`${formatCents(report.totals.costCents)} in this range`} data={paidByPoints} formatValue={formatCents} tone={2} />
      </DetailSection>
      <DetailSection title={`Cost by ${USAGE_GROUP_PHRASE[groupBy]}`}>
        {report.truncated ? (
          <p className="text-sm text-muted-foreground">Showing the top {formatNumber(report.rows.length)}{groupBy === "day" ? " days" : ""}, by cost.</p>
        ) : null}
        {groupBy === "day" ? (
          dayPoints.length ? (
            <BarChart title="AI cost by day" description={`${formatNumber(dayPoints.length)} ${dayPoints.length === 1 ? "day" : "days"} with cost`} data={dayPoints} formatValue={formatCents} />
          ) : <p className="text-sm text-muted-foreground">No day in this range has recorded cost.</p>
        ) : (
          <DataTable
            label={`AI cost by ${USAGE_GROUP_PHRASE[groupBy]}`}
            columns={columns}
            rows={report.rows}
            rowKey={(row) => row.key ?? "none"}
            density="compact"
            empty={{ message: "No AI cost recorded in this range." }}
          />
        )}
      </DetailSection>
    </>
  );
}

/** Money → Usage & cost: what AI work cost across the platform, by day, workspace, person, project, AI worker, model or provider. */
export function AdminUsagePage() {
  const { can } = useAdminPermissions();
  const { searchParams, set } = useUrlFilters();
  const [, setSearchParams] = useSearchParams();
  const groupBy = pickListed(searchParams.get("groupBy"), ADMIN_USAGE_GROUPS) ?? "day";
  const paidBy = pickListed(searchParams.get("paidBy"), ADMIN_USAGE_PAID_BY);
  const companyId = searchParams.get("companyId") ?? undefined;
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d"));

  const filters = useMemo<AdminUsageFilters>(
    () => ({ groupBy, paidBy, companyId, from: range.from, to: range.to }),
    [groupBy, paidBy, companyId, range],
  );
  const usage = useQuery({
    queryKey: queryKeys.instanceAdmin.usage(filters as Record<string, string | undefined>),
    queryFn: () => instanceAdminApi.usage(filters),
  });
  const chips = useMemo<FilterValue[]>(() => (companyId
    ? [{ key: "companyId", label: "Workspace", value: usage.data?.rows.find((row) => row.companyId === companyId)?.companyName ?? "Chosen workspace" }]
    : []), [companyId, usage.data]);
  const filtered = !!paidBy || !!companyId;
  // Keep the chosen grouping when clearing filters.
  const clearFilters = () => setSearchParams(new URLSearchParams(groupBy === "day" ? {} : { groupBy }), { replace: true });
  const canWorkspaces = can("admin.workspaces.read");
  const canUsers = can("admin.users.read");
  const canRuns = can("admin.runs.read");
  const links = useMemo<UsageLinks>(() => ({ workspaces: canWorkspaces, users: canUsers, runs: canRuns }), [canWorkspaces, canUsers, canRuns]);

  return (
    <>
      <ResourceHeader title="Usage & cost" description="What AI work cost across every workspace, and who paid for it. Prompts and model output are not shown." />
      <div className="flex flex-col gap-2">
        <DateRangePicker value={range} onChange={setRange} label="Date range" />
        <ChoiceChips label="Group by" value={groupBy} options={GROUP_CHOICES} onChange={(value) => set("groupBy", value === "day" ? undefined : value)} />
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <ChoiceChips label="Paid by" value={paidBy ?? "all"} options={PAID_BY_CHOICES} onChange={(value) => set("paidBy", value === "all" ? undefined : value)} />
          <FilterBar filters={chips} onRemove={(key) => set(key, undefined)} onClear={clearFilters} />
        </div>
      </div>
      {usage.isLoading ? <Skeleton className="h-64 w-full" /> : null}
      {usage.isError ? <PageError error={usage.error} action="load usage and cost" onRetry={() => usage.refetch()} /> : null}
      {usage.data ? <UsageBody report={usage.data} groupBy={groupBy} links={links} filtered={filtered} onClear={clearFilters} /> : null}
    </>
  );
}
