import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, Ban, Banknote, ClipboardCheck, LifeBuoy, XCircle } from "lucide-react";
import { ADMIN_RUN_STATUS_UNSUCCESSFUL, APPROVAL_STATUSES, type AdminApprovalRow, type AdminBudgetIncidentRow, type AdminSafetySummary } from "@paperclipai/shared";
import { instanceAdminApi, type AdminApprovalFilters, type AdminBudgetIncidentFilters } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import {
  APPROVAL_STATUS_LABEL,
  APPROVAL_TYPE_LABEL,
  approvalStatusBadge,
  BUDGET_SCOPE_LABEL,
  BUDGET_THRESHOLD_LABEL,
  BUDGET_WINDOW_LABEL,
  budgetIncidentStatusBadge,
  labelFor,
} from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatCents, formatDateTime, formatNumber, relativeTime } from "@/lib/utils";
import { WorkspaceLink } from "./AdminRequests";
import { DetailSection } from "./AdminUserDetail";
import { ChoiceChips, Muted } from "./admin-money";
import { pickListed, SummaryError, usePagedTable, useUrlFilters, WORK_PAGE_SIZE } from "./admin-work";

function SafetySummaryCards({ data, canUsers, canBilling }: { data: AdminSafetySummary; canUsers: boolean; canBilling: boolean }) {
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
      <MetricCard appearance="card" icon={ClipboardCheck} value={formatNumber(data.pendingApprovals)} label="Approvals waiting"
        description={data.oldestPendingApprovalAt ? `Oldest asked ${relativeTime(data.oldestPendingApprovalAt)}` : "None waiting"} />
      <MetricCard appearance="card" icon={AlertTriangle} value={formatNumber(data.openBudgetIncidents)} label="Open budget alerts"
        description={`${formatNumber(data.openHardStops)} reached the limit`} />
      {/* Everyone who can open this page can open runs: both need admin.runs.read. */}
      <MetricCard appearance="card" icon={XCircle} value={formatNumber(data.failedRuns24h)} label="Failed or timed-out runs, 24 hours" to={`/admin/runs?status=${ADMIN_RUN_STATUS_UNSUCCESSFUL}`} />
      <MetricCard appearance="card" icon={Ban} value={formatNumber(data.suspendedUsers)} label="Suspended people"
        to={canUsers ? "/admin/users?status=suspended" : undefined} />
      {data.flaggedPaymentEvents !== null ? (
        <MetricCard appearance="card" icon={Banknote} value={formatNumber(data.flaggedPaymentEvents)} label="Payment events to check"
          to={canBilling ? "/admin/billing" : undefined} />
      ) : null}
      {/* The server sends this count only to someone who can open the reports. */}
      {data.newProblemReports !== null ? (
        <MetricCard appearance="card" icon={LifeBuoy} value={formatNumber(data.newProblemReports)} label="New problem reports" to="/admin/problem-reports?status=new" />
      ) : null}
    </div>
  );
}

function SafetySummary() {
  const { can } = useAdminPermissions();
  const summary = useQuery({ queryKey: queryKeys.instanceAdmin.safetySummary, queryFn: () => instanceAdminApi.safetySummary() });
  if (summary.isLoading) return <Skeleton className="h-24 w-full" />;
  if (summary.isError || !summary.data) return <SummaryError error={summary.error} onRetry={() => summary.refetch()} />;
  return <SafetySummaryCards data={summary.data} canUsers={can("admin.users.read")} canBilling={can("admin.billing.read")} />;
}

/* ---------------- Approvals ---------------- */

function RequestedBy({ requestedBy, linkUsers }: { requestedBy: AdminApprovalRow["requestedBy"]; linkUsers: boolean }) {
  if (!requestedBy) return <Muted>Not recorded</Muted>;
  const { kind, id, name } = requestedBy;
  if (!name) return <Muted>{kind === "agent" ? "Deleted AI worker" : "Unnamed person"}</Muted>;
  const to = kind === "agent" ? `/admin/runs?agentId=${encodeURIComponent(id)}` : linkUsers ? `/admin/users/${encodeURIComponent(id)}` : null;
  return (
    <span className="flex flex-col">
      {to ? <Link to={to} className="underline-offset-4 hover:underline">{name}</Link> : <span>{name}</span>}
      <span className="text-xs text-muted-foreground">{kind === "agent" ? "AI worker" : "Person"}</span>
    </span>
  );
}

function approvalColumns(linkWorkspaces: boolean, linkUsers: boolean): DataTableColumn<AdminApprovalRow>[] {
  return [
    { id: "type", header: "Asks to", hideable: false, cell: (row) => labelFor(APPROVAL_TYPE_LABEL, row.type) },
    { id: "status", header: "Status", cell: (row) => <StatusBadge {...approvalStatusBadge(row.status)} /> },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceLink companyId={row.companyId} name={row.companyName} linked={linkWorkspaces} /> },
    { id: "requestedBy", header: "Asked by", cell: (row) => <RequestedBy requestedBy={row.requestedBy} linkUsers={linkUsers} /> },
    { id: "created", header: "Asked", mono: true, cell: (row) => formatDateTime(row.createdAt) },
    { id: "decided", header: "Decided", mono: true, cell: (row) => (row.decidedAt ? formatDateTime(row.decidedAt) : <Muted>Not yet</Muted>) },
  ];
}

const APPROVAL_FILTERS = [...APPROVAL_STATUSES, "all"] as const;
type ApprovalFilter = (typeof APPROVAL_FILTERS)[number];
const APPROVAL_CHOICES: ReadonlyArray<{ value: ApprovalFilter; label: string }> = APPROVAL_FILTERS.map((value) => ({
  value,
  label: value === "all" ? "All" : labelFor(APPROVAL_STATUS_LABEL, value),
}));

function Approvals() {
  const { can } = useAdminPermissions();
  const { searchParams, set } = useUrlFilters();
  const status = pickListed(searchParams.get("status"), APPROVAL_FILTERS) ?? "pending";
  const linkWorkspaces = can("admin.workspaces.read");
  const linkUsers = can("admin.users.read");
  const columns = useMemo(() => approvalColumns(linkWorkspaces, linkUsers), [linkWorkspaces, linkUsers]);
  const filters: AdminApprovalFilters = { status };
  const table = usePagedTable<AdminApprovalRow>(
    queryKeys.instanceAdmin.approvals(filters as Record<string, string | undefined>),
    (cursor) => instanceAdminApi.approvals(filters, cursor, WORK_PAGE_SIZE),
  );
  return (
    <DetailSection title="Approvals">
      <DataTable
        {...table}
        label="Approvals"
        columns={columns}
        rowKey={(row) => row.id}
        errorAction="load the approvals"
        filters={<ChoiceChips label="Status" value={status} options={APPROVAL_CHOICES} onChange={(value) => set("status", value === "pending" ? undefined : value)} />}
        empty={status === "pending"
          ? { message: "No approvals are waiting. One shows here when a workspace has to decide something, such as hiring an AI worker." }
          : status === "all"
            ? { message: "No approvals yet. One shows here when a workspace has to decide something, such as hiring an AI worker." }
            : { message: "No approvals have this status.", action: "Show all approvals", onAction: () => set("status", "all") }}
      />
    </DetailSection>
  );
}

/* ---------------- Budget incidents ---------------- */

/** An amount in its metric's unit. `billed_cents`, the only metric today, is US cents; another one shows as a plain number. */
export function formatBudgetAmount(amount: number, metric: string): string {
  return metric === "billed_cents" ? formatCents(amount) : formatNumber(amount);
}

function incidentColumns(linkWorkspaces: boolean): DataTableColumn<AdminBudgetIncidentRow>[] {
  return [
    {
      id: "scope",
      header: "Budget of",
      hideable: false,
      cell: (row) => (
        <span className="flex flex-col">
          <span>{row.scopeName ?? `Deleted ${labelFor(BUDGET_SCOPE_LABEL, row.scopeType)}`}</span>
          <span className="text-xs text-muted-foreground">{labelFor(BUDGET_SCOPE_LABEL, row.scopeType)}</span>
        </span>
      ),
    },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceLink companyId={row.companyId} name={row.companyName} linked={linkWorkspaces} /> },
    { id: "threshold", header: "What happened", cell: (row) => labelFor(BUDGET_THRESHOLD_LABEL, row.thresholdType) },
    { id: "observed", header: "Spent", align: "end", mono: true, cell: (row) => formatBudgetAmount(row.amountObserved, row.metric) },
    { id: "limit", header: "Budget", align: "end", mono: true, cell: (row) => formatBudgetAmount(row.amountLimit, row.metric) },
    { id: "window", header: "Period", cell: (row) => labelFor(BUDGET_WINDOW_LABEL, row.windowKind) },
    { id: "status", header: "Status", cell: (row) => <StatusBadge {...budgetIncidentStatusBadge(row.status)} /> },
    { id: "created", header: "Raised", mono: true, cell: (row) => formatDateTime(row.createdAt) },
    { id: "resolved", header: "Closed", mono: true, defaultHidden: true, cell: (row) => (row.resolvedAt ? formatDateTime(row.resolvedAt) : <Muted>Not yet</Muted>) },
  ];
}

const INCIDENT_FILTERS = ["open", "all"] as const;
const INCIDENT_CHOICES: ReadonlyArray<{ value: (typeof INCIDENT_FILTERS)[number]; label: string }> = [
  { value: "open", label: "Open" },
  { value: "all", label: "All" },
];

function BudgetIncidents() {
  const { can } = useAdminPermissions();
  const { searchParams, set } = useUrlFilters();
  const status = pickListed(searchParams.get("budgets"), INCIDENT_FILTERS) ?? "open";
  const linkWorkspaces = can("admin.workspaces.read");
  const columns = useMemo(() => incidentColumns(linkWorkspaces), [linkWorkspaces]);
  const filters: AdminBudgetIncidentFilters = { status };
  const table = usePagedTable<AdminBudgetIncidentRow>(
    queryKeys.instanceAdmin.budgetIncidents(filters as Record<string, string | undefined>),
    (cursor) => instanceAdminApi.budgetIncidents(filters, cursor, WORK_PAGE_SIZE),
  );
  return (
    <DetailSection title="Budget alerts">
      <DataTable
        {...table}
        label="Budget alerts"
        columns={columns}
        rowKey={(row) => row.id}
        density="compact"
        errorAction="load the budget alerts"
        filters={<ChoiceChips label="Show" value={status} options={INCIDENT_CHOICES} onChange={(value) => set("budgets", value === "open" ? undefined : value)} />}
        empty={status === "open"
          ? { message: "No budget alerts are open. One shows here when spending passes a budget's warning level or limit." }
          : { message: "No budget alerts yet. One shows here when spending passes a budget's warning level or limit." }}
      />
    </DetailSection>
  );
}

/** Governance → Approvals & safety: what waits for a decision and what hit a limit. Read-only. */
export function AdminSafetyPage() {
  return (
    <>
      <ResourceHeader title="Approvals & safety"
        description="What waits for a decision and which budgets hit a limit, across every workspace. Read-only: decisions are made in the workspace." />
      <SafetySummary />
      <Approvals />
      <BudgetIncidents />
    </>
  );
}
