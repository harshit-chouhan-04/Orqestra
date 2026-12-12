import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ArrowUpRight, Hand } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { missionsApi } from "../api/missions";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { DISCOVER_CATEGORIES, HOME_EXAMPLE_PROMPTS } from "../lib/discover";
import { requestStatus, sortRequests } from "../lib/status";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { RequestComposer, type RequestComposerSeed } from "../components/RequestComposer";
import { HowItWorks, InControl, PlatformIntro } from "../components/PlatformSections";

/** How many of the newest requests Home reads to find the ones that need you. */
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

function greeting(name: string | null | undefined): string {
  const hour = new Date().getHours();
  const part = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";
  const first = name?.trim().split(/\s+/)[0];
  return first ? `${part}, ${first}` : part;
}

function scrollToComposer() {
  window.scrollTo({ top: 0, behavior: "smooth" });
  document.getElementById("orq-request-box")?.querySelector("textarea")?.focus({ preventScroll: true });
}

/** A slim line when requests are waiting for you; nothing otherwise. */
function NeedsYou({ companyId }: { companyId: string }) {
  const listQuery = useQuery({
    queryKey: queryKeys.missions.page(companyId, { limit: RECENT_POOL }),
    queryFn: () => missionsApi.list(companyId, { limit: RECENT_POOL }),
  });
  const waiting = useMemo(
    () => sortRequests(listQuery.data?.items ?? []).filter((item) => requestStatus(item) === "needs_you"),
    [listQuery.data],
  );
  if (listQuery.isError) {
    return <p role="status" className="text-sm text-orq-ink-muted">Your requests didn't load. <Link to="/work" className="orq-focus underline underline-offset-2">Open My Work</Link></p>;
  }
  if (!waiting.length) return null;
  const first = waiting[0]!;
  return (
    <Link
      to={waiting.length === 1 ? `/work/${first.id}` : "/work"}
      className="orq-focus group flex min-h-14 items-center gap-3 rounded-full border border-orq-border bg-orq-raised py-2 pl-3 pr-5 text-left transition-colors hover:border-orq-ink"
    >
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-orq-warn-soft text-orq-warn"><Hand className="size-4" aria-hidden="true" /></span>
      <span className="min-w-0 flex-1 text-sm text-orq-ink">
        <span className="font-medium">{waiting.length === 1 ? "A request needs you: " : `${waiting.length} requests need you. `}</span>
        <span className="text-orq-ink-muted">{waiting.length === 1 ? first.title : "Open My Work to see them."}</span>
      </span>
      <ArrowRight className="size-4 shrink-0 text-orq-ink-muted transition-transform group-hover:translate-x-0.5" aria-hidden="true" />
    </Link>
  );
}

function Hero({ companyId, seed }: { companyId: string; seed: RequestComposerSeed | null }) {
  const { user } = useWorkspace();
  return (
    <section aria-labelledby="orq-hero" className="orq-page mx-auto px-4 pb-16 pt-12 md:px-6 lg:px-10 lg:pt-20">
      <div className="grid gap-10 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-5">
          <p className="orq-kicker">{greeting(user.name)}</p>
          <h1 id="orq-hero" className="orq-display text-5xl text-orq-ink sm:text-6xl lg:text-7xl">
            Big ideas deserve <em>a team.</em>
          </h1>
          <p className="max-w-md text-lg text-orq-ink-muted">
            What do you need done? Describe it in your own words. You'll see a plan and a cost estimate before any work starts.
          </p>
        </div>
        <div id="orq-request-box" className="space-y-4 lg:col-span-7 lg:pt-4">
          <NeedsYou companyId={companyId} />
          <RequestComposer companyId={companyId} seed={seed} examples={seed ? [] : HOME_EXAMPLE_PROMPTS} />
        </div>
      </div>
    </section>
  );
}

function WhatYouCanAsk({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <section aria-labelledby="orq-kinds" className="orq-page mx-auto px-4 py-16 md:px-6 lg:px-10 lg:py-24">
      <div className="mb-10 grid gap-6 lg:grid-cols-12 lg:items-end">
        <div className="space-y-4 lg:col-span-7">
          <p className="orq-kicker">The specialists</p>
          <h2 id="orq-kinds" className="orq-display text-5xl text-orq-ink sm:text-6xl">A team that <em>fits the job.</em></h2>
        </div>
        <p className="text-base text-orq-ink-muted lg:col-span-4 lg:col-start-9">
          Your Planner brings in only the specialists a request needs, and they hand work to each other so you don't have to. Pick one to start from an example.
        </p>
      </div>
      <ul className="grid border-t border-orq-ink sm:grid-cols-2 lg:grid-cols-3">
        {DISCOVER_CATEGORIES.filter((category) => category.prompts.length).slice(0, 9).map((category) => (
          <li key={category.key} className="border-b border-orq-border">
            <button
              type="button"
              onClick={() => onPick(category.prompts[0]!)}
              className="orq-focus group flex min-h-11 w-full items-start gap-4 py-6 pr-4 text-left"
            >
              <span className="grid size-12 shrink-0 place-items-center rounded-full bg-orq-stone text-orq-ink transition-colors group-hover:bg-orq-accent group-hover:text-orq-accent-foreground">
                <category.icon className="size-5" aria-hidden="true" />
              </span>
              <span className="min-w-0 flex-1 space-y-1">
                <span className="orq-display block text-2xl text-orq-ink">{category.title}</span>
                <span className="block text-sm text-orq-ink-muted">{category.description}</span>
              </span>
              <ArrowUpRight className="mt-1 size-4 shrink-0 text-orq-ink-muted group-hover:text-orq-accent" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
      <Link to="/discover" className="orq-focus mt-8 inline-flex min-h-11 items-center gap-1 border-b border-orq-ink text-sm text-orq-ink">
        Browse every starting point <ArrowRight className="size-4" aria-hidden="true" />
      </Link>
    </section>
  );
}

function Closer() {
  return (
    <section aria-labelledby="orq-closer" className="orq-page mx-auto px-4 py-16 md:px-6 lg:px-10 lg:py-24">
      <div className="flex flex-col items-start gap-6 border-t border-orq-ink pt-12">
        <h2 id="orq-closer" className="orq-display text-5xl text-orq-ink sm:text-6xl">Start with <em>a sentence.</em></h2>
        <p className="max-w-lg text-lg text-orq-ink-muted">Say what you want in your own words. You'll see the plan and the estimate before anything is spent.</p>
        <button type="button" onClick={scrollToComposer} className="orq-focus inline-flex min-h-11 items-center gap-2 rounded-full bg-orq-accent px-6 text-sm font-medium text-orq-accent-foreground hover:bg-orq-accent/90">
          Write your request <ArrowRight className="size-4" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}

export function OrqestraHome() {
  const { companyId: selectedCompanyId } = useWorkspace();
  const location = useLocation();
  const fromLocation = useMemo(() => seedFromLocation(location.state), [location.state]);
  const [picked, setPicked] = useState<RequestComposerSeed | null>(null);
  const seed = picked ?? fromLocation;

  return (
    <OrqestraFrame title="Home" layout="wide">
      {selectedCompanyId ? (
        <>
          <Hero companyId={selectedCompanyId} seed={seed} />
          <PlatformIntro />
          <HowItWorks />
          <WhatYouCanAsk onPick={(prompt) => { setPicked({ prompt }); scrollToComposer(); }} />
          <InControl />
          <Closer />
        </>
      ) : null}
    </OrqestraFrame>
  );
}
