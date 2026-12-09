import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import type { ModelPriceListState, ModelPriceListStatus, OpenRouterPricingSettingsOverride } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { instanceSettingsApi } from "@/api/instanceSettings";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { queryKeys } from "@/lib/queryKeys";
import { timeAgo } from "@/lib/timeAgo";

const STATE_LABEL: Record<ModelPriceListState, string> = {
  fresh: "Up to date",
  due: "Due for a refresh",
  stale: "Too old to use",
  missing: "Not read yet",
  disabled: "Off",
};

const STATE_HELP: Record<ModelPriceListState, string> = {
  fresh: "OpenRouter usage is priced from this list.",
  due: "Still used for pricing. It is read again the next time a price is needed.",
  stale: "OpenRouter usage is recorded as unpriced until the list is read again.",
  missing: "OpenRouter usage is recorded as unpriced until the list is read.",
  disabled: "OpenRouter usage keeps the cost the agent reports.",
};

/**
 * The OpenRouter price list (doc/plans/2026-12-08-openrouter-pricing.md): its
 * age and state, a Refresh action, and the setting that turns it on or off.
 * Shown to instance admins only; others get nothing.
 */
export function OpenRouterPriceListSettings({
  override,
  onChange,
  saving,
}: {
  override: OpenRouterPricingSettingsOverride | undefined;
  onChange: (next: OpenRouterPricingSettingsOverride) => void;
  saving: boolean;
}) {
  const queryClient = useQueryClient();
  const statusQuery = useQuery({
    queryKey: queryKeys.instance.openRouterPrices,
    queryFn: () => instanceSettingsApi.getOpenRouterPrices(),
    retry: (count, error) => !(error instanceof ApiError && (error.status === 401 || error.status === 403)) && count < 2,
  });
  const refresh = useMutation({
    mutationFn: () => instanceSettingsApi.refreshOpenRouterPrices(),
    onSuccess: (status) => queryClient.setQueryData(queryKeys.instance.openRouterPrices, status),
  });

  const error = statusQuery.error;
  if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return null;
  const status: ModelPriceListStatus | undefined = statusQuery.data;
  const enabled = status?.settings.enabled ?? override?.enabled ?? true;

  return (
    <section>
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1.5">
            <h2 className="text-sm font-semibold">OpenRouter prices</h2>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Price OpenRouter usage from OpenRouter&apos;s public price list instead of the number the agent reports.
              The list is read when a price is needed and it is more than {status?.settings.refreshAfterHours ?? 24} hours
              old. These costs are estimates: they use list prices, take the highest rate where a model has several,
              and do not count web search, image or audio charges.
            </p>
          </div>
          <ToggleSwitch
            checked={enabled}
            onCheckedChange={() => onChange({ ...override, enabled: !enabled })}
            disabled={saving}
            aria-label="Toggle OpenRouter list pricing"
          />
        </div>

        {statusQuery.isLoading ? (
          <p className="text-sm text-muted-foreground">Loading the price list…</p>
        ) : error ? (
          <p className="text-sm text-destructive">Could not load the price list: {describeError(error).body}</p>
        ) : status ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-border px-3 py-2">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <Badge variant="outline" className="font-normal">{STATE_LABEL[status.state]}</Badge>
                {status.retrievedAt ? (
                  <span className="text-muted-foreground">
                    Read {timeAgo(status.retrievedAt)} · {status.modelCount} priced models
                  </span>
                ) : null}
              </div>
              <p className="text-sm text-muted-foreground">{STATE_HELP[status.state]}</p>
              {status.lastError ? (
                <p role="alert" className="text-sm text-destructive">
                  Last read failed{status.lastErrorAt ? ` ${timeAgo(status.lastErrorAt)}` : ""}: {status.lastError}
                </p>
              ) : null}
            </div>
            <Button
              variant="outline"
              size="sm"
              disabled={!enabled || refresh.isPending || status.refreshing}
              onClick={() => refresh.mutate()}
            >
              <RefreshCw className="size-4" aria-hidden="true" />
              {refresh.isPending || status.refreshing ? "Reading…" : "Refresh"}
            </Button>
          </div>
        ) : null}
        {refresh.isError ? (
          <p role="alert" className="text-sm text-destructive">Refresh failed: {describeError(refresh.error).body}</p>
        ) : null}
      </div>
    </section>
  );
}
