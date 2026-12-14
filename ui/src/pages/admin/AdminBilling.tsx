import { useId, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Banknote, CalendarCheck, Repeat, Search, ShoppingCart, Undo2, Wallet } from "lucide-react";
import {
  ADMIN_ORDER_STATUSES,
  type AdminMoneyTotals,
  type AdminOrderRow,
  type AdminOrderStatus,
  type AdminOrderSummary,
  type InstancePaymentEventRow,
} from "@paperclipai/shared";
import { billingApi } from "@/api/billing";
import { describeError } from "@/api/errors";
import { instanceAdminApi, type AdminOrderFilters } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { FilterBar, type FilterValue } from "@/components/FilterBar";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { ORDER_STATUS_LABEL, orderStatusBadge, planStatusBadge, providerLabel } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { WorkspaceLink } from "./AdminRequests";
import { BuyerLink, changeVsPrevious, ChoiceChips, currencySymbol, formatMoney } from "./admin-money";
import { pickListed, SummaryError, useDebouncedUrlSearch, useUrlFilters, WORK_PAGE_SIZE } from "./admin-work";

export { ORDER_STATUS_LABEL };

/** Rupees from paise. Kept for older callers; new code uses `formatMoney` with the row's currency. */
export function formatRupees(amountMinor: number): string {
  return formatMoney(amountMinor, "INR");
}

/* ---------------- Summary strip ---------------- */

function totalsByCurrency(current: AdminMoneyTotals[], previous: AdminMoneyTotals[]) {
  const currencies = [...new Set([...current, ...previous].map((item) => item.currency))].sort();
  const empty = (currency: string): AdminMoneyTotals => ({ currency, grossMinor: 0, refundedMinor: 0, netMinor: 0, paidOrders: 0, planCharges: 0 });
  return currencies.map((currency) => ({
    currency,
    now: current.find((item) => item.currency === currency) ?? empty(currency),
    before: previous.find((item) => item.currency === currency) ?? empty(currency),
  }));
}

/** Gross, refunded and net for each currency, against the period before. Currencies are never added together. */
export function MoneyTotalsCards({ current, previous }: { current: AdminMoneyTotals[]; previous: AdminMoneyTotals[] }) {
  const rows = totalsByCurrency(current, previous);
  const multiple = rows.length > 1;
  return (
    <>
      {rows.map(({ currency, now, before }) => (
        <div key={currency} className="grid grid-cols-1 gap-3 sm:grid-cols-3" data-currency={currency}>
          <MetricCard appearance="card" icon={Wallet} value={formatMoney(now.grossMinor, currency)}
            label={multiple ? `Gross in ${currency}` : "Gross"} description={changeVsPrevious(now.grossMinor, before.grossMinor)} />
          <MetricCard appearance="card" icon={Undo2} value={formatMoney(now.refundedMinor, currency)}
            label={multiple ? `Refunded in ${currency}` : "Refunded"} description={changeVsPrevious(now.refundedMinor, before.refundedMinor)} />
          <MetricCard appearance="card" icon={Banknote} value={formatMoney(now.netMinor, currency)}
            label={multiple ? `Net in ${currency}` : "Net"} description={changeVsPrevious(now.netMinor, before.netMinor)} />
        </div>
      ))}
    </>
  );
}

export function OrderSummaryCards({ data }: { data: AdminOrderSummary }) {
  const paidOrders = data.totals.reduce((sum, item) => sum + item.paidOrders, 0);
  const planCharges = data.totals.reduce((sum, item) => sum + item.planCharges, 0);
  const previousPaidOrders = data.previousTotals.reduce((sum, item) => sum + item.paidOrders, 0);
  const previousPlanCharges = data.previousTotals.reduce((sum, item) => sum + item.planCharges, 0);
  return (
    <section aria-label="Money in this range" className="flex flex-col gap-3">
      {data.totals.length + data.previousTotals.length === 0 ? (
        <p className="text-sm text-muted-foreground">No money came in during this range. Paid orders and plan charges show here; pick a longer range to look further back.</p>
      ) : <MoneyTotalsCards current={data.totals} previous={data.previousTotals} />}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricCard appearance="card" icon={ShoppingCart} value={formatNumber(paidOrders)} label="Paid orders" description={changeVsPrevious(paidOrders, previousPaidOrders)} />
        <MetricCard appearance="card" icon={Repeat} value={formatNumber(planCharges)} label="Plan charges" description={changeVsPrevious(planCharges, previousPlanCharges)} />
        <MetricCard appearance="card" icon={CalendarCheck} value={formatNumber(data.activePlans)} label="Active plans" description="Right now" />
        <MetricCard appearance="card" icon={AlertTriangle} value={formatNumber(data.flaggedEvents)} label="Payment events to check"
          description={data.flaggedEvents ? "Listed under Needs a look" : "Nothing needs a look"} />
      </div>
    </section>
  );
}

function OrderSummary({ range }: { range: DateRangeValue }) {
  const key = { from: range.from, to: range.to };
  const summary = useQuery({
    queryKey: queryKeys.instanceAdmin.orderSummary(key),
    queryFn: () => instanceAdminApi.orderSummary(key),
  });
  if (summary.isLoading) return <Skeleton className="h-32 w-full" />;
  if (summary.isError || !summary.data) return <SummaryError error={summary.error} onRetry={() => summary.refetch()} />;
  return <OrderSummaryCards data={summary.data} />;
}

/* ---------------- Monthly plans ---------------- */

/** Monthly plans across every workspace, newest first. Shows nothing until someone starts one. */
export function CreditPlans() {
  const plans = useQuery({ queryKey: queryKeys.instanceCreditSubscriptions, queryFn: () => billingApi.subscriptions() });
  if (plans.isLoading) return <Skeleton className="h-24 w-full" />;
  if (plans.isError) {
    return (
      <div role="alert" className="space-y-2">
        <p className="text-sm text-destructive">The monthly plans didn't load: {describeError(plans.error).body}</p>
        <Button size="sm" variant="outline" onClick={() => plans.refetch()}>Try again</Button>
      </div>
    );
  }
  const rows = plans.data?.subscriptions ?? [];
  if (!rows.length) return null;
  return (
    <section className="space-y-2" aria-labelledby="admin-monthly-plans">
      <h2 id="admin-monthly-plans" className="text-sm font-semibold">Monthly plans</h2>
      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full text-sm">
          <thead className="bg-muted/50 text-left text-muted-foreground">
            <tr>
              <th scope="col" className="px-4 py-2 font-medium">Plan</th>
              <th scope="col" className="px-4 py-2 font-medium">Workspace</th>
              <th scope="col" className="px-4 py-2 text-right font-medium">A month</th>
              <th scope="col" className="px-4 py-2 text-right font-medium">Credits</th>
              <th scope="col" className="px-4 py-2 font-medium">Status</th>
              <th scope="col" className="px-4 py-2 font-medium">Renews or ends</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {rows.map((row) => (
              <tr key={row.subscriptionId}>
                <td className="px-4 py-3">
                  <Link to={`/admin/billing/plans/${encodeURIComponent(row.subscriptionId)}`} className="font-medium underline-offset-4 hover:underline">
                    {row.planName}
                  </Link>
                </td>
                <td className="px-4 py-3">
                  <div>{row.companyName}</div>
                  <div className="text-xs text-muted-foreground">{row.buyerEmail ?? "—"}</div>
                </td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">{formatMoney(row.amountMinor, row.currency)}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">{formatNumber(row.credits)}</td>
                <td className="px-4 py-3">
                  {planStatusBadge(row.status).label}
                  {row.cancelAtPeriodEnd && row.status === "active" ? <div className="text-xs text-muted-foreground">Cancelled, ends with this month</div> : null}
                </td>
                <td className="px-4 py-3 text-muted-foreground">{row.currentPeriodEnd ? new Date(row.currentPeriodEnd).toLocaleDateString() : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/* ---------------- Refund ---------------- */

/** The refund amount in minor units from the amount as typed, or null when it isn't a usable amount up to `leftMinor`. */
export function refundAmountMinor(typed: string, leftMinor: number): number | null {
  const value = Math.round(Number(typed) * 100);
  return typed.trim() !== "" && Number.isFinite(value) && value > 0 && value <= leftMinor ? value : null;
}

/** What the refund dialog needs to know about an order. */
export interface RefundTarget {
  id: string;
  packName: string;
  companyName: string;
  credits: number;
  amountMinor: number;
  refundedMinor: number;
  currency: string;
  provider: string;
}

/** Whether an order has money left to refund. */
export function isRefundable(order: Pick<AdminOrderRow, "status" | "amountMinor" | "refundedMinor">): boolean {
  return (order.status === "paid" || order.status === "partly_refunded") && order.amountMinor > order.refundedMinor;
}

export function RefundDialog({ order, onClose, onRefunded }: { order: RefundTarget; onClose: () => void; onRefunded?: () => void }) {
  const queryClient = useQueryClient();
  const idPrefix = useId();
  const leftMinor = order.amountMinor - order.refundedMinor;
  const [amount, setAmount] = useState(String(leftMinor / 100));
  const [note, setNote] = useState("");
  const amountMinor = refundAmountMinor(amount, leftMinor);
  const money = (minor: number) => formatMoney(minor, order.currency);
  const refund = useMutation({
    mutationFn: () => billingApi.refund(order.id, { amountMinor: amountMinor!, note: note.trim() }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceCreditOrders }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.ordersAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.orderSummaryAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.order(order.id) }),
      ]);
      onRefunded?.();
      onClose();
    },
  });
  const canSubmit = amountMinor !== null && note.trim() !== "";
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !refund.isPending) onClose(); }}>
      <DialogContent>
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); if (canSubmit) refund.mutate(); }}>
          <DialogHeader>
            <DialogTitle>Refund {order.packName} for {order.companyName}</DialogTitle>
            <DialogDescription>
              Up to {money(leftMinor)} can be refunded. {providerLabel(order.provider)} returns the money; when it confirms, the refunded share
              of the {formatNumber(order.credits)} credits is removed, even if the balance goes below zero.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-amount`}>Amount ({currencySymbol(order.currency)})</Label>
            <Input id={`${idPrefix}-amount`} type="number" min="0.01" step="0.01" className="font-mono" value={amount}
              onChange={(event) => setAmount(event.target.value)} />
            {amount.trim() !== "" && amountMinor === null ? (
              <p className="text-xs text-destructive">Enter an amount up to {money(leftMinor)}.</p>
            ) : null}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-note`}>Note</Label>
            <Input id={`${idPrefix}-note`} value={note} maxLength={500}
              onChange={(event) => setNote(event.target.value)} placeholder="Why this order is refunded" />
          </div>
          {refund.isError ? <p role="alert" className="text-sm text-destructive">{describeError(refund.error).body}</p> : null}
          <DialogFooter className="sm:items-center sm:justify-between">
            <Button type="button" variant="ghost" onClick={onClose} disabled={refund.isPending}>Cancel</Button>
            <Button type="submit" variant="destructive" disabled={!canSubmit || refund.isPending}>
              {refund.isPending ? "Refunding…" : amountMinor ? `Refund ${money(amountMinor)}` : "Refund"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/* ---------------- Flagged events ---------------- */

const FLAG_LABEL: Record<InstancePaymentEventRow["outcome"], string> = {
  amount_mismatch: "The amount didn't match; no credits changed",
  unmatched_refund: "A refund for a payment Orqestra doesn't know",
  refund_failed: "The payment provider couldn't make a refund",
};

/** Provider events where the money and the credits may not agree. Shows nothing while there are none. */
export function FlaggedPaymentEvents() {
  const events = useQuery({ queryKey: queryKeys.instanceFlaggedPaymentEvents, queryFn: () => billingApi.flaggedEvents() });
  if (events.isLoading) return null;
  if (events.isError) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-destructive">Payment events that need a look didn't load: {describeError(events.error).body}</span>
        <Button size="sm" variant="outline" onClick={() => events.refetch()}>Try again</Button>
      </div>
    );
  }
  const rows = events.data?.events ?? [];
  if (!rows.length) return null;
  return (
    <section className="space-y-2" aria-labelledby="admin-flagged-payments">
      <h2 id="admin-flagged-payments" className="text-sm font-semibold">Needs a look</h2>
      <p className="text-sm text-muted-foreground">
        Check each one in the payment provider's dashboard. Fix the balance with Adjust credits on the Workspaces page if needed.
      </p>
      <ul className="divide-y divide-border rounded-md border border-border">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm">
            <span>
              <span className="font-medium">{FLAG_LABEL[row.outcome] ?? "Needs a look"}</span>
              <span className="text-muted-foreground"> · {row.companyName ?? "No workspace"}</span>
              {row.orderId ? (
                <> · <Link to={`/admin/billing/orders/${encodeURIComponent(row.orderId)}`} className="underline-offset-4 hover:underline">Open order</Link></>
              ) : null}
            </span>
            <span className="font-mono text-xs text-muted-foreground">
              {row.type} · {row.providerEventId} · {new Date(row.receivedAt).toLocaleString()}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ---------------- Orders table ---------------- */

function orderColumns(linkWorkspaces: boolean, linkUsers: boolean): DataTableColumn<AdminOrderRow>[] {
  return [
    { id: "pack", header: "Order", hideable: false, cell: (row) => row.packName },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceLink companyId={row.companyId} name={row.companyName} linked={linkWorkspaces} /> },
    { id: "buyer", header: "Bought by", cell: (row) => <BuyerLink buyer={row.buyer} linked={linkUsers} /> },
    {
      id: "amount",
      header: "Amount",
      align: "end",
      mono: true,
      cell: (row) => (
        <>
          {formatMoney(row.amountMinor, row.currency)}
          {row.refundedMinor > 0 ? <span className="block text-xs text-muted-foreground">−{formatMoney(row.refundedMinor, row.currency)} refunded</span> : null}
        </>
      ),
    },
    { id: "credits", header: "Credits", align: "end", mono: true, cell: (row) => formatNumber(row.credits) },
    { id: "status", header: "Status", cell: (row) => <StatusBadge {...orderStatusBadge(row.status)} /> },
    { id: "provider", header: "Provider", cell: (row) => providerLabel(row.provider) },
    { id: "created", header: "Created", mono: true, cell: (row) => formatDateTime(row.createdAt) },
    { id: "paid", header: "Paid", mono: true, defaultHidden: true, cell: (row) => (row.paidAt ? formatDateTime(row.paidAt) : <span className="text-muted-foreground">Not paid</span>) },
    { id: "id", header: "Order ID", mono: true, defaultHidden: true, cell: (row) => row.id },
  ];
}

const STATUS_CHOICES: ReadonlyArray<{ value: AdminOrderStatus | "all"; label: string }> = [
  { value: "all", label: "All" },
  ...ADMIN_ORDER_STATUSES.map((status) => ({ value: status, label: ORDER_STATUS_LABEL[status] })),
];

/** Credit orders across every workspace, newest first, searched and paged on the server. */
export function AdminOrdersTable({ range, canRefund }: { range: DateRangeValue; canRefund: boolean }) {
  const searchId = useId();
  const { can } = useAdminPermissions();
  const { searchParams, set, clear } = useUrlFilters();
  const urlQuery = searchParams.get("q") ?? "";
  const status = pickListed(searchParams.get("status"), ADMIN_ORDER_STATUSES);
  const companyId = searchParams.get("companyId") ?? undefined;
  const [draft, setDraft] = useDebouncedUrlSearch(urlQuery, set);
  const [refunding, setRefunding] = useState<AdminOrderRow | null>(null);
  const linkWorkspaces = can("admin.workspaces.read");
  const linkUsers = can("admin.users.read");
  const columns = useMemo(() => orderColumns(linkWorkspaces, linkUsers), [linkWorkspaces, linkUsers]);

  const filters = useMemo<AdminOrderFilters>(
    () => ({ query: urlQuery || undefined, status, companyId, from: range.from, to: range.to }),
    [urlQuery, status, companyId, range],
  );
  const orders = useInfiniteQuery({
    queryKey: queryKeys.instanceAdmin.orders(filters as Record<string, string | undefined>),
    queryFn: ({ pageParam }) => instanceAdminApi.orders(filters, pageParam, WORK_PAGE_SIZE),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = useMemo(() => orders.data?.pages.flatMap((page) => page.items), [orders.data]);
  const chips = useMemo<FilterValue[]>(() => (companyId
    ? [{ key: "companyId", label: "Workspace", value: rows?.[0]?.companyName ?? "Chosen workspace" }]
    : []), [companyId, rows]);
  const filtered = !!urlQuery || !!status || !!companyId;

  function clearFilters() {
    setDraft("");
    clear();
  }

  return (
    <section aria-labelledby="admin-orders" className="flex flex-col gap-2">
      <h2 id="admin-orders" className="text-sm font-semibold">Orders</h2>
      <DataTable
        label="Orders"
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => `${row.packName} for ${row.companyName}`}
        rowHref={(row) => `/admin/billing/orders/${encodeURIComponent(row.id)}`}
        rowActions={canRefund ? (row) => (isRefundable(row) ? [{ label: "Refund", destructive: true, onSelect: () => setRefunding(row) }] : []) : undefined}
        isLoading={orders.isLoading}
        error={orders.error}
        onRetry={() => orders.refetch()}
        errorAction="load the orders"
        toolbar={(
          <div className="relative min-w-0 flex-1 sm:max-w-xs">
            <label htmlFor={searchId} className="sr-only">Search by workspace, pack or order ID</label>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input id={searchId} type="search" className="pl-8" placeholder="Search by workspace, pack or order ID" value={draft}
              onChange={(event) => setDraft(event.target.value)} />
          </div>
        )}
        filters={(
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <ChoiceChips label="Status" value={status ?? "all"} options={STATUS_CHOICES}
              onChange={(value) => set("status", value === "all" ? undefined : value)} />
            <FilterBar filters={chips} onRemove={(key) => set(key, undefined)} onClear={clearFilters} />
          </div>
        )}
        empty={filtered
          ? { message: "No orders match these filters in this range.", action: "Clear filters", onAction: clearFilters }
          : { message: "No orders in this range. Orders show here once someone buys credits; pick a longer range to look further back." }}
        pagination={{
          hasMore: !!orders.hasNextPage,
          isLoadingMore: orders.isFetchingNextPage,
          onLoadMore: () => { void orders.fetchNextPage(); },
        }}
      />
      {refunding ? <RefundDialog order={refunding} onClose={() => setRefunding(null)} /> : null}
    </section>
  );
}

/** Money → Orders & billing: money in, payments that need a look, monthly plans and credit orders. */
export function AdminBillingPage() {
  const { can } = useAdminPermissions();
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d"));
  return (
    <>
      <ResourceHeader title="Orders & billing" description="Money in, credit orders, monthly plans and payment events across every workspace." />
      <DateRangePicker value={range} onChange={setRange} label="Date range" />
      <OrderSummary range={range} />
      <FlaggedPaymentEvents />
      <CreditPlans />
      <AdminOrdersTable range={range} canRefund={can("admin.billing.refund")} />
    </>
  );
}
