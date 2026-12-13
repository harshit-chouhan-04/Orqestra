import { useId, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  INSTANCE_ADMIN_ROLES,
  INSTANCE_ADMIN_ROLE_DESCRIPTIONS,
  INSTANCE_ADMIN_ROLE_LABELS,
  type InstanceAdminRole,
  type InstanceAdminRoleHolder,
} from "@paperclipai/shared";
import { accessApi, type AdminUserDirectoryEntry } from "@/api/access";
import { describeError } from "@/api/errors";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { queryKeys } from "@/lib/queryKeys";
import { formatDateTime } from "@/lib/utils";

/** The server's minimum reason length (`setInstanceAdminRolesSchema`). */
const MIN_REASON_LENGTH = 3;
const MIN_SEARCH_LENGTH = 2;

function holderName(holder: Pick<InstanceAdminRoleHolder, "name" | "email" | "userId">): string {
  return holder.name ?? holder.email ?? holder.userId;
}

const ROLE_COLUMNS: readonly DataTableColumn<InstanceAdminRoleHolder>[] = [
  {
    id: "name",
    header: "Name",
    cell: (row) => holderName(row),
    sortValue: (row) => holderName(row).toLowerCase(),
    searchValue: (row) => `${row.name ?? ""} ${row.email ?? ""}`,
    hideable: false,
  },
  { id: "email", header: "Email", cell: (row) => row.email ?? "—", searchValue: (row) => row.email },
  {
    id: "roles",
    header: "Roles",
    cell: (row) => (
      <div className="flex flex-wrap gap-1">
        {row.roles.map((role) => <Badge key={role} variant="secondary">{INSTANCE_ADMIN_ROLE_LABELS[role]}</Badge>)}
      </div>
    ),
    searchValue: (row) => row.roles.map((role) => INSTANCE_ADMIN_ROLE_LABELS[role]).join(" "),
  },
  {
    id: "grantedAt",
    header: "Granted",
    cell: (row) => formatDateTime(row.grantedAt),
    sortValue: (row) => row.grantedAt,
    mono: true,
  },
];

/** Whether a role change can be sent: a reason the server accepts, and at least one role for someone new. */
export function canSaveRoles(roles: readonly InstanceAdminRole[], reason: string, isNewAdmin: boolean): boolean {
  return reason.trim().length >= MIN_REASON_LENGTH && (!isNewAdmin || roles.length > 0);
}

function UserSearch({ onChoose }: { onChoose: (user: AdminUserDirectoryEntry) => void }) {
  const inputId = useId();
  const [query, setQuery] = useState("");
  const term = query.trim();
  const search = useQuery({
    queryKey: queryKeys.instanceAdmin.userSearch(term),
    queryFn: () => accessApi.searchAdminUsers(term),
    enabled: term.length >= MIN_SEARCH_LENGTH,
  });
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={inputId}>Find a person</Label>
      <Input id={inputId} type="search" value={query} placeholder="Name or email"
        onChange={(event) => setQuery(event.target.value)} />
      {term.length < MIN_SEARCH_LENGTH ? (
        <p className="text-xs text-muted-foreground">Type at least {MIN_SEARCH_LENGTH} letters of a name or email.</p>
      ) : search.isLoading ? (
        <p className="text-xs text-muted-foreground">Searching…</p>
      ) : search.isError ? (
        <p role="alert" className="text-sm text-destructive">{describeError(search.error).body}</p>
      ) : (search.data ?? []).length === 0 ? (
        <p className="text-xs text-muted-foreground">No one matches. They need to sign in once before they can get a role.</p>
      ) : (
        <ul className="divide-y divide-border rounded-md border border-border">
          {search.data!.map((user) => (
            <li key={user.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
              <span className="min-w-0">
                <span className="block truncate font-medium">{user.name ?? user.email ?? user.id}</span>
                {user.email ? <span className="block truncate text-xs text-muted-foreground">{user.email}</span> : null}
              </span>
              <Button size="sm" variant="outline" onClick={() => onChoose(user)}>Choose</Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * Change one person's admin roles, or give someone new a role (`holder` null).
 * The reason goes to the audit log. Refusals (the last Super Admin, demoting
 * yourself) come from the server and show here.
 */
export function ChangeRolesDialog({ holder, onClose }: { holder: InstanceAdminRoleHolder | null; onClose: () => void }) {
  const queryClient = useQueryClient();
  const idPrefix = useId();
  const [target, setTarget] = useState<{ userId: string; name: string } | null>(
    holder ? { userId: holder.userId, name: holderName(holder) } : null,
  );
  const [roles, setRoles] = useState<InstanceAdminRole[]>(holder?.roles ?? []);
  const [reason, setReason] = useState("");
  const isNewAdmin = holder === null;
  const save = useMutation({
    mutationFn: () => instanceAdminApi.setRoles(target!.userId, { roles, reason: reason.trim() }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.roles }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.me }),
      ]);
      onClose();
    },
  });
  const canSubmit = !!target && canSaveRoles(roles, reason, isNewAdmin);

  function toggle(role: InstanceAdminRole, checked: boolean) {
    setRoles((current) => checked
      ? INSTANCE_ADMIN_ROLES.filter((item) => item === role || current.includes(item))
      : current.filter((item) => item !== role));
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !save.isPending) onClose(); }}>
      <DialogContent className="max-h-dvh overflow-y-auto">
        <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); if (canSubmit) save.mutate(); }}>
          <DialogHeader>
            <DialogTitle>{target ? `Roles for ${target.name}` : "Add an admin"}</DialogTitle>
            <DialogDescription>
              {target
                ? "Each role grants a fixed set of permissions. The reason goes to the audit log."
                : "Find the person first. They need to have signed in once."}
            </DialogDescription>
          </DialogHeader>
          {!target ? (
            <UserSearch onChoose={(user) => setTarget({ userId: user.id, name: user.name ?? user.email ?? user.id })} />
          ) : (
            <>
              <fieldset className="flex flex-col gap-3">
                <legend className="sr-only">Roles</legend>
                {INSTANCE_ADMIN_ROLES.map((role) => {
                  const id = `${idPrefix}-${role}`;
                  return (
                    <div key={role} className="flex items-start gap-3">
                      <Checkbox id={id} checked={roles.includes(role)} onCheckedChange={(checked) => toggle(role, checked === true)} />
                      <div className="flex flex-col gap-0.5">
                        <Label htmlFor={id}>{INSTANCE_ADMIN_ROLE_LABELS[role]}</Label>
                        <p className="text-xs text-muted-foreground">{INSTANCE_ADMIN_ROLE_DESCRIPTIONS[role]}</p>
                      </div>
                    </div>
                  );
                })}
              </fieldset>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor={`${idPrefix}-reason`}>Reason</Label>
                <Textarea id={`${idPrefix}-reason`} value={reason} maxLength={500} rows={2}
                  onChange={(event) => setReason(event.target.value)} placeholder="Why these roles change" />
              </div>
              {!isNewAdmin && roles.length === 0 ? (
                <p className="text-sm text-muted-foreground">With no roles, {target.name} loses access to the admin app.</p>
              ) : null}
            </>
          )}
          {save.isError ? <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p> : null}
          <DialogFooter className="sm:items-center sm:justify-between">
            <Button type="button" variant="ghost" onClick={onClose} disabled={save.isPending}>Cancel</Button>
            {target ? (
              <Button type="submit" disabled={!canSubmit || save.isPending}>{save.isPending ? "Saving…" : "Save roles"}</Button>
            ) : null}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function RolesExplainer() {
  return (
    <section className="flex flex-col gap-2" aria-labelledby="admin-roles-explainer">
      <h2 id="admin-roles-explainer" className="text-sm font-semibold">What each role can do</h2>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {INSTANCE_ADMIN_ROLES.map((role) => (
          <div key={role}>
            <dt className="font-medium">{INSTANCE_ADMIN_ROLE_LABELS[role]}</dt>
            <dd className="text-muted-foreground">{INSTANCE_ADMIN_ROLE_DESCRIPTIONS[role]}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** People → Roles: who holds which admin role, and changes to them. */
export function AdminRolesPage() {
  const { can } = useAdminPermissions();
  const canManage = can("admin.roles.manage");
  const holders = useQuery({ queryKey: queryKeys.instanceAdmin.roles, queryFn: () => instanceAdminApi.roles() });
  const [editing, setEditing] = useState<InstanceAdminRoleHolder | "new" | null>(null);
  const rowActions = useMemo(
    () => canManage ? (row: InstanceAdminRoleHolder) => [{ label: "Change roles", onSelect: () => setEditing(row) }] : undefined,
    [canManage],
  );
  return (
    <>
      <ResourceHeader
        title="Roles"
        description="Who can use the admin app, and what each person can see and change."
        actions={canManage ? <Button onClick={() => setEditing("new")}>Add admin</Button> : null}
      />
      <DataTable
        label="Admin role holders"
        columns={ROLE_COLUMNS}
        rows={holders.data}
        rowKey={(row) => row.userId}
        rowLabel={holderName}
        isLoading={holders.isLoading}
        error={holders.error}
        onRetry={() => holders.refetch()}
        errorAction="load the admin roles"
        searchPlaceholder="Search by name, email or role"
        defaultSort={{ columnId: "name", direction: "asc" }}
        rowActions={rowActions}
        empty={{
          message: "No one holds an admin role yet.",
          ...(canManage ? { action: "Add admin", onAction: () => setEditing("new") } : {}),
        }}
      />
      <RolesExplainer />
      {editing ? <ChangeRolesDialog holder={editing === "new" ? null : editing} onClose={() => setEditing(null)} /> : null}
    </>
  );
}
