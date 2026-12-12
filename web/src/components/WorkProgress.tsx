import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, Circle, CircleDashed, Loader2, XCircle } from "lucide-react";
import type { MissionTeamRoleView, MissionView } from "@paperclipai/shared";
import { approvalsApi } from "../api/approvals";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { stepCounts, stepStatusLabel, TEAM_MEMBER_STATUS_LABEL } from "../lib/status";
import { creditsUsedText } from "../lib/credits";
import { Button } from "@paperclipai/ui-kit/button";
import { Checkbox } from "@paperclipai/ui-kit/checkbox";

function StepIcon({ status }: { status: string | null }) {
  if (status === "done") return <CheckCircle2 className="size-5 text-orq-success" aria-hidden="true" />;
  if (status === "in_progress" || status === "in_review") return <Loader2 className="size-5 text-orq-accent motion-safe:animate-spin" aria-hidden="true" />;
  if (status === "cancelled") return <XCircle className="size-5 text-orq-ink-muted" aria-hidden="true" />;
  if (status === "todo") return <Circle className="size-5 text-orq-accent" aria-hidden="true" />;
  return <CircleDashed className="size-5 text-orq-ink-muted" aria-hidden="true" />;
}

/** Every step with its real status. Counts, never percentages. */
export function StepList({ mission }: { mission: MissionView }) {
  const counts = stepCounts(mission);
  const names = new Map(mission.team.map((role) => [role.roleKey, role.agentName ?? role.title]));
  const started = mission.nodes.some((node) => node.issueId);
  return (
    <div className="space-y-4">
      <p className="text-base text-orq-ink">
        {started
          ? <><span className="font-semibold">{counts.done} of {counts.total}</span> steps done{counts.active ? `, ${counts.active} in progress` : ""}.</>
          : "Steps begin once your whole team is ready."}
        {mission.creditsUsedMicro !== null ? <span className="text-orq-ink-muted"> {creditsUsedText(mission.creditsUsedMicro, mission.rounds.length)}.</span> : null}
      </p>
      <ol className="divide-y divide-orq-border rounded-xl border border-orq-border bg-orq-raised">
        {mission.nodes.map((node) => (
          <li key={node.nodeKey} className="flex items-start gap-3 p-4">
            <StepIcon status={node.status} />
            <div className="min-w-0 flex-1 space-y-0.5">
              <p className="text-base text-orq-ink">{node.title}</p>
              <p className="text-sm text-orq-ink-muted">
                {stepStatusLabel(node.issueId ? node.status : null)} · {names.get(node.roleKey) ?? "A specialist"}
              </p>
              {node.reworkRound > 0 && node.status !== "done" ? (
                <p className="text-sm text-orq-warn">{reworkText(node.kind, node.reworkRound, mission.rework.max)}</p>
              ) : null}
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** M3: a failed check sent this step back, or this check runs again. */
export function reworkText(kind: string, round: number, max: number): string {
  return kind === "verification"
    ? `Checking again after a fix (round ${round} of ${max})`
    : `Being fixed after a check (round ${round} of ${max})`;
}

function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong.";
}

/**
 * M4: the one OK the new team needs. Every role hired in a staffing pass waits
 * on the same approval. M6: each member can be unticked; approving then
 * declines only those, and the plan is revised to do their work another way.
 */
function TeamDecision({ mission, approvalId, members }: { mission: MissionView; approvalId: string; members: MissionTeamRoleView[] }) {
  const queryClient = useQueryClient();
  const [left, setLeft] = useState<ReadonlySet<string>>(() => new Set());
  const keptCount = members.length - left.size;
  const decide = useMutation({
    mutationFn: (approve: boolean) => (approve
      ? approvalsApi.approve(approvalId, undefined,
        left.size ? Object.fromEntries([...left].map((agentId) => [agentId, "declined" as const])) : undefined)
      : approvalsApi.reject(approvalId, "Declined from the request page")),
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.detail(mission.companyId, mission.id) });
      // Every approvals list of the company (any status filter).
      queryClient.invalidateQueries({ queryKey: ["approvals", mission.companyId] });
    },
  });
  const names = members.map((role) => role.agentName ?? role.title);
  return (
    <div className="space-y-3 rounded-xl border border-orq-accent bg-orq-raised p-4">
      <div className="space-y-1">
        <p className="text-base font-semibold text-orq-ink">{members.length === 1 ? "Approve your new team member" : "Approve your new team"}</p>
        <p className="text-sm text-orq-ink-muted">
          {members.length === 1 ? "This person joins" : `These ${members.length} join`} your team for this request: {names.join(", ")}.
          Declining stops the request; you can then ask for changes.
        </p>
      </div>
      {members.length > 1 && !decide.isSuccess ? (
        <ul className="space-y-2">
          {members.map((role) => role.agentId ? (
            <li key={role.roleKey}>
              <label className="flex min-h-11 items-center gap-3 text-sm text-orq-ink">
                <Checkbox
                  checked={!left.has(role.agentId)}
                  onCheckedChange={() => setLeft((current) => {
                    const next = new Set(current);
                    if (next.has(role.agentId!)) next.delete(role.agentId!); else next.add(role.agentId!);
                    return next;
                  })}
                />
                <span>{role.agentName ?? role.title}</span>
              </label>
            </li>
          ) : null)}
        </ul>
      ) : null}
      {left.size && keptCount > 0 && !decide.isSuccess ? (
        <p className="text-sm text-orq-ink-muted">The ones you untick are not hired. Your plan is then revised to do their work another way.</p>
      ) : null}
      {decide.isSuccess ? (
        <p className="text-sm text-orq-ink-muted">{decide.variables ? "Approved. Your team will be ready shortly." : "Declined."}</p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="orq" className="min-h-11" disabled={decide.isPending || keptCount === 0} onClick={() => decide.mutate(true)}>
            {left.size ? `Approve ${keptCount} of ${members.length}` : "Approve the team"}
          </Button>
          <Button size="sm" variant="outline" className="min-h-11" disabled={decide.isPending} onClick={() => decide.mutate(false)}>Decline</Button>
        </div>
      )}
      {decide.isError ? <p role="alert" className="text-sm text-orq-danger">Nothing changed: {errorText(decide.error)}</p> : null}
    </div>
  );
}

/** The team on this request, with one OK for the new members. */
export function TeamList({ mission }: { mission: MissionView }) {
  const roles = mission.team.length ? mission.team : [];
  if (!roles.length) return null;
  // Roles waiting on the same approval are decided together.
  const waiting = new Map<string, MissionTeamRoleView[]>();
  for (const role of roles) {
    if (role.status !== "awaiting_approval" || !role.hireApprovalId) continue;
    waiting.set(role.hireApprovalId, [...(waiting.get(role.hireApprovalId) ?? []), role]);
  }
  return (
    <div className="space-y-4">
      {[...waiting].map(([approvalId, members]) => (
        <TeamDecision key={approvalId} mission={mission} approvalId={approvalId} members={members} />
      ))}
      <ul className="grid gap-3 sm:grid-cols-2">
        {roles.map((role) => (
          <li key={role.roleKey} className="space-y-0.5 rounded-xl border border-orq-border bg-orq-raised p-4">
            <p className="text-base font-medium text-orq-ink">{role.agentName ?? role.title}</p>
            <p className="text-sm text-orq-ink-muted">
              {role.title} · {role.mode === "hire" ? "new" : "already on your team"} · {TEAM_MEMBER_STATUS_LABEL[role.status]}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
