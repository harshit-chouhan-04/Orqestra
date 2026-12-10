import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound } from "lucide-react";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@paperclipai/ui-kit/alert-dialog";
import { creditsApi } from "@/api/credits";
import { ApiError } from "@/api/client";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";
import { QueryErrorState, useQueryView } from "./QueryView";

/** Why adding a key failed: OpenRouter's refusal, or a plain save error. */
export function addKeyErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : "Something went wrong. Try again.";
  return error instanceof ApiError && error.status === 422 ? `Your OpenRouter key was refused: ${message}` : `Not saved: ${message}`;
}

/** The fee line, singular or plural. */
export function runFeeText(credits: number): string {
  return `You pay OpenRouter directly. Orqestra charges ${credits} ${credits === 1 ? "credit" : "credits"} for each run.`;
}

/** Settings → Model key: use your own OpenRouter key instead of Orqestra's. */
export function ModelKeyPanel({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const fieldId = useId();
  const [apiKey, setApiKey] = useState("");
  const keyQuery = useQuery({ queryKey: queryKeys.credits.modelKey(companyId), queryFn: () => creditsApi.modelKey(companyId) });
  const view = useQueryView(keyQuery);
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.credits.modelKey(companyId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.credits.summary(companyId) }),
  ]);
  const add = useMutation({
    mutationFn: () => creditsApi.addModelKey(companyId, apiKey.trim()),
    onSuccess: async () => {
      setApiKey("");
      await refresh();
    },
  });
  const remove = useMutation({
    mutationFn: (connectionId: string) => creditsApi.removeModelKey(connectionId),
    onSuccess: refresh,
  });

  if (keyQuery.isLoading) return <Skeleton className="h-28 rounded-xl" />;
  if (view.kind === "error") return <QueryErrorState error={view.error} action="load your model key" onRetry={view.retry} retrying={view.isFetching} />;
  const data = keyQuery.data!;
  const key = data.key;
  const fee = data.creditsEnabled && data.runFeeCredits > 0 ? runFeeText(data.runFeeCredits) : "You pay OpenRouter directly for your team's work.";

  const form = (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (apiKey.trim() && !add.isPending) add.mutate();
      }}
    >
      <label htmlFor={fieldId} className="block text-sm font-medium text-orq-ink">{key ? "Replace with a new key" : "Your OpenRouter key"}</label>
      <div className="flex flex-wrap gap-2">
        <Input
          id={fieldId}
          type="password"
          autoComplete="off"
          value={apiKey}
          onChange={(event) => setApiKey(event.target.value)}
          placeholder="sk-or-…"
          aria-invalid={add.isError || undefined}
          aria-describedby={`${fieldId}-note`}
          className="min-h-11 flex-1 font-mono"
        />
        <Button type="submit" variant="orq" className="min-h-11" disabled={!apiKey.trim() || add.isPending}>
          {add.isPending ? "Checking…" : key ? "Replace key" : "Add key"}
        </Button>
      </div>
      <p id={`${fieldId}-note`} role={add.isError ? "alert" : undefined} className={cn("text-sm", add.isError ? "text-orq-danger" : "text-orq-ink-muted")}>
        {add.isError ? addKeyErrorText(add.error) : "We check the key with OpenRouter before saving it. It's stored encrypted and never shown again."}
      </p>
    </form>
  );

  if (!key) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-orq-ink-muted">
          Your team works on Orqestra's key and spends credits. Add your own OpenRouter key to pay OpenRouter instead. {fee}
        </p>
        {form}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="inline-flex items-center gap-2 text-sm text-orq-ink">
          <KeyRound className="size-4 text-orq-ink-muted" aria-hidden="true" />
          <span>Your team uses <span className="font-medium">{key.name}</span>.</span>
        </p>
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" className="min-h-11" disabled={remove.isPending}>Remove key</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Remove your OpenRouter key?</AlertDialogTitle>
              <AlertDialogDescription>
                Your team goes back to Orqestra's key and spends credits from its next run. Work already running finishes on your key.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep it</AlertDialogCancel>
              <AlertDialogAction onClick={() => remove.mutate(key.connectionId)}>Remove key</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      {key.status === "refused" ? (
        <p role="alert" className="rounded-lg bg-orq-danger-soft px-3 py-2 text-sm text-orq-danger">
          Your OpenRouter key was refused{key.message ? `: ${key.message}` : "."} Work stops until you replace it; it never moves to Orqestra's key on its own.
        </p>
      ) : (
        <p className="text-sm text-orq-ink-muted">{fee}</p>
      )}
      {remove.isError ? <p role="alert" className="text-sm text-orq-danger">Not removed: {remove.error instanceof Error ? remove.error.message : "Try again."}</p> : null}
      {form}
    </div>
  );
}
