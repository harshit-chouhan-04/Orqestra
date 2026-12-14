import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { InstanceCreditOrderRow, InstanceCreditSubscriptionRow, InstancePaymentEventRow } from "@paperclipai/shared";
import { billingApi } from "@/api/billing";
import { describeError } from "@/api/errors";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { queryKeys } from "@/lib/queryKeys";

export const ORDER_STATUS_LABEL: Record<InstanceCreditOrderRow["status"], string> = {
  created: "Not paid",
  paid: "Paid",
  failed: "Failed",
  refund_pending: "Refund pending",
  refunded: "Refunded",
  partly_refunded: "Partly refunded",
};

export function formatRupees(amountMinor: number): string {
  return new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: amountMinor % 100 === 0 ? 0 : 2 })
    .format(amountMinor / 100);
}

const PLAN_STATUS_LABEL: Record<InstanceCreditSubscriptionRow["status"], string> = {
  created: "Not paid",
  active: "Active",
  halted: "Payment failing",
  cancelled: "Cancelled",
  completed: "Ended",
};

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
              <th scope="col" className="px-4 py-2 font-medium">Workspace</th>
              <th scope="col" className="px-4 py-2 font-medium">Plan</th>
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
                  <div className="font-medium">{row.companyName}</div>
                  <div className="text-xs text-muted-foreground">{row.buyerEmail ?? "—"}</div>
                </td>
                <td className="px-4 py-3">{row.planName}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">{formatRupees(row.amountMinor)}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">{row.credits}</td>
                <td className="px-4 py-3">
                  {PLAN_STATUS_LABEL[row.status]}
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

/** The refund amount in paise from rupees as typed, or null when it isn't a usable amount up to `leftMinor`. */
export function refundAmountMinor(rupees: string, leftMinor: number): number | null {
  const value = Math.round(Number(rupees) * 100);
  return rupees.trim() !== "" && Number.isFinite(value) && value > 0 && value <= leftMinor ? value : null;
}

function RefundDialog({ order, onClose }: { order: InstanceCreditOrderRow; onClose: () => void }) {
  const queryClient = useQueryClient();
  const idPrefix = useId();
  const leftMinor = order.amountMinor - order.refundedMinor;
  const [amount, setAmount] = useState(String(leftMinor / 100));
  const [note, setNote] = useState("");
  const amountMinor = refundAmountMinor(amount, leftMinor);
  const refund = useMutation({
    mutationFn: () => billingApi.refund(order.orderId, { amountMinor: amountMinor!, note: note.trim() }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.instanceCreditOrders });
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
              Up to {formatRupees(leftMinor)} can be refunded. Razorpay returns the money; when it confirms, the refunded share
              of the {order.credits} credits is removed, even if the balance goes below zero.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-amount`}>Amount (₹)</Label>
            <Input id={`${idPrefix}-amount`} type="number" min="0.01" step="0.01" className="font-mono" value={amount}
              onChange={(event) => setAmount(event.target.value)} />
            {amount.trim() !== "" && amountMinor === null ? (
              <p className="text-xs text-destructive">Enter an amount up to {formatRupees(leftMinor)}.</p>
            ) : null}
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-note`}>Note</Label>
            <Input id={`${idPrefix}-note`} value={note} maxLength={500}
              onChange={(event) => setNote(event.target.value)} placeholder="Why this order is refunded" />
          </div>
          {refund.isError ? <p role="alert" className="text-sm text-destructive">{describeError(refund.error).body}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} disabled={refund.isPending}>Cancel</Button>
            <Button type="submit" variant="destructive" disabled={!canSubmit || refund.isPending}>
              {refund.isPending ? "Refunding…" : amountMinor ? `Refund ${formatRupees(amountMinor)}` : "Refund"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const FLAG_LABEL: Record<InstancePaymentEventRow["outcome"], string> = {
  amount_mismatch: "The amount didn't match; no credits changed",
  unmatched_refund: "A refund for a payment Orqestra doesn't know",
  refund_failed: "Razorpay couldn't make a refund",
};

/** Provider events where the money and the credits may not agree. Shows nothing while there are none. */
export function FlaggedPaymentEvents() {
  const events = useQuery({ queryKey: queryKeys.instanceFlaggedPaymentEvents, queryFn: () => billingApi.flaggedEvents() });
  if (events.isLoading) return null;
  if (events.isError) {
    return <p role="alert" className="text-sm text-destructive">Payment events that need a look didn't load: {describeError(events.error).body}</p>;
  }
  const rows = events.data?.events ?? [];
  if (!rows.length) return null;
  return (
    <section className="space-y-2" aria-labelledby="admin-flagged-payments">
      <h2 id="admin-flagged-payments" className="text-sm font-semibold">Needs a look</h2>
      <p className="text-sm text-muted-foreground">
        Check each one in the Razorpay dashboard. Fix the balance with Adjust credits on the Workspaces page if needed.
      </p>
      <ul className="divide-y divide-border rounded-md border border-border">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 px-4 py-3 text-sm">
            <span>
              <span className="font-medium">{FLAG_LABEL[row.outcome]}</span>
              <span className="text-muted-foreground"> · {row.companyName ?? "No workspace"}</span>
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

/** Recent credit orders across every workspace, newest first. `canRefund` offers Refund on paid orders. */
export function CreditOrders({ canRefund }: { canRefund: boolean }) {
  const [refunding, setRefunding] = useState<InstanceCreditOrderRow | null>(null);
  const orders = useQuery({ queryKey: queryKeys.instanceCreditOrders, queryFn: () => billingApi.orders() });
  if (orders.isLoading) return <Skeleton className="h-40 w-full" />;
  if (orders.isError) {
    return (
      <div role="alert" className="space-y-2">
        <p className="text-sm text-destructive">The orders didn't load: {describeError(orders.error).body}</p>
        <Button size="sm" variant="outline" onClick={() => orders.refetch()}>Try again</Button>
      </div>
    );
  }
  const rows = orders.data?.orders ?? [];
  if (!rows.length) return <p className="text-sm text-muted-foreground">No credit orders yet.</p>;
  return (
    <div className="overflow-x-auto rounded-md border border-border">
      <table className="w-full text-sm">
        <thead className="bg-muted/50 text-left text-muted-foreground">
          <tr>
            <th scope="col" className="px-4 py-2 font-medium">Workspace</th>
            <th scope="col" className="px-4 py-2 font-medium">Pack</th>
            <th scope="col" className="px-4 py-2 text-right font-medium">Amount</th>
            <th scope="col" className="px-4 py-2 text-right font-medium">Credits</th>
            <th scope="col" className="px-4 py-2 font-medium">Status</th>
            <th scope="col" className="px-4 py-2 font-medium">Started</th>
            <th scope="col" className="px-4 py-2"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rows.map((row) => (
            <tr key={row.orderId}>
              <td className="px-4 py-3">
                <div className="font-medium">{row.companyName}</div>
                <div className="text-xs text-muted-foreground">{row.buyerEmail ?? "—"}</div>
              </td>
              <td className="px-4 py-3">{row.packName}</td>
              <td className="px-4 py-3 text-right font-mono tabular-nums">
                {formatRupees(row.amountMinor)}
                {row.refundedMinor > 0 ? <div className="text-xs text-muted-foreground">−{formatRupees(row.refundedMinor)} refunded</div> : null}
              </td>
              <td className="px-4 py-3 text-right font-mono tabular-nums">{row.credits}</td>
              <td className="px-4 py-3">{ORDER_STATUS_LABEL[row.status]}</td>
              <td className="px-4 py-3 text-muted-foreground">{new Date(row.createdAt).toLocaleString()}</td>
              <td className="px-4 py-3 text-right">
                {canRefund && (row.status === "paid" || row.status === "partly_refunded") ? (
                  <Button size="sm" variant="outline" aria-label={`Refund ${row.packName} for ${row.companyName}`} onClick={() => setRefunding(row)}>
                    Refund
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {refunding ? <RefundDialog order={refunding} onClose={() => setRefunding(null)} /> : null}
    </div>
  );
}

/** Money → Orders & billing: payments that need a look, monthly plans and credit orders. */
export function AdminBillingPage() {
  const { can } = useAdminPermissions();
  return (
    <>
      <ResourceHeader title="Orders & billing" description="Credit orders, monthly plans and payment events across every workspace." />
      <FlaggedPaymentEvents />
      <CreditPlans />
      <CreditOrders canRefund={can("admin.billing.refund")} />
    </>
  );
}
