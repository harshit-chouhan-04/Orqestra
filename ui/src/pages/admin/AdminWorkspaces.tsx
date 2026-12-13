import { useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatMicroCredits, type InstanceWorkspaceRow } from "@paperclipai/shared";
import { creditsApi } from "@/api/credits";
import { describeError } from "@/api/errors";
import { DataTable, type DataTableColumn, type DataTableRowAction } from "@/components/DataTable";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useCompany } from "@/context/CompanyContext";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { WORKSPACE_KIND_LABELS, workspaceStatusBadge } from "@/lib/admin-status";
import { useNavigate } from "@/lib/router";
import { BRAND_NAME } from "@/lib/brand";
import { queryKeys } from "@/lib/queryKeys";

/** Whether an adjustment can be sent: a non-zero number and a note. */
export function canAdjustCredits(amount: string, note: string): boolean {
  const value = Number(amount);
  return amount.trim() !== "" && Number.isFinite(value) && value !== 0 && note.trim() !== "";
}

/** The workspace fields the credit adjustment needs. */
export interface AdjustCreditsTarget {
  companyId: string;
  name: string;
  balanceMicro: string;
}

/** Adds or removes credits on one workspace, with a note for the activity log. */
export function AdjustCreditsDialog({ workspace, onClose }: { workspace: AdjustCreditsTarget; onClose: () => void }) {
  const queryClient = useQueryClient();
  const idPrefix = useId();
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const adjust = useMutation({
    mutationFn: () => creditsApi.adjust(workspace.companyId, { amountCredits: Number(amount), note: note.trim() }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceWorkspaces }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.workspace(workspace.companyId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.auditAll }),
      ]);
      onClose();
    },
  });
  const canSubmit = canAdjustCredits(amount, note);
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !adjust.isPending) onClose(); }}>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) adjust.mutate();
          }}
        >
          <DialogHeader>
            <DialogTitle>Adjust credits for {workspace.name}</DialogTitle>
            <DialogDescription>
              The balance is <span className="font-mono">{formatMicroCredits(workspace.balanceMicro)}</span> credits.
              Use a negative amount to remove credits. The note goes to the activity log.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-amount`}>Credits to add</Label>
            <Input id={`${idPrefix}-amount`} type="number" step="any" className="font-mono" value={amount}
              onChange={(event) => setAmount(event.target.value)} placeholder="50 or -20" />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-note`}>Note</Label>
            <Input id={`${idPrefix}-note`} value={note} maxLength={500}
              onChange={(event) => setNote(event.target.value)} placeholder="Why the balance changes" />
          </div>
          {adjust.isError ? <p role="alert" className="text-sm text-destructive">{describeError(adjust.error).body}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onClose} disabled={adjust.isPending}>Cancel</Button>
            <Button type="submit" disabled={!canSubmit || adjust.isPending}>{adjust.isPending ? "Saving…" : "Adjust credits"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type KindFilter = "all" | InstanceWorkspaceRow["kind"];
const KIND_FILTERS: Array<{ value: KindFilter; label: string }> = [
  { value: "all", label: "All" },
  { value: "personal", label: "Personal" },
  { value: "team", label: "Teams" },
  { value: "company", label: "Companies" },
];

const WORKSPACE_COLUMNS: readonly DataTableColumn<InstanceWorkspaceRow>[] = [
  {
    id: "workspace",
    header: "Workspace",
    hideable: false,
    sortValue: (row) => row.name.toLowerCase(),
    searchValue: (row) => `${row.name} ${row.issuePrefix}`,
    cell: (row) => (
      <span className="flex flex-col">
        <span>{row.name}</span>
        <span className="text-xs font-normal text-muted-foreground">
          {WORKSPACE_KIND_LABELS[row.kind]} · <span className="font-mono">{row.issuePrefix}</span>
        </span>
      </span>
    ),
  },
  { id: "status", header: "Status", cell: (row) => <StatusBadge {...workspaceStatusBadge(row.status)} /> },
  {
    id: "owner",
    header: "Owner",
    searchValue: (row) => (row.owner ? `${row.owner.name} ${row.owner.email}` : ""),
    cell: (row) => (row.owner
      ? <span className="flex flex-col"><span>{row.owner.name}</span><span className="text-xs text-muted-foreground">{row.owner.email}</span></span>
      : <span className="text-muted-foreground">No owner</span>),
  },
  { id: "members", header: "Members", align: "end", mono: true, sortValue: (row) => row.memberCount, cell: (row) => row.memberCount },
  { id: "requests", header: "Requests", align: "end", mono: true, sortValue: (row) => row.requestCount, cell: (row) => row.requestCount },
  {
    id: "credits",
    header: "Credits",
    align: "end",
    mono: true,
    sortValue: (row) => Number(row.balanceMicro),
    cell: (row) => formatMicroCredits(row.balanceMicro),
  },
];

/** Every workspace on the instance. `canAdjust` offers Adjust credits on each row. */
export function WorkspaceDirectory({ canAdjust }: { canAdjust: boolean }) {
  const navigate = useNavigate();
  const [adjusting, setAdjusting] = useState<InstanceWorkspaceRow | null>(null);
  // A board opens only for a member; the list shows every workspace.
  const { companies } = useCompany();
  const memberOf = useMemo(() => new Set(companies.map((company) => company.id)), [companies]);
  const workspaces = useQuery({ queryKey: queryKeys.instanceWorkspaces, queryFn: () => creditsApi.workspaces() });
  const [filter, setFilter] = useState<KindFilter>("all");
  const all = workspaces.data;
  const counts = useMemo(() => {
    const result: Record<KindFilter, number> = { all: all?.length ?? 0, personal: 0, team: 0, company: 0 };
    for (const row of all ?? []) result[row.kind] += 1;
    return result;
  }, [all]);
  const rows = useMemo(() => (filter === "all" || !all ? all : all.filter((row) => row.kind === filter)), [all, filter]);

  function rowActions(row: InstanceWorkspaceRow): DataTableRowAction[] {
    const actions: DataTableRowAction[] = [];
    if (canAdjust) actions.push({ label: "Adjust credits", onSelect: () => setAdjusting(row) });
    if (memberOf.has(row.companyId)) actions.push({ label: "Open board", onSelect: () => navigate(`/${row.issuePrefix}/dashboard`) });
    return actions;
  }

  return (
    <>
      <DataTable
        label="Workspaces"
        columns={WORKSPACE_COLUMNS}
        rows={rows}
        rowKey={(row) => row.companyId}
        rowLabel={(row) => row.name}
        rowHref={(row) => `/admin/workspaces/${encodeURIComponent(row.companyId)}`}
        rowActions={rowActions}
        isLoading={workspaces.isLoading}
        error={workspaces.error}
        onRetry={() => workspaces.refetch()}
        errorAction="load the workspaces"
        searchPlaceholder="Search name, prefix or owner"
        filters={all?.length ? (
          <div role="group" aria-label="Show" className="flex flex-wrap gap-2">
            {KIND_FILTERS.map((item) => (
              <Button key={item.value} size="sm" variant={filter === item.value ? "default" : "outline"} aria-pressed={filter === item.value}
                onClick={() => setFilter(item.value)}>
                {item.label} <span className="font-mono tabular-nums">{counts[item.value]}</span>
              </Button>
            ))}
          </div>
        ) : null}
        empty={all?.length
          ? { message: "No workspaces of this kind yet.", action: "Show all", onAction: () => setFilter("all") }
          : { message: `No workspaces yet. Each person gets one when they first sign in to ${BRAND_NAME}.` }}
      />
      {adjusting ? <AdjustCreditsDialog workspace={adjusting} onClose={() => setAdjusting(null)} /> : null}
    </>
  );
}

/** People → Workspaces: every workspace, with credit adjustments for admins allowed to make them. */
export function AdminWorkspacesPage() {
  const { can } = useAdminPermissions();
  return (
    <>
      <ResourceHeader title="Workspaces" description="Every workspace on this instance, its owner, members, requests and credits." />
      <WorkspaceDirectory canAdjust={can("admin.credits.adjust")} />
    </>
  );
}
