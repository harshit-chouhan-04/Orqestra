import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AdminPlanChargeRow } from "@paperclipai/shared";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { planStatusBadge, providerLabel } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { useParams } from "@/lib/router";
import { formatDate, formatDateTime, formatNumber } from "@/lib/utils";
import { WorkspaceLink } from "./AdminRequests";
import { DetailSection, OverviewItem } from "./AdminUserDetail";
import { BuyerLink, formatMoney, Muted, PageError, PAYMENT_EVENT_COLUMNS } from "./admin-money";

function chargeColumns(currency: string): DataTableColumn<AdminPlanChargeRow>[] {
  return [
    { id: "charged", header: "Charged", mono: true, hideable: false, cell: (row) => formatDateTime(row.chargedAt) },
    { id: "amount", header: "Amount", align: "end", mono: true, cell: (row) => formatMoney(row.amountMinor, currency) },
    {
      id: "refunded",
      header: "Refunded",
      align: "end",
      mono: true,
      cell: (row) => (row.refundedMinor > 0 ? formatMoney(row.refundedMinor, currency) : <Muted>—</Muted>),
    },
    { id: "credits", header: "Credits", align: "end", mono: true, cell: (row) => formatNumber(row.credits) },
  ];
}

/** Money → Orders & billing → one monthly plan: its terms, every charge and the provider's events. */
export function AdminPlanDetailPage() {
  const { subscriptionId = "" } = useParams<{ subscriptionId: string }>();
  const { can } = useAdminPermissions();
  const plan = useQuery({
    queryKey: queryKeys.instanceAdmin.subscription(subscriptionId),
    queryFn: () => instanceAdminApi.subscription(subscriptionId),
    enabled: !!subscriptionId,
  });
  const currency = plan.data?.currency ?? "";
  const columns = useMemo(() => chargeColumns(currency), [currency]);

  if (plan.isLoading) return <Skeleton className="h-64 w-full" />;
  if (plan.isError || !plan.data) {
    return <PageError error={plan.error} action="load this plan" backTo="/admin/billing" backLabel="Back to billing" onRetry={() => plan.refetch()} />;
  }

  const detail = plan.data;
  const linkWorkspaces = can("admin.workspaces.read");

  return (
    <>
      <ResourceHeader
        title={detail.planName}
        resourceId={detail.id}
        description={<>Monthly plan for <WorkspaceLink companyId={detail.companyId} name={detail.companyName} linked={linkWorkspaces} /></>}
        status={planStatusBadge(detail.status)}
      />

      <DetailSection title="Overview">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <OverviewItem label="Workspace"><WorkspaceLink companyId={detail.companyId} name={detail.companyName} linked={linkWorkspaces} /></OverviewItem>
          <OverviewItem label="Started by"><BuyerLink buyer={detail.buyer} linked={can("admin.users.read")} /></OverviewItem>
          <OverviewItem label="A month"><span className="font-mono">{formatMoney(detail.amountMinor, detail.currency)}</span></OverviewItem>
          <OverviewItem label="Credits a month"><span className="font-mono">{formatNumber(detail.credits)}</span></OverviewItem>
          <OverviewItem label="Payment provider">{providerLabel(detail.provider)}</OverviewItem>
          <OverviewItem label={detail.cancelAtPeriodEnd ? "Ends" : "Renews"}>
            {detail.currentPeriodEnd ? <span className="font-mono">{formatDate(detail.currentPeriodEnd)}</span> : <Muted>—</Muted>}
            {detail.cancelAtPeriodEnd ? <span className="block text-xs text-muted-foreground">Cancelled, ends with this month</span> : null}
          </OverviewItem>
          <OverviewItem label="Started"><span className="font-mono">{formatDateTime(detail.createdAt)}</span></OverviewItem>
        </dl>
      </DetailSection>

      <DetailSection title="Charges">
        <DataTable
          label="Plan charges"
          columns={columns}
          rows={detail.charges}
          rowKey={(row) => row.id}
          density="compact"
          empty={{ message: "No charges yet. Each monthly payment shows here once the payment provider confirms it." }}
        />
      </DetailSection>

      <DetailSection title="Provider events">
        <DataTable
          label="Provider events"
          columns={PAYMENT_EVENT_COLUMNS}
          rows={detail.events}
          rowKey={(row) => row.id}
          density="compact"
          empty={{ message: "No provider events for this plan yet." }}
        />
      </DetailSection>
    </>
  );
}
