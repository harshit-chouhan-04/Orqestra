import type { MissionView } from "@paperclipai/shared";
import { cn } from "../lib/utils";
import { ledgerCents, money, SPEND_LIMIT_NOTE, spendCaveats, spendLevel } from "../lib/spend";

const BAR: Record<ReturnType<typeof spendLevel>, string> = {
  ok: "bg-orq-accent",
  warn: "bg-orq-warn",
  reached: "bg-orq-warn",
};

/**
 * What a request has spent: planning, then the work against its limit. Shows
 * only recorded spend, says when some is still being counted or has no price,
 * and never promises the limit is exact.
 */
export function SpendMeter({ mission }: { mission: MissionView }) {
  const planning = ledgerCents(mission.planning.spentCents);
  const execution = mission.execution;
  const caveats = spendCaveats(mission);
  const workSpent = execution ? ledgerCents(execution.spentCents) : 0;
  const level = execution ? spendLevel(workSpent, execution.budgetCents, execution.budgetPaused) : "ok";
  const ratio = execution && execution.budgetCents > 0 ? Math.min(1, workSpent / execution.budgetCents) : 0;

  return (
    <div className="space-y-4">
      <dl className="grid gap-4 sm:grid-cols-3">
        <div className="space-y-1">
          <dt className="text-sm text-orq-ink-muted">Total so far</dt>
          <dd className="orq-display text-3xl tabular-nums text-orq-ink">{money(planning + workSpent)}</dd>
        </div>
        <div className="space-y-1">
          <dt className="text-sm text-orq-ink-muted">Planning</dt>
          <dd className="font-mono text-base text-orq-ink">
            {money(planning)} <span className="font-sans text-sm text-orq-ink-muted">of {money(mission.planning.budgetCents)} allowance</span>
          </dd>
        </div>
        {execution ? (
          <div className="space-y-1">
            <dt className="text-sm text-orq-ink-muted">Work</dt>
            <dd className="font-mono text-base text-orq-ink">
              {money(workSpent)} <span className="font-sans text-sm text-orq-ink-muted">of {money(execution.budgetCents)} limit</span>
            </dd>
          </div>
        ) : null}
      </dl>

      {execution ? (
        <div className="space-y-2">
          <div
            role="meter"
            aria-label="Spending against your limit"
            aria-valuemin={0}
            aria-valuemax={execution.budgetCents}
            aria-valuenow={Math.min(workSpent, execution.budgetCents)}
            aria-valuetext={`${money(workSpent)} of ${money(execution.budgetCents)}`}
            className="h-1.5 overflow-hidden rounded-full bg-orq-border-strong"
          >
            <div className={cn("h-full rounded-full transition-all", BAR[level])} style={{ width: `${ratio * 100}%` }} />
          </div>
          {level === "reached" ? (
            <p className="text-sm font-medium text-orq-warn">Work reached your spending limit and is paused.</p>
          ) : level === "warn" ? (
            <p className="text-sm font-medium text-orq-warn">Work has used most of your spending limit.</p>
          ) : null}
          <p className="text-sm text-orq-ink-muted">{SPEND_LIMIT_NOTE}</p>
        </div>
      ) : null}

      {caveats.pending || caveats.unpriced ? (
        <ul className="space-y-1 text-sm text-orq-ink-muted">
          {caveats.pending ? <li>Some spending is still being counted, so these numbers may go up.</li> : null}
          {caveats.unpriced ? <li>Some usage has no known price, so the real cost is higher than shown.</li> : null}
        </ul>
      ) : null}
    </div>
  );
}

/** One line of spend for the header and the progress panel: recorded spend against the limit. */
export function spendLineText(mission: MissionView): string {
  const planning = ledgerCents(mission.planning.spentCents);
  const execution = mission.execution;
  if (!execution) return `${money(planning)} spent on planning`;
  return `${money(planning + ledgerCents(execution.spentCents))} of ${money(execution.budgetCents)} limit`;
}

/** The progress panel's short spend line: what work has spent against its limit, as a thin rule. */
export function SpendLine({ mission }: { mission: MissionView }) {
  const execution = mission.execution;
  if (!execution) return null;
  const workSpent = ledgerCents(execution.spentCents);
  const level = spendLevel(workSpent, execution.budgetCents, execution.budgetPaused);
  const ratio = execution.budgetCents > 0 ? Math.min(1, workSpent / execution.budgetCents) : 0;
  return (
    <div className="space-y-2">
      <p className="flex items-baseline justify-between gap-3 text-sm text-orq-ink-muted">
        <span>Work spent of your limit</span>
        <span className="tabular-nums"><span className="font-semibold text-orq-ink">{money(workSpent)}</span> of {money(execution.budgetCents)}</span>
      </p>
      <div className="h-0.5 bg-orq-border-strong" aria-hidden="true">
        <div className={cn("h-full", level === "ok" ? "bg-orq-ink" : "bg-orq-warn")} style={{ width: `${ratio * 100}%` }} />
      </div>
    </div>
  );
}
