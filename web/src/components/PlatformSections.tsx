import type { ReactNode } from "react";
import { HOW_IT_WORKS, IN_CONTROL, PLATFORM_FACTS, PLATFORM_INTRO } from "../lib/platform";
import { cn } from "../lib/utils";

/*
 * The sections that explain Orqestra, shared by the signed-in Home and the
 * public landing page. Every line comes from lib/platform.ts.
 */

export function PlatformIntro() {
  return (
    <section aria-labelledby="orq-about" className="orq-page mx-auto px-4 py-16 md:px-6 lg:px-10 lg:py-24">
      <div className="grid gap-8 lg:grid-cols-12">
        <h2 id="orq-about" className="orq-kicker lg:col-span-3">What Orqestra is</h2>
        <div className="lg:col-span-9">
          <p className="orq-display text-3xl text-orq-ink sm:text-4xl lg:text-5xl">{PLATFORM_INTRO}</p>
          <dl className="mt-12 grid border-t border-orq-ink sm:grid-cols-3 sm:gap-8">
            {PLATFORM_FACTS.map((fact) => (
              <div key={fact.mark} className="flex gap-4 border-b border-orq-border py-5 sm:block sm:border-b-0">
                <dt className="orq-display text-4xl text-orq-ink sm:text-5xl">{fact.mark}</dt>
                <dd className="text-base text-orq-ink-muted sm:mt-3">{fact.text}</dd>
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
  return <div aria-hidden="true" className={cn("w-full max-w-56 border border-orq-border bg-orq-raised p-4 shadow-orq-lift", className)}>{children}</div>;
}
function Bar({ className }: { className?: string }) {
  return <span className={cn("block h-1.5 rounded-full bg-orq-stone", className)} />;
}
const ILLUSTRATIONS = [
  <Sheet key="a" className="-rotate-2">
    <p className="orq-kicker">Your request</p>
    <p className="orq-display mt-2 text-lg text-orq-ink">“Plan a month of posts for my bakery.”</p>
    <div className="mt-3 flex gap-1"><span className="rounded-full bg-orq-accent-soft px-2 py-0.5 text-xs text-orq-accent">Files: 2</span></div>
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
    <div className="mt-3 grid h-8 place-items-center rounded-full bg-orq-accent text-xs text-orq-accent-foreground">Approve and start</div>
  </Sheet>,
  <div key="d" aria-hidden="true" className="flex w-full max-w-60 flex-col gap-2">
    <span className="self-end rounded-2xl rounded-br-sm bg-orq-stone px-3 py-1.5 text-xs text-orq-ink">Can it be warmer?</span>
    <span className="rounded-2xl rounded-tl-sm border border-orq-border bg-orq-raised px-3 py-2 text-xs text-orq-ink">Step 3 of 4 done. Captions are next.</span>
    <span className="flex items-center gap-1 rounded-2xl rounded-tl-sm border border-orq-border bg-orq-raised px-3 py-2 text-xs text-orq-success"><span className="size-2 rounded-full bg-orq-sage" />Results are ready</span>
  </div>,
];

export function HowItWorks() {
  return (
    <section aria-labelledby="orq-how" className="border-y border-orq-border bg-orq-raised">
      <div className="orq-page mx-auto px-4 py-16 md:px-6 lg:px-10 lg:py-24">
        <div className="mb-10 flex flex-wrap items-end justify-between gap-4 border-b border-orq-ink pb-5">
          <h2 id="orq-how" className="orq-display text-4xl text-orq-ink sm:text-5xl">How it <em>works</em></h2>
          <p className="text-sm text-orq-ink-muted">From one sentence to finished work</p>
        </div>
        <ol className="grid gap-10 sm:grid-cols-2 lg:grid-cols-4 lg:gap-7">
          {HOW_IT_WORKS.map((step, index) => (
            <li key={step.title} className="space-y-3">
              <div className="mb-5 grid aspect-4/3 place-items-center overflow-hidden border border-orq-border bg-orq-surface p-6">{ILLUSTRATIONS[index]}</div>
              <span className="orq-display text-lg text-orq-ink-muted">0{index + 1}</span>
              <h3 className="orq-display text-2xl text-orq-ink">{step.title}</h3>
              <p className="text-base text-orq-ink-muted">{step.body}</p>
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
      <div className="orq-page mx-auto grid gap-12 px-4 py-16 md:px-6 lg:grid-cols-12 lg:px-10 lg:py-24">
        <div className="space-y-5 lg:col-span-5">
          <p className="orq-kicker text-orq-night-muted">You stay in control</p>
          <h2 id="orq-control" className="orq-display text-5xl sm:text-6xl">Nothing moves <em>without you.</em></h2>
          <p className="max-w-md text-lg text-orq-night-muted">A team that works on its own, with the decisions that matter left to you. In plain words, with no models or settings to learn.</p>
        </div>
        <ul className="lg:col-span-6 lg:col-start-7">
          {IN_CONTROL.map(({ icon: Icon, title, body }) => (
            <li key={title} className="flex gap-4 border-t border-orq-night-muted/25 py-6 last:border-b">
              <Icon className="mt-1 size-5 shrink-0 text-orq-sage" aria-hidden="true" />
              <div className="space-y-1.5">
                <h3 className="orq-display text-2xl">{title}</h3>
                <p className="text-base text-orq-night-muted">{body}</p>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
