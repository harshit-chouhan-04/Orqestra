import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { MissionView } from "@paperclipai/shared";
import { missionsApi } from "../api/missions";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { ledgerCents, money, parseDollars } from "../lib/spend";
import { cn } from "../lib/utils";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";

function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/** M4: continue a request that used its own spending limit in a shared project, with a larger limit. */
export function RaiseLimit({ mission }: { mission: MissionView }) {
  const queryClient = useQueryClient();
  const fieldId = useId();
  const current = mission.execution?.budgetCents ?? 0;
  const spent = ledgerCents(mission.execution?.spentCents);
  const floor = Math.max(current, spent);
  const [dollars, setDollars] = useState(() => (Math.ceil((floor * 1.5) / 100)).toFixed(2));
  const cents = parseDollars(dollars);
  const tooLow = cents !== null && cents <= floor;
  const raise = useMutation({
    mutationFn: (budgetCents: number) => missionsApi.resumeWithBudget(mission.companyId, mission.id, mission.phaseVersion, budgetCents),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
    },
  });
  return (
    <form
      className="space-y-2 rounded-xl border border-orq-border bg-orq-raised p-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (cents !== null && !tooLow) raise.mutate(cents);
      }}
    >
      <label htmlFor={fieldId} className="block text-sm font-medium text-orq-ink">New spending limit for this request</label>
      <div className="flex flex-wrap items-center gap-3">
        <span className="relative">
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-orq-ink-muted">$</span>
          <Input
            id={fieldId}
            value={dollars}
            onChange={(event) => setDollars(event.target.value)}
            inputMode="decimal"
            aria-invalid={cents === null || tooLow || undefined}
            aria-describedby={`${fieldId}-hint`}
            className="w-40 pl-6 font-mono"
          />
        </span>
        <Button type="submit" variant="orq" className="min-h-11" disabled={cents === null || tooLow || raise.isPending}>
          {raise.isPending ? "Raising…" : "Raise limit and continue"}
        </Button>
      </div>
      <p id={`${fieldId}-hint`} className={cn("text-sm", cents === null || tooLow ? "text-orq-warn" : "text-orq-ink-muted")}>
        {cents === null
          ? "Enter an amount in dollars, like 25 or 25.50."
          : tooLow
            ? `Enter more than ${money(floor)}, what this request has already used or was allowed.`
            : `Spent so far: ${money(spent)} of ${money(current)}. The project's limit grows by the same amount.`}
      </p>
      {raise.isError ? <p role="alert" className="text-sm text-orq-danger">Nothing changed: {errorText(raise.error)}</p> : null}
    </form>
  );
}
