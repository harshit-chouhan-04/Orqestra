import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import type { MissionSummary } from "@paperclipai/shared";
import { latestUpdate, requestStatus } from "../../lib/status";
import { ledgerCents, money } from "../../lib/spend";
import { timeAgo } from "../../lib/timeAgo";
import { RequestStatusMark } from "../StatusPill";

/** The request that needs the person first, shown large above the list. */
export function FeaturedRequest({ summary }: { summary: MissionSummary }) {
  const { steps } = summary.digest;
  return (
    <Link
      to={`/work/${summary.id}`}
      className="orq-focus group grid gap-8 rounded-xl border border-orq-border bg-orq-raised p-6 transition-shadow hover:shadow-orq-lift sm:p-8 lg:grid-cols-12"
    >
      <div className="space-y-4 lg:col-span-7">
        <p className="orq-kicker">Needs you first</p>
        <h2 className="orq-display line-clamp-3 text-4xl leading-none text-orq-ink sm:text-5xl">{summary.title}</h2>
        <p className="orq-reading text-base text-orq-ink-soft">{latestUpdate(summary)}</p>
      </div>
      <div className="flex flex-col justify-between gap-6 lg:col-span-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <RequestStatusMark status={requestStatus(summary)} />
          <span className="text-sm text-orq-ink-muted">Updated {timeAgo(summary.updatedAt)}</span>
        </div>
        <dl className="space-y-2 border-t border-orq-border pt-4 text-sm">
          {summary.digest.launched && steps.total > 0 ? (
            <div className="flex justify-between gap-4">
              <dt className="text-orq-ink-muted">Progress</dt>
              <dd className="text-orq-ink">{steps.done} of {steps.total} steps done</dd>
            </div>
          ) : null}
          <div className="flex justify-between gap-4">
            <dt className="text-orq-ink-muted">Spent</dt>
            <dd className="font-mono text-orq-ink">{money(ledgerCents(summary.digest.spentCents))}</dd>
          </div>
        </dl>
        <span className="inline-flex items-center gap-1.5 self-end border-b border-current pb-px text-sm font-medium text-orq-ink group-hover:text-orq-accent">
          Open request <ArrowRight className="size-3.5" aria-hidden="true" />
        </span>
      </div>
    </Link>
  );
}
