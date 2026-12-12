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
import { BuyCreditsPanel, useTopUpPath, type TopUpPath } from "./BuyCredits";
import { orqPillGhost } from "./orqForm";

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
  const { title, body, link } = outOfCreditsCopy(kind, useTopUpPath());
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
export function outOfCreditsCopy(kind: "personal" | "team", path: TopUpPath = "ask_admin") {
  const team = kind === "team";
  return {
    title: team ? "This team is out of credits" : "You're out of credits",
    body: `New work can't start until ${team ? "the team has" : "your workspace has"} credits again. ${topUpAdvice(kind, path)}`,
    link: path === "buy" ? "Buy credits" : team ? "See the team's credits" : "See your credits",
  };
}

/** One sentence on how to get more credits here. */
export function topUpAdvice(kind: "personal" | "team", path: TopUpPath): string {
  if (path === "buy") return kind === "team" ? "Buy credits for the team." : "Buy credits to keep going.";
  if (path === "ask_team") return "Ask a team owner or admin to buy credits.";
  return kind === "team" ? "Ask your administrator to add credits to the team." : "Ask your administrator to add credits.";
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
        "orq-focus inline-flex min-h-11 items-center gap-1.5 rounded-full px-2.5 text-sm tabular-nums sm:px-3",
        low ? "bg-orq-warn-soft text-orq-warn" : "text-orq-ink-muted hover:text-orq-ink",
      )}
      aria-label={`${amount} credits${low ? ", running low" : ""}. Open your credits.`}
    >
      <Coins className="size-4" aria-hidden="true" />
      <span className="font-mono">{amount}</span>
      {/* The label above already says "credits"; on a phone the number and coin are enough. */}
      <span className="hidden sm:inline">credits</span>
    </Link>
  );
}

/** Settings → Credits: the balance and the history, newest first. */
export function CreditsPanel() {
  const { companyId, kind } = useWorkspace();
  const path = useTopUpPath();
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
    <div className="space-y-8">
      <div className="space-y-3">
        <div className="border border-orq-border-strong bg-orq-raised p-6">
          <p className="orq-kicker">Balance</p>
          <p className="orq-display mt-2 text-5xl tabular-nums text-orq-ink">
            {formatCredits(credits.data.balanceMicro)} <span className="text-3xl">credits</span>
          </p>
          <p className="mt-1 text-sm text-orq-ink-muted">{creditValueLine(credits.data.creditValueUsdCents)}. Work uses credits as it runs.</p>
        </div>
        {low ? (
          <p className="bg-orq-warn-soft px-4 py-3 text-sm text-orq-warn">
            {kind === "team"
              ? "The team is running low. When credits run out, new work can't start until it has more."
              : "You're running low. When credits run out, new work can't start until you have more."}{" "}
            {topUpAdvice(kind, path)}
          </p>
        ) : null}
      </div>

      <BuyCreditsPanel />

      <div>
        <h3 className="orq-kicker border-b border-orq-ink pb-3">History</h3>
        {history.isError ? (
          <div className="pt-4"><QueryErrorState error={history.error} onRetry={() => void history.refetch()} /></div>
        ) : entries.length === 0 ? (
          <p className="pt-4 text-sm text-orq-ink-muted">{history.isLoading ? "Loading…" : "Nothing yet."}</p>
        ) : (
          <ul className="divide-y divide-orq-border">
            {entries.map((entry) => (
              <li key={entry.id} className="flex min-h-16 items-center justify-between gap-4 py-2.5">
                <div className="min-w-0">
                  <p className="truncate text-base text-orq-ink">
                    {creditEntryTitle(entry)}
                  </p>
                  <p className="truncate text-sm text-orq-ink-muted">{timeAgo(entry.createdAt)}{entry.note ? ` · ${entry.note}` : ""}</p>
                </div>
                <span className="font-mono text-sm tabular-nums text-orq-ink">{formatCreditChange(entry.amountMicro)}</span>
              </li>
            ))}
          </ul>
        )}
        {history.hasNextPage ? (
          <Button variant="outline" className={cn(orqPillGhost, "mt-4")} onClick={() => void history.fetchNextPage()} disabled={history.isFetchingNextPage}>
            {history.isFetchingNextPage ? "Loading…" : "Show older"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
