import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { missionsApi } from "../api/missions";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { DISCOVER_CATEGORIES } from "../lib/discover";
import { cn } from "../lib/utils";
import { requestStatus, sortRequests } from "../lib/status";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { RequestComposer, type RequestComposerSeed } from "../components/RequestComposer";
import {
  BUTTON_PRIMARY, DISPLAY, H2, H3, HowItWorks, InControl, LEDE, PAGE, PlatformIntro, SECTION_Y, TITLE,
} from "../components/PlatformSections";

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
  // The page scrolls inside the frame's main area, not the window.
  document.getElementById("orq-main")?.scrollTo?.({ top: 0, behavior: "smooth" });
  document.getElementById("orq-request-box")?.querySelector("textarea")?.focus({ preventScroll: true });
}

/**
 * The decision band: shown only when requests are waiting for you, and a
 * spacer otherwise. Every word comes from the request list.
 */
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
    return (
      <div className={cn(PAGE, "py-14 md:py-20")}>
        <p role="status" className="text-sm text-orq-ink-muted">Your requests didn't load. <Link to="/work" className="orq-focus underline underline-offset-2">Open My Work</Link></p>
      </div>
    );
  }
  if (!waiting.length) return <div aria-hidden="true" className="h-14 md:h-24" />;
  const first = waiting[0]!;
  return (
    <section aria-label="Needs you" className="my-14 bg-orq-night text-orq-night-ink md:my-24">
      <div className={cn(PAGE, "flex flex-wrap items-center justify-between gap-6 py-5.5")}>
        <div className="flex min-w-0 flex-wrap items-center gap-x-4.5 gap-y-2">
          <span className="orq-kicker text-orq-night-muted">Needs you</span>
          <p className="orq-display min-w-0 text-2xl md:text-3xl">
            {waiting.length === 1 ? first.title : `${waiting.length} requests are waiting for you.`}
          </p>
        </div>
        <Link
          to={waiting.length === 1 ? `/work/${first.id}` : "/work"}
          className="orq-focus inline-flex h-12 shrink-0 items-center gap-2.5 rounded-full bg-orq-night-ink px-5.5 text-sm font-medium text-orq-night transition-opacity hover:opacity-90"
        >
          {waiting.length === 1 ? "Open the request" : "Open My Work"} <ArrowRight className="size-4.5" aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
}

function Hero({ companyId, seed }: { companyId: string; seed: RequestComposerSeed | null }) {
  const { user } = useWorkspace();
  return (
    <>
      <section aria-labelledby="orq-hero" className={cn(PAGE, "pt-10 md:pt-16 lg:pt-22")}>
        <div className="grid items-end gap-x-6 gap-y-8 xl:grid-cols-12">
          <div className="xl:col-span-8">
            <p className="orq-kicker mb-5.5">{greeting(user.name)}</p>
            <h1 id="orq-hero" className={DISPLAY}>
              {"Big ideas "}<br className="hidden sm:inline" />deserve <em>a team.</em>
            </h1>
          </div>
          <p className={cn(LEDE, "xl:col-span-4")}>
            What do you need done? Describe it in your own words. You'll see a plan and a cost estimate before any work starts.
          </p>
        </div>
      </section>
      <section aria-label="Your request" id="orq-request-box" className={cn(PAGE, "mt-10 md:mt-16")}>
        <RequestComposer companyId={companyId} seed={seed} examples={seed ? [] : STARTING_POINTS} />
      </section>
      <NeedsYou companyId={companyId} />
    </>
  );
}

/** Short starting points under the request box, one per kind of work. */
const STARTING_POINTS = DISCOVER_CATEGORIES
  .filter((category) => category.prompts.length)
  .slice(0, 6)
  .map((category) => ({ label: category.title, prompt: category.prompts[0]! }));

/** The Discover index: every kind of work, each filling the request box with an example. */
function StartingPoints({ onPick }: { onPick: (prompt: string) => void }) {
  const categories = DISCOVER_CATEGORIES.filter((category) => category.prompts.length);
  return (
    <section aria-labelledby="orq-kinds" className={cn(PAGE, SECTION_Y)}>
      <div className="grid gap-x-6 gap-y-8 lg:grid-cols-12">
        <div className="flex flex-col items-start lg:col-span-4">
          <p className="orq-kicker mb-3.5">Discover</p>
          <h2 id="orq-kinds" className={cn(H2, "mb-4.5")}>Not sure where <em>to start?</em></h2>
          <p className="mb-6 text-sm leading-relaxed text-orq-ink-soft">
            Pick a kind of work to fill the request box with an example. Your Planner brings in only the specialists it needs, and you can change every word before you send it.
          </p>
          <Link to="/discover" className="orq-focus inline-flex min-h-11 items-center gap-1.5 text-sm font-medium text-orq-ink hover:text-orq-accent">
            <span className="border-b border-current pb-px">Browse every starting point</span> <ArrowRight className="size-3.5" aria-hidden="true" />
          </Link>
        </div>
        <ol className="lg:col-span-7 lg:col-start-6">
          {categories.map((category, index) => (
            <li key={category.key} className="border-t border-orq-border last:border-b">
              <button
                type="button"
                onClick={() => onPick(category.prompts[0]!)}
                className="orq-focus group flex min-h-16 w-full items-center gap-4 px-1 py-2.5 text-left transition-all hover:pl-3.5 hover:text-orq-accent-deep"
              >
                <span className="orq-display w-10 shrink-0 text-base text-orq-ink-muted">{String(index + 1).padStart(2, "0")}</span>
                <span className={cn(H3, "flex-1 group-hover:text-orq-accent-deep")}>{category.title}</span>
                <span className="hidden max-w-64 text-right text-sm text-orq-ink-muted md:block">{category.description}</span>
                <ArrowUpRight className="size-4.5 shrink-0" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function Closer() {
  return (
    <section aria-labelledby="orq-closer" className={cn(PAGE, "pb-18 md:pb-32")}>
      <div className="flex flex-col items-start gap-5.5 border-t border-orq-ink pt-10 md:pt-16">
        <h2 id="orq-closer" className={cn(TITLE, "text-orq-ink")}>Start with <em>a sentence.</em></h2>
        <p className={cn(LEDE, "max-w-lg")}>Say what you want in your own words. You'll see the plan and the estimate before anything is spent.</p>
        <button type="button" onClick={scrollToComposer} className={BUTTON_PRIMARY}>
          Write your request <ArrowRight className="size-4.5" aria-hidden="true" />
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
          <InControl />
          <StartingPoints onPick={(prompt) => { setPicked({ prompt }); scrollToComposer(); }} />
          <Closer />
        </>
      ) : null}
    </OrqestraFrame>
  );
}
