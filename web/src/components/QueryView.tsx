import { RefreshCcw } from "lucide-react";
import { Button } from "@paperclipai/ui-kit/button";
import { ApiError } from "../api/client";
import { cn } from "../lib/utils";

export type QueryViewKind = "loading" | "ready" | "reconnecting" | "error";

interface QueryViewSource<TData> {
  data: TData | undefined;
  error: unknown;
  status: "pending" | "error" | "success";
  fetchStatus: "fetching" | "paused" | "idle";
  refetch: () => unknown;
}

/** Which state a query is in, and a retry. A smaller sibling of the admin app's QueryView. */
export function useQueryView<TData>(query: QueryViewSource<TData>) {
  let kind: QueryViewKind = "loading";
  if (query.error !== null && query.error !== undefined) kind = "error";
  else if (query.data !== undefined) kind = "ready";
  else if (query.fetchStatus === "paused") kind = "reconnecting";
  return {
    kind,
    data: query.data,
    error: query.error ?? null,
    retry: () => void query.refetch(),
    isFetching: query.fetchStatus === "fetching",
  };
}

function describe(error: unknown, action?: string): { title: string; body: string; retryable: boolean } {
  const doing = action ? `We couldn't ${action}.` : "Something went wrong.";
  if (error instanceof ApiError) {
    if (error.status === 0) return { title: doing, body: "Check your connection, then try again.", retryable: true };
    if (error.status === 401) return { title: doing, body: "Your session ended. Sign in again.", retryable: false };
    if (error.status === 403) return { title: doing, body: "You don't have access to this.", retryable: false };
    if (error.status === 404) return { title: doing, body: "It may have been removed, or the link is wrong.", retryable: false };
  }
  return { title: doing, body: "Try again in a moment.", retryable: true };
}

export function QueryErrorState({
  error,
  size = "panel",
  action,
  onRetry,
  retrying = false,
}: {
  error: unknown;
  size?: "page" | "panel";
  action?: string;
  onRetry?: () => void;
  retrying?: boolean;
}) {
  const { title, body, retryable } = describe(error, action);
  return (
    <div role="alert" className={cn("space-y-3 rounded-xl border border-orq-border bg-orq-raised p-5", size === "page" && "mx-auto max-w-lg text-center")}>
      <p className="text-base font-medium text-orq-ink">{title}</p>
      <p className="text-sm text-orq-ink-muted">{body}</p>
      {onRetry && retryable ? (
        <Button type="button" variant="outline" className="min-h-11" onClick={onRetry} disabled={retrying}>
          <RefreshCcw aria-hidden="true" className={cn(retrying && "animate-spin")} />
          {retrying ? "Retrying…" : "Retry"}
        </Button>
      ) : null}
    </div>
  );
}
