import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreditPack, CreditPlan, CreditSubscriptionView } from "@paperclipai/shared";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@paperclipai/ui-kit/alert-dialog";
import { Button } from "@paperclipai/ui-kit/button";
import { ApiError } from "@/api/client";
import { billingApi } from "@/api/billing";
import { useWorkspace } from "@/context/WorkspaceContext";
import { CheckoutError, formatPrice, openCheckout } from "@/lib/checkout";
import { queryKeys } from "@/lib/queryKeys";
import { useCredits } from "./CreditBalance";
import { orqPillGhost } from "./orqForm";
import { cn } from "@/lib/utils";

/** How this person gets more credits here: buy them, ask a team owner or admin, or ask the administrator. */
export type TopUpPath = "buy" | "ask_team" | "ask_admin";

export function useTopUpPath(): TopUpPath {
  const { companyId, kind } = useWorkspace();
  const credits = useCredits();
  const packs = useQuery({
    queryKey: queryKeys.credits.packs(companyId),
    queryFn: () => billingApi.packs(companyId),
    enabled: credits.data?.enabled === true,
    staleTime: 60_000,
  });
  if (packs.data?.available) {
    if (packs.data.canBuy) return "buy";
    if (kind === "team") return "ask_team";
  }
  return "ask_admin";
}

const POLL_MS = 2_000;
const POLL_LIMIT = 30;

/** What the page waits on after checkout: an order to be paid, or a plan to start. */
type Waiting = { type: "order"; id: string; credits: number } | { type: "plan"; id: string; planName: string };

type Stage =
  | { kind: "idle" }
  | { kind: "waiting"; target: Waiting; polls: number }
  | { kind: "added"; target: Waiting }
  | { kind: "slow" }
  | { kind: "closed" };

function messageOf(error: unknown, fallback = "Checkout didn't start. Try again."): string {
  if (error instanceof CheckoutError) return error.message;
  if (error instanceof ApiError && error.status > 0 && error.status < 500) return error.message;
  if (error instanceof ApiError && error.code === "payments_unavailable") return error.message;
  return fallback;
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });
}

/** The workspace's running plan: when it renews or ends, and a way to cancel it. */
function CurrentPlan({ plan, canCancel }: { plan: CreditSubscriptionView; canCancel: boolean }) {
  const { companyId } = useWorkspace();
  const queryClient = useQueryClient();
  const [confirm, setConfirm] = useState(false);
  const cancel = useMutation({
    mutationFn: () => billingApi.cancelPlan(companyId, plan.subscriptionId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.credits.packs(companyId) });
      setConfirm(false);
    },
  });
  const price = formatPrice(plan.amountMinor, plan.currency);
  const until = plan.currentPeriodEnd ? formatDate(plan.currentPeriodEnd) : null;
  return (
    <div className="space-y-2 border border-orq-border-strong bg-orq-raised p-6">
      <p className="orq-kicker">Your plan</p>
      <p className="orq-display text-4xl text-orq-ink">{plan.planName}</p>
      <p className="text-sm text-orq-ink-soft">
        <span className="font-mono tabular-nums">{plan.credits.toLocaleString("en-IN")}</span> credits a month for {price}
      </p>
      <p className="text-sm text-orq-ink-muted">
        {plan.status === "halted"
          ? "The last monthly payment didn't go through. Razorpay tries again; no credits are added until a payment succeeds."
          : plan.cancelAtPeriodEnd
            ? `Cancelled. It ends${until ? ` on ${until}` : " at the end of this month"}, and you keep the credits you have.`
            : `Renews${until ? ` on ${until}` : " every month"}.`}
      </p>
      {canCancel && !plan.cancelAtPeriodEnd ? (
        <AlertDialog open={confirm} onOpenChange={(open) => { setConfirm(open); if (!open) cancel.reset(); }}>
          <AlertDialogTrigger asChild>
            <Button variant="outline" className={cn(orqPillGhost, "mt-2")}>Cancel plan</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancel the {plan.planName} plan?</AlertDialogTitle>
              <AlertDialogDescription>
                It stops renewing{until ? ` on ${until}` : " at the end of this month"}. You keep the credits you have, and you can start a
                plan again later.
              </AlertDialogDescription>
            </AlertDialogHeader>
            {cancel.isError ? <p role="alert" className="text-sm text-orq-danger">{messageOf(cancel.error, "The plan wasn't cancelled. Try again.")}</p> : null}
            <AlertDialogFooter>
              <AlertDialogCancel>Keep the plan</AlertDialogCancel>
              {/* A plain button, not AlertDialogAction, so the dialog stays open to show an error. */}
              <Button variant="destructive" className="min-h-11 rounded-full px-5" disabled={cancel.isPending} onClick={() => cancel.mutate()}>
                {cancel.isPending ? "Cancelling…" : "Cancel plan"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
}

/** Settings → Credits: monthly plans and packs, the provider's checkout, then a wait for the payment to land. */
export function BuyCreditsPanel({ pollMs = POLL_MS }: { pollMs?: number }) {
  const { companyId, kind, user } = useWorkspace();
  const queryClient = useQueryClient();
  const credits = useCredits();
  const packs = useQuery({
    queryKey: queryKeys.credits.packs(companyId),
    queryFn: () => billingApi.packs(companyId),
    enabled: credits.data?.enabled === true,
  });
  const [stage, setStage] = useState<Stage>({ kind: "idle" });

  const buy = useMutation({
    mutationFn: async (choice: { pack: CreditPack } | { plan: CreditPlan }): Promise<Stage> => {
      const who = { name: user.name, email: user.email };
      if ("plan" in choice) {
        const checkout = await billingApi.startPlan(companyId, choice.plan.id);
        const result = await openCheckout(checkout, who);
        return result === "paid"
          ? { kind: "waiting", target: { type: "plan", id: checkout.subscriptionId, planName: checkout.planName }, polls: 0 }
          : { kind: "closed" };
      }
      const checkout = await billingApi.createOrder(companyId, choice.pack.id);
      const result = await openCheckout(checkout, who);
      return result === "paid"
        ? { kind: "waiting", target: { type: "order", id: checkout.orderId, credits: checkout.credits }, polls: 0 }
        : { kind: "closed" };
    },
    onSuccess: setStage,
  });

  // The page never adds credits itself: it waits for the provider's webhook to mark the order paid or the plan running.
  useEffect(() => {
    if (stage.kind !== "waiting") return;
    const { target } = stage;
    const timer = window.setTimeout(async () => {
      const done = target.type === "order"
        ? (await billingApi.order(companyId, target.id).catch(() => null))?.status === "paid"
        : (await billingApi.plan(companyId, target.id).catch(() => null))?.status === "active";
      if (done) {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.credits.summary(companyId) }),
          queryClient.invalidateQueries({ queryKey: queryKeys.credits.ledger(companyId) }),
          queryClient.invalidateQueries({ queryKey: queryKeys.credits.packs(companyId) }),
        ]);
        setStage({ kind: "added", target });
      } else if (stage.polls + 1 >= POLL_LIMIT) {
        setStage({ kind: "slow" });
      } else {
        setStage({ ...stage, polls: stage.polls + 1 });
      }
    }, pollMs);
    return () => window.clearTimeout(timer);
  }, [stage, companyId, queryClient, pollMs]);

  if (!packs.data?.available) return null;
  const { canBuy, currency, plans, subscription } = packs.data;
  const busy = buy.isPending || stage.kind === "waiting";
  const choose = (choice: { pack: CreditPack } | { plan: CreditPlan }) => { setStage({ kind: "idle" }); buy.mutate(choice); };
  const choiceClass = "orq-focus h-auto min-h-16 w-full flex-col items-start gap-0.5 rounded-none border-orq-border-strong bg-orq-raised px-5 py-4 text-left shadow-none hover:border-orq-ink hover:bg-orq-raised dark:border-orq-border-strong dark:bg-orq-raised dark:hover:bg-orq-raised";

  return (
    <div className="space-y-6">
      {subscription ? <CurrentPlan plan={subscription} canCancel={canBuy} /> : null}
      {!canBuy ? (
        <p className="text-sm text-orq-ink-muted">
          {kind === "team" ? "A team owner or admin can buy credits for the team." : "You can't buy credits for this workspace."}
        </p>
      ) : (
        <>
          {!subscription && plans.length > 0 ? (
            <section className="space-y-3" aria-labelledby="monthly-plans-heading">
              <h3 id="monthly-plans-heading" className="orq-kicker border-b border-orq-ink pb-3">
                {kind === "team" ? "A monthly plan for the team" : "A monthly plan"}
              </h3>
              <ul className="grid gap-2 sm:grid-cols-2">
                {plans.map((plan) => (
                  <li key={plan.id}>
                    <Button
                      variant="outline"
                      className={choiceClass}
                      disabled={busy}
                      aria-label={`Start ${plan.name}: ${plan.credits.toLocaleString("en-IN")} credits a month for ${formatPrice(plan.priceMinor, currency)} a month`}
                      onClick={() => choose({ plan })}
                    >
                      <span className="orq-display text-2xl text-orq-ink">{plan.name}</span>
                      <span className="font-mono text-sm tabular-nums text-orq-ink-muted">
                        {plan.credits.toLocaleString("en-IN")} credits · {formatPrice(plan.priceMinor, currency)} a month
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
              <p className="text-xs text-orq-ink-muted">Renews every month until you cancel. Cancelling keeps the credits you have.</p>
            </section>
          ) : null}
          {packs.data.packs.length > 0 ? (
            <section className="space-y-3" aria-labelledby="credit-packs-heading">
              <h3 id="credit-packs-heading" className="orq-kicker border-b border-orq-ink pb-3">
                {kind === "team" ? "Buy credits for the team" : "Buy credits"}
              </h3>
              <ul className="grid gap-2 sm:grid-cols-2">
                {packs.data.packs.map((pack) => (
                  <li key={pack.id}>
                    <Button
                      variant="outline"
                      className={choiceClass}
                      disabled={busy}
                      aria-label={`Buy ${pack.name}: ${pack.credits.toLocaleString("en-IN")} credits for ${formatPrice(pack.priceMinor, currency)}`}
                      onClick={() => choose({ pack })}
                    >
                      <span className="orq-display text-2xl text-orq-ink">{pack.name}</span>
                      <span className="font-mono text-sm tabular-nums text-orq-ink-muted">
                        {pack.credits.toLocaleString("en-IN")} credits · {formatPrice(pack.priceMinor, currency)}
                      </span>
                    </Button>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}
          <p className="text-xs text-orq-ink-muted">You pay on Razorpay's secure page. Orqestra never sees your card or UPI details.</p>
        </>
      )}
      <div aria-live="polite">
        {buy.isPending ? <p className="text-sm text-orq-ink-muted">Opening checkout…</p> : null}
        {stage.kind === "waiting" ? (
          <p role="status" className="text-sm text-orq-ink-muted">
            {stage.target.type === "plan" ? "Payment received. Starting your plan…" : "Payment received. Your credits arrive in a moment…"}
          </p>
        ) : null}
        {stage.kind === "added" ? (
          <p role="status" className="text-sm text-orq-ink">
            {stage.target.type === "plan"
              ? `Your ${stage.target.planName} plan is on. Its credits are added with each monthly payment.`
              : `Added ${stage.target.credits.toLocaleString("en-IN")} credits.`}
          </p>
        ) : null}
        {stage.kind === "slow" ? (
          <p role="status" className="text-sm text-orq-ink-muted">
            Your payment went through, and it's taking longer than usual to show here. It will appear on its own; you don't need to pay again.
          </p>
        ) : null}
        {stage.kind === "closed" ? <p className="text-sm text-orq-ink-muted">Checkout closed. You weren't charged.</p> : null}
        {buy.isError ? <p role="alert" className="text-sm text-orq-danger">{messageOf(buy.error)}</p> : null}
      </div>
    </div>
  );
}
