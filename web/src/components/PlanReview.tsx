import { ChevronDown, FileText, UserPlus, UserCheck } from "lucide-react";
import type { MissionBrief, MissionView } from "@paperclipai/shared";
import { missionModelSourceLabel } from "@paperclipai/shared";
import type { ParsedPlan } from "../lib/documents";
import { estimateText, money } from "../lib/spend";
import { Monogram } from "./WorkProgress";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@paperclipai/ui-kit/collapsible";

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <h3 className="orq-kicker">{title}</h3>
      {children}
    </section>
  );
}

function PlainList({ items, empty }: { items: string[]; empty?: string }) {
  if (!items.length) return empty ? <p className="text-sm text-orq-ink-muted">{empty}</p> : null;
  return (
    <ul className="list-disc space-y-1.5 pl-5 text-base text-orq-ink">
      {items.map((item) => <li key={item}>{item}</li>)}
    </ul>
  );
}

/** "What we understood": the brief in plain words. */
export function BriefSummary({ brief }: { brief: MissionBrief }) {
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <p className="orq-display text-2xl text-orq-ink">{brief.objective}</p>
        <p className="text-base text-orq-ink-muted">{brief.outcomeSummary}</p>
      </div>
      <Block title="What you'll get">
        <ul className="border-t border-orq-border">
          {brief.deliverables.map((deliverable) => (
            <li key={deliverable.key} className="flex gap-3 border-b border-orq-border py-2.5">
              <FileText className="mt-0.5 size-4 shrink-0 text-orq-accent" aria-hidden="true" />
              <div className="space-y-0.5">
                <p className="text-sm font-medium text-orq-ink">
                  {deliverable.title}{deliverable.required ? "" : <span className="font-normal text-orq-ink-muted"> (optional)</span>}
                </p>
                <p className="text-sm text-orq-ink-muted">{deliverable.description}</p>
              </div>
            </li>
          ))}
        </ul>
      </Block>
      {brief.assumptions.length ? (
        <Block title="What we're assuming">
          <PlainList items={brief.assumptions} />
        </Block>
      ) : null}
      {brief.outOfScope.length ? (
        <Block title="Not included">
          <PlainList items={brief.outOfScope} />
        </Block>
      ) : null}
    </div>
  );
}

/**
 * The plan in plain words: the steps, the team and the estimate. Models,
 * providers and the shape of the task graph sit behind Advanced.
 */
export function PlanReview({ mission, plan }: { mission: MissionView; plan: ParsedPlan | null }) {
  const estimate = estimateText(mission.estimate);
  const roleTitles = new Map((mission.plan?.roles ?? []).map((role) => [role.roleKey, role.title]));
  const planRoles = mission.plan?.roles ?? [];
  const steps = plan?.graph.nodes ?? [];

  const stepCount = mission.plan?.nodeCount ?? steps.length;

  return (
    <div className="space-y-6">
      <section aria-label="The steps" className="space-y-3">
        <h3 className="orq-kicker">The steps ({stepCount})</h3>
        {steps.length ? (
          <ol className="border-t border-orq-border">
            {steps.map((step, index) => {
              const owner = roleTitles.get(step.ownerRoleKey) ?? "A specialist";
              return (
                <li key={step.key} className="flex min-h-10 items-center gap-2.5 border-b border-orq-border py-2">
                  <span className="w-7 shrink-0 font-orq-display text-sm tabular-nums text-orq-ink-muted" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-base text-orq-ink">{step.title}</span>
                    <span className="block text-xs text-orq-ink-muted">
                      {owner}
                      {step.kind === "verification" ? " checks the work" : step.kind === "publish" ? " publishes the result, after your OK" : ""}
                    </span>
                  </span>
                  <Monogram name={owner} seed={step.ownerRoleKey} size="sm" />
                </li>
              );
            })}
          </ol>
        ) : (
          <p className="text-sm text-orq-ink-muted">The full list of steps is on the plan document.</p>
        )}
      </section>

      <dl className="flex flex-wrap gap-x-8 gap-y-3">
        {planRoles.length ? (
          <div>
            <dt className="text-xs text-orq-ink-muted">Team</dt>
            <dd className="mt-0.5 flex min-h-6 items-center gap-1">
              {planRoles.map((role) => <Monogram key={role.roleKey} name={role.title} seed={role.roleKey} size="sm" />)}
              <span className="sr-only">{planRoles.map((role) => role.title).join(", ")}</span>
            </dd>
          </div>
        ) : null}
        <div>
          <dt className="text-xs text-orq-ink-muted">Estimate</dt>
          <dd className="mt-0.5 text-base font-medium tabular-nums text-orq-ink">
            {estimate.range ?? "No estimate"}
            {estimate.range && estimate.partial ? <span className="font-normal text-orq-ink-muted"> for the parts with a known price</span> : null}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-orq-ink-muted">Steps</dt>
          <dd className="mt-0.5 text-base font-medium tabular-nums text-orq-ink">{stepCount}</dd>
        </div>
      </dl>

      {planRoles.length ? (
        <section aria-label="Your team" className="space-y-2">
          <h3 className="orq-kicker">Your team</h3>
          <ul className="grid gap-x-6 sm:grid-cols-2">
            {planRoles.map((role) => {
              const proposal = plan?.workforce.roles.find((entry) => entry.roleKey === role.roleKey);
              const Icon = role.staffing === "hire" ? UserPlus : UserCheck;
              return (
                <li key={role.roleKey} className="space-y-0.5 border-t border-orq-border py-2.5">
                  <p className="flex items-center gap-2 text-sm font-medium text-orq-ink">
                    <Icon className="size-4 text-orq-accent" aria-hidden="true" />
                    {role.title}
                  </p>
                  <p className="text-sm text-orq-ink-muted">
                    {role.staffing === "hire" ? "New to your team" : "Already on your team"}
                    {proposal?.responsibilities[0] ? ` · ${proposal.responsibilities[0]}` : ""}
                  </p>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      <div className="space-y-2">
        {!estimate.range ? <p className="text-sm text-orq-ink-muted">No price estimate is available for this plan.</p> : null}
        {estimate.partial && mission.estimate ? (
          <p className="bg-orq-warn-soft px-3 py-2 text-sm text-orq-warn">
            {mission.estimate.totalNodeCount - mission.estimate.pricedNodeCount} of {mission.estimate.totalNodeCount} steps use AI whose cost is not known in advance, so this is not the full cost.
          </p>
        ) : null}
        {mission.estimate?.capCheck && !mission.estimate.capCheck.withinCap ? (
          <p className="bg-orq-danger-soft px-3 py-2 text-sm text-orq-danger">
            This is more than the {money(mission.estimate.capCheck.capCents)} limit you set.
          </p>
        ) : null}
        <p className="text-sm text-orq-ink-muted">Approving the plan spends nothing. Spending starts only when you start work.</p>
      </div>

      <Collapsible>
        <CollapsibleTrigger className="orq-focus group inline-flex min-h-11 items-center gap-1 rounded-md text-sm text-orq-ink-muted hover:text-orq-ink">
          Advanced details
          <ChevronDown className="size-4 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-3 pt-3 text-sm text-orq-ink-muted">
          {mission.plan ? (
            <p>
              Up to {mission.plan.maxParallel} steps at once. Longest chain of steps: {mission.plan.criticalPathEffort} effort points.
            </p>
          ) : null}
          <ul className="space-y-1">
            {planRoles.map((role) => (
              <li key={role.roleKey} className="flex flex-wrap justify-between gap-2">
                <span>{role.title}</span>
                <span className="font-mono text-xs">
                  {role.resolvedModel
                    ? `${role.resolvedModel.model}, on ${missionModelSourceLabel(role.resolvedModel)}`
                    : role.unresolvedReason ?? "no model"}
                </span>
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
