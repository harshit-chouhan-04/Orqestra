import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminUserDetail, AdminUserSession, AdminUserWorkspace } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { AdminReasonDialog } from "@/components/AdminReasonDialog";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { InlineBanner } from "@/components/InlineBanner";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { WORKSPACE_KIND_LABELS, signInMethodLabel, userStatusBadge, workspaceStatusBadge } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";
import { formatCents, formatDate, formatDateTime, formatNumber } from "@/lib/utils";
import { ResourceAuditLog } from "./AdminAudit";
import { LastActive, RoleBadges } from "./AdminUsers";

/** A label and value row in a resource overview. */
export function OverviewItem({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="text-sm">{children}</dd>
    </div>
  );
}

export function DetailSection({ title, children }: { title: string; children: ReactNode }) {
  const id = `section-${title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  return (
    <section aria-labelledby={id} className="flex flex-col gap-3">
      <h2 id={id} className="text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

const WORKSPACE_COLUMNS: readonly DataTableColumn<AdminUserWorkspace>[] = [
  {
    id: "workspace",
    header: "Workspace",
    hideable: false,
    cell: (row) => (
      <span className="flex flex-col">
        <span>{row.name}</span>
        <span className="text-xs font-normal text-muted-foreground">
          {WORKSPACE_KIND_LABELS[row.kind]} · <span className="font-mono">{row.issuePrefix}</span>
        </span>
      </span>
    ),
  },
  { id: "status", header: "Status", cell: (row) => <StatusBadge {...workspaceStatusBadge(row.status)} /> },
  { id: "role", header: "Role", cell: (row) => row.membershipRole ?? <span className="text-muted-foreground">Member</span> },
  { id: "membership", header: "Membership", cell: (row) => <StatusBadge status={row.membershipStatus} /> },
  { id: "joined", header: "Joined", mono: true, cell: (row) => formatDate(row.joinedAt) },
];

/** Session metadata only: never the token, never the IP address. */
const SESSION_COLUMNS: readonly DataTableColumn<AdminUserSession>[] = [
  {
    id: "device",
    header: "Device",
    hideable: false,
    cell: (row) => (
      <span className="flex flex-wrap items-center gap-2">
        {row.device ?? <span className="text-muted-foreground">Unknown device</span>}
        {row.current ? <Badge variant="secondary">This session</Badge> : null}
      </span>
    ),
  },
  { id: "started", header: "Started", mono: true, cell: (row) => formatDateTime(row.createdAt) },
  { id: "refreshed", header: "Last refreshed", mono: true, cell: (row) => formatDateTime(row.updatedAt) },
  { id: "expires", header: "Expires", mono: true, cell: (row) => formatDateTime(row.expiresAt) },
];

function creditPurchasesText(purchases: AdminUserDetail["creditPurchases"]): string {
  if (purchases.count === 0) return "None";
  const amount = purchases.currency ? formatCents(purchases.amountMinor, purchases.currency) : formatNumber(purchases.amountMinor);
  return `${formatNumber(purchases.count)} ${purchases.count === 1 ? "order" : "orders"} · ${amount}`;
}

/** Who suspended the person, when, and why. */
export function SuspensionBanner({ suspension }: { suspension: NonNullable<AdminUserDetail["suspension"]> }) {
  return (
    <InlineBanner tone="warning" title="This account is suspended">
      <p>
        Suspended <span className="font-mono">{formatDateTime(suspension.suspendedAt)}</span>
        {suspension.suspendedBy ? <> by {suspension.suspendedBy.name ?? <span className="font-mono">{suspension.suspendedBy.id}</span>}</> : null}.
        They can't sign in. Their workspaces keep running.
      </p>
      <p>Reason: {suspension.reason}</p>
    </InlineBanner>
  );
}

function UserSuspendDialog({ user, onClose }: { user: AdminUserDetail; onClose: () => void }) {
  const queryClient = useQueryClient();
  const suspending = user.status !== "suspended";
  const mutation = useMutation({
    mutationFn: (reason: string) => (suspending
      ? instanceAdminApi.suspendUser(user.id, { reason })
      : instanceAdminApi.unsuspendUser(user.id, { reason })),
    onSuccess: async (detail) => {
      queryClient.setQueryData(queryKeys.instanceAdmin.user(user.id), detail);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.user(user.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.usersAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.peopleSummary }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.auditAll }),
      ]);
      onClose();
    },
  });
  const name = user.name || user.email;
  return (
    <AdminReasonDialog
      title={suspending ? `Suspend ${name}?` : `Unsuspend ${name}?`}
      description={suspending
        ? "Signs them out everywhere and blocks sign-in. Their workspaces keep running."
        : "They can sign in again. Sessions ended by the suspension stay ended."}
      confirmLabel={suspending ? "Suspend account" : "Unsuspend account"}
      pendingLabel={suspending ? "Suspending…" : "Unsuspending…"}
      destructive={suspending}
      reasonPlaceholder={suspending ? "Why this account is suspended" : "Why this account can sign in again"}
      isPending={mutation.isPending}
      error={mutation.error}
      onSubmit={(reason) => mutation.mutate(reason)}
      onClose={onClose}
    />
  );
}

/** People → Users → one person: account, workspaces, sessions and admin history. */
export function AdminUserDetailPage() {
  const { userId = "" } = useParams<{ userId: string }>();
  const { can } = useAdminPermissions();
  const [dialogOpen, setDialogOpen] = useState(false);
  const user = useQuery({ queryKey: queryKeys.instanceAdmin.user(userId), queryFn: () => instanceAdminApi.user(userId), enabled: !!userId });

  if (user.isLoading) return <Skeleton className="h-64 w-full" />;
  if (user.isError || !user.data) {
    const description = describeError(user.error, { action: "load this person" });
    return (
      <div role="alert" className="flex flex-col items-start gap-2 rounded-md border border-border p-4">
        <p className="text-sm font-medium">{description.title}</p>
        <p className="text-sm text-muted-foreground">{description.body}</p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => user.refetch()}>Try again</Button>
          <Button size="sm" variant="ghost" asChild><Link to="/admin/users">Back to users</Link></Button>
        </div>
      </div>
    );
  }

  const detail = user.data;
  const suspended = detail.status === "suspended";
  return (
    <>
      <ResourceHeader
        title={detail.name || detail.email}
        resourceId={detail.id}
        status={userStatusBadge(detail.status)}
        actions={can("admin.users.suspend") ? (
          <Button variant={suspended ? "outline" : "destructive"} onClick={() => setDialogOpen(true)}>
            {suspended ? "Unsuspend" : "Suspend"}
          </Button>
        ) : null}
      />
      {detail.suspension ? <SuspensionBanner suspension={detail.suspension} /> : null}

      <DetailSection title="Overview">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <OverviewItem label="Email">
            {detail.email}{" "}
            <span className="text-muted-foreground">{detail.emailVerified ? "· Verified" : "· Not verified"}</span>
          </OverviewItem>
          <OverviewItem label="Joined"><span className="font-mono">{formatDate(detail.createdAt)}</span></OverviewItem>
          <OverviewItem label="Last active"><LastActive at={detail.lastActiveAt} /></OverviewItem>
          <OverviewItem label="Sign-in methods">
            {detail.signInMethods.length ? detail.signInMethods.map(signInMethodLabel).join(", ") : "—"}
          </OverviewItem>
          <OverviewItem label="Admin roles"><RoleBadges roles={detail.instanceRoles} /></OverviewItem>
          <OverviewItem label="Requests in 30 days"><span className="font-mono">{formatNumber(detail.requestsCreated30d)}</span></OverviewItem>
          <OverviewItem label="AI cost in 30 days"><span className="font-mono">{formatCents(detail.aiCostCents30d)}</span></OverviewItem>
          <OverviewItem label="Credit purchases"><span className="font-mono">{creditPurchasesText(detail.creditPurchases)}</span></OverviewItem>
        </dl>
      </DetailSection>

      <DetailSection title="Workspaces">
        <DataTable
          label="Workspaces"
          columns={WORKSPACE_COLUMNS}
          rows={detail.workspaces}
          rowKey={(row) => row.companyId}
          rowLabel={(row) => row.name}
          rowHref={can("admin.workspaces.read") ? (row) => `/admin/workspaces/${encodeURIComponent(row.companyId)}` : undefined}
          density="compact"
          empty={{ message: "Not in any workspace. A personal workspace is made the first time they sign in." }}
        />
      </DetailSection>

      <DetailSection title="Sessions">
        <DataTable
          label="Sessions"
          columns={SESSION_COLUMNS}
          rows={detail.sessions}
          rowKey={(row) => row.id}
          density="compact"
          empty={{ message: suspended ? "No sessions. Suspension signed them out everywhere." : "No active sessions. One starts when they sign in." }}
        />
      </DetailSection>

      {can("admin.audit.read") ? (
        <DetailSection title="Audit">
          <ResourceAuditLog targetType="user" targetId={detail.id} label="Admin actions on this person" />
        </DetailSection>
      ) : null}

      {dialogOpen ? <UserSuspendDialog user={detail} onClose={() => setDialogOpen(false)} /> : null}
    </>
  );
}
