import { ChevronRight } from "lucide-react";
import type { MissionSummary } from "@paperclipai/shared";
import { timeAgo } from "../lib/timeAgo";
import { latestUpdate, requestStatus } from "../lib/status";
import { ledgerCents, money } from "../lib/spend";
import { Link } from "react-router-dom";
import { StatusPill } from "./StatusPill";

/**
 * One request in a list. The list API carries each request's digest (M4), so
 * the card shows status, progress, the latest update and the cost without
 * reading the full request.
 */
export function RequestCard({ summary }: { summary: MissionSummary }) {
  const { steps } = summary.digest;

  return (
    <Link
      to={`/work/${summary.id}`}
      className="orq-focus group flex items-start gap-4 rounded-xl border border-orq-border bg-orq-raised p-4 transition-colors hover:border-orq-accent sm:p-5"
    >
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status={requestStatus(summary)} />
          <span className="text-xs text-orq-ink-muted">Updated {timeAgo(summary.updatedAt)}</span>
        </div>
        <h3 className="line-clamp-2 text-base font-semibold text-orq-ink">{summary.title}</h3>
        <p className="line-clamp-2 text-sm text-orq-ink-muted">{latestUpdate(summary)}</p>
        <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-orq-ink-muted">
          {summary.digest.launched && steps.total > 0 ? (
            <div className="flex gap-1">
              <dt className="sr-only">Progress</dt>
              <dd>{steps.done} of {steps.total} steps done</dd>
            </div>
          ) : null}
          <div className="flex gap-1">
            <dt>Spent</dt>
            <dd className="font-mono text-orq-ink">{money(ledgerCents(summary.digest.spentCents))}</dd>
          </div>
        </dl>
      </div>
      <ChevronRight className="mt-1 size-5 shrink-0 text-orq-ink-muted transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
    </Link>
  );
}
