import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ADMIN_WORKSPACE_PAUSE_REASON,
  MISSION_PHASES,
  formatMicroCredits,
  type AdminWorkspaceDetail,
  type AdminWorkspaceMember,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { AdminReasonDialog } from "@/components/AdminReasonDialog";
import { BarChart, type ChartPoint } from "@/components/Charts";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { EmptyState } from "@/components/EmptyState";
import { InlineBanner } from "@/components/InlineBanner";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { WORKSPACE_KIND_LABELS, userStatusBadge, workspaceStatusBadge } from "@/lib/admin-status";
import { pauseReasonLabel } from "@/lib/pause-reasons";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";
import { formatCents, formatDate, formatDateTime, formatNumber } from "@/lib/utils";
import { ResourceAuditLog } from "./AdminAudit";
import { ORDER_STATUS_LABEL } from "./AdminBilling";
import { DetailSection, OverviewItem } from "./AdminUserDetail";
import { AdjustCreditsDialog } from "./AdminWorkspaces";

type Ledger = AdminWorkspaceDetail["recentLedger"][number];
type Order = AdminWorkspaceDetail["orders"][number];

function sentenceCase(value: string): string {
  const text = value.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

const PHASE_ORDER = new Map<string, number>(MISSION_PHASES.map((phase, index) => [phase, index]));

/** Requests by phase as chart points, in mission order, leaving out empty phases. */
export function requestPhasePoints(byPhase: Record<string, number>): ChartPoint[] {
  return Object.entries(byPhase)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => (PHASE_ORDER.get(a) ?? Number.MAX_SAFE_INTEGER) - (PHASE_ORDER.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b))
    .map(([phase, count]) => ({ label: sentenceCase(phase), value: count }));
}

const MEMBER_COLUMNS: readonly DataTableColumn<AdminWorkspaceMember>[] = [
  {
    id: "person",
    header: "Person",
    hideable: false,
    cell: (row) => (
      <span className="flex flex-col">
        <span>{row.name ?? row.email ?? row.userId}</span>
        {row.email ? <span className="text-xs font-normal text-muted-foreground">{row.email}</span> : null}
      </span>
    ),
  },
  { id: "role", header: "Role", cell: (row) => row.membershipRole ?? <span className="text-muted-foreground">Member</span> },
  { id: "status", header: "Membership", cell: (row) => <StatusBadge status={row.status} /> },
  {
    id: "account",
    header: "Account",
    cell: (row) => (row.userStatus === "suspended" ? <StatusBadge {...userStatusBadge(row.userStatus)} /> : <span className="text-muted-foreground">Active</span>),
  },
  { id: "joined", header: "Joined", mono: true, cell: (row) => formatDate(row.joinedAt) },
];

const LEDGER_COLUMNS: readonly DataTableColumn<Ledger>[] = [
  { id: "time", header: "Time", mono: true, hideable: false, cell: (row) => formatDateTime(row.createdAt) },
  { id: "kind", header: "Kind", cell: (row) => sentenceCase(row.kind) },
  { id: "amount", header: "Credits", align: "end", mono: true, cell: (row) => formatMicroCredits(row.amountMicro) },
  { id: "note", header: "Note", cell: (row) => row.note ?? <span className="text-muted-foreground">—</span> },
];

const ORDER_COLUMNS: readonly DataTableColumn<Order>[] = [
  { id: "created", header: "Created", mono: true, hideable: false, cell: (row) => formatDateTime(row.createdAt) },
  {
    id: "status",
    header: "Status",
    cell: (row) => (ORDER_STATUS_LABEL as Record<string, string>)[row.status] ?? sentenceCase(row.status),
  },
  { id: "credits", header: "Credits", align: "end", mono: true, cell: (row) => formatNumber(row.credits) },
  { id: "amount", header: "Amount", align: "end", mono: true, cell: (row) => formatCents(row.amountMinor, row.currency) },
  { id: "paid", header: "Paid", mono: true, cell: (row) => (row.paidAt ? formatDateTime(row.paidAt) : "—") },
  { id: "id", header: "Order ID", mono: true, defaultHidden: true, cell: (row) => row.id },
];

/** Refusal codes the workspace routes send, in words. */
const WORKSPACE_REFUSALS: Record<string, string> = {
  already_paused: "This workspace is already paused for another reason. That pause has to end before an admin can suspend it.",
  not_admin_suspended: "This workspace isn't suspended by an admin, so there is nothing to resume here.",
};

function WorkspaceSuspendDialog({ workspace, onClose }: { workspace: AdminWorkspaceDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const resuming = workspace.status === "paused" && workspace.pauseReason === ADMIN_WORKSPACE_PAUSE_REASON;
  const mutation = useMutation({
    mutationFn: (reason: string) => (resuming
      ? instanceAdminApi.unsuspendWorkspace(workspace.companyId, { reason })
      : instanceAdminApi.suspendWorkspace(workspace.companyId, { reason })),
    onSuccess: async (detail) => {
      queryClient.setQueryData(queryKeys.instanceAdmin.workspace(workspace.companyId), detail);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.workspace(workspace.companyId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceWorkspaces }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.auditAll }),
      ]);
      onClose();
    },
  });
  return (
    <AdminReasonDialog
      title={resuming ? `Resume ${workspace.name}?` : `Suspend ${workspace.name}?`}
      description={resuming
        ? "Lifts the admin suspension. The workspace can start new work again."
        : "Pauses the workspace and stops its running work. Members can still sign in, but no new work runs until an admin resumes it."}
      confirmLabel={resuming ? "Resume workspace" : "Suspend workspace"}
      pendingLabel={resuming ? "Resuming…" : "Suspending…"}
      destructive={!resuming}
      reasonPlaceholder={resuming ? "Why this workspace can run again" : "Why this workspace is suspended"}
      isPending={mutation.isPending}
      error={mutation.error}
      codeMessages={WORKSPACE_REFUSALS}
      onSubmit={(reason) => mutation.mutate(reason)}
      onClose={onClose}
    />
  );
}

function RunsByStatus({ runs }: { runs: Record<string, number> }) {
  const entries = useMemo(() => Object.entries(runs).filter(([, count]) => count > 0).sort(([, a], [, b]) => b - a), [runs]);
  if (entries.length === 0) return <p className="text-sm text-muted-foreground">No runs in the last 30 days. Runs show here once agents start work.</p>;
  return (
    <ul className="flex flex-wrap gap-x-6 gap-y-2" aria-label="Runs in the last 30 days by status">
      {entries.map(([status, count]) => (
        <li key={status} className="flex items-center gap-2 text-sm">
          <StatusBadge status={status} label={sentenceCase(status)} />
          <span className="font-mono tabular-nums">{formatNumber(count)}</span>
        </li>
      ))}
    </ul>
  );
}

/** People → Workspaces → one workspace: status, members, credits, orders and admin history. */
export function AdminWorkspaceDetailPage() {
  const { companyId = "" } = useParams<{ companyId: string }>();
  const { can } = useAdminPermissions();
  const [dialog, setDialog] = useState<"suspend" | "credits" | null>(null);
  const workspace = useQuery({
    queryKey: queryKeys.instanceAdmin.workspace(companyId),
    queryFn: () => instanceAdminApi.workspace(companyId),
    enabled: !!companyId,
  });
  const phasePoints = useMemo(() => (workspace.data ? requestPhasePoints(workspace.data.requestsByPhase) : []), [workspace.data]);

  if (workspace.isLoading) return <Skeleton className="h-64 w-full" />;
  if (workspace.isError || !workspace.data) {
    const description = describeError(workspace.error, { action: "load this workspace" });
    return (
      <div role="alert" className="flex flex-col items-start gap-2 rounded-md border border-border p-4">
        <p className="text-sm font-medium">{description.title}</p>
        <p className="text-sm text-muted-foreground">{description.body}</p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => workspace.refetch()}>Try again</Button>
          <Button size="sm" variant="ghost" asChild><Link to="/admin/workspaces">Back to workspaces</Link></Button>
        </div>
      </div>
    );
  }

  const detail = workspace.data;
  const paused = detail.status === "paused";
  const adminSuspended = paused && detail.pauseReason === ADMIN_WORKSPACE_PAUSE_REASON;
  const canSuspend = can("admin.workspaces.suspend");
  const totalRequests = phasePoints.reduce((sum, point) => sum + point.value, 0);

  return (
    <>
      <ResourceHeader
        title={detail.name}
        resourceId={detail.issuePrefix}
        description={<>{WORKSPACE_KIND_LABELS[detail.kind]} workspace · <span className="font-mono">{detail.companyId}</span></>}
        status={workspaceStatusBadge(detail.status, detail.pauseReason)}
        actions={(
          <>
            {can("admin.credits.adjust") ? <Button variant="outline" onClick={() => setDialog("credits")}>Adjust credits</Button> : null}
            {canSuspend && adminSuspended ? <Button variant="outline" onClick={() => setDialog("suspend")}>Resume</Button> : null}
            {canSuspend && detail.status === "active" ? <Button variant="destructive" onClick={() => setDialog("suspend")}>Suspend</Button> : null}
          </>
        )}
      />
      {adminSuspended ? (
        <InlineBanner tone="warning" title="Suspended by an admin">
          {detail.pausedAt ? <>Since <span className="font-mono">{formatDateTime(detail.pausedAt)}</span>. </> : null}
          No new work runs here until an admin resumes it. The audit below says who suspended it and why.
        </InlineBanner>
      ) : paused ? (
        <InlineBanner tone="info" title={`Paused: ${pauseReasonLabel(detail.pauseReason)}`}>
          {detail.pausedAt ? <>Since <span className="font-mono">{formatDateTime(detail.pausedAt)}</span>. </> : null}
          This pause isn't an admin suspension, so it can't be resumed here.
        </InlineBanner>
      ) : null}

      <DetailSection title="Overview">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <OverviewItem label="Owner">
            {detail.owner ? (
              can("admin.users.read")
                ? <Link to={`/admin/users/${encodeURIComponent(detail.owner.userId)}`} className="underline-offset-4 hover:underline">{detail.owner.name}</Link>
                : detail.owner.name
            ) : <span className="text-muted-foreground">No owner</span>}
            {detail.owner ? <span className="block text-xs text-muted-foreground">{detail.owner.email}</span> : null}
          </OverviewItem>
          <OverviewItem label="Created"><span className="font-mono">{formatDate(detail.createdAt)}</span></OverviewItem>
          <OverviewItem label="Credit balance"><span className="font-mono">{formatMicroCredits(detail.balanceMicro)}</span></OverviewItem>
          <OverviewItem label="Agents"><span className="font-mono">{formatNumber(detail.agentCount)}</span></OverviewItem>
          <OverviewItem label="AI cost in 30 days"><span className="font-mono">{formatCents(detail.aiCostCents30d)}</span></OverviewItem>
        </dl>
      </DetailSection>

      <DetailSection title="Requests by phase">
        {totalRequests > 0 ? (
          <BarChart title="Requests by phase" description={`${formatNumber(totalRequests)} requests in this workspace`} data={phasePoints} />
        ) : (
          <EmptyState placement="upper" message="No requests yet. They show here once someone in this workspace starts one." />
        )}
      </DetailSection>

      <DetailSection title="Runs in 30 days">
        <RunsByStatus runs={detail.runs30d} />
      </DetailSection>

      <DetailSection title="Members">
        <DataTable
          label="Members"
          columns={MEMBER_COLUMNS}
          rows={detail.members}
          rowKey={(row) => row.userId}
          rowLabel={(row) => row.name ?? row.email ?? row.userId}
          rowHref={can("admin.users.read") ? (row) => `/admin/users/${encodeURIComponent(row.userId)}` : undefined}
          density="compact"
          empty={{ message: "No members. Someone joins when they accept an invite to this workspace." }}
        />
      </DetailSection>

      <DetailSection title="Credits">
        <DataTable
          label="Recent credit changes"
          columns={LEDGER_COLUMNS}
          rows={detail.recentLedger}
          rowKey={(row) => row.id}
          density="compact"
          empty={{ message: "No credit changes yet. Purchases, usage and adjustments show here." }}
        />
      </DetailSection>

      <DetailSection title="Orders">
        <DataTable
          label="Orders"
          columns={ORDER_COLUMNS}
          rows={detail.orders}
          rowKey={(row) => row.id}
          density="compact"
          empty={{ message: "No orders yet. Credit purchases from this workspace show here." }}
        />
      </DetailSection>

      {can("admin.audit.read") ? (
        <DetailSection title="Audit">
          <ResourceAuditLog targetType="company" targetId={detail.companyId} label="Admin actions on this workspace" />
        </DetailSection>
      ) : null}

      {dialog === "suspend" ? <WorkspaceSuspendDialog workspace={detail} onClose={() => setDialog(null)} /> : null}
      {dialog === "credits" ? (
        <AdjustCreditsDialog
          workspace={{ companyId: detail.companyId, name: detail.name, balanceMicro: detail.balanceMicro }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}
