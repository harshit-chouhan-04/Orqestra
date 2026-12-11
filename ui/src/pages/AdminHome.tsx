import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  formatMicroCredits, type InstanceCreditOrderRow, type InstanceCreditSubscriptionRow, type InstancePaymentEventRow,
  type InstanceWorkspaceRow,
} from "@paperclipai/shared";
import { billingApi } from "@/api/billing";
import { creditsApi } from "@/api/credits";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useCompany } from "@/context/CompanyContext";
import { useSignOut } from "@/hooks/useSignOut";
import { Link } from "@/lib/router";
import { BRAND_NAME } from "@/lib/brand";
import { queryKeys } from "@/lib/queryKeys";
import { InstanceGeneralSettings } from "./InstanceGeneralSettings";
import { InstanceExperimentalSettings } from "./InstanceExperimentalSettings";

/** Whether an adjustment can be sent: a non-zero number and a note. */
export function canAdjustCredits(amount: string, note: string): boolean {
  const value = Number(amount);
  return amount.trim() !== "" && Number.isFinite(value) && value !== 0 && note.trim() !== "";
}

function AdjustCreditsDialog({ workspace, onClose }: { workspace: InstanceWorkspaceRow; onClose: () => void }) {
  const queryClient = useQueryClient();
  const idPrefix = useId();
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const adjust = useMutation({
    mutationFn: () => creditsApi.adjust(workspace.companyId, { amountCredits: Number(amount), note: note.trim() }),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.instanceWorkspaces });
      onClose();
    },
  });
  const canSubmit = canAdjustCredits(amount, note);
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !adjust.isPending) onClose(); }}>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) adjust.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Adjust credits for {workspace.name}</DialogTitle>
            <DialogDescription>
              The balance is <span className="font-mono">{formatMicroCredits(workspace.balanceMicro)}</span> credits.
              Use a negative amount to remove credits. The note goes to the activity log.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-amount`}>Credits to add</Label>
            <Input id={`${idPrefix}-amount`} type="number" step="any" className="font-mono" value={amount}
              onChange={(event) => setAmount(event.target.value)} placeholder="50 or -20" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-note`}>Note</Label>
            <Input id={`${idPrefix}-note`} value={note} maxLength={500}
              onChange={(event) => setNote(event.target.value)} placeholder="Why the balance changes" />
          </div>
          {adjust.isError ? <p role="alert" className="text-sm text-destructive">{describeError(adjust.error).body}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} disabled={adjust.isPending}>Cancel</Button>
            <Button type="submit" disabled={!canSubmit || adjust.isPending}>{adjust.isPending ? "Saving…" : "Adjust credits"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const KIND_LABEL: Record<InstanceWorkspaceRow["kind"], string> = { personal: "Personal", team: "Team", company: "Company" };
type KindFilter = "all" | InstanceWorkspaceRow["kind"];
const KIND_FILTERS: Array<{ value: KindFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "personal", label: "Personal" },
  { value: "team", label: "Teams" },
  { value: "company", label: "Companies" },
];

const ORDER_STATUS_LABEL: Record<InstanceCreditOrderRow["status"], string> = {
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
        Check each one in the Razorpay dashboard. Fix the balance with Adjust credits on the Workspaces tab if needed.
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

/** Recent credit orders across every workspace, newest first. */
export function CreditOrders() {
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
                {row.status === "paid" || row.status === "partly_refunded" ? (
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

function WorkspaceDirectory() {
  const [adjusting, setAdjusting] = useState<InstanceWorkspaceRow | null>(null);
  // A board opens only for a member; the list shows every workspace.
  const { companies } = useCompany();
  const memberOf = new Set(companies.map((company) => company.id));
  const workspaces = useQuery({ queryKey: queryKeys.instanceWorkspaces, queryFn: () => creditsApi.workspaces() });
  const [filter, setFilter] = useState<KindFilter>("all");
  if (workspaces.isLoading) return <Skeleton className="h-40 w-full" />;
  if (workspaces.isError) {
    return (
      <div role="alert" className="space-y-2">
        <p className="text-sm text-destructive">The workspaces didn't load: {describeError(workspaces.error).body}</p>
        <Button size="sm" variant="outline" onClick={() => workspaces.refetch()}>Try again</Button>
      </div>
    );
  }
  const all = workspaces.data ?? [];
  const rows = filter === "all" ? all : all.filter((row) => row.kind === filter);
  if (!all.length) {
    return <p className="text-sm text-muted-foreground">No workspaces yet. Each person gets one when they first sign in to {BRAND_NAME}.</p>;
  }
  return (
    <div className="space-y-3">
      <div role="group" aria-label="Show" className="flex flex-wrap gap-2">
        {KIND_FILTERS.map((item) => (
          <Button key={item.value} size="sm" variant={filter === item.value ? "default" : "outline"} aria-pressed={filter === item.value}
            onClick={() => setFilter(item.value)}>
            {item.label} <span className="font-mono tabular-nums">{item.value === "all" ? all.length : all.filter((row) => row.kind === item.value).length}</span>
          </Button>
        ))}
      </div>
      <div className="overflow-x-auto rounded-md border border-border">
        <table className="w-full text-sm">
          <thead className="text-left text-muted-foreground">
            <tr className="border-b border-border">
              <th scope="col" className="px-4 py-2 font-medium">Workspace</th>
              <th scope="col" className="px-4 py-2 font-medium">Owner</th>
              <th scope="col" className="px-4 py-2 text-right font-medium">Members</th>
              <th scope="col" className="px-4 py-2 text-right font-medium">Requests</th>
              <th scope="col" className="px-4 py-2 text-right font-medium">Credits</th>
              <th scope="col" className="px-4 py-2"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr><td colSpan={6} className="px-4 py-6 text-center text-muted-foreground">None of this kind yet.</td></tr>
            ) : null}
            {rows.map((row) => (
              <tr key={row.companyId} className="border-b border-border last:border-b-0">
                <td className="px-4 py-3">
                  {memberOf.has(row.companyId)
                    ? <Link to={`/${row.issuePrefix}/dashboard`} className="font-medium underline-offset-4 hover:underline">{row.name}</Link>
                    : <div className="font-medium">{row.name}</div>}
                  <div className="text-muted-foreground">
                    {KIND_LABEL[row.kind]} · <span className="font-mono">{row.issuePrefix}</span>
                    {row.status !== "active" ? ` · ${row.status}` : ""}
                  </div>
                </td>
                <td className="px-4 py-3">
                  {row.owner ? <><div>{row.owner.name}</div><div className="text-muted-foreground">{row.owner.email}</div></> : <span className="text-muted-foreground">No owner</span>}
                </td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">{row.memberCount}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">{row.requestCount}</td>
                <td className="px-4 py-3 text-right font-mono tabular-nums">{formatMicroCredits(row.balanceMicro)}</td>
                <td className="px-4 py-3 text-right">
                  <Button size="sm" variant="outline" onClick={() => setAdjusting(row)}>Adjust credits</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {adjusting ? <AdjustCreditsDialog workspace={adjusting} onClose={() => setAdjusting(null)} /> : null}
    </div>
  );
}

/**
 * The admin app's home, shown on the admin host to an instance admin who has
 * no company of their own: every workspace, and the instance settings.
 * Running the instance needs no organization or agents, so there is no wizard.
 */
export function AdminHome() {
  const signOut = useSignOut();
  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-8">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold">{BRAND_NAME} admin</h1>
          <p className="text-sm text-muted-foreground">Workspaces and settings for this instance.</p>
        </div>
        <Button variant="outline" size="sm" onClick={() => signOut.mutate()} disabled={signOut.isPending}>Sign out</Button>
      </header>
      <Tabs defaultValue="workspaces">
        <TabsList>
          <TabsTrigger value="workspaces">Workspaces</TabsTrigger>
          <TabsTrigger value="orders">Orders</TabsTrigger>
          <TabsTrigger value="settings">Settings</TabsTrigger>
          <TabsTrigger value="experimental">Experimental</TabsTrigger>
        </TabsList>
        <TabsContent value="workspaces" className="pt-4"><WorkspaceDirectory /></TabsContent>
        <TabsContent value="orders" className="space-y-6 pt-4"><FlaggedPaymentEvents /><CreditPlans /><CreditOrders /></TabsContent>
        <TabsContent value="settings" className="pt-4"><InstanceGeneralSettings embedded /></TabsContent>
        <TabsContent value="experimental" className="pt-4"><InstanceExperimentalSettings /></TabsContent>
      </Tabs>
    </div>
  );
}
