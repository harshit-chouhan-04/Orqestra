import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { missionsApi } from "../api/missions";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { DISCOVER_CATEGORIES, HOME_EXAMPLE_PROMPTS } from "../lib/discover";
import { sortRequests } from "../lib/status";
import { Link, useLocation } from "react-router-dom";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { RequestCard } from "../components/RequestCard";
import { RequestComposer, type RequestComposerSeed } from "../components/RequestComposer";

const RECENT_LIMIT = 6;
/** How many of the newest requests Home reads to pick the recent ones from. */
const RECENT_POOL = 50;

/** Router state other pages pass to prefill the request box (Discover, "Ask for changes", drafts). */
export function seedFromLocation(state: unknown): RequestComposerSeed | null {
  if (!state || typeof state !== "object") return null;
  const value = state as { prompt?: unknown; followUpOf?: unknown; draftId?: unknown };
  if (typeof value.prompt !== "string") return null;
  const followUpOf = value.followUpOf && typeof value.followUpOf === "object"
    && typeof (value.followUpOf as { id?: unknown }).id === "string"
    && typeof (value.followUpOf as { title?: unknown }).title === "string"
    ? value.followUpOf as { id: string; title: string }
    : null;
  return { prompt: value.prompt, followUpOf, draftId: typeof value.draftId === "string" ? value.draftId : null };
}

function RecentWork({ companyId }: { companyId: string }) {
  // The newest requests, with what needs you first among them.
  const listQuery = useQuery({
    queryKey: queryKeys.missions.page(companyId, { limit: RECENT_POOL }),
    queryFn: () => missionsApi.list(companyId, { limit: RECENT_POOL }),
  });
  const view = useQueryView(listQuery);
  const recent = useMemo(() => sortRequests(listQuery.data?.items ?? []).slice(0, RECENT_LIMIT), [listQuery.data]);

  if (listQuery.isLoading) {
    return <div className="grid gap-3 md:grid-cols-2">{[0, 1].map((key) => <Skeleton key={key} className="h-32 rounded-xl" />)}</div>;
  }
  if (view.kind === "error") {
    return <QueryErrorState error={view.error} action="load your recent work" onRetry={view.retry} retrying={view.isFetching} />;
  }
  if (recent.length === 0) {
    return <p className="text-base text-orq-ink-muted">Nothing yet. Your requests will show up here as your team works on them.</p>;
  }
  return (
    <ul className="grid gap-3 md:grid-cols-2">
      {recent.map((summary) => <li key={summary.id}><RequestCard summary={summary} /></li>)}
    </ul>
  );
}

export function OrqestraHome() {
  const { companyId: selectedCompanyId } = useWorkspace();
  const location = useLocation();
  const seed = useMemo(() => seedFromLocation(location.state), [location.state]);

  return (
    <OrqestraFrame title="Home">
      {selectedCompanyId ? (
        <div className="space-y-16">
          <section aria-labelledby="orq-hero" className="orq-reading mx-auto space-y-6 pt-4 text-center sm:pt-10">
            <h1 id="orq-hero" className="orq-display text-4xl font-semibold text-orq-ink sm:text-5xl">
              What do you need done?
            </h1>
            <p className="text-lg text-orq-ink-muted">Tell Orqestra what you need. Your AI team gets it done.</p>
            <div className="text-left">
              <RequestComposer companyId={selectedCompanyId} seed={seed} examples={seed ? [] : HOME_EXAMPLE_PROMPTS} />
            </div>
          </section>

          <section aria-labelledby="orq-recent" className="space-y-4">
            <div className="flex items-center justify-between gap-4">
              <h2 id="orq-recent" className="orq-display text-2xl font-semibold text-orq-ink">Recent work</h2>
              <Link to="/work" className="orq-focus inline-flex min-h-11 items-center gap-1 rounded-md text-sm text-orq-accent hover:underline">
                See all <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </div>
            <RecentWork companyId={selectedCompanyId} />
          </section>

          <section aria-labelledby="orq-discover" className="space-y-4">
            <div className="flex items-center justify-between gap-4">
              <h2 id="orq-discover" className="orq-display text-2xl font-semibold text-orq-ink">Discover what your team can do</h2>
              <Link to="/discover" className="orq-focus inline-flex min-h-11 items-center gap-1 rounded-md text-sm text-orq-accent hover:underline">
                Browse ideas <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </div>
            <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
              {DISCOVER_CATEGORIES.map((category) => (
                <li key={category.key}>
                  <Link
                    to={`/discover#${category.key}`}
                    className="orq-focus flex h-full min-h-24 flex-col gap-3 rounded-xl border border-orq-border bg-orq-raised p-4 transition-colors hover:border-orq-accent"
                  >
                    <category.icon className="size-5 text-orq-accent" aria-hidden="true" />
                    <span className="text-sm font-medium text-orq-ink">{category.title}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        </div>
      ) : null}
    </OrqestraFrame>
  );
}
