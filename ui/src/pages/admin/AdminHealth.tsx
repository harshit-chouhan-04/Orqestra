import { useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { ADMIN_HEALTH_WINDOWS, type AdminHealthHistory, type AdminHealthNow, type AdminHealthPoint, type AdminHealthWindow } from "@paperclipai/shared";
import { instanceAdminApi } from "@/api/instanceAdmin";
import type { ChartSeries } from "@/components/Charts";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { BACKUP_WARNING_LABEL, healthStateBadge, labelFor } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { formatDateTime, formatDurationMs, formatNumber } from "@/lib/utils";
import { Panel } from "./AdminModels";
import { DetailSection, OverviewItem } from "./AdminUserDetail";
import { ChoiceChips, Muted, PageError } from "./admin-money";
import { TrendPanel } from "./admin-trend";
import { counted, pickListed, useUrlFilters } from "./admin-work";

function formatLatency(ms: number): string {
  return `${formatNumber(ms, { maximumFractionDigits: 1 })} ms`;
}

const UNREAD = { status: "unchecked", label: "Not known" };
const UNREAD_TEXT = "Couldn't be read from the database.";

/** The queue as a fact, not a verdict: the server sends no state for it. */
export function queueBadge(runs: AdminHealthNow["runs"]): { status: string; label: string } {
  if (!runs) return UNREAD;
  return runs.queued === 0 ? { status: "ok", label: "Nothing waiting" } : { status: "pending", label: "Runs waiting" };
}

/** Failed runs as a fact, not a verdict: the server sends no state for them. */
export function failedRunsBadge(runs: AdminHealthNow["runs"]): { status: string; label: string } {
  if (!runs) return UNREAD;
  if (runs.failed24h > 0) return { status: "warning", label: "Some failed" };
  return runs.finished24h === 0 ? { status: "unchecked", label: "No finished runs" } : { status: "ok", label: "None failed" };
}

/** "2 of 40 finished runs failed". Null counts were not read, which is not the same as zero. */
function failedOutOf(failed: number | null | undefined, finished: number | null | undefined, one: string, none: string): string {
  if (failed == null || finished == null) return UNREAD_TEXT;
  return finished === 0 ? none : `${formatNumber(failed)} of ${counted(finished, one)} failed`;
}

function StateCard({ title, badge, children }: { title: string; badge: { status: string; label: string }; children: ReactNode }) {
  return (
    <Panel title={title} action={<StatusBadge {...badge} />}>
      <div className="flex flex-col gap-1 text-sm">{children}</div>
    </Panel>
  );
}

function CurrentState({ data }: { data: AdminHealthNow }) {
  const { database, servers, backups, runs, pluginJobs } = data;
  const waitMs = runs?.oldestQueuedAt ? new Date(data.checkedAt).getTime() - new Date(runs.oldestQueuedAt).getTime() : null;
  return (
    <>
      <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <OverviewItem label="Version"><span className="font-mono">{data.version}</span></OverviewItem>
        <OverviewItem label="Started">{data.startedAt ? <span className="font-mono">{formatDateTime(data.startedAt)}</span> : <Muted>Not recorded</Muted>}</OverviewItem>
        <OverviewItem label="Checked"><span className="font-mono">{formatDateTime(data.checkedAt, { includeSeconds: true })}</span></OverviewItem>
      </dl>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <StateCard title="Database" badge={healthStateBadge(database.state)}>
          <p>{database.latencyMs === null ? "It didn't answer." : <>Answered in <span className="font-mono">{formatLatency(database.latencyMs)}</span></>}</p>
        </StateCard>
        <StateCard title="Servers with work" badge={healthStateBadge(servers.state)}>
          <p>{servers.live === null ? UNREAD_TEXT
            : servers.state === "unknown" ? "This instance doesn't count its servers."
              : servers.live === 0 ? "No work in progress. Idle servers aren't counted."
                : `${counted(servers.live, "server")} ${servers.live === 1 ? "has" : "have"} work in progress`}</p>
        </StateCard>
        <StateCard title="Backups" badge={healthStateBadge(backups.state)}>
          <p>{backups.enabled ? "Scheduled backups are on" : "Scheduled backups are off"}</p>
          {backups.warningCodes.map((code) => <p key={code} className="text-muted-foreground">{labelFor(BACKUP_WARNING_LABEL, code)}</p>)}
        </StateCard>
        <StateCard title="Queue" badge={queueBadge(runs)}>
          <p>{runs ? `${counted(runs.queued, "run")} queued, ${formatNumber(runs.running)} running` : UNREAD_TEXT}</p>
          {waitMs !== null ? <p className="text-muted-foreground">Longest wait: <span className="font-mono">{formatDurationMs(waitMs)}</span></p> : null}
        </StateCard>
        <StateCard title="Failed runs, last 24 hours" badge={failedRunsBadge(runs)}>
          <p>{failedOutOf(runs?.failed24h, runs?.finished24h, "finished run", "No run finished")}</p>
        </StateCard>
        <StateCard title="Plugin jobs, last 24 hours" badge={healthStateBadge(pluginJobs.state)}>
          <p>{failedOutOf(pluginJobs.failed24h, pluginJobs.finished24h, "finished job", "No plugin job finished")}</p>
        </StateCard>
      </div>
    </>
  );
}

const WINDOW_CHOICES: ReadonlyArray<{ value: AdminHealthWindow; label: string }> = [
  { value: "24h", label: "24 hours" },
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
];

function HistoryCharts({ points }: { points: AdminHealthPoint[] }) {
  const charts = useMemo(() => {
    const labels = points.map((point) => formatDateTime(point.at, { includeYear: false }));
    const series = (name: string, value: (point: AdminHealthPoint) => number | null): ChartSeries => ({
      name,
      points: points.map((point, index) => ({ label: labels[index]!, value: value(point) })),
    });
    return {
      latency: [series("Response time", (point) => point.databaseLatencyMs)],
      runs: [series("Running", (point) => point.runsRunning), series("Queued", (point) => point.runsQueued)],
      requests: [series("Requests", (point) => point.requests)],
      errors: [series("Server errors", (point) => point.serverErrors)],
    };
  }, [points]);
  const empty = "No samples in this window.";
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      <TrendPanel title="Database response time" series={charts.latency} formatValue={formatLatency} empty={empty} />
      <TrendPanel title="Runs running and queued" series={charts.runs} empty={empty} />
      <TrendPanel title="Requests to the server" series={charts.requests} empty={empty} />
      <TrendPanel title="Server errors" series={charts.errors} empty={empty} />
    </div>
  );
}

function HistoryBody({ data }: { data: AdminHealthHistory }) {
  if (data.firstSampleAt === null) {
    return (
      <p className="rounded-md border border-border p-4 text-sm text-muted-foreground">
        No samples yet. The first one is taken while people or AI workers use this instance; come back after some activity.
      </p>
    );
  }
  return (
    <>
      <p className="text-sm text-muted-foreground">
        Samples are taken while people or AI workers use the instance, so a gap in a line means it was idle or down, not zero. First sample: {formatDateTime(data.firstSampleAt)}.
      </p>
      <HistoryCharts points={data.points} />
    </>
  );
}

/** Platform → Health: what state the instance is in now, and how it has been. Loads on open and on Refresh; never polls. */
export function AdminHealthPage() {
  const { searchParams, set } = useUrlFilters();
  const window = pickListed(searchParams.get("window"), ADMIN_HEALTH_WINDOWS) ?? "24h";
  const now = useQuery({
    queryKey: queryKeys.instanceAdmin.health,
    queryFn: () => instanceAdminApi.health(),
    refetchOnWindowFocus: false,
  });
  const history = useQuery({
    queryKey: queryKeys.instanceAdmin.healthHistory(window),
    queryFn: () => instanceAdminApi.healthHistory(window),
    refetchOnWindowFocus: false,
  });
  const refreshing = now.isFetching || history.isFetching;
  return (
    <>
      <ResourceHeader
        title="Health"
        description="The state of the database, servers, backups, runs and plugin jobs. This page doesn't update by itself."
        actions={(
          <Button size="sm" variant="outline" disabled={refreshing} onClick={() => { void now.refetch(); void history.refetch(); }}>
            <RefreshCw className="h-4 w-4" aria-hidden />{refreshing ? "Refreshing…" : "Refresh"}
          </Button>
        )}
      />
      {now.isLoading ? <Skeleton className="h-64 w-full" /> : null}
      {now.isError ? <PageError error={now.error} action="load the current state" onRetry={() => now.refetch()} /> : null}
      {now.data ? <CurrentState data={now.data} /> : null}
      <DetailSection title="History">
        <ChoiceChips label="Window" value={window} options={WINDOW_CHOICES} onChange={(value) => set("window", value === "24h" ? undefined : value)} />
        {history.isLoading ? <Skeleton className="h-64 w-full" /> : null}
        {history.isError ? <PageError error={history.error} action="load the history" onRetry={() => history.refetch()} /> : null}
        {history.data ? <HistoryBody data={history.data} /> : null}
      </DetailSection>
    </>
  );
}
