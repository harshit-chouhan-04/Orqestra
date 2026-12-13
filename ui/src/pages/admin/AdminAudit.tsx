import { useId, useMemo, useState, type ReactNode } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  INSTANCE_AUDIT_OUTCOMES,
  type InstanceAuditEvent,
  type InstanceAuditOutcome,
} from "@paperclipai/shared";
import { instanceAdminApi, type InstanceAuditFilters } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { FilterBar, type FilterValue } from "@/components/FilterBar";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { queryKeys } from "@/lib/queryKeys";
import { formatDateTime } from "@/lib/utils";

const PAGE_SIZE = 50;

const OUTCOME_LABEL: Record<InstanceAuditOutcome, string> = { succeeded: "Succeeded", refused: "Refused", failed: "Failed" };
/** Outcomes on the shared status vocabulary: a refusal is a warning, not a failure. */
const OUTCOME_STATUS: Record<InstanceAuditOutcome, string> = { succeeded: "succeeded", refused: "warning", failed: "failed" };

function OutcomeBadge({ outcome }: { outcome: InstanceAuditOutcome }) {
  return <StatusBadge status={OUTCOME_STATUS[outcome]} label={OUTCOME_LABEL[outcome]} />;
}

/** Keys whose values are never shown, even though the server already redacts metadata. */
const SECRET_KEY_PATTERN = /(secret|token|password|passwd|passphrase|api[-_]?key|private[-_]?key|access[-_]?key|credential|authorization|cookie|signature|session)/i;
export const HIDDEN_VALUE = "Hidden";

export function isSecretLikeKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

function redactValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, inner]) => [
      key,
      isSecretLikeKey(key) ? HIDDEN_VALUE : redactValue(inner),
    ]));
  }
  return value;
}

/** Metadata as display rows. Secret-looking keys show as hidden at any depth. */
export function auditMetadataEntries(metadata: Record<string, unknown>): Array<{ key: string; value: string }> {
  return Object.entries(metadata).map(([key, value]) => {
    if (isSecretLikeKey(key)) return { key, value: HIDDEN_VALUE };
    const safe = redactValue(value);
    if (safe === null || safe === undefined) return { key, value: "—" };
    return { key, value: typeof safe === "object" ? JSON.stringify(safe) : String(safe) };
  });
}

const AUDIT_COLUMNS: readonly DataTableColumn<InstanceAuditEvent>[] = [
  { id: "time", header: "Time", cell: (row) => formatDateTime(row.createdAt, { includeSeconds: true }), mono: true, hideable: false },
  {
    id: "actor",
    header: "Actor",
    cell: (row) => (
      <div className="flex flex-col">
        <span>{row.actorName ?? row.actorId}</span>
        <span className="text-xs text-muted-foreground">{row.actorType}</span>
      </div>
    ),
  },
  { id: "action", header: "Action", cell: (row) => row.action, mono: true },
  {
    id: "target",
    header: "Target",
    cell: (row) => (
      <div className="flex flex-col">
        <span>{row.targetType}</span>
        {row.targetId ? <span className="font-mono text-xs text-muted-foreground">{row.targetId}</span> : null}
      </div>
    ),
  },
  { id: "outcome", header: "Outcome", cell: (row) => <OutcomeBadge outcome={row.outcome} /> },
  { id: "workspace", header: "Workspace", cell: (row) => row.companyId ?? "—", mono: true },
];

interface TextFilters {
  action: string;
  actorId: string;
  targetType: string;
}
const NO_TEXT_FILTERS: TextFilters = { action: "", actorId: "", targetType: "" };
const TEXT_FILTER_LABELS: Record<keyof TextFilters, string> = { action: "Action", actorId: "Actor ID", targetType: "Target type" };

function DetailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-3 py-2 text-sm">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="col-span-2 min-w-0 break-words">{children}</dd>
    </div>
  );
}

function AuditEventSheet({ event, onClose }: { event: InstanceAuditEvent | null; onClose: () => void }) {
  const metadata = useMemo(() => (event ? auditMetadataEntries(event.metadata ?? {}) : []), [event]);
  return (
    <Sheet open={!!event} onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg">
        {event ? (
          <>
            <SheetHeader>
              <SheetTitle className="font-mono">{event.action}</SheetTitle>
              <SheetDescription>{formatDateTime(event.createdAt, { includeSeconds: true, includeTimeZone: true })}</SheetDescription>
            </SheetHeader>
            <div className="flex flex-col gap-6 px-4 pb-6">
              <dl className="divide-y divide-border">
                <DetailRow label="Outcome"><OutcomeBadge outcome={event.outcome} /></DetailRow>
                <DetailRow label="Actor">
                  {event.actorName ?? event.actorType}
                  <span className="block font-mono text-xs text-muted-foreground">{event.actorType} · {event.actorId}</span>
                </DetailRow>
                <DetailRow label="Target">
                  {event.targetType}
                  {event.targetId ? <span className="block font-mono text-xs text-muted-foreground">{event.targetId}</span> : null}
                </DetailRow>
                <DetailRow label="Workspace"><span className="font-mono">{event.companyId ?? "—"}</span></DetailRow>
                <DetailRow label="Request ID"><span className="font-mono">{event.requestId ?? "—"}</span></DetailRow>
                <DetailRow label="Event ID"><span className="font-mono">{event.id}</span></DetailRow>
              </dl>
              <section className="flex flex-col gap-2" aria-labelledby="audit-event-metadata">
                <h3 id="audit-event-metadata" className="text-sm font-semibold">Details</h3>
                {metadata.length === 0 ? (
                  <p className="text-sm text-muted-foreground">No other details were recorded.</p>
                ) : (
                  <dl className="divide-y divide-border">
                    {metadata.map((entry) => (
                      <DetailRow key={entry.key} label={entry.key}>
                        <span className="font-mono text-xs">{entry.value}</span>
                      </DetailRow>
                    ))}
                  </dl>
                )}
              </section>
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/** Governance → Audit log: every admin action on the instance, newest first. */
export function AdminAuditPage() {
  const idPrefix = useId();
  const [draft, setDraft] = useState<TextFilters>(NO_TEXT_FILTERS);
  const [applied, setApplied] = useState<TextFilters>(NO_TEXT_FILTERS);
  const [outcome, setOutcome] = useState<InstanceAuditOutcome | null>(null);
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d"));
  const [selected, setSelected] = useState<InstanceAuditEvent | null>(null);

  const filters = useMemo<InstanceAuditFilters>(() => ({
    action: applied.action.trim() || undefined,
    actorId: applied.actorId.trim() || undefined,
    targetType: applied.targetType.trim() || undefined,
    outcome: outcome ?? undefined,
    from: range.from,
    to: range.to,
  }), [applied, outcome, range]);

  const audit = useInfiniteQuery({
    queryKey: queryKeys.instanceAdmin.audit(filters as Record<string, string | undefined>),
    queryFn: ({ pageParam }) => instanceAdminApi.audit(filters, pageParam, PAGE_SIZE),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = useMemo(() => audit.data?.pages.flatMap((page) => page.items), [audit.data]);

  const chips = useMemo<FilterValue[]>(() => {
    const list: FilterValue[] = (Object.keys(TEXT_FILTER_LABELS) as Array<keyof TextFilters>)
      .filter((key) => applied[key].trim())
      .map((key) => ({ key, label: TEXT_FILTER_LABELS[key], value: applied[key].trim() }));
    if (outcome) list.push({ key: "outcome", label: "Outcome", value: OUTCOME_LABEL[outcome] });
    return list;
  }, [applied, outcome]);

  function clearFilter(key: string) {
    if (key === "outcome") { setOutcome(null); return; }
    const field = key as keyof TextFilters;
    setApplied((current) => ({ ...current, [field]: "" }));
    setDraft((current) => ({ ...current, [field]: "" }));
  }
  function clearAll() {
    setApplied(NO_TEXT_FILTERS);
    setDraft(NO_TEXT_FILTERS);
    setOutcome(null);
  }

  return (
    <>
      <ResourceHeader title="Audit log" description="Every admin action on this instance: who did what, to what, and whether it went through." />
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => { event.preventDefault(); setApplied(draft); }}
      >
        {(Object.keys(TEXT_FILTER_LABELS) as Array<keyof TextFilters>).map((key) => (
          <div key={key} className="flex flex-col gap-1">
            <Label htmlFor={`${idPrefix}-${key}`} className="text-xs">{TEXT_FILTER_LABELS[key]}</Label>
            <Input
              id={`${idPrefix}-${key}`}
              className={key === "targetType" ? undefined : "font-mono"}
              value={draft[key]}
              onChange={(event) => setDraft((current) => ({ ...current, [key]: event.target.value }))}
            />
          </div>
        ))}
        <Button type="submit" variant="outline">Apply filters</Button>
      </form>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div role="group" aria-label="Outcome" className="flex flex-wrap gap-1">
          <Button type="button" size="sm" variant={outcome === null ? "default" : "outline"} aria-pressed={outcome === null}
            onClick={() => setOutcome(null)}>Any outcome</Button>
          {INSTANCE_AUDIT_OUTCOMES.map((item) => (
            <Button key={item} type="button" size="sm" variant={outcome === item ? "default" : "outline"} aria-pressed={outcome === item}
              onClick={() => setOutcome(item)}>{OUTCOME_LABEL[item]}</Button>
          ))}
        </div>
        <DateRangePicker value={range} onChange={setRange} />
      </div>
      <DataTable
        label="Audit events"
        columns={AUDIT_COLUMNS}
        rows={rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => `${row.action} at ${row.createdAt}`}
        onRowOpen={setSelected}
        density="compact"
        isLoading={audit.isLoading}
        error={audit.error}
        onRetry={() => audit.refetch()}
        errorAction="load the audit log"
        filters={<FilterBar filters={chips} onRemove={clearFilter} onClear={clearAll} />}
        empty={chips.length > 0
          ? { message: "No audit events match these filters in this date range.", action: "Clear filters", onAction: clearAll }
          : { message: "No audit events in this date range. Admin actions show here as they happen; pick a longer range to look further back." }}
        pagination={{
          hasMore: !!audit.hasNextPage,
          isLoadingMore: audit.isFetchingNextPage,
          onLoadMore: () => { void audit.fetchNextPage(); },
        }}
      />
      <AuditEventSheet event={selected} onClose={() => setSelected(null)} />
    </>
  );
}

/**
 * The audit events for one resource (a user or a workspace), newest first,
 * with the same columns and detail sheet as the audit log page.
 */
export function ResourceAuditLog({ targetType, targetId, label }: { targetType: string; targetId: string; label: string }) {
  const [selected, setSelected] = useState<InstanceAuditEvent | null>(null);
  const filters = useMemo<InstanceAuditFilters>(() => ({ targetType, targetId }), [targetType, targetId]);
  const audit = useInfiniteQuery({
    queryKey: queryKeys.instanceAdmin.audit(filters as Record<string, string | undefined>),
    queryFn: ({ pageParam }) => instanceAdminApi.audit(filters, pageParam, PAGE_SIZE),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = useMemo(() => audit.data?.pages.flatMap((page) => page.items), [audit.data]);
  return (
    <>
      <DataTable
        label={label}
        columns={AUDIT_COLUMNS}
        rows={rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => `${row.action} at ${row.createdAt}`}
        onRowOpen={setSelected}
        density="compact"
        isLoading={audit.isLoading}
        error={audit.error}
        onRetry={() => audit.refetch()}
        errorAction="load the audit events"
        empty={{ message: "No admin actions on this yet. Suspensions, credit changes and role changes show here as they happen." }}
        pagination={{
          hasMore: !!audit.hasNextPage,
          isLoadingMore: audit.isFetchingNextPage,
          onLoadMore: () => { void audit.fetchNextPage(); },
        }}
      />
      <AuditEventSheet event={selected} onClose={() => setSelected(null)} />
    </>
  );
}
