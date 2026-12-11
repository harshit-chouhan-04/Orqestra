import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Play } from "lucide-react";
import { suggestedRevisionBudgetCents, type MissionView } from "@paperclipai/shared";
import { missionsApi } from "../api/missions";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { estimateText, money, parseDollars, SPEND_LIMIT_NOTE, suggestedLimitCents } from "../lib/spend";
import { launchBlockerText } from "../lib/status";
import { OutOfCreditsNotice, useOutOfCredits } from "./CreditBalance";
import { Button } from "@paperclipai/ui-kit/button";
import { Checkbox } from "@paperclipai/ui-kit/checkbox";
import { Input } from "@paperclipai/ui-kit/input";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@paperclipai/ui-kit/alert-dialog";

/** Why a spending limit cannot be used, or null. */
export function limitError(cents: number | null, capCents: number | null): string | null {
  if (cents === null) return "Enter an amount in dollars, like 25 or 25.50.";
  if (cents <= 0) return "The limit must be more than $0.";
  if (capCents !== null && cents > capCents) return `This request's limit is at most ${money(capCents)}.`;
  return null;
}

/** Roles whose cost is not counted against the limit, by title. */
export function uncountedSpecialists(mission: Pick<MissionView, "plan">): string[] {
  return (mission.plan?.roles ?? [])
    .filter((role) => role.resolvedModel?.spendingClass === "subscription" || role.resolvedModel?.spendingClass === "unpriced")
    .map((role) => role.title);
}

export function needsCostAcknowledgement(mission: Pick<MissionView, "estimate">): boolean {
  return mission.estimate?.completeness !== "complete";
}

/** M3: the revision's extra cost in words. */
export function extraText(mission: Pick<MissionView, "revision">): string {
  const extra = mission.revision?.extraCents;
  if (!extra) return "The extra cost isn't known in advance.";
  if (extra.highCents <= 0) return "The changes are not expected to cost more.";
  return `The changes are estimated to add ${money(Math.max(0, extra.lowCents))} to ${money(extra.highCents)}.`;
}

function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/**
 * Start work: the one step that spends money. Approving the plan does not;
 * this confirms the spending limit, the new team members and any cost that is
 * not known in advance, then launches the approved plan.
 */
export function StartWorkDialog({ mission }: { mission: MissionView }) {
  const queryClient = useQueryClient();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const revision = mission.revisionPending;
  const suggested = revision ? suggestedRevisionBudgetCents(mission) : suggestedLimitCents(mission);
  const [dollars, setDollars] = useState(() => (suggested > 0 ? (suggested / 100).toFixed(2) : ""));
  const [acknowledged, setAcknowledged] = useState(false);
  const cents = parseDollars(dollars);
  const error = limitError(cents, mission.executionBudgetCapCents);
  const needsAck = needsCostAcknowledgement(mission);
  const uncounted = uncountedSpecialists(mission);
  // A revision adds only the roles it introduces; the rest are already on the team.
  const newMembers = revision ? mission.revision?.newRoles.length ?? 0 : mission.plan?.newHireCount ?? 0;
  const estimate = estimateText(mission.estimate);
  const titleFor = (roleKey: string) => mission.plan?.roles.find((role) => role.roleKey === roleKey)?.title;

  const launch = useMutation({
    mutationFn: () => missionsApi.launch(mission.companyId, mission.id, {
      expectedPhaseVersion: mission.phaseVersion,
      executionBudgetCents: cents!,
      acknowledgeUnpricedWork: acknowledged,
    }),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
      setOpen(false);
    },
  });

  const outOfCredits = useOutOfCredits();
  if (outOfCredits) return <OutOfCreditsNotice />;

  if (mission.launchBlockers.length) {
    return (
      <div role="status" className="space-y-2 rounded-xl border border-orq-border bg-orq-raised p-4">
        <p className="text-sm font-medium text-orq-ink">Work can't start yet</p>
        <ul className="list-disc space-y-1 pl-5 text-sm text-orq-ink-muted">
          {mission.launchBlockers.map((code) => <li key={code}>{launchBlockerText(code, titleFor)}</li>)}
        </ul>
      </div>
    );
  }

  const canStart = !error && (!needsAck || acknowledged) && !launch.isPending;

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!launch.isPending) setOpen(next); }}>
      <Button variant="orq" size="lg" className="min-h-11" onClick={() => setOpen(true)}>
        <Play aria-hidden="true" />
        {revision ? "Apply the changes" : "Start work"}
      </Button>
      <AlertDialogContent>
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (canStart) launch.mutate();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{revision ? "Apply the changes to this request?" : "Start work on this request?"}</AlertDialogTitle>
            <AlertDialogDescription>
              {revision
                ? <>Your team switches to the updated plan. {extraText(mission)} The limit below is for the whole request, including what it has spent so far.</>
                : estimate.range
                  ? <>The plan is estimated at <span className="font-mono">{estimate.range}</span>{estimate.partial ? " for the parts with a known price" : ""}.</>
                  : "There is no price estimate for this plan."}
            </AlertDialogDescription>
          </AlertDialogHeader>

          <div className="space-y-2">
            <label htmlFor={fieldId} className="text-sm font-medium">Spending limit for this work</label>
            <div className="relative w-48">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground">$</span>
              <Input
                id={fieldId}
                value={dollars}
                onChange={(event) => setDollars(event.target.value)}
                inputMode="decimal"
                aria-invalid={error ? true : undefined}
                aria-describedby={`${fieldId}-note`}
                className="pl-6 font-mono"
              />
            </div>
            <p id={`${fieldId}-note`} className={error && dollars ? "text-sm text-destructive" : "text-sm text-muted-foreground"}>
              {error && dollars ? error : SPEND_LIMIT_NOTE}
            </p>
          </div>

          {newMembers > 0 ? (
            <p className="text-sm">
              {newMembers === 1 ? "One new team member" : `${newMembers} new team members`} will be added. You may be asked to OK each one before it starts.
            </p>
          ) : null}

          {uncounted.length ? (
            <p className="rounded-lg bg-orq-warn-soft px-3 py-2 text-sm text-orq-warn">
              Cost not known in advance, and not counted against your limit: {uncounted.join(", ")}.
            </p>
          ) : null}

          {needsAck ? (
            <label className="flex items-start gap-3 text-sm">
              <Checkbox checked={acknowledged} onCheckedChange={(value) => setAcknowledged(value === true)} className="mt-0.5" />
              <span>I understand some of this work's cost is not known in advance and is not capped by my limit.</span>
            </label>
          ) : null}

          {launch.isError ? (
            <p role="alert" className="text-sm text-destructive">Work didn't start: {errorText(launch.error)}</p>
          ) : null}

          <AlertDialogFooter>
            <AlertDialogCancel disabled={launch.isPending}>Not yet</AlertDialogCancel>
            <Button type="submit" variant="orq" disabled={!canStart}>
              {launch.isPending ? (revision ? "Applying…" : "Starting…") : (revision ? "Apply changes" : "Start work")}
            </Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}
