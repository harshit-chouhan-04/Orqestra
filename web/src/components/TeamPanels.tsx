import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Link2, LogOut, Trash2 } from "lucide-react";
import { TEAM_ROLES, type TeamRole } from "@paperclipai/shared";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@paperclipai/ui-kit/alert-dialog";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { ApiError } from "../api/client";
import { teamApi } from "../api/team";
import { useWorkspace } from "../context/WorkspaceContext";
import { copyTextToClipboard } from "../lib/clipboard";
import { queryKeys } from "../lib/queryKeys";
import { QueryErrorState } from "./QueryView";

export const TEAM_ROLE_LABEL: Record<TeamRole, string> = {
  owner: "Owner",
  admin: "Admin",
  operator: "Member",
  viewer: "Viewer",
};

const ROLE_HELP: Record<TeamRole, string> = {
  owner: "Everything, including other owners",
  admin: "Invites and manages people, adds the model key",
  operator: "Sends requests and approves plans",
  viewer: "Sees the team's work",
};

const selectClass = "orq-focus min-h-11 rounded-lg border border-orq-border bg-orq-surface px-3 text-sm text-orq-ink";

function apiMessage(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.status < 500 ? error.message : fallback;
}

/** The roles someone with `yourRole` may give. Only an owner makes owners. */
export function assignableRoles(yourRole: TeamRole): TeamRole[] {
  if (yourRole === "owner") return [...TEAM_ROLES];
  if (yourRole === "admin") return TEAM_ROLES.filter((role) => role !== "owner");
  return [];
}

function InviteLink({ companyId, roles }: { companyId: string; roles: TeamRole[] }) {
  const roleId = useId();
  const [role, setRole] = useState<TeamRole>("operator");
  const [copied, setCopied] = useState(false);
  const invite = useMutation({ mutationFn: () => teamApi.createInvite(companyId, role), onSuccess: () => setCopied(false) });
  const link = invite.data ? `${window.location.origin}/join/${invite.data.token}` : null;
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1.5">
          <label htmlFor={roleId} className="block text-sm font-medium text-orq-ink">Invite someone as</label>
          <select id={roleId} className={selectClass} value={role} onChange={(event) => setRole(event.target.value as TeamRole)}>
            {roles.map((item) => <option key={item} value={item}>{TEAM_ROLE_LABEL[item]}</option>)}
          </select>
        </div>
        <Button className="min-h-11" variant="outline" onClick={() => invite.mutate()} disabled={invite.isPending}>
          <Link2 aria-hidden="true" />{invite.isPending ? "Creating link…" : "Create invite link"}
        </Button>
      </div>
      {link ? (
        <div className="space-y-1.5">
          <p className="text-sm text-orq-ink-muted">Send this link to the person you want to invite. It works once.</p>
          <div className="flex gap-2">
            <Input readOnly value={link} aria-label="Invite link" className="font-mono" onFocus={(event) => event.currentTarget.select()} />
            <Button className="min-h-11" variant="outline" onClick={() => copyTextToClipboard(link).then(() => setCopied(true), () => setCopied(false))}>
              <Copy aria-hidden="true" />{copied ? "Copied" : "Copy"}
            </Button>
          </div>
        </div>
      ) : null}
      {invite.isError ? <p role="alert" className="text-sm text-orq-danger">{apiMessage(invite.error, "The link wasn't created. Try again.")}</p> : null}
    </div>
  );
}

/** A team's people: roles, removal, invite links, and leaving. */
export function TeamMembersPanel() {
  const { companyId, name, switchTo, workspaces, user } = useWorkspace();
  const queryClient = useQueryClient();
  const members = useQuery({ queryKey: queryKeys.team.members(companyId), queryFn: () => teamApi.members(companyId) });
  const onMembers = (data: Awaited<ReturnType<typeof teamApi.members>>) => queryClient.setQueryData(queryKeys.team.members(companyId), data);
  const setRole = useMutation({
    mutationFn: ({ memberId, role }: { memberId: string; role: TeamRole }) => teamApi.setRole(companyId, memberId, role),
    onSuccess: onMembers,
  });
  const remove = useMutation({ mutationFn: (memberId: string) => teamApi.remove(companyId, memberId), onSuccess: onMembers });
  const goHome = async () => {
    await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces(user.id) });
    const personal = workspaces.find((item) => item.kind === "personal");
    if (personal) switchTo(personal.issuePrefix);
  };
  const leave = useMutation({ mutationFn: () => teamApi.leave(companyId), onSuccess: goHome });
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteTeam = useMutation({
    mutationFn: () => teamApi.deleteTeam(companyId),
    onSuccess: async () => {
      setConfirmDelete(false);
      await goHome();
    },
  });

  if (members.isLoading) return <p className="text-sm text-orq-ink-muted">Loading the team…</p>;
  if (members.isError || !members.data) {
    return <QueryErrorState error={members.error} action="load the team" onRetry={() => void members.refetch()} />;
  }
  const roles = assignableRoles(members.data.yourRole);
  const mutationError = setRole.error ?? remove.error;
  return (
    <div className="space-y-6">
      <ul className="divide-y divide-orq-border">
        {members.data.members.map((member) => {
          const canManage = !member.isYou && roles.length > 0 && (member.role !== "owner" || members.data.yourRole === "owner");
          const label = member.name || member.email || "Someone";
          return (
            <li key={member.memberId} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-orq-ink">{label}{member.isYou ? " (you)" : ""}</p>
                {member.email && member.name ? <p className="truncate text-sm text-orq-ink-muted">{member.email}</p> : null}
              </div>
              {canManage ? (
                <div className="flex items-center gap-2">
                  <select
                    aria-label={`Role for ${label}`}
                    className={selectClass}
                    value={member.role}
                    disabled={setRole.isPending}
                    onChange={(event) => setRole.mutate({ memberId: member.memberId, role: event.target.value as TeamRole })}
                  >
                    {roles.map((role) => <option key={role} value={role} title={ROLE_HELP[role]}>{TEAM_ROLE_LABEL[role]}</option>)}
                  </select>
                  <Button variant="ghost" className="min-h-11" disabled={remove.isPending} onClick={() => remove.mutate(member.memberId)}>
                    Remove
                  </Button>
                </div>
              ) : (
                <span className="text-sm text-orq-ink-muted">{TEAM_ROLE_LABEL[member.role]}</span>
              )}
            </li>
          );
        })}
      </ul>
      {mutationError ? <p role="alert" className="text-sm text-orq-danger">{apiMessage(mutationError, "That change wasn't saved. Try again.")}</p> : null}
      {roles.length > 0 ? <InviteLink companyId={companyId} roles={roles} /> : null}
      <div className="space-y-2 border-t border-orq-border pt-4">
        <Button variant="outline" className="min-h-11" onClick={() => leave.mutate()} disabled={leave.isPending}>
          <LogOut aria-hidden="true" />Leave team
        </Button>
        {leave.isError ? <p role="alert" className="text-sm text-orq-danger">{apiMessage(leave.error, "You weren't removed. Try again.")}</p> : null}
      </div>
      {members.data.yourRole === "owner" ? (
        <div className="space-y-2 border-t border-orq-border pt-4">
          <p className="text-sm text-orq-ink-muted">
            Deleting the team closes it for everyone in it. Credits left in it are not moved or refunded.
          </p>
          <AlertDialog open={confirmDelete} onOpenChange={(open) => { setConfirmDelete(open); if (!open) deleteTeam.reset(); }}>
            <AlertDialogTrigger asChild>
              <Button variant="outline" className="min-h-11 text-orq-danger">
                <Trash2 aria-hidden="true" />Delete team
              </Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
                <AlertDialogDescription>
                  No one in it can open its requests or start new work. Credits left in the team are not moved to anyone's
                  workspace. You can't undo this yourself.
                </AlertDialogDescription>
              </AlertDialogHeader>
              {deleteTeam.isError ? (
                <p role="alert" className="text-sm text-orq-danger">{apiMessage(deleteTeam.error, "The team wasn't deleted. Try again.")}</p>
              ) : null}
              <AlertDialogFooter>
                <AlertDialogCancel>Keep the team</AlertDialogCancel>
                {/* A plain button, not AlertDialogAction, so the dialog stays open to show an error. */}
                <Button variant="destructive" className="min-h-11" disabled={deleteTeam.isPending} onClick={() => deleteTeam.mutate()}>
                  {deleteTeam.isPending ? "Deleting…" : `Delete ${name}`}
                </Button>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      ) : null}
    </div>
  );
}
