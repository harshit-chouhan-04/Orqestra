import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AdminRequestTimelineEntry } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { missionPhaseBadge, runStatusBadge, sentenceCase } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";
import { formatCents, formatDateTime, formatNumber } from "@/lib/utils";
import { DetailSection, OverviewItem } from "./AdminUserDetail";
import { WorkspaceLink } from "./AdminRequests";

const TIMELINE_COLUMNS: readonly DataTableColumn<AdminRequestTimelineEntry>[] = [
  { id: "at", header: "Time", mono: true, hideable: false, cell: (row) => formatDateTime(row.at) },
  { id: "kind", header: "Kind", cell: (row) => sentenceCase(row.kind) },
  { id: "label", header: "What happened", cell: (row) => sentenceCase(row.label) },
];

/** Counts by status as badges with numbers, largest first. */
export function StatusCounts({ counts, label, badge, empty }: {
  counts: Record<string, number>;
  label: string;
  badge: (status: string) => { status: string; label: string };
  empty: string;
}) {
  const entries = useMemo(() => Object.entries(counts).filter(([, count]) => count > 0).sort(([, a], [, b]) => b - a), [counts]);
  if (entries.length === 0) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="flex flex-wrap gap-x-6 gap-y-2" aria-label={label}>
      {entries.map(([status, count]) => (
        <li key={status} className="flex items-center gap-2 text-sm">
          <StatusBadge {...badge(status)} />
          <span className="font-mono tabular-nums">{formatNumber(count)}</span>
        </li>
      ))}
    </ul>
  );
}

function nodeBadge(status: string) {
  return { status, label: sentenceCase(status) };
}

function Timestamp({ at }: { at: string | null }) {
  return at ? <span className="font-mono">{formatDateTime(at)}</span> : <span className="text-muted-foreground">—</span>;
}

/** Work → Requests → one request: phase, budgets, cost, plan progress and timeline. No prompt or content. */
export function AdminRequestDetailPage() {
  const { requestId = "" } = useParams<{ requestId: string }>();
  const { can } = useAdminPermissions();
  const request = useQuery({
    queryKey: queryKeys.instanceAdmin.request(requestId),
    queryFn: () => instanceAdminApi.request(requestId),
    enabled: !!requestId,
  });

  if (request.isLoading) return <Skeleton className="h-64 w-full" />;
  if (request.isError || !request.data) {
    const description = describeError(request.error, { action: "load this request" });
    return (
      <div role="alert" className="flex flex-col items-start gap-2 rounded-md border border-border p-4">
        <p className="text-sm font-medium">{description.title}</p>
        <p className="text-sm text-muted-foreground">{description.body}</p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => request.refetch()}>Try again</Button>
          <Button size="sm" variant="ghost" asChild><Link to="/admin/requests">Back to requests</Link></Button>
        </div>
      </div>
    );
  }

  const detail = request.data;
  const runsHref = `/admin/runs?companyId=${encodeURIComponent(detail.companyId)}`;

  return (
    <>
      <ResourceHeader
        title={detail.title}
        resourceId={detail.id}
        description={<>Request in <WorkspaceLink companyId={detail.companyId} name={detail.companyName} linked={can("admin.workspaces.read")} />. The prompt and documents are not shown in the admin console.</>}
        status={missionPhaseBadge(detail.phase)}
        actions={<Button variant="outline" asChild><Link to={runsHref}>Runs in this workspace</Link></Button>}
      />

      <DetailSection title="Overview">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <OverviewItem label="Created by">
            {detail.createdBy?.name ?? (detail.createdBy ? <span className="font-mono">{detail.createdBy.userId}</span> : <span className="text-muted-foreground">Unknown</span>)}
          </OverviewItem>
          <OverviewItem label="Created"><Timestamp at={detail.createdAt} /></OverviewItem>
          <OverviewItem label="In this phase since"><Timestamp at={detail.phaseEnteredAt} /></OverviewItem>
          <OverviewItem label="Planning budget"><span className="font-mono">{formatCents(detail.planningBudgetCents)}</span></OverviewItem>
          <OverviewItem label="Execution budget cap">
            {detail.executionBudgetCapCents == null
              ? <span className="text-muted-foreground">No cap</span>
              : <span className="font-mono">{formatCents(detail.executionBudgetCapCents)}</span>}
          </OverviewItem>
          <OverviewItem label="AI cost"><span className="font-mono">{formatCents(detail.costCents)}</span></OverviewItem>
          <OverviewItem label="Current step">{detail.currentStep ? sentenceCase(detail.currentStep) : <span className="text-muted-foreground">None</span>}</OverviewItem>
          <OverviewItem label="Step attempts"><span className="font-mono">{formatNumber(detail.stepAttempts)}</span></OverviewItem>
          {detail.stopCode ? <OverviewItem label="Stop code"><span className="font-mono">{detail.stopCode}</span></OverviewItem> : null}
          <OverviewItem label="Approved"><Timestamp at={detail.approvedAt} /></OverviewItem>
          <OverviewItem label="Launched"><Timestamp at={detail.launchedAt} /></OverviewItem>
          {detail.cancelledAt
            ? <OverviewItem label="Cancelled"><Timestamp at={detail.cancelledAt} /></OverviewItem>
            : <OverviewItem label="Completed"><Timestamp at={detail.completedAt} /></OverviewItem>}
          <OverviewItem label="Workspace ID"><span className="font-mono">{detail.companyId}</span></OverviewItem>
        </dl>
      </DetailSection>

      <DetailSection title="Plan steps">
        <StatusCounts counts={detail.nodesByStatus} label="Plan steps by status" badge={nodeBadge}
          empty="No plan steps yet. They show here once the plan is drafted." />
      </DetailSection>

      <DetailSection title="Runs">
        <StatusCounts counts={detail.runsByStatus} label="Runs by status" badge={runStatusBadge}
          empty="No runs yet. Runs show here once agents start work on this request." />
        <Link to={runsHref} className="text-sm underline-offset-4 hover:underline">See every run in this workspace</Link>
      </DetailSection>

      <DetailSection title="Timeline">
        <DataTable
          label="Request timeline"
          columns={TIMELINE_COLUMNS}
          rows={detail.timeline}
          rowKey={(row) => `${row.kind}-${row.label}-${row.at}`}
          density="compact"
          empty={{ message: "Nothing recorded yet. Phase changes, approvals and plan steps show here as they happen." }}
        />
      </DetailSection>
    </>
  );
}
