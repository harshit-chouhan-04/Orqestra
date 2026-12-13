import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { AdminLedgerEntryRow } from "@paperclipai/shared";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { InlineBanner } from "@/components/InlineBanner";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { labelFor, LEDGER_KIND_LABEL, orderStatusBadge, providerLabel } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { useParams } from "@/lib/router";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { isRefundable, RefundDialog } from "./AdminBilling";
import { WorkspaceLink } from "./AdminRequests";
import { DetailSection, OverviewItem } from "./AdminUserDetail";
import { BuyerLink, formatCredits, formatMoney, Muted, PageError, PAYMENT_EVENT_COLUMNS } from "./admin-money";

export const LEDGER_COLUMNS: readonly DataTableColumn<AdminLedgerEntryRow>[] = [
  { id: "kind", header: "Entry", hideable: false, cell: (row) => labelFor(LEDGER_KIND_LABEL, row.kind) },
  { id: "credits", header: "Credits", align: "end", mono: true, cell: (row) => formatCredits(row.credits, true) },
  { id: "note", header: "Note", cell: (row) => row.note ?? <Muted>—</Muted> },
  { id: "when", header: "When", mono: true, cell: (row) => formatDateTime(row.createdAt) },
];

/** Money → Orders & billing → one order: who bought what, what the provider said, and the credits it moved. */
export function AdminOrderDetailPage() {
  const { orderId = "" } = useParams<{ orderId: string }>();
  const { can } = useAdminPermissions();
  const [refunding, setRefunding] = useState(false);
  const [refunded, setRefunded] = useState(false);
  const order = useQuery({
    queryKey: queryKeys.instanceAdmin.order(orderId),
    queryFn: () => instanceAdminApi.order(orderId),
    enabled: !!orderId,
  });
  useEffect(() => { setRefunding(false); setRefunded(false); }, [orderId]);

  if (order.isLoading) return <Skeleton className="h-64 w-full" />;
  if (order.isError || !order.data) {
    return <PageError error={order.error} action="load this order" backTo="/admin/billing" backLabel="Back to orders" onRetry={() => order.refetch()} />;
  }

  const detail = order.data;
  const money = (minor: number) => formatMoney(minor, detail.currency);
  const showRefund = detail.canRefund && can("admin.billing.refund") && isRefundable(detail);

  return (
    <>
      <ResourceHeader
        title={detail.packName}
        resourceId={detail.id}
        description={<>Bought for <WorkspaceLink companyId={detail.companyId} name={detail.companyName} linked={can("admin.workspaces.read")} /></>}
        status={orderStatusBadge(detail.status)}
        actions={showRefund ? <Button variant="destructive" onClick={() => { setRefunded(false); setRefunding(true); }}>Refund</Button> : undefined}
      />

      {refunded ? (
        <InlineBanner tone="info" title="Refund requested">
          The payment provider is returning the money. The status and credit ledger update here once it confirms.
        </InlineBanner>
      ) : null}

      <DetailSection title="Overview">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <OverviewItem label="Workspace"><WorkspaceLink companyId={detail.companyId} name={detail.companyName} linked={can("admin.workspaces.read")} /></OverviewItem>
          <OverviewItem label="Bought by"><BuyerLink buyer={detail.buyer} linked={can("admin.users.read")} /></OverviewItem>
          <OverviewItem label="Amount"><span className="font-mono">{money(detail.amountMinor)}</span></OverviewItem>
          <OverviewItem label="Refunded">
            {detail.refundedMinor > 0 ? <span className="font-mono">{money(detail.refundedMinor)}</span> : <Muted>Nothing refunded</Muted>}
          </OverviewItem>
          <OverviewItem label="Credits"><span className="font-mono">{formatNumber(detail.credits)}</span></OverviewItem>
          <OverviewItem label="Payment provider">{providerLabel(detail.provider)}</OverviewItem>
          <OverviewItem label="Created"><span className="font-mono">{formatDateTime(detail.createdAt)}</span></OverviewItem>
          <OverviewItem label="Paid">{detail.paidAt ? <span className="font-mono">{formatDateTime(detail.paidAt)}</span> : <Muted>Not paid</Muted>}</OverviewItem>
        </dl>
      </DetailSection>

      <InlineBanner tone="info" icon={false} compact>
        Provider events show what happened and when. Their payloads, card and bank details are not shown in the admin console.
      </InlineBanner>

      <DetailSection title="Provider events">
        <DataTable
          label="Provider events"
          columns={PAYMENT_EVENT_COLUMNS}
          rows={detail.events}
          rowKey={(row) => row.id}
          density="compact"
          empty={{ message: "No provider events for this order. Events show here once the payment provider reports a payment or refund." }}
        />
      </DetailSection>

      <DetailSection title="Credit ledger">
        <DataTable
          label="Credit ledger"
          columns={LEDGER_COLUMNS}
          rows={detail.ledger}
          rowKey={(row) => row.id}
          density="compact"
          empty={{ message: "No credits moved for this order. Credits are added once the payment is confirmed." }}
        />
      </DetailSection>

      {refunding ? (
        <RefundDialog
          order={detail}
          onClose={() => setRefunding(false)}
          onRefunded={() => { setRefunded(true); void order.refetch(); }}
        />
      ) : null}
    </>
  );
}
