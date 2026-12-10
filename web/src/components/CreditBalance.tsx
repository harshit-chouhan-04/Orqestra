import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Coins } from "lucide-react";
import { Button } from "@paperclipai/ui-kit/button";
import { creditsApi } from "@/api/credits";
import { useWorkspace } from "@/context/WorkspaceContext";
import { creditEntryTitle, creditValueLine, formatCreditChange, formatCredits, isLowBalance } from "@/lib/credits";
import { queryKeys } from "@/lib/queryKeys";
import { timeAgo } from "@/lib/timeAgo";
import { cn } from "@/lib/utils";
import { QueryErrorState } from "./QueryView";

export function useCredits() {
  const { companyId } = useWorkspace();
  return useQuery({
    queryKey: queryKeys.credits.summary(companyId),
    queryFn: () => creditsApi.get(companyId),
    refetchInterval: 60_000,
  });
}

/** True only when credits are on and the server says new work cannot start. */
export function useOutOfCredits(): boolean {
  const credits = useCredits();
  return Boolean(credits.data?.enabled && credits.data.canStart === false);
}

/** Shown where new work would start while the workspace is out of credits. */
export function OutOfCreditsNotice() {
  const { kind } = useWorkspace();
  const { title, body, link } = outOfCreditsCopy(kind);
  return (
    <div role="status" className="space-y-1 rounded-xl border border-orq-border bg-orq-warn-soft p-4">
      <p className="text-sm font-medium text-orq-warn">{title}</p>
      <p className="text-sm text-orq-ink">
        {body}{" "}
        <Link to="/settings#credits" className="orq-focus underline underline-offset-2">{link}</Link>
      </p>
    </div>
  );
}

/** Who can add credits, said to the person who can act on it. */
export function outOfCreditsCopy(kind: "personal" | "team") {
  if (kind === "personal") {
    return {
      title: "You're out of credits",
      body: "New work can't start until your workspace has credits again. Ask your administrator to add credits.",
      link: "See your credits",
    };
  }
  return {
    title: "This team is out of credits",
    body: "New work can't start until the team has credits again. Anyone in the team can move credits in from their own workspace.",
    link: "Move credits into the team",
  };
}

/** The balance in the top bar. Nothing while credits are off or still loading. */
export function CreditBalance() {
  const credits = useCredits();
  if (!credits.data?.enabled) return null;
  const low = isLowBalance(credits.data);
  const amount = formatCredits(credits.data.balanceMicro);
  return (
    <Link
      to="/settings#credits"
      className={cn(
        "orq-focus inline-flex min-h-11 items-center gap-1.5 rounded-full px-3 text-sm tabular-nums",
        low ? "bg-orq-warn-soft text-orq-warn" : "text-orq-ink-muted hover:text-orq-ink",
      )}
      aria-label={`${amount} credits${low ? ", running low" : ""}. Open your credits.`}
    >
      <Coins className="size-4" aria-hidden="true" />
      <span className="font-mono">{amount}</span>
      <span>credits</span>
    </Link>
  );
}

/** Settings → Credits: the balance and the history, newest first. */
export function CreditsPanel() {
  const { companyId, kind } = useWorkspace();
  const credits = useCredits();
  const history = useInfiniteQuery({
    queryKey: queryKeys.credits.ledger(companyId),
    queryFn: ({ pageParam }) => creditsApi.ledger(companyId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
    enabled: credits.data?.enabled === true,
  });

  if (credits.isError) return <QueryErrorState error={credits.error} onRetry={() => void credits.refetch()} />;
  if (!credits.data) return <p className="text-sm text-orq-ink-muted">Loading your credits…</p>;
  if (!credits.data.enabled) {
    return <p className="text-sm text-orq-ink-muted">Credits aren't used on this Orqestra. Work is not charged in credits.</p>;
  }
  const low = isLowBalance(credits.data);
  const entries = history.data?.pages.flatMap((page) => page.entries) ?? [];

  return (
    <div className="space-y-5">
      <div className="space-y-1">
        <p className="font-mono text-3xl font-semibold tabular-nums text-orq-ink">{formatCredits(credits.data.balanceMicro)} credits</p>
        <p className="text-sm text-orq-ink-muted">{creditValueLine(credits.data.creditValueUsdCents)}. Work uses credits as it runs.</p>
        {low ? (
          <p className="rounded-lg bg-orq-warn-soft px-3 py-2 text-sm text-orq-warn">
            {kind === "team"
              ? "The team is running low. When credits run out, new work can't start until it has more. Anyone in the team can move credits in below."
              : "You're running low. When credits run out, new work can't start until you have more. Ask your administrator for more credits."}
          </p>
        ) : null}
      </div>

      <div className="space-y-2">
        <h3 className="text-base font-semibold text-orq-ink">History</h3>
        {history.isError ? (
          <QueryErrorState error={history.error} onRetry={() => void history.refetch()} />
        ) : entries.length === 0 ? (
          <p className="text-sm text-orq-ink-muted">{history.isLoading ? "Loading…" : "Nothing yet."}</p>
        ) : (
          <ul className="divide-y divide-orq-border rounded-xl border border-orq-border bg-orq-raised">
            {entries.map((entry) => (
              <li key={entry.id} className="flex items-center justify-between gap-4 px-4 py-3">
                <div className="min-w-0">
                  <p className="truncate text-sm text-orq-ink">
                    {creditEntryTitle(entry)}
                  </p>
                  <p className="truncate text-xs text-orq-ink-muted">{timeAgo(entry.createdAt)}{entry.note ? ` · ${entry.note}` : ""}</p>
                </div>
                <span className="font-mono text-sm tabular-nums text-orq-ink">{formatCreditChange(entry.amountMicro)}</span>
              </li>
            ))}
          </ul>
        )}
        {history.hasNextPage ? (
          <Button variant="outline" className="min-h-11" onClick={() => void history.fetchNextPage()} disabled={history.isFetchingNextPage}>
            {history.isFetchingNextPage ? "Loading…" : "Show older"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
