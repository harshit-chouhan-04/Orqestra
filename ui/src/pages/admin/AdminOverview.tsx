import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Activity, Building2, CheckCircle2, DollarSign, Hourglass, Inbox, Percent, PlayCircle, UserPlus, Users, XCircle } from "lucide-react";
import type { AdminOverview, AdminOverviewFigures, InstancePermission } from "@paperclipai/shared";
import { instanceAdminApi } from "@/api/instanceAdmin";
import type { ChartSeries } from "@/components/Charts";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatCents, formatDate, formatNumber } from "@/lib/utils";
import { MoneyTotalsCards } from "./AdminBilling";
import { DetailSection } from "./AdminUserDetail";
import { formatDay } from "./AdminUsage";
import { changeVsPrevious, PageError } from "./admin-money";
import { TrendPanel } from "./admin-trend";
import { counted } from "./admin-work";

type Can = (permission: InstancePermission) => boolean;

interface AttentionItem {
  key: string;
  text: string;
  to: string;
  permission: InstancePermission;
}

/** What someone should look at now, in plain words; zeros are left out. */
export function attentionItems(attention: AdminOverview["attention"]): AttentionItem[] {
  const items: Array<AttentionItem & { count: number }> = [
    {
      key: "approvals", count: attention.pendingApprovals, to: "/admin/safety", permission: "admin.runs.read",
      text: `${counted(attention.pendingApprovals, "approval is", "approvals are")} waiting for a decision`,
    },
    {
      key: "budgets", count: attention.openBudgetIncidents, to: "/admin/safety", permission: "admin.runs.read",
      text: `${counted(attention.openBudgetIncidents, "budget alert is", "budget alerts are")} open`,
    },
    {
      key: "connections", count: attention.connectionsNeedingAttention, to: "/admin/integrations?attention=true", permission: "admin.settings.read",
      text: `${counted(attention.connectionsNeedingAttention, "app connection needs", "app connections need")} attention`,
    },
    {
      key: "deliveries", count: attention.failedDeliveries7d, to: "/admin/integrations?section=deliveries", permission: "admin.settings.read",
      text: `${counted(attention.failedDeliveries7d, "delivery", "deliveries")} from apps or plugins failed in the last 7 days`,
    },
    {
      key: "payments", count: attention.flaggedPaymentEvents ?? 0, to: "/admin/billing", permission: "admin.billing.read",
      text: `${counted(attention.flaggedPaymentEvents ?? 0, "payment event needs", "payment events need")} a look`,
    },
    {
      key: "problems", count: attention.newProblemReports ?? 0, to: "/admin/problem-reports?status=new", permission: "admin.support.read",
      text: `${counted(attention.newProblemReports ?? 0, "new problem report hasn't", "new problem reports haven't")} been looked at`,
    },
  ];
  return items.filter((item) => item.count > 0);
}

function NeedsAttention({ attention, can }: { attention: AdminOverview["attention"]; can: Can }) {
  const items = attentionItems(attention);
  return (
    <DetailSection title="Needs attention">
      {items.length === 0 ? (
        <p className="text-sm text-muted-foreground">Nothing needs attention right now.</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border text-sm">
          {items.map((item) => (
            <li key={item.key} className="px-4 py-3">
              {can(item.permission)
                ? <Link to={item.to} className="font-medium underline-offset-4 hover:underline">{item.text}</Link>
                : item.text}
            </li>
          ))}
        </ul>
      )}
      {attention.flaggedPaymentEvents === null ? (
        <p className="text-xs text-muted-foreground">Payment events aren't counted here because your role doesn't include billing.</p>
      ) : null}
    </DetailSection>
  );
}

/** Runs that succeeded out of those that succeeded or failed; null when none finished. Cancelled runs don't count. */
export function runSuccessRate(figures: Pick<AdminOverviewFigures, "runsSucceeded" | "runsFailed">): number | null {
  const finished = figures.runsSucceeded + figures.runsFailed;
  return finished === 0 ? null : figures.runsSucceeded / finished;
}

function formatRate(rate: number | null): string {
  if (rate === null) return "No finished runs";
  // Never round a rate with failures in it up to 100%, nor one with successes down to 0%.
  const percent = rate * 100;
  const shown = rate < 1 && percent > 99.9 ? 99.9 : rate > 0 && percent < 0.1 ? 0.1 : percent;
  return `${formatNumber(shown, { maximumFractionDigits: 1 })}%`;
}

function Figures({ now, before }: { now: AdminOverviewFigures; before: AdminOverviewFigures }) {
  const rateBefore = runSuccessRate(before);
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <MetricCard appearance="card" icon={UserPlus} value={formatNumber(now.newUsers)} label="New people"
        description={changeVsPrevious(now.newUsers, before.newUsers)} />
      <MetricCard appearance="card" icon={Building2} value={formatNumber(now.newWorkspaces)} label="New workspaces"
        description={changeVsPrevious(now.newWorkspaces, before.newWorkspaces)} />
      <MetricCard appearance="card" icon={Inbox} value={formatNumber(now.requestsCreated)} label="Requests created"
        description={changeVsPrevious(now.requestsCreated, before.requestsCreated)} />
      <MetricCard appearance="card" icon={CheckCircle2} value={formatNumber(now.requestsCompleted)} label="Requests completed"
        description={changeVsPrevious(now.requestsCompleted, before.requestsCompleted)} />
      <MetricCard appearance="card" icon={PlayCircle} value={formatNumber(now.runsSucceeded)} label="Runs succeeded"
        description={changeVsPrevious(now.runsSucceeded, before.runsSucceeded)} />
      <MetricCard appearance="card" icon={XCircle} value={formatNumber(now.runsFailed)} label="Runs failed"
        description={changeVsPrevious(now.runsFailed, before.runsFailed)} />
      <MetricCard appearance="card" icon={Percent} value={formatRate(runSuccessRate(now))} label="Run success rate"
        description={rateBefore === null ? "No finished runs in the previous period" : `${formatRate(rateBefore)} in the previous period`} />
      <MetricCard appearance="card" icon={DollarSign} value={formatCents(now.aiCostCents)} label="AI cost"
        description={changeVsPrevious(now.aiCostCents, before.aiCostCents)} />
    </div>
  );
}

function RightNow({ now }: { now: AdminOverview["now"] }) {
  const tracked = now.activityTrackedSince;
  const active = (count: number) => (tracked ? formatNumber(count) : "Not recorded yet");
  return (
    <DetailSection title="Right now">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard appearance="card" icon={Users} value={formatNumber(now.users)} label="People" />
        <MetricCard appearance="card" icon={Building2} value={formatNumber(now.workspaces)} label="Workspaces" />
        <MetricCard appearance="card" icon={PlayCircle} value={formatNumber(now.runsRunning)} label="Runs running" />
        <MetricCard appearance="card" icon={Hourglass} value={formatNumber(now.runsQueued)} label="Runs queued" />
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <MetricCard appearance="card" icon={Activity} value={active(now.activeUsers1d)} label="Active in 1 day" />
        <MetricCard appearance="card" icon={Activity} value={active(now.activeUsers7d)} label="Active in 7 days" />
        <MetricCard appearance="card" icon={Activity} value={active(now.activeUsers30d)} label="Active in 30 days" />
      </div>
      {tracked ? <p className="text-xs text-muted-foreground">Activity is recorded since {formatDate(tracked)}.</p> : null}
    </DetailSection>
  );
}

function DailyCharts({ days }: { days: AdminOverview["days"] }) {
  const { cost, runs, people } = useMemo(() => {
    const labels = days.map((day) => formatDay(day.date));
    const series = (name: string, value: (day: AdminOverview["days"][number]) => number): ChartSeries => ({
      name,
      points: days.map((day, index) => ({ label: labels[index]!, value: value(day) })),
    });
    return {
      cost: [series("AI cost", (day) => day.aiCostCents)],
      runs: [series("Succeeded", (day) => day.runsSucceeded), series("Failed", (day) => day.runsFailed)],
      people: [series("New people", (day) => day.newUsers)],
    };
  }, [days]);
  const empty = "No days in this range.";
  return (
    <section aria-label="Day by day" className="flex flex-col gap-3">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <TrendPanel title="AI cost per day" series={cost} formatValue={formatCents} empty={empty} />
        <TrendPanel title="Runs per day" series={runs} empty={empty} />
        <TrendPanel title="New people per day" series={people} empty={empty} />
      </div>
      <p className="text-xs text-muted-foreground">Days are in UTC.</p>
    </section>
  );
}

function OverviewBody({ data, can }: { data: AdminOverview; can: Can }) {
  return (
    <>
      <NeedsAttention attention={data.attention} can={can} />
      <DetailSection title="In this range">
        <Figures now={data.figures} before={data.previousFigures} />
      </DetailSection>
      <RightNow now={data.now} />
      {data.money ? (
        <DetailSection title="Money in this range">
          {data.money.totals.length + data.money.previousTotals.length === 0
            ? <p className="text-sm text-muted-foreground">No money came in during this range or the one before. Paid orders and plan charges show here.</p>
            : <MoneyTotalsCards current={data.money.totals} previous={data.money.previousTotals} />}
        </DetailSection>
      ) : null}
      <DailyCharts days={data.days} />
    </>
  );
}

/** Overview: what needs someone, how the platform is doing in a range, and what is happening now. */
export function AdminOverviewPage() {
  const { can } = useAdminPermissions();
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d"));
  const key = { from: range.from, to: range.to };
  const overview = useQuery({
    queryKey: queryKeys.instanceAdmin.overview(key),
    queryFn: () => instanceAdminApi.overview(key),
  });
  return (
    <>
      <ResourceHeader title="Overview" description="What needs attention, and how people, work and cost are moving across every workspace." />
      <DateRangePicker value={range} onChange={setRange} label="Date range" />
      {overview.isLoading ? <Skeleton className="h-64 w-full" /> : null}
      {overview.isError ? <PageError error={overview.error} action="load the overview" onRetry={() => overview.refetch()} /> : null}
      {overview.data ? <OverviewBody data={overview.data} can={can} /> : null}
    </>
  );
}
