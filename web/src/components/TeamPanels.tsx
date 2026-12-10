import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Copy, Link2, LogOut } from "lucide-react";
import { TEAM_ROLES, type TeamRole } from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { ApiError } from "../api/client";
import { teamApi } from "../api/team";
import { useWorkspace } from "../context/WorkspaceContext";
import { copyTextToClipboard } from "../lib/clipboard";
import { formatCredits } from "../lib/credits";
import { queryKeys } from "../lib/queryKeys";
import { createUuid } from "../lib/uuid";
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
  const { companyId, switchTo, workspaces, user } = useWorkspace();
  const queryClient = useQueryClient();
  const members = useQuery({ queryKey: queryKeys.team.members(companyId), queryFn: () => teamApi.members(companyId) });
  const onMembers = (data: Awaited<ReturnType<typeof teamApi.members>>) => queryClient.setQueryData(queryKeys.team.members(companyId), data);
  const setRole = useMutation({
    mutationFn: ({ memberId, role }: { memberId: string; role: TeamRole }) => teamApi.setRole(companyId, memberId, role),
    onSuccess: onMembers,
  });
  const remove = useMutation({ mutationFn: (memberId: string) => teamApi.remove(companyId, memberId), onSuccess: onMembers });
  const leave = useMutation({
    mutationFn: () => teamApi.leave(companyId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.workspaces(user.id) });
      const personal = workspaces.find((item) => item.kind === "personal");
      if (personal) switchTo(personal.issuePrefix);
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
    </div>
  );
}

/** Moves credits from the person's own workspace into this team. */
export function MoveCreditsPanel() {
  const { companyId, name, workspaces } = useWorkspace();
  const queryClient = useQueryClient();
  const amountId = useId();
  const [amount, setAmount] = useState("");
  const [requestId, setRequestId] = useState(createUuid);
  const personal = workspaces.find((item) => item.kind === "personal");
  const move = useMutation({
    mutationFn: () => teamApi.moveCredits(personal!.companyId, { toCompanyId: companyId, amountCredits: Number(amount), requestId }),
    onSuccess: async () => {
      setAmount("");
      setRequestId(createUuid());
      await Promise.all([companyId, personal!.companyId].flatMap((id) => [
        queryClient.invalidateQueries({ queryKey: queryKeys.credits.summary(id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.credits.ledger(id) }),
      ]));
    },
  });
  if (!personal) return null;
  const value = Number(amount);
  const valid = amount.trim() !== "" && Number.isFinite(value) && value > 0;
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) move.mutate();
      }}
    >
      <label htmlFor={amountId} className="block text-sm font-medium text-orq-ink">Move credits from your workspace into {name}</label>
      <div className="flex flex-wrap gap-2">
        <Input id={amountId} type="number" min="0" step="any" inputMode="decimal" className="max-w-40 font-mono" value={amount}
          onChange={(event) => { setAmount(event.target.value); setRequestId(createUuid()); }} placeholder="20" />
        <Button type="submit" className="min-h-11" disabled={!valid || move.isPending}>{move.isPending ? "Moving…" : "Move credits"}</Button>
      </div>
      {move.isSuccess ? (
        <p role="status" className="text-sm text-orq-ink-muted">Moved. Your workspace has {formatCredits(move.data.fromBalanceMicro)} credits left.</p>
      ) : null}
      {move.isError ? <p role="alert" className="text-sm text-orq-danger">{apiMessage(move.error, "The credits weren't moved. Try again.")}</p> : null}
    </form>
  );
}
