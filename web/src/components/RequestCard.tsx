import type { MissionSummary } from "@paperclipai/shared";
import { timeAgo } from "../lib/timeAgo";
import { latestUpdate, requestStatus } from "../lib/status";
import { ledgerCents, money } from "../lib/spend";
import { Link } from "react-router-dom";
import { RequestStatusMark } from "./StatusPill";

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
      className="orq-focus group flex h-full flex-col gap-3 rounded-xl border border-orq-border bg-orq-raised p-5 transition hover:-translate-y-1 hover:border-orq-border-strong hover:shadow-orq-lift motion-reduce:hover:translate-y-0 sm:p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        {summary.parentMissionId ? <span className="orq-kicker">Follow-up</span> : <span aria-hidden="true" />}
        <RequestStatusMark status={requestStatus(summary)} />
      </div>
      <h3 className="orq-display line-clamp-2 text-2xl leading-tight text-orq-ink">{summary.title}</h3>
      <p className="line-clamp-2 text-sm text-orq-ink-muted">{latestUpdate(summary)}</p>
      <div className="mt-auto flex flex-wrap items-end justify-between gap-x-5 gap-y-1 border-t border-orq-border pt-3 text-sm text-orq-ink-muted">
        <dl className="flex flex-wrap gap-x-5 gap-y-1">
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
        <span>Updated {timeAgo(summary.updatedAt)}</span>
      </div>
    </Link>
  );
}
