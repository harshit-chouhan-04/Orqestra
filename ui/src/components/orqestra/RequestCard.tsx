import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import type { MissionSummary } from "@paperclipai/shared";
import { missionsApi } from "../../api/missions";
import { queryKeys } from "../../lib/queryKeys";
import { timeAgo } from "../../lib/timeAgo";
import { latestUpdate, phaseStatus, PHASE_HEADLINE, requestStatus, stepCounts } from "../../lib/orqestra/status";
import { money, totalSpentCents } from "../../lib/orqestra/spend";
import { Link } from "@/lib/router";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusPill } from "./StatusPill";

/**
 * One request in a list. The list API carries only the phase, so the card
 * reads the full request (shared with its page's cache) for progress, the
 * latest update and the cost. Lists cap how many cards they show.
 */
export function RequestCard({ summary }: { summary: MissionSummary }) {
  const detail = useQuery({
    queryKey: queryKeys.missions.detail(summary.companyId, summary.id),
    queryFn: () => missionsApi.get(summary.companyId, summary.id),
    staleTime: 15_000,
  });
  const mission = detail.data;
  const status = mission ? requestStatus(mission) : phaseStatus(summary.phase);
  const counts = mission?.execution ? stepCounts(mission) : null;
  const spent = mission ? totalSpentCents(mission) : null;

  return (
    <Link
      to={`/orqestra/work/${summary.id}`}
      className="orq-focus group flex items-start gap-4 rounded-xl border border-orq-border bg-orq-raised p-4 transition-colors hover:border-orq-accent sm:p-5"
    >
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusPill status={status} />
          <span className="text-xs text-orq-ink-muted">Updated {timeAgo(summary.updatedAt)}</span>
        </div>
        <h3 className="line-clamp-2 text-base font-semibold text-orq-ink">{summary.title}</h3>
        {mission ? (
          <p className="line-clamp-2 text-sm text-orq-ink-muted">{latestUpdate(mission)}</p>
        ) : detail.isLoading ? (
          <Skeleton className="h-4 w-2/3" />
        ) : (
          <p className="text-sm text-orq-ink-muted">{PHASE_HEADLINE[summary.phase]}</p>
        )}
        {mission ? (
          <dl className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-orq-ink-muted">
            {counts ? (
              <div className="flex gap-1">
                <dt className="sr-only">Progress</dt>
                <dd>{counts.done} of {counts.total} steps done</dd>
              </div>
            ) : null}
            <div className="flex gap-1">
              <dt>Spent</dt>
              <dd className="font-mono text-orq-ink">{money(spent ?? 0)}</dd>
            </div>
          </dl>
        ) : null}
      </div>
      <ChevronRight className="mt-1 size-5 shrink-0 text-orq-ink-muted transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
    </Link>
  );
}
