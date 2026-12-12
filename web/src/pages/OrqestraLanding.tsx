import { useEffect } from "react";
import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { HOME_EXAMPLE_PROMPTS } from "../lib/discover";
import { Wordmark } from "../components/OrqestraFrame";
import { HowItWorks, InControl, PlatformIntro } from "../components/PlatformSections";

const PRIMARY = "orq-focus inline-flex min-h-11 items-center gap-2 rounded-full bg-orq-accent px-6 text-sm font-medium text-orq-accent-foreground hover:bg-orq-accent/90";
const SECONDARY = "orq-focus inline-flex min-h-11 items-center rounded-full px-4 text-sm text-orq-ink hover:bg-orq-stone";

function PublicHeader() {
  return (
    <header className="sticky top-0 z-30 border-b border-orq-border bg-orq-surface/90 backdrop-blur">
      <div className="orq-page mx-auto flex min-h-16 items-center justify-between gap-2 px-4 md:px-6 lg:px-10">
        <Wordmark />
        <nav aria-label="Account" className="flex items-center gap-1 sm:gap-2">
          <Link to="/sign-in" className={SECONDARY}>Sign in</Link>
          <Link to="/sign-up" className={PRIMARY}>Get started</Link>
        </nav>
      </div>
    </header>
  );
}

function Hero() {
  return (
    <section aria-labelledby="orq-hero" className="orq-page mx-auto px-4 pb-16 pt-12 md:px-6 lg:px-10 lg:pt-20">
      <div className="grid gap-10 lg:grid-cols-12">
        <div className="space-y-6 lg:col-span-6">
          <p className="orq-kicker">Your AI team, on request</p>
          <h1 id="orq-hero" className="orq-display text-5xl text-orq-ink sm:text-6xl lg:text-7xl">
            Big ideas deserve <em>a team.</em>
          </h1>
          <p className="max-w-md text-lg text-orq-ink-muted">
            Describe what you need done in your own words. You'll see a plan and a cost estimate before any work starts.
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <Link to="/sign-up" className={PRIMARY}>Get started <ArrowRight className="size-4" aria-hidden="true" /></Link>
            <Link to="/sign-in" className={SECONDARY}>I have an account</Link>
          </div>
        </div>
        <div className="lg:col-span-5 lg:col-start-8 lg:pt-4">
          <div className="rounded-3xl border border-orq-border bg-orq-raised p-6 shadow-orq-lift">
            <h2 className="orq-kicker">Things people ask for</h2>
            <ul className="mt-4 divide-y divide-orq-border">
              {HOME_EXAMPLE_PROMPTS.map((prompt) => (
                <li key={prompt} className="orq-display py-4 text-xl text-orq-ink">“{prompt}”</li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}

function Closer() {
  return (
    <section aria-labelledby="orq-closer" className="orq-page mx-auto px-4 py-16 md:px-6 lg:px-10 lg:py-24">
      <div className="flex flex-col items-start gap-6 border-t border-orq-ink pt-12">
        <h2 id="orq-closer" className="orq-display text-5xl text-orq-ink sm:text-6xl">Start with <em>a sentence.</em></h2>
        <p className="max-w-lg text-lg text-orq-ink-muted">Create an account, then say what you want. You'll see the plan and the estimate before anything is spent.</p>
        <Link to="/sign-up" className={PRIMARY}>Create your account <ArrowRight className="size-4" aria-hidden="true" /></Link>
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
