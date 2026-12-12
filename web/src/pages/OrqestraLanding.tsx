import { useEffect } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { HOME_EXAMPLE_PROMPTS } from "../lib/discover";
import { Wordmark } from "../components/OrqestraFrame";
import {
  BUTTON_GHOST, BUTTON_PRIMARY, DISPLAY, HowItWorks, InControl, LEDE, PAGE, PlatformIntro, TITLE,
} from "../components/PlatformSections";
import { cn } from "../lib/utils";

const SECONDARY = "orq-focus inline-flex min-h-11 items-center rounded-full px-4 text-sm text-orq-ink hover:bg-orq-stone";

function PublicHeader() {
  return (
    <header className="sticky top-0 z-30 border-b border-orq-border bg-orq-surface/90 backdrop-blur">
      <div className={cn(PAGE, "flex min-h-16 items-center justify-between gap-2")}>
        <Wordmark />
        <nav aria-label="Account" className="flex items-center gap-1 sm:gap-2">
          <Link to="/sign-in" className={SECONDARY}>Sign in</Link>
          <Link to="/sign-up" className={cn(BUTTON_PRIMARY, "h-11 px-4.5")}>Get started</Link>
        </nav>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <>
      <section aria-labelledby="orq-hero" className={cn(PAGE, "pt-10 md:pt-16 lg:pt-22")}>
        <div className="grid items-end gap-x-6 gap-y-8 xl:grid-cols-12">
          <div className="xl:col-span-8">
            <p className="orq-kicker mb-5.5">Your AI team, on request</p>
            <h1 id="orq-hero" className={DISPLAY}>
              {"Big ideas "}<br className="hidden sm:inline" />deserve <em>a team.</em>
            </h1>
          </div>
          <div className="flex flex-col items-start gap-7 xl:col-span-4">
            <p className={LEDE}>
              Describe what you need done in your own words. You'll see a plan and a cost estimate before any work starts.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <Link to="/sign-up" className={BUTTON_PRIMARY}>Get started <ArrowRight className="size-4.5" aria-hidden="true" /></Link>
              <Link to="/sign-in" className={BUTTON_GHOST}>I have an account</Link>
            </div>
          </div>
        </div>
      </section>
      {/* The same sheet as the signed-in request box, holding examples instead of a field. */}
      <section aria-labelledby="orq-asks" className={cn(PAGE, "mb-14 mt-10 md:mb-24 md:mt-16")}>
        <div className="border border-orq-border-strong bg-orq-raised shadow-orq-lift">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-orq-border px-5 py-4 md:px-7">
            <h2 id="orq-asks" className="orq-kicker">Things people ask for</h2>
            <p className="text-sm text-orq-ink-muted sm:text-right">Every request gets a plan and an estimate first.</p>
          </div>
          <ul className="divide-y divide-orq-border">
            {HOME_EXAMPLE_PROMPTS.map((prompt) => (
              <li key={prompt} className="orq-display px-5 py-5 text-2xl text-orq-ink md:px-7 lg:text-3xl">“{prompt}”</li>
            ))}
          </ul>
        </div>
      </section>
    </>
  );
}

function Closer() {
  return (
    <section aria-labelledby="orq-closer" className={cn(PAGE, "py-18 md:py-32")}>
      <div className="flex flex-col items-start gap-5.5 border-t border-orq-ink pt-10 md:pt-16">
        <h2 id="orq-closer" className={cn(TITLE, "text-orq-ink")}>Start with <em>a sentence.</em></h2>
        <p className={cn(LEDE, "max-w-lg")}>Create an account, then say what you want. You'll see the plan and the estimate before anything is spent.</p>
        <Link to="/sign-up" className={BUTTON_PRIMARY}>Create your account <ArrowRight className="size-4.5" aria-hidden="true" /></Link>
      </div>
    </section>
  );
}

/** What a signed-out visitor sees at `/`: what Orqestra is, and the way in. */
export function OrqestraLanding() {
  useEffect(() => {
    document.title = "Orqestra";
  }, []);
  return (
    <div className="orq-surface min-h-dvh">
      <PublicHeader />
      <main>
        <Hero />
        <PlatformIntro />
        <HowItWorks />
        <InControl />
        <Closer />
      </main>
    </div>
  );
}
