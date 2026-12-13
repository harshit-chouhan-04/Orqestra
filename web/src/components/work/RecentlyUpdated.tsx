import { Link } from "react-router-dom";
import type { MissionSummary } from "@paperclipai/shared";
import { latestUpdate } from "../../lib/status";
import { timeAgo } from "../../lib/timeAgo";

const SHOWN = 5;

/**
 * The requests that changed most recently, from the list reads already on the
 * page: each one's latest state and when it last changed. No request is read here.
 */
export function RecentlyUpdated({ summaries }: { summaries: readonly MissionSummary[] }) {
  const recent = [...summaries].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, SHOWN);
  if (!recent.length) return null;
  return (
    <aside aria-labelledby="orq-work-recent" className="xl:sticky xl:top-8">
      <h2 id="orq-work-recent" className="orq-kicker border-b border-orq-ink pb-3">Recently updated</h2>
      <ol>
        {recent.map((summary) => (
          <li key={summary.id} className="border-b border-orq-border">
            <Link to={`/work/${summary.id}`} className="orq-focus flex items-start gap-3 rounded-md py-4 hover:text-orq-accent">
              <span className="mt-2 size-1.75 shrink-0 rounded-full bg-orq-ink" aria-hidden="true" />
              <span className="min-w-0">
                <span className="line-clamp-2 block text-sm text-orq-ink">{latestUpdate(summary)}</span>
                <span className="block truncate text-sm text-orq-ink-muted">{summary.title} · {timeAgo(summary.updatedAt)}</span>
              </span>
            </Link>
          </li>
        ))}
      </ol>
    </aside>
  );
}
