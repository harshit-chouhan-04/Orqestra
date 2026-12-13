import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { MissionTeamRoleView, MissionView } from "@paperclipai/shared";
import { approvalsApi } from "../api/approvals";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { stepCounts, stepStatusLabel, TEAM_MEMBER_STATUS_LABEL } from "../lib/status";
import { creditsUsedText } from "../lib/credits";
import { Button } from "@paperclipai/ui-kit/button";
import { Checkbox } from "@paperclipai/ui-kit/checkbox";
import { cn } from "../lib/utils";
import { StatusMark, type MarkState } from "./StatusPill";

const MONOGRAM_TINTS = ["bg-orq-accent-soft", "bg-orq-warn-soft", "bg-orq-success-soft", "bg-orq-stone"] as const;

const MONOGRAM_SIZE = {
  sm: "size-5.5 text-xs",
  md: "size-7.5 text-sm",
  lg: "size-9 text-base",
  xl: "size-11 text-lg",
} as const;

/** Up to two letters for a name: "Market Researcher" is "MR". */
export function initials(name: string): string {
  const words = name.split(/\s+/).filter(Boolean);
  return ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? "")).toUpperCase();
}

function tintFor(seed: string): string {
  let hash = 0;
  for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return MONOGRAM_TINTS[hash % MONOGRAM_TINTS.length]!;
}

/** A specialist's mark: their initials on a soft tint. Decorative; the name is always said in words nearby. */
export function Monogram({ name, seed, size = "md", className }: { name: string; seed?: string; size?: keyof typeof MONOGRAM_SIZE; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn("flex shrink-0 items-center justify-center rounded-full font-orq-display leading-none text-orq-ink", MONOGRAM_SIZE[size], tintFor(seed ?? name), className)}
    >
      {initials(name)}
    </span>
  );
}

/** The mark a step takes: waiting on you, working, done, or not yet. */
function stepMark(status: string | null, waitingOnYou: boolean): MarkState {
  if (waitingOnYou) return "waiting";
  if (status === "done") return "done";
  if (status === "in_progress" || status === "in_review") return "working";
  return "queued";
}

const CUE: Record<MarkState, string> = {
  done: "border-orq-border-strong bg-orq-surface",
  working: "border-orq-accent bg-orq-raised ring-3 ring-orq-accent-soft",
  waiting: "border-orq-coral bg-orq-warn-soft",
  queued: "border-dashed border-orq-border-strong bg-transparent",
  review: "border-orq-ink bg-orq-raised",
};

/** Every step with its real status, grouped by who does it. Counts, never percentages. */
export function StepList({ mission }: { mission: MissionView }) {
  const counts = stepCounts(mission);
  const names = new Map(mission.team.map((role) => [role.roleKey, role.agentName ?? role.title]));
  const started = mission.nodes.some((node) => node.issueId);
  const waitingIssues = new Set(mission.pendingConfirmations.map((confirmation) => confirmation.issueId));
  // Groups in team order, then any step whose owner is not on the team.
  const order = [...mission.team.map((role) => role.roleKey), ...mission.nodes.map((node) => node.roleKey)];
  const groups = [...new Set(order)]
    .map((roleKey) => ({ roleKey, nodes: mission.nodes.filter((node) => node.roleKey === roleKey) }))
    .filter((group) => group.nodes.length);
  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <h2 className="orq-display text-2xl text-orq-ink" aria-live="polite">
          {started
            ? <>{counts.done} of {counts.total} {counts.total === 1 ? "step" : "steps"} done{counts.active ? `, ${counts.active} under way` : ""}{waitingIssues.size ? <>, <em className="text-orq-warn">{waitingIssues.size === 1 ? "one waiting on you" : `${waitingIssues.size} waiting on you`}</em></> : null}.</>
            : "Steps begin once your whole team is ready."}
        </h2>
        {mission.creditsUsedMicro !== null ? <p className="text-sm text-orq-ink-muted">{creditsUsedText(mission.creditsUsedMicro, mission.rounds.length)}.</p> : null}
      </div>
      {groups.map((group) => {
        const name = names.get(group.roleKey) ?? "A specialist";
        return (
          <section key={group.roleKey} aria-label={name} className="space-y-2.5 border-t border-orq-border pt-4">
            <p className="flex items-center gap-2.5 text-sm font-semibold text-orq-ink">
              <Monogram name={name} seed={group.roleKey} />
              {name}
            </p>
            <ol className="grid gap-2">
              {group.nodes.map((node) => {
                const waitingOnYou = !!node.issueId && waitingIssues.has(node.issueId);
                const mark = stepMark(node.issueId ? node.status : null, waitingOnYou);
                return (
                  <li key={node.nodeKey} className={cn("flex flex-col gap-1 border px-3 py-2.5", CUE[mark])}>
                    <span className="text-sm font-medium text-orq-ink">{node.title}</span>
                    <StatusMark
                      state={mark}
                      label={waitingOnYou ? "Needs your OK" : stepStatusLabel(node.issueId ? node.status : null)}
                      className="text-xs"
                    />
                    {node.reworkRound > 0 && node.status !== "done" ? (
                      <span className="text-xs text-orq-warn">{reworkText(node.kind, node.reworkRound, mission.rework.max)}</span>
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </section>
        );
      })}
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
    <div className="space-y-3 border border-orq-coral bg-orq-warn-soft px-5 py-4.5">
      <div className="space-y-1.5">
        <StatusMark state="waiting" label="Needs you" className="text-xs" />
        <p className="orq-display text-2xl text-orq-ink">{members.length === 1 ? "Approve your new team member" : "Approve your new team"}</p>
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

const TEAM_MARK: Record<MissionTeamRoleView["status"], MarkState> = {
  pending: "queued",
  hiring: "working",
  awaiting_approval: "waiting",
  ready: "done",
  failed: "queued",
};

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
      <ul>
        {roles.map((role) => {
          const name = role.agentName ?? role.title;
          return (
            <li key={role.roleKey} className="flex items-start gap-3.5 border-t border-orq-border py-4">
              <Monogram name={name} seed={role.roleKey} size="xl" />
              <span className="min-w-0 flex-1 space-y-1">
                <span className="orq-display block text-xl text-orq-ink">{name}</span>
                <span className="block text-sm text-orq-ink-muted">
                  {role.title} · {role.mode === "hire" ? "new" : "already on your team"}
                </span>
                <StatusMark state={TEAM_MARK[role.status]} label={TEAM_MEMBER_STATUS_LABEL[role.status]} className="text-xs" />
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
