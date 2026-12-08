import { ArrowRight } from "lucide-react";
import { DISCOVER_CATEGORIES } from "../../lib/orqestra/discover";
import { Link } from "@/lib/router";
import { OrqestraFrame, OrqestraHeading } from "../../components/orqestra/OrqestraFrame";

/** Starting points by category. Picking one opens Home with the request box filled in. */
export function OrqestraDiscover() {
  return (
    <OrqestraFrame title="Discover">
      <OrqestraHeading
        title="Discover"
        lede="Pick a starting point and make it yours. Nothing is sent until you press Get started."
      />
      <div className="space-y-12">
        {DISCOVER_CATEGORIES.map((category) => (
          <section key={category.key} id={category.key} aria-labelledby={`discover-${category.key}`} className="scroll-mt-24 space-y-4">
            <div className="flex items-start gap-3">
              <span className="mt-0.5 rounded-lg bg-orq-accent-soft p-2">
                <category.icon className="size-5 text-orq-accent" aria-hidden="true" />
              </span>
              <div className="space-y-1">
                <h2 id={`discover-${category.key}`} className="orq-display text-xl font-semibold text-orq-ink">{category.title}</h2>
                <p className="text-sm text-orq-ink-muted">{category.description}</p>
              </div>
            </div>
            <ul className="grid gap-3 md:grid-cols-2">
              {(category.prompts.length ? category.prompts : [""]).map((prompt) => (
                <li key={prompt || "custom"}>
                  <Link
                    to="/orqestra"
                    state={{ prompt }}
                    className="orq-focus group flex h-full min-h-20 items-start justify-between gap-3 rounded-xl border border-orq-border bg-orq-raised p-4 text-sm text-orq-ink transition-colors hover:border-orq-accent"
                  >
                    <span>{prompt || "Describe your own request in your words."}</span>
                    <ArrowRight className="mt-0.5 size-4 shrink-0 text-orq-ink-muted group-hover:text-orq-accent" aria-hidden="true" />
                  </Link>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </OrqestraFrame>
  );
}
