import { useId, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, KeyRound, Plug, Puzzle, Search, Webhook } from "lucide-react";
import {
  ADMIN_API_KEY_KINDS,
  ADMIN_API_KEY_STATES,
  ADMIN_DELIVERY_SOURCES,
  type AdminApiKeyKind,
  type AdminApiKeyRow,
  type AdminApiKeyState,
  type AdminConnectionRow,
  type AdminDeliveryRow,
  type AdminDeliverySource,
  type AdminIntegrationsSummary,
} from "@paperclipai/shared";
import { instanceAdminApi, type AdminApiKeyFilters, type AdminConnectionFilters, type AdminDeliveryFilters } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import {
  API_KEY_KIND_LABEL,
  API_KEY_STATE_LABEL,
  apiKeyStateBadge,
  connectionHealthBadge,
  connectionStatusLabel,
  DELIVERY_SOURCE_LABEL,
  labelFor,
  pluginStatusBadge,
  providerLabel,
} from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useSearchParams } from "@/lib/router";
import { formatDateTime, formatNumber } from "@/lib/utils";
import { WorkspaceLink } from "./AdminRequests";
import { ChoiceChips, Muted } from "./admin-money";
import { pickListed, SummaryError, useDebouncedUrlSearch, usePagedTable, useUrlFilters, WORK_PAGE_SIZE } from "./admin-work";

const SECTIONS = ["connections", "deliveries", "keys", "plugins"] as const;
type Section = (typeof SECTIONS)[number];
const SECTION_CHOICES: ReadonlyArray<{ value: Section; label: string }> = [
  { value: "connections", label: "App connections" },
  { value: "deliveries", label: "Failed deliveries" },
  { value: "keys", label: "API keys" },
  { value: "plugins", label: "Plugins" },
];

type SummaryQuery = ReturnType<typeof useIntegrationsSummary>;
function useIntegrationsSummary() {
  return useQuery({ queryKey: queryKeys.instanceAdmin.integrationsSummary, queryFn: () => instanceAdminApi.integrationsSummary() });
}

function SummaryCards({ summary }: { summary: SummaryQuery }) {
  if (summary.isLoading) return <Skeleton className="h-24 w-full" />;
  if (summary.isError || !summary.data) return <SummaryError error={summary.error} onRetry={() => summary.refetch()} />;
  const { connections, failedDeliveries7d, apiKeys, plugins } = summary.data;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <MetricCard appearance="card" icon={Plug} value={formatNumber(connections.total)} label="App connections" description={`${formatNumber(connections.enabled)} switched on`} />
      <MetricCard appearance="card" icon={AlertTriangle} value={formatNumber(connections.needingAttention)} label="Connections needing attention" />
      <MetricCard appearance="card" icon={Webhook} value={formatNumber(failedDeliveries7d)} label="Failed deliveries, 7 days" />
      <MetricCard appearance="card" icon={KeyRound} value={formatNumber(apiKeys.active)} label="Active API keys"
        description={`${formatNumber(apiKeys.expired)} expired, ${formatNumber(apiKeys.revoked)} revoked`} />
      <MetricCard appearance="card" icon={Puzzle} value={formatNumber(plugins.length)} label="Plugins" />
    </div>
  );
}

/** A workspace cell that says so when the row belongs to none. */
function WorkspaceCell({ companyId, companyName, linked }: { companyId: string | null; companyName: string | null; linked: boolean }) {
  if (!companyId) return <Muted>No workspace</Muted>;
  return <WorkspaceLink companyId={companyId} name={companyName ?? "Deleted workspace"} linked={linked} />;
}

/* ---------------- App connections ---------------- */

function connectionColumns(linkWorkspaces: boolean): DataTableColumn<AdminConnectionRow>[] {
  return [
    {
      id: "name",
      header: "Connection",
      hideable: false,
      cell: (row) => (
        <span className="flex flex-col">
          <span>{row.name}</span>
          {row.applicationName !== row.name ? <span className="text-xs text-muted-foreground">{row.applicationName}</span> : null}
        </span>
      ),
    },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceLink companyId={row.companyId} name={row.companyName} linked={linkWorkspaces} /> },
    {
      id: "health",
      header: "Health",
      cell: (row) => (
        <span className="flex flex-col items-start gap-1">
          <StatusBadge {...connectionHealthBadge(row.healthStatus)} />
          {row.healthMessage ? <span className="max-w-md break-words text-xs text-muted-foreground">{row.healthMessage}</span> : null}
        </span>
      ),
    },
    { id: "status", header: "In use", cell: (row) => connectionStatusLabel(row.status, row.enabled) },
    { id: "checked", header: "Last checked", mono: true, cell: (row) => (row.healthCheckedAt ? formatDateTime(row.healthCheckedAt) : <Muted>Never</Muted>) },
    { id: "created", header: "Added", mono: true, defaultHidden: true, cell: (row) => formatDateTime(row.createdAt) },
  ];
}

function ConnectionsSection() {
  const searchId = useId();
  const { can } = useAdminPermissions();
  const { searchParams, set } = useUrlFilters();
  const urlQuery = searchParams.get("q") ?? "";
  const attention = searchParams.get("attention") === "true";
  const [draft, setDraft] = useDebouncedUrlSearch(urlQuery, set);
  const linkWorkspaces = can("admin.workspaces.read");
  const columns = useMemo(() => connectionColumns(linkWorkspaces), [linkWorkspaces]);
  const filters: AdminConnectionFilters = { query: urlQuery || undefined, attention: attention ? "true" : undefined };
  const table = usePagedTable<AdminConnectionRow>(
    queryKeys.instanceAdmin.connections(filters as Record<string, string | undefined>),
    (cursor) => instanceAdminApi.connections(filters, cursor, WORK_PAGE_SIZE),
  );
  function clearFilters() {
    setDraft("");
    set("q", undefined);
    set("attention", undefined);
  }
  return (
    <DataTable
      {...table}
      label="App connections"
      columns={columns}
      rowKey={(row) => row.id}
      errorAction="load the app connections"
      toolbar={(
        <div className="relative min-w-0 flex-1 sm:max-w-xs">
          <label htmlFor={searchId} className="sr-only">Search connections</label>
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input id={searchId} type="search" className="pl-8" placeholder="Search connections" value={draft} onChange={(event) => setDraft(event.target.value)} />
        </div>
      )}
      filters={(
        <ChoiceChips label="Show" value={attention ? "attention" : "all"}
          options={[{ value: "all", label: "All" }, { value: "attention", label: "Needs attention" }]}
          onChange={(value) => set("attention", value === "attention" ? "true" : undefined)} />
      )}
      empty={urlQuery
        ? { message: "No connections match this search.", action: "Clear filters", onAction: clearFilters }
        : attention
          ? { message: "No connection needs attention right now.", action: "Show all connections", onAction: clearFilters }
          : { message: "No app connections yet. They show here once a workspace connects an app." }}
    />
  );
}

/* ---------------- Failed deliveries ---------------- */

function deliveryColumns(linkWorkspaces: boolean): DataTableColumn<AdminDeliveryRow>[] {
  return [
    {
      id: "provider",
      header: "From",
      hideable: false,
      // A plugin has no display name here, only its key.
      cell: (row) => (row.source === "plugin_webhook" ? <span className="font-mono">{row.provider}</span> : providerLabel(row.provider)),
    },
    { id: "source", header: "Kind", cell: (row) => labelFor(DELIVERY_SOURCE_LABEL, row.source) },
    { id: "event", header: "Event", mono: true, cell: (row) => row.event },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceCell companyId={row.companyId} companyName={row.companyName} linked={linkWorkspaces} /> },
    { id: "error", header: "Error", cell: (row) => (row.error ? <span className="block max-w-md break-words">{row.error}</span> : <Muted>No error text was kept</Muted>) },
    { id: "attempts", header: "Attempts", align: "end", mono: true, cell: (row) => (row.attempts === null ? <Muted>Not counted</Muted> : formatNumber(row.attempts)) },
    { id: "created", header: "Received", mono: true, cell: (row) => formatDateTime(row.createdAt) },
  ];
}

const SOURCE_CHOICES: ReadonlyArray<{ value: AdminDeliverySource | "all"; label: string }> = [
  { value: "all", label: "All" },
  ...ADMIN_DELIVERY_SOURCES.map((value) => ({ value, label: DELIVERY_SOURCE_LABEL[value] })),
];

function DeliveriesSection() {
  const { can } = useAdminPermissions();
  const { searchParams, set } = useUrlFilters();
  const source = pickListed(searchParams.get("source"), ADMIN_DELIVERY_SOURCES);
  const linkWorkspaces = can("admin.workspaces.read");
  const columns = useMemo(() => deliveryColumns(linkWorkspaces), [linkWorkspaces]);
  const filters: AdminDeliveryFilters = { source };
  const table = usePagedTable<AdminDeliveryRow>(
    queryKeys.instanceAdmin.deliveries(filters as Record<string, string | undefined>),
    (cursor) => instanceAdminApi.deliveries(filters, cursor, WORK_PAGE_SIZE),
  );
  return (
    <>
      <p className="text-sm text-muted-foreground">Events from apps and plugins that couldn't be handled. What they carried is not shown. This list goes back further than the 7 days counted above.</p>
      <DataTable
        {...table}
        label="Failed deliveries"
        columns={columns}
        rowKey={(row) => `${row.source}-${row.id}`}
        density="compact"
        errorAction="load the failed deliveries"
        filters={<ChoiceChips label="Kind" value={source ?? "all"} options={SOURCE_CHOICES} onChange={(value) => set("source", value === "all" ? undefined : value)} />}
        empty={source
          ? { message: "No failed deliveries of this kind.", action: "Show all kinds", onAction: () => set("source", undefined) }
          : { message: "No failed deliveries. An event from an app or plugin shows here when it can't be handled." }}
      />
    </>
  );
}

/* ---------------- API keys ---------------- */

function ApiKeyOwner({ row, linkUsers, linkRuns }: { row: AdminApiKeyRow; linkUsers: boolean; linkRuns: boolean }) {
  if (!row.ownerName) return <Muted>{row.kind === "agent" ? "Deleted AI worker" : "Unnamed person"}</Muted>;
  const id = encodeURIComponent(row.ownerId);
  const to = row.kind === "person" ? (linkUsers ? `/admin/users/${id}` : null) : linkRuns ? `/admin/runs?agentId=${id}` : null;
  return to ? <Link to={to} className="underline-offset-4 hover:underline">{row.ownerName}</Link> : <>{row.ownerName}</>;
}

function apiKeyColumns(linkWorkspaces: boolean, linkUsers: boolean, linkRuns: boolean): DataTableColumn<AdminApiKeyRow>[] {
  return [
    { id: "name", header: "Key name", hideable: false, cell: (row) => row.name },
    { id: "kind", header: "Used by", cell: (row) => labelFor(API_KEY_KIND_LABEL, row.kind) },
    { id: "owner", header: "Owner", cell: (row) => <ApiKeyOwner row={row} linkUsers={linkUsers} linkRuns={linkRuns} /> },
    { id: "workspace", header: "Workspace", cell: (row) => <WorkspaceCell companyId={row.companyId} companyName={row.companyName} linked={linkWorkspaces} /> },
    { id: "state", header: "State", cell: (row) => <StatusBadge {...apiKeyStateBadge(row.state)} /> },
    { id: "lastUsed", header: "Last used", mono: true, cell: (row) => (row.lastUsedAt ? formatDateTime(row.lastUsedAt) : <Muted>Never</Muted>) },
    { id: "expires", header: "Expires", mono: true, cell: (row) => (row.expiresAt ? formatDateTime(row.expiresAt) : <Muted>Doesn't expire</Muted>) },
    { id: "created", header: "Created", mono: true, defaultHidden: true, cell: (row) => formatDateTime(row.createdAt) },
  ];
}

const KIND_CHOICES: ReadonlyArray<{ value: AdminApiKeyKind | "all"; label: string }> = [
  { value: "all", label: "All" },
  ...ADMIN_API_KEY_KINDS.map((value) => ({ value, label: API_KEY_KIND_LABEL[value] })),
];
const STATE_CHOICES: ReadonlyArray<{ value: AdminApiKeyState | "all"; label: string }> = [
  { value: "all", label: "All" },
  ...ADMIN_API_KEY_STATES.map((value) => ({ value, label: API_KEY_STATE_LABEL[value] })),
];

function ApiKeysSection() {
  const { can } = useAdminPermissions();
  const { searchParams, set } = useUrlFilters();
  const kind = pickListed(searchParams.get("kind"), ADMIN_API_KEY_KINDS);
  const state = pickListed(searchParams.get("state"), ADMIN_API_KEY_STATES);
  const linkWorkspaces = can("admin.workspaces.read");
  const linkUsers = can("admin.users.read");
  const linkRuns = can("admin.runs.read");
  const columns = useMemo(() => apiKeyColumns(linkWorkspaces, linkUsers, linkRuns), [linkWorkspaces, linkUsers, linkRuns]);
  const filters: AdminApiKeyFilters = { kind, state };
  const table = usePagedTable<AdminApiKeyRow>(
    queryKeys.instanceAdmin.apiKeys(filters as Record<string, string | undefined>),
    (cursor) => instanceAdminApi.apiKeys(filters, cursor, WORK_PAGE_SIZE),
  );
  return (
    <>
      <p className="text-sm text-muted-foreground">Who holds a key and when it was last used. Key values are never shown.</p>
      <DataTable
        {...table}
        label="API keys"
        columns={columns}
        rowKey={(row) => `${row.kind}-${row.id}`}
        density="compact"
        errorAction="load the API keys"
        filters={(
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            <ChoiceChips label="Used by" value={kind ?? "all"} options={KIND_CHOICES} onChange={(value) => set("kind", value === "all" ? undefined : value)} />
            <ChoiceChips label="State" value={state ?? "all"} options={STATE_CHOICES} onChange={(value) => set("state", value === "all" ? undefined : value)} />
          </div>
        )}
        empty={kind || state
          ? { message: "No API keys match these filters.", action: "Clear filters", onAction: () => { set("kind", undefined); set("state", undefined); } }
          : { message: "No API keys yet. They show here once an AI worker or a person gets one." }}
      />
    </>
  );
}

/* ---------------- Plugins ---------------- */

type PluginRow = AdminIntegrationsSummary["plugins"][number];
const PLUGIN_COLUMNS: readonly DataTableColumn<PluginRow>[] = [
  { id: "key", header: "Plugin", mono: true, hideable: false, cell: (row) => row.pluginKey },
  { id: "version", header: "Version", mono: true, cell: (row) => row.version },
  { id: "status", header: "Status", cell: (row) => <StatusBadge {...pluginStatusBadge(row.status)} /> },
  { id: "error", header: "Last error", cell: (row) => (row.lastError ? <span className="block max-w-md break-words">{row.lastError}</span> : <Muted>None</Muted>) },
  { id: "updated", header: "Changed", mono: true, cell: (row) => formatDateTime(row.updatedAt) },
];

/** Plugins come with the summary, so this section loads nothing of its own. */
function PluginsSection({ summary }: { summary: SummaryQuery }) {
  return (
    <DataTable
      label="Plugins"
      columns={PLUGIN_COLUMNS}
      rows={summary.data?.plugins}
      rowKey={(row) => row.id}
      isLoading={summary.isLoading}
      error={summary.error}
      onRetry={() => { void summary.refetch(); }}
      errorAction="load the plugins"
      empty={{ message: "No plugins are installed on this instance." }}
    />
  );
}

/** Platform → Integrations: app connections, failed deliveries, API keys and plugins across every workspace. */
export function AdminIntegrationsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const section = pickListed(searchParams.get("section"), SECTIONS) ?? "connections";
  const summary = useIntegrationsSummary();
  return (
    <>
      <ResourceHeader title="Integrations" description="App connections, failed deliveries, API keys and plugins across every workspace. Read-only." />
      <SummaryCards summary={summary} />
      {/* Filters belong to one section, so changing section drops them. */}
      <ChoiceChips label="Section" value={section} options={SECTION_CHOICES}
        onChange={(value) => setSearchParams(new URLSearchParams(value === "connections" ? {} : { section: value }), { replace: true })} />
      <section aria-label={SECTION_CHOICES.find((item) => item.value === section)!.label} className="flex flex-col gap-3">
        {section === "connections" ? <ConnectionsSection /> : null}
        {section === "deliveries" ? <DeliveriesSection /> : null}
        {section === "keys" ? <ApiKeysSection /> : null}
        {section === "plugins" ? <PluginsSection summary={summary} /> : null}
      </section>
    </>
  );
}
