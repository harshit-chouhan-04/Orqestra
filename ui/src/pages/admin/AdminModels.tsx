import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import type { AdminModelsOverview, AdminPlatformModelRow, AdminProviderRow } from "@paperclipai/shared";
import { instanceAdminApi, type AdminPriceRefreshResult } from "@/api/instanceAdmin";
import { AdminReasonDialog } from "@/components/AdminReasonDialog";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { InlineBanner } from "@/components/InlineBanner";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { priceListStateBadge, providerLabel } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link } from "@/lib/router";
import { formatCents, formatDateTime, formatNumber } from "@/lib/utils";
import { DetailSection, OverviewItem } from "./AdminUserDetail";
import { formatFractionalCents, formatUsdPerMillion, Muted, PageError } from "./admin-money";

type TopModelRow = AdminModelsOverview["topModels"][number];

function priceCell(value: number | null | undefined) {
  return value == null ? <Muted>No price</Muted> : formatUsdPerMillion(value);
}

const PLATFORM_MODEL_COLUMNS: readonly DataTableColumn<AdminPlatformModelRow>[] = [
  { id: "model", header: "Model", mono: true, hideable: false, cell: (row) => row.model },
  { id: "input", header: "Input per million tokens", align: "end", mono: true, cell: (row) => priceCell(row.price?.inputPerMillionUsd) },
  { id: "output", header: "Output per million tokens", align: "end", mono: true, cell: (row) => priceCell(row.price?.outputPerMillionUsd) },
  { id: "cost", header: "AI cost in range", align: "end", mono: true, cell: (row) => formatCents(row.usage.costCents) },
  { id: "runs", header: "Runs in range", align: "end", mono: true, cell: (row) => formatNumber(row.usage.runs) },
];

const TOP_MODEL_COLUMNS: readonly DataTableColumn<TopModelRow>[] = [
  { id: "model", header: "Model", mono: true, hideable: false, cell: (row) => row.model },
  { id: "provider", header: "Provider", cell: (row) => providerLabel(row.provider) },
  { id: "cost", header: "AI cost", align: "end", mono: true, cell: (row) => formatCents(row.usage.costCents) },
  { id: "runs", header: "Runs", align: "end", mono: true, cell: (row) => formatNumber(row.usage.runs) },
  { id: "platform", header: "On platform list", cell: (row) => (row.onPlatformList ? "Yes" : "No") },
];

const PROVIDER_COLUMNS: readonly DataTableColumn<AdminProviderRow>[] = [
  { id: "provider", header: "Provider", hideable: false, cell: (row) => providerLabel(row.provider) },
  { id: "cost", header: "AI cost", align: "end", mono: true, cell: (row) => formatCents(row.usage.costCents) },
  { id: "models", header: "Models used", align: "end", mono: true, cell: (row) => formatNumber(row.models) },
  { id: "lastUsed", header: "Last used", mono: true, cell: (row) => (row.lastUsedAt ? formatDateTime(row.lastUsedAt) : <Muted>Not in this range</Muted>) },
];

/** A titled card of facts, with one thing on the right of its heading. */
export function Panel({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return (
    <Card elevation="low" className="flex flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </Card>
  );
}

function RefreshPricesDialog({ onDone, onClose }: { onDone: (result: AdminPriceRefreshResult) => void; onClose: () => void }) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (reason: string) => instanceAdminApi.refreshModelPrices({ reason }),
    onSuccess: async (result) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.modelsAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.auditAll }),
      ]);
      onDone(result);
    },
  });
  return (
    <AdminReasonDialog
      title="Refresh model prices?"
      description="Fetches the latest prices from OpenRouter now. Runs on platform models are charged at the new prices from then on."
      confirmLabel="Refresh prices"
      pendingLabel="Refreshing…"
      reasonPlaceholder="Why the prices need refreshing now"
      isPending={mutation.isPending}
      error={mutation.error}
      onSubmit={(reason) => mutation.mutate(reason)}
      onClose={onClose}
    />
  );
}

function ModelsBody({ data, canChangeSettings }: { data: AdminModelsOverview; canChangeSettings: boolean }) {
  const [refreshing, setRefreshing] = useState(false);
  const [result, setResult] = useState<AdminPriceRefreshResult | null>(null);
  const { credits, priceList } = data;
  return (
    <>
      {result ? (
        result.lastError ? (
          <InlineBanner tone="warning" title="The price list didn't refresh">{result.lastError}</InlineBanner>
        ) : (
          <InlineBanner tone="info" title="Prices refreshed">
            {formatNumber(result.modelCount)} models priced. The reason is in the audit log.
          </InlineBanner>
        )
      ) : null}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel title="Keys and providers">
          <dl className="flex flex-col gap-3">
            <OverviewItem label="Platform OpenRouter key">{data.platformKeyConfigured ? "Set" : "Not set"}</OverviewItem>
            <OverviewItem label="Payment provider">{data.paymentProvider ? providerLabel(data.paymentProvider) : "Not configured"}</OverviewItem>
          </dl>
          <p className="text-xs text-muted-foreground">Keys are set by the deployment and are never shown here.</p>
        </Panel>

        <Panel
          title="Credits"
          action={canChangeSettings ? <Link to="/admin/settings" className="text-sm underline-offset-4 hover:underline">Change in settings</Link> : null}
        >
          <dl className="grid grid-cols-2 gap-3">
            <OverviewItem label="Credits">{credits.enabled ? "On" : "Off"}</OverviewItem>
            <OverviewItem label="Markup"><span className="font-mono">×{formatNumber(credits.markup, { maximumFractionDigits: 2 })}</span></OverviewItem>
            <OverviewItem label="One credit is worth"><span className="font-mono">{formatFractionalCents(credits.creditValueUsdCents)}</span></OverviewItem>
            <OverviewItem label="Most a run can cost"><span className="font-mono">{formatNumber(credits.runCeilingCredits)} credits</span></OverviewItem>
          </dl>
        </Panel>

        <Panel
          title="Price list"
          action={<Button size="sm" variant="outline" onClick={() => { setResult(null); setRefreshing(true); }}><RefreshCw className="h-4 w-4" aria-hidden />Refresh prices</Button>}
        >
          <dl className="grid grid-cols-2 gap-3">
            <OverviewItem label="State"><StatusBadge {...priceListStateBadge(priceList.state)} /></OverviewItem>
            <OverviewItem label="Version">{priceList.version ? <span className="font-mono">{priceList.version}</span> : <Muted>None</Muted>}</OverviewItem>
            <OverviewItem label="Models priced"><span className="font-mono">{formatNumber(priceList.modelCount)}</span></OverviewItem>
            <OverviewItem label="Last fetched">{priceList.retrievedAt ? <span className="font-mono">{formatDateTime(priceList.retrievedAt)}</span> : <Muted>Never</Muted>}</OverviewItem>
          </dl>
          <OverviewItem label="Last error">{priceList.lastError ? <span className="text-destructive">{priceList.lastError}</span> : <Muted>None</Muted>}</OverviewItem>
        </Panel>
      </div>

      <DetailSection title="Platform models">
        <DataTable
          label="Platform models"
          columns={PLATFORM_MODEL_COLUMNS}
          rows={data.platformModels}
          rowKey={(row) => row.model}
          density="compact"
          empty={{ message: "No models are on the platform list, so runs can only use a workspace's own key." }}
        />
      </DetailSection>

      <DetailSection title="Most used models">
        <DataTable
          label="Most used models"
          columns={TOP_MODEL_COLUMNS}
          rows={data.topModels}
          rowKey={(row) => `${row.provider}-${row.model}`}
          density="compact"
          empty={{ message: "No AI cost recorded in this range. Models show here once AI workers call them; pick a longer range to look further back." }}
        />
      </DetailSection>

      <DetailSection title="Providers">
        <DataTable
          label="Providers"
          columns={PROVIDER_COLUMNS}
          rows={data.providers}
          rowKey={(row) => row.provider}
          density="compact"
          empty={{ message: "No provider was used in this range." }}
        />
      </DetailSection>

      {refreshing ? (
        <RefreshPricesDialog
          onDone={(next) => { setRefreshing(false); setResult(next); }}
          onClose={() => setRefreshing(false)}
        />
      ) : null}
    </>
  );
}

/** Platform → Models: keys, credit settings, the model price list and which models and providers are used. */
export function AdminModelsPage() {
  const { can } = useAdminPermissions();
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d"));
  const key = { from: range.from, to: range.to };
  const models = useQuery({
    queryKey: queryKeys.instanceAdmin.models(key),
    queryFn: () => instanceAdminApi.models(key),
  });
  return (
    <>
      <ResourceHeader title="Models" description="Keys, credit settings, model prices and which models and providers AI workers use." />
      <DateRangePicker value={range} onChange={setRange} label="Usage date range" />
      {models.isLoading ? <Skeleton className="h-64 w-full" /> : null}
      {models.isError ? <PageError error={models.error} action="load the models page" onRetry={() => models.refetch()} /> : null}
      {models.data ? <ModelsBody data={models.data} canChangeSettings={can("admin.settings.manage")} /> : null}
    </>
  );
}
