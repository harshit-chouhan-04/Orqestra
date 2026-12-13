import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import { Link, useLocation } from "react-router-dom";
import { DISCOVER_CATEGORIES, type DiscoverCategory } from "../lib/discover";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { ArtDrawing, CategoryArt, type ArtKind, type ArtTone } from "../components/discover/CategoryArt";

const LETTERS = "abcdefgh";
const CUSTOM_PROMPT_TEXT = "Describe your own request in your words.";

/** Which illustration and plate tint each category gets. Decorative only. */
const ART: Record<string, { kind: ArtKind; tone: ArtTone }> = {
  grow: { kind: "chart", tone: "night" },
  marketing: { kind: "calendar", tone: "coral" },
  research: { kind: "report", tone: "stone" },
  content: { kind: "doc", tone: "sage" },
  build: { kind: "website", tone: "night" },
  planning: { kind: "deck", tone: "cobalt" },
  data: { kind: "donut", tone: "coral" },
  productivity: { kind: "checklist", tone: "sage" },
  learning: { kind: "lesson", tone: "cobalt" },
  custom: { kind: "blank", tone: "stone" },
};
const artFor = (key: string) => ART[key] ?? { kind: "blank" as const, tone: "stone" as const };

/** Two curated groups of categories shown above the full list. */
const COLLECTIONS: { title: string; emphasis: string; night: boolean; keys: string[]; art: ArtKind[] }[] = [
  { title: "Grow your", emphasis: "business", night: true, keys: ["grow", "planning", "research", "data"], art: ["chart", "report", "deck"] },
  { title: "Create", emphasis: "something", night: false, keys: ["content", "build", "marketing", "learning"], art: ["website", "calendar", "doc"] },
];

interface Shown {
  category: DiscoverCategory;
  index: number;
  prompts: string[];
}

function matches(text: string, query: string) {
  return text.toLowerCase().includes(query);
}

/** Starting points by category. Picking one opens Home with the request box filled in. */
export function OrqestraDiscover() {
  const { hash } = useLocation();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState("all");
  const scrollTo = useRef<string | null>(null);

  // A link to /discover#key lands on that category.
  useEffect(() => {
    const key = hash.slice(1);
    if (!key || !DISCOVER_CATEGORIES.some((category) => category.key === key)) return;
    document.getElementById(key)?.scrollIntoView?.({ block: "start" });
  }, [hash]);

  // After a collection pick filters the list, bring the category into view.
  useEffect(() => {
    if (!scrollTo.current) return;
    document.getElementById(scrollTo.current)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
    scrollTo.current = null;
  }, [active]);

  const shown = useMemo<Shown[]>(() => {
    const q = query.trim().toLowerCase();
    return DISCOVER_CATEGORIES.map((category, index) => {
      const prompts = category.prompts.length ? category.prompts : [""];
      if (!q || matches(`${category.title} ${category.chip} ${category.description}`, q)) return { category, index, prompts };
      return { category, index, prompts: category.prompts.filter((prompt) => matches(prompt, q)) };
    }).filter((entry) => (active === "all" || entry.category.key === active) && entry.prompts.length > 0);
  }, [query, active]);

  const pick = (key: string) => {
    setQuery("");
    setActive(key);
    scrollTo.current = key;
  };
  const trimmed = query.trim();

  return (
    <OrqestraFrame title="Discover" layout="wide">
      <div className="mx-auto w-full max-w-7xl px-4 pb-24 md:px-6 lg:px-10">
        <header className="pt-10 text-center sm:pt-16 lg:pt-20">
          <p className="orq-kicker text-orq-ink-muted">Discover</p>
          <h1 className="orq-display mt-5 text-5xl text-orq-ink sm:text-7xl lg:text-8xl">
            What do you want<br />to <em>make</em> next?
          </h1>
          <p className="mx-auto mt-5 max-w-xl text-base text-orq-ink-muted">
            Pick a starting point and make it yours. Nothing is sent until you press Get started.
          </p>
          <div className="relative mx-auto mt-8 max-w-2xl">
            <Search className="pointer-events-none absolute left-5.5 top-1/2 size-5 -translate-y-1/2 text-orq-ink-muted" aria-hidden="true" />
            <label htmlFor="orq-discover-q" className="sr-only">Search starting points</label>
            <input
              id="orq-discover-q"
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search: website, budget, research…"
              className="orq-focus h-15 w-full rounded-full border border-orq-border-strong bg-orq-raised pl-14 pr-6 text-base text-orq-ink placeholder:text-orq-ink-muted sm:text-lg"
            />
          </div>
        </header>

        <nav aria-label="Categories" className="sticky top-0 z-10 -mx-4 mt-8 bg-orq-surface/90 px-4 py-4 backdrop-blur md:-mx-6 md:px-6 lg:-mx-10 lg:px-10">
          <div className="flex gap-2 overflow-x-auto lg:flex-wrap lg:justify-center">
            {[{ key: "all", chip: "Everything" }, ...DISCOVER_CATEGORIES].map((category) => {
              const pressed = active === category.key;
              return (
                <button
                  key={category.key}
                  type="button"
                  aria-pressed={pressed}
                  onClick={() => { setActive(category.key); setQuery(""); }}
                  className={`orq-focus min-h-11 shrink-0 rounded-full border px-4 text-sm transition-colors ${
                    pressed ? "border-orq-ink bg-orq-ink text-orq-surface" : "border-orq-border-strong text-orq-ink hover:border-orq-ink"
                  }`}
                >
                  {category.chip}
                </button>
              );
            })}
          </div>
        </nav>

        {active === "all" && !trimmed ? <Collections onPick={pick} /> : null}

        <div className="pt-6">
          {shown.length === 0 ? (
            <div className="py-24 text-center" role="status">
              <p className="orq-display text-3xl text-orq-ink">Nothing called “{trimmed}” yet.</p>
              <p className="mx-auto mt-3 max-w-md text-base text-orq-ink-muted">
                You don't need a starting point. Describe it in your own words and your Planner will plan it.
              </p>
              <Link
                to="/"
                state={{ prompt: trimmed }}
                className="orq-focus mt-6 inline-flex min-h-11 items-center gap-2 rounded-full bg-orq-ink px-6 text-sm font-medium text-orq-surface"
              >
                Start “{trimmed}” as a request <ArrowUpRight className="size-4" aria-hidden="true" />
              </Link>
            </div>
          ) : shown.map((entry, position) => <CategorySection key={entry.category.key} entry={entry} flip={position % 2 === 1} />)}
        </div>
      </div>
    </OrqestraFrame>
  );
}

function Collections({ onPick }: { onPick: (key: string) => void }) {
  const byKey = new Map(DISCOVER_CATEGORIES.map((category) => [category.key, category]));
  return (
    <section aria-label="Collections" className="grid gap-6 pt-6 lg:grid-cols-12">
      {COLLECTIONS.map((collection, i) => (
        <article
          key={collection.emphasis}
          className={`flex min-h-120 flex-col gap-7 p-6 sm:p-10 ${i === 0 ? "bg-orq-night lg:col-span-7" : "bg-orq-warn-soft lg:col-span-5"}`}
        >
          <h2 className={`orq-display text-4xl sm:text-5xl ${collection.night ? "text-orq-night-ink" : "text-orq-ink"}`}>
            {collection.title} <em>{collection.emphasis}</em>
          </h2>
          <div className="relative min-h-52 flex-1" aria-hidden="true">
            {collection.art.map((kind, j) => (
              <div
                key={kind}
                className={`absolute bg-orq-surface shadow-orq-lift ${i === 0 ? "w-5/12" : "w-7/12"} ${
                  (i === 0 ? ["left-0 top-6 -rotate-4", "left-1/4 top-0 rotate-2", "left-7/12 top-10 rotate-5"] : ["left-0 top-6 -rotate-4", "left-1/5 top-0 rotate-2", "left-2/5 top-12 rotate-5"])[j]
                }`}
              >
                <ArtDrawing kind={kind} className="block aspect-4/3 w-full" />
              </div>
            ))}
          </div>
          <ol className="grid gap-x-5 gap-y-1.5 sm:grid-cols-2">
            {collection.keys.map((key, j) => {
              const category = byKey.get(key);
              if (!category) return null;
              return (
                <li key={key}>
                  <button
                    type="button"
                    onClick={() => onPick(key)}
                    className={`orq-focus flex min-h-11 w-full items-center gap-2.5 text-left text-sm transition-all hover:pl-2 ${
                      collection.night ? "text-orq-night-ink" : "text-orq-ink"
                    }`}
                  >
                    <span className={`font-orq-display ${collection.night ? "text-orq-night-muted" : "text-orq-ink-muted"}`}>{LETTERS[j]}.</span>
                    <span className="flex-1">{category.title}</span>
                    <ArrowUpRight className="size-4 shrink-0" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ol>
        </article>
      ))}
    </section>
  );
}

function CategorySection({ entry, flip }: { entry: Shown; flip: boolean }) {
  const { category, index, prompts } = entry;
  const art = artFor(category.key);
  return (
    <section
      id={category.key}
      aria-labelledby={`discover-${category.key}`}
      className="grid scroll-mt-24 gap-7 border-t border-orq-ink py-14 lg:grid-cols-12 lg:gap-x-6"
    >
      <CategoryArt
        kind={art.kind}
        tone={art.tone}
        className={`lg:col-span-5 lg:row-start-1 ${flip ? "lg:col-start-8" : "lg:col-start-1"} ${index % 3 === 0 ? "aspect-4/5" : "aspect-5/4"}`}
      />
      <div className={`flex flex-col justify-between gap-7 lg:col-span-6 lg:row-start-1 ${flip ? "lg:col-start-1" : "lg:col-start-7"}`}>
        <div>
          <span className="orq-kicker text-orq-ink-muted">{String(index + 1).padStart(2, "0")}</span>
          <h2 id={`discover-${category.key}`} className="orq-display mt-2 text-5xl text-orq-ink sm:text-6xl">{category.title}</h2>
          <p className="mt-3.5 text-lg text-orq-ink-soft">{category.description}</p>
        </div>
        <ol>
          {prompts.map((prompt, j) => (
            <li key={prompt || "custom"} className="border-t border-orq-border">
              <Link
                to="/"
                state={{ prompt }}
                className="orq-focus group flex min-h-15 w-full items-start gap-4 py-4 text-left text-orq-ink transition-all hover:pl-2 hover:text-orq-accent-deep"
              >
                <span className="w-5 shrink-0 font-orq-display text-lg text-orq-ink-muted" aria-hidden="true">{LETTERS[j]}.</span>
                <span className="flex-1 text-base sm:text-lg">{prompt || CUSTOM_PROMPT_TEXT}</span>
                <span className="mt-1 hidden shrink-0 text-xs text-orq-ink-muted sm:inline" aria-hidden="true">Start a request</span>
                <ArrowUpRight className="mt-1 size-4.5 shrink-0" aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
