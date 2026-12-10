import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CreditPack } from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { ApiError } from "@/api/client";
import { billingApi } from "@/api/billing";
import { useWorkspace } from "@/context/WorkspaceContext";
import { CheckoutError, formatPrice, openCheckout } from "@/lib/checkout";
import { queryKeys } from "@/lib/queryKeys";
import { useCredits } from "./CreditBalance";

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

type Stage =
  | { kind: "idle" }
  | { kind: "waiting"; orderId: string; credits: number; polls: number }
  | { kind: "added"; credits: number }
  | { kind: "slow" }
  | { kind: "closed" };

function messageOf(error: unknown): string {
  if (error instanceof CheckoutError) return error.message;
  if (error instanceof ApiError && error.status > 0 && error.status < 500) return error.message;
  if (error instanceof ApiError && error.code === "payments_unavailable") return error.message;
  return "Checkout didn't start. Try again.";
}

/** Settings → Credits: the packs, the provider's checkout, then a wait for the payment to land. */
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
    mutationFn: async (pack: CreditPack) => {
      const checkout = await billingApi.createOrder(companyId, pack.id);
      const result = await openCheckout(checkout, { name: user.name, email: user.email });
      return { result, checkout };
    },
    onSuccess: ({ result, checkout }) => {
      setStage(result === "paid"
        ? { kind: "waiting", orderId: checkout.orderId, credits: checkout.credits, polls: 0 }
        : { kind: "closed" });
    },
  });

  // The page never adds credits itself: it waits for the provider's webhook to mark the order paid.
  useEffect(() => {
    if (stage.kind !== "waiting") return;
    const timer = window.setTimeout(async () => {
      const order = await billingApi.order(companyId, stage.orderId).catch(() => null);
      if (order?.status === "paid") {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: queryKeys.credits.summary(companyId) }),
          queryClient.invalidateQueries({ queryKey: queryKeys.credits.ledger(companyId) }),
        ]);
        setStage({ kind: "added", credits: stage.credits });
      } else if (stage.polls + 1 >= POLL_LIMIT) {
        setStage({ kind: "slow" });
      } else {
        setStage({ ...stage, polls: stage.polls + 1 });
      }
    }, pollMs);
    return () => window.clearTimeout(timer);
  }, [stage, companyId, queryClient, pollMs]);

  if (!packs.data?.available) return null;
  if (!packs.data.canBuy) {
    return (
      <p className="text-sm text-orq-ink-muted">
        {kind === "team" ? "A team owner or admin can buy credits for the team." : "You can't buy credits for this workspace."}
      </p>
    );
  }

  const busy = buy.isPending || stage.kind === "waiting";
  return (
    <div className="space-y-3">
      <h3 className="text-base font-semibold text-orq-ink">{kind === "team" ? "Buy credits for the team" : "Buy credits"}</h3>
      <ul className="grid gap-2 sm:grid-cols-2">
        {packs.data.packs.map((pack) => (
          <li key={pack.id}>
            <Button
              variant="outline"
              className="h-auto min-h-11 w-full flex-col items-start gap-0.5 px-4 py-3 text-left"
              disabled={busy}
              aria-label={`Buy ${pack.name}: ${pack.credits.toLocaleString("en-IN")} credits for ${formatPrice(pack.priceMinor, packs.data.currency)}`}
              onClick={() => { setStage({ kind: "idle" }); buy.mutate(pack); }}
            >
              <span className="text-sm font-medium text-orq-ink">{pack.name}</span>
              <span className="font-mono text-sm tabular-nums text-orq-ink-muted">
                {pack.credits.toLocaleString("en-IN")} credits · {formatPrice(pack.priceMinor, packs.data.currency)}
              </span>
            </Button>
          </li>
        ))}
      </ul>
      <p className="text-xs text-orq-ink-muted">You pay on Razorpay's secure page. Orqestra never sees your card or UPI details.</p>
      <div aria-live="polite">
        {buy.isPending ? <p className="text-sm text-orq-ink-muted">Opening checkout…</p> : null}
        {stage.kind === "waiting" ? <p role="status" className="text-sm text-orq-ink-muted">Payment received. Your credits arrive in a moment…</p> : null}
        {stage.kind === "added" ? (
          <p role="status" className="text-sm text-orq-ink">Added {stage.credits.toLocaleString("en-IN")} credits.</p>
        ) : null}
        {stage.kind === "slow" ? (
          <p role="status" className="text-sm text-orq-ink-muted">
            Your payment went through, and the credits are taking longer than usual. They'll appear here on their own; you don't need to pay again.
          </p>
        ) : null}
        {stage.kind === "closed" ? <p className="text-sm text-orq-ink-muted">Checkout closed. You weren't charged.</p> : null}
        {buy.isError ? <p role="alert" className="text-sm text-orq-danger">{messageOf(buy.error)}</p> : null}
      </div>
    </div>
  );
}
