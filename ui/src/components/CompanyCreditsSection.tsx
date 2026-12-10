import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatMicroCredits, type CreditLedgerKind } from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { creditsApi } from "@/api/credits";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { queryKeys } from "@/lib/queryKeys";
import { timeAgo } from "@/lib/timeAgo";

const KIND_LABEL: Record<CreditLedgerKind, string> = {
  grant: "Grant",
  usage: "Usage",
  fee: "Fee",
  adjustment: "Adjustment",
  purchase: "Purchase",
  plan_refill: "Plan refill",
  refund: "Refund",
  transfer_out: "Moved out",
  transfer_in: "Moved in",
};

/**
 * A company's credits (doc/plans/2026-12-09-orqestra-saas-step2-credits.md):
 * balance, recent history, and an adjustment form. Shown to instance admins
 * only, and only while credits are on.
 */
export function CompanyCreditsSection({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const idPrefix = useId();
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const access = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    staleTime: 30_000,
  });
  const isAdmin = access.data?.source === "local_implicit" || access.data?.isInstanceAdmin === true;
  const summary = useQuery({
    queryKey: queryKeys.credits.summary(companyId),
    queryFn: () => creditsApi.get(companyId),
    enabled: isAdmin,
  });
  const ledger = useQuery({
    queryKey: queryKeys.credits.ledger(companyId),
    queryFn: () => creditsApi.ledger(companyId),
    enabled: isAdmin && summary.data?.enabled === true,
  });
  const adjust = useMutation({
    mutationFn: () => creditsApi.adjust(companyId, { amountCredits: Number(amount), note: note.trim() }),
    onSuccess: async () => {
      setAmount("");
      setNote("");
      await queryClient.invalidateQueries({ queryKey: queryKeys.credits.summary(companyId) });
      await queryClient.invalidateQueries({ queryKey: queryKeys.credits.ledger(companyId) });
    },
  });

  if (!isAdmin || !summary.data?.enabled) return null;
  const amountNumber = Number(amount);
  const canSubmit = amount.trim() !== "" && Number.isFinite(amountNumber) && amountNumber !== 0 && note.trim() !== "";

  return (
    <div className="space-y-4">
      <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Credits</div>
      <div className="space-y-4 rounded-md border border-border px-4 py-4">
        <div>
          <div className="text-sm text-muted-foreground">Balance</div>
          <div className="font-mono text-xl font-semibold tabular-nums">
            {formatMicroCredits(summary.data.balanceMicro)} credits
          </div>
        </div>

        <form
          className="grid gap-3 sm:grid-cols-[10rem_1fr_auto] sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) adjust.mutate();
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-amount`}>Credits to add</Label>
            <Input
              id={`${idPrefix}-amount`}
              type="number"
              step="any"
              className="font-mono"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              placeholder="50 or -20"
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-note`}>Note</Label>
            <Input
              id={`${idPrefix}-note`}
              value={note}
              maxLength={500}
              onChange={(event) => setNote(event.target.value)}
              placeholder="Why the balance changes"
            />
          </div>
          <Button type="submit" size="sm" disabled={!canSubmit || adjust.isPending}>
            {adjust.isPending ? "Saving…" : "Adjust credits"}
          </Button>
        </form>
        {adjust.isError ? (
          <p role="alert" className="text-sm text-destructive">{describeError(adjust.error).body}</p>
        ) : null}

        {ledger.isError ? (
          <p role="alert" className="text-sm text-destructive">Could not load the history: {describeError(ledger.error).body}</p>
        ) : ledger.data && ledger.data.entries.length > 0 ? (
          <ul className="divide-y divide-border text-sm">
            {ledger.data.entries.map((entry) => (
              <li key={entry.id} className="flex items-center justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div>{KIND_LABEL[entry.kind]}{entry.kind === "usage" && entry.usageKind && entry.usageKind !== "agent" ? ` (${entry.usageKind.replace(/_/g, " ")})` : ""}{entry.issueTitle ? ` · ${entry.issueTitle}` : ""}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {timeAgo(entry.createdAt)}{entry.note ? ` · ${entry.note}` : ""}
                  </div>
                </div>
                <div className="font-mono tabular-nums">{formatMicroCredits(entry.amountMicro)}</div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No credit history yet.</p>
        )}
      </div>
    </div>
  );
}
