import type { ReactNode } from "react";
import { HOW_IT_WORKS, IN_CONTROL, PLATFORM_FACTS, PLATFORM_INTRO_PARTS } from "../lib/platform";
import { cn } from "../lib/utils";

/*
 * The sections that explain Orqestra, shared by the signed-in Home and the
 * public landing page. Every line comes from lib/platform.ts.
 */

/** The page column: Studio page width with the Studio gutter. */
export const PAGE = "orq-page mx-auto px-5 md:px-8 lg:px-12";
/** Vertical rhythm of a full section. */
export const SECTION_Y = "py-14 md:py-20 lg:py-24";
/** Studio type scale (Instrument Serif, weight 400). */
/** `.orq-display` fixes line-height at 1.05; the hero sets its own tighter one. */
export const DISPLAY = "font-orq-display font-normal tracking-tight leading-none text-balance text-6xl text-orq-ink sm:text-7xl md:text-8xl 2xl:text-9xl";
export const TITLE = "orq-display text-4xl sm:text-5xl md:text-6xl lg:text-7xl";
export const H2 = "orq-display text-3xl text-orq-ink md:text-4xl lg:text-5xl";
export const H3 = "orq-display text-2xl text-orq-ink xl:text-3xl";
export const LEDE = "max-w-md text-lg text-orq-ink-soft lg:text-xl";
/** Pill buttons and chips. */
export const BUTTON_PRIMARY =
  "orq-focus inline-flex h-12 shrink-0 items-center justify-center gap-2.5 whitespace-nowrap rounded-full bg-orq-accent px-5.5 text-sm font-medium text-orq-accent-foreground transition-colors hover:bg-orq-accent-deep disabled:opacity-45";
export const BUTTON_GHOST =
  "orq-focus inline-flex h-12 shrink-0 items-center justify-center gap-2.5 whitespace-nowrap rounded-full border border-orq-border-strong px-5.5 text-sm font-medium text-orq-ink transition-colors hover:border-orq-ink";
export const CHIP =
  "orq-focus inline-flex min-h-11 shrink-0 items-center gap-2 rounded-full border border-orq-border-strong bg-orq-raised px-4 text-sm text-orq-ink transition-colors hover:border-orq-ink disabled:opacity-45";

/** A section heading over an ink rule, with a short note on the right. */
export function SectionHead({ id, children, note }: { id: string; children: ReactNode; note?: ReactNode }) {
  return (
    <div className="mb-8 flex flex-wrap items-end justify-between gap-x-6 gap-y-2 border-b border-orq-ink pb-4.5">
      <h2 id={id} className={H2}>{children}</h2>
      {note ? <p className="text-sm text-orq-ink-muted">{note}</p> : null}
    </div>
  );
}

export function PlatformIntro() {
  return (
    <section aria-labelledby="orq-about" className={cn(PAGE, SECTION_Y)}>
      <div className="grid gap-x-6 gap-y-10 lg:grid-cols-12">
        <h2 id="orq-about" className="orq-kicker lg:col-span-3">What Orqestra is</h2>
        <div className="lg:col-span-9">
          <p className="orq-display text-3xl text-orq-ink md:text-4xl lg:text-5xl">
            {PLATFORM_INTRO_PARTS.map((part) => (part.emphasis ? <em key={part.text}>{part.text}</em> : part.text))}
          </p>
          <dl className="mt-10 grid border-t border-orq-ink md:mt-16 md:grid-cols-3 md:gap-6">
            {PLATFORM_FACTS.map((fact) => (
              <div key={fact.mark} className="flex items-center gap-4 border-b border-orq-border py-3.5 md:block md:border-b-0 md:pb-0 md:pt-4.5">
                <dt className="orq-display w-20 shrink-0 text-5xl text-orq-ink md:w-auto md:text-6xl lg:text-7xl">{fact.mark}</dt>
                <dd className="max-w-60 text-sm text-orq-ink-soft md:mt-2.5">{fact.text}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
    </section>
  );
}

/* The drawn cards beside each step: plain shapes in Studio tokens, no real data. */
function Sheet({ children, className }: { children: ReactNode; className?: string }) {
  return <div aria-hidden="true" className={cn("w-full max-w-56 border border-orq-border-strong bg-orq-raised px-4 py-3.5 shadow-orq-lift", className)}>{children}</div>;
}
function Bar({ className }: { className?: string }) {
  return <span className={cn("block h-1.5 rounded-full bg-orq-stone", className)} />;
}
const ILLUSTRATIONS = [
  <Sheet key="a" className="-rotate-2">
    <p className="orq-kicker">Your request</p>
    <p className="orq-display mt-2 text-lg text-orq-ink">“Plan a month of posts for my bakery.”</p>
    <div className="mt-2.5 flex gap-1"><span className="rounded-full bg-orq-accent-soft px-2 py-0.5 text-xs text-orq-accent-deep">Files: 2</span></div>
  </Sheet>,
  <Sheet key="b">
    <p className="orq-kicker">The plan</p>
    {["Research", "Calendar", "Captions", "Review"].map((step, index) => (
      <div key={step} className="flex items-center gap-2 border-b border-orq-border py-1.5 text-xs text-orq-ink">
        <span className="orq-display text-orq-ink-muted">0{index + 1}</span>{step}
      </div>
    ))}
    <p className="mt-2 text-xs text-orq-ink-muted">Estimate shown here</p>
  </Sheet>,
  <Sheet key="c">
    <p className="orq-kicker">Start work</p>
    <div className="mt-3 flex items-center justify-between border-t border-orq-ink pt-2 text-xs text-orq-ink">Spending limit<Bar className="w-12" /></div>
    <div className="mt-3 grid h-7.5 place-items-center rounded-full bg-orq-accent text-xs text-orq-accent-foreground">Approve and start</div>
  </Sheet>,
  <div key="d" aria-hidden="true" className="flex w-full max-w-60 flex-col gap-2.5">
    <span className="self-end rounded-2xl rounded-br-sm bg-orq-stone px-3 py-1.5 text-xs text-orq-ink">Can it be warmer?</span>
    <span className="rounded-2xl rounded-tl-sm border border-orq-border-strong bg-orq-raised px-2.5 py-2 text-xs text-orq-ink">Step 3 of 4 done. Captions are next.</span>
    <span className="flex items-center gap-1 rounded-2xl rounded-tl-sm border border-orq-border-strong bg-orq-raised px-2.5 py-2 text-xs text-orq-success"><span className="size-2 rounded-full bg-orq-sage" />Results are ready</span>
  </div>,
];

export function HowItWorks() {
  return (
    <section aria-labelledby="orq-how" className="border-y border-orq-border bg-orq-raised">
      <div className={cn(PAGE, SECTION_Y)}>
        <SectionHead id="orq-how" note="From one sentence to finished work">How it <em>works</em></SectionHead>
        <ol className="grid gap-10 sm:grid-cols-2 sm:gap-7 xl:grid-cols-4">
          {HOW_IT_WORKS.map((step, index) => (
            <li key={step.title}>
              <div className="mb-4.5 grid aspect-4/3 place-items-center overflow-hidden border border-orq-border bg-orq-surface p-5.5">{ILLUSTRATIONS[index]}</div>
              <span className="orq-display text-base text-orq-ink-muted">0{index + 1}</span>
              <h3 className={cn(H3, "mb-2 mt-1.5")}>{step.title}</h3>
              <p className="text-sm leading-relaxed text-orq-ink-soft">{step.body}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

export function InControl() {
  return (
    <section aria-labelledby="orq-control" className="bg-orq-night text-orq-night-ink">
      <div className={cn(PAGE, SECTION_Y, "grid gap-x-6 gap-y-12 lg:grid-cols-12")}>
        <div className="lg:col-span-5">
          <p className="orq-kicker mb-3.5 text-orq-night-muted">You stay in control</p>
          <h2 id="orq-control" className={TITLE}>Nothing moves <em>without you.</em></h2>
          <p className="mt-5.5 max-w-md text-lg text-orq-night-muted">A team that works on its own, with the decisions that matter left to you. In plain words, with no models or settings to learn.</p>
        </div>
        <ul className="lg:col-span-6 lg:col-start-7">
          {IN_CONTROL.map(({ icon: Icon, title, body }) => (
            <li key={title} className="flex gap-4.5 border-t border-orq-night-muted/25 py-6.5 last:border-b">
              <Icon className="mt-1 size-5.5 shrink-0 text-orq-sage" strokeWidth={1.5} aria-hidden="true" />
              <div>
                <h3 className="orq-display text-2xl xl:text-3xl">{title}</h3>
                <p className="mt-1.5 text-sm text-orq-night-muted">{body}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
