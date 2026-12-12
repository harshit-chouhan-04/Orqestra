import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { MISSION_STRATEGIST_BUILT_IN_KEY, type Agent, type AgentStatus } from "@paperclipai/shared";
import { agentsApi } from "../api/agents";
import { missionsApi } from "../api/missions";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { money } from "../lib/spend";
import { Link } from "react-router-dom";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { cn } from "../lib/utils";

const MEMBER_STATUS: Record<AgentStatus, string> = {
  active: "Available",
  idle: "Available",
  running: "Working now",
  paused: "Paused",
  error: "Needs attention",
  pending_approval: "Waiting for your OK",
  terminated: "Removed",
};

/** The request a team member was added for, from the tag the hire writes into its metadata. */
export function memberMissionId(agent: Pick<Agent, "metadata">): string | null {
  const value = agent.metadata?.missionId;
  return typeof value === "string" ? value : null;
}

/** How a team member is presented: the built-in planner is the Planner, everyone else as named. */
export function memberDisplay(agent: Pick<Agent, "name" | "title" | "capabilities" | "metadata">) {
  const builtIn = agent.metadata?.paperclipBuiltInAgent as { key?: unknown } | undefined;
  if (builtIn?.key === MISSION_STRATEGIST_BUILT_IN_KEY) {
    return {
      name: "Planner",
      title: "Plans your requests",
      description: "Works out what you need, asks when something is unclear, and drafts the plan and estimate you approve. Never starts work on its own.",
    };
  }
  return { name: agent.name, title: agent.title ?? "Team member", description: agent.capabilities };
}

/** The shape of a member's status mark: never colour alone, always with a word beside it. */
type Mark = "free" | "working" | "waiting" | "paused";

const MEMBER_MARK: Record<AgentStatus, Mark> = {
  active: "free",
  idle: "free",
  running: "working",
  paused: "paused",
  error: "waiting",
  pending_approval: "waiting",
  terminated: "paused",
};

const MARK_TEXT: Record<Mark, string> = {
  free: "text-orq-ink-muted",
  working: "text-orq-accent-deep",
  waiting: "text-orq-warn",
  paused: "text-orq-ink-soft",
};

function StatusMark({ status }: { status: AgentStatus }) {
  const mark = MEMBER_MARK[status];
  return (
    <span className={cn("inline-flex items-center gap-2 text-sm font-medium", MARK_TEXT[mark])}>
      <span
        aria-hidden="true"
        className={cn(
          "size-2.5 shrink-0",
          mark === "free" && "rounded-full border border-dashed border-orq-ink-muted",
          mark === "working" && "rounded-full border-2 border-orq-accent bg-orq-accent-soft",
          mark === "waiting" && "size-2.25 rotate-45 bg-orq-coral",
          mark === "paused" && "border-2 border-orq-ink-soft",
        )}
      />
      {MEMBER_STATUS[status]}
    </span>
  );
}

const MONO_TONES = [
  "bg-orq-accent-soft text-orq-ink",
  "bg-orq-warn-soft text-orq-ink",
  "bg-orq-success-soft text-orq-ink",
  "bg-orq-stone text-orq-ink",
];

/** Up to two initials from a member's name. */
export function memberInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0]![0]! + words[1]![0]! : (words[0] ?? "?").slice(0, 2);
  return letters.toUpperCase();
}

/** A member's round mark: their initials, on a tone that stays the same for the same name. */
function MemberMark({ name, planner, large }: { name: string; planner: boolean; large: boolean }) {
  const tone = planner
    ? "bg-orq-night text-orq-night-ink"
    : MONO_TONES[[...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % MONO_TONES.length];
  return (
    <span
      aria-hidden="true"
      className={cn(
        "orq-display flex shrink-0 items-center justify-center rounded-full",
        large ? "size-20 text-4xl sm:size-28 sm:text-5xl" : "size-18 text-3xl sm:size-22 sm:text-4xl",
        tone,
      )}
    >
      {memberInitials(name)}
    </span>
  );
}

function isPlanner(agent: Pick<Agent, "metadata">): boolean {
  const builtIn = agent.metadata?.paperclipBuiltInAgent as { key?: unknown } | undefined;
  return builtIn?.key === MISSION_STRATEGIST_BUILT_IN_KEY;
}

function MemberRow({ agent, index, requestTitle }: { agent: Agent; index: number; requestTitle: string | null }) {
  const missionId = memberMissionId(agent);
  const display = memberDisplay(agent);
  return (
    <li className="flex items-start gap-5 border-b border-orq-border py-7 lg:items-center lg:gap-7">
      <span className="orq-display hidden w-12 shrink-0 text-base tabular-nums text-orq-ink-muted lg:block" aria-hidden="true">
        {String(index + 1).padStart(2, "0")}
      </span>
      <span className="flex shrink-0 justify-center lg:w-30">
        <MemberMark name={display.name} planner={isPlanner(agent)} large={index === 0} />
      </span>
      <div className="grid min-w-0 flex-1 gap-4 lg:grid-cols-5 lg:items-center lg:gap-7">
        <div className="min-w-0 lg:col-span-3">
          <h2 className="orq-display text-3xl text-orq-ink sm:text-4xl">{display.name}</h2>
          <p className="mt-1 text-sm text-orq-ink-muted">{display.title}</p>
          {display.description ? <p className="mt-2 line-clamp-3 text-base text-orq-ink-soft">{display.description}</p> : null}
        </div>
        <div className="flex min-w-0 flex-col gap-1.5 lg:col-span-2">
          <StatusMark status={agent.status} />
          {missionId && requestTitle ? (
            <p className="text-base font-medium text-orq-ink">
              Joined for{" "}
              <Link to={`/work/${missionId}`} className="orq-focus underline decoration-orq-border-strong underline-offset-4 hover:text-orq-accent-deep hover:decoration-current">
                {requestTitle}
              </Link>
            </p>
          ) : null}
          <p className="text-sm text-orq-ink-muted">
            This month <span className="font-mono text-orq-ink">{money(agent.spentMonthlyCents)}</span>
            {agent.budgetMonthlyCents > 0 ? <> of <span className="font-mono">{money(agent.budgetMonthlyCents)}</span></> : null}
          </p>
        </div>
      </div>
    </li>
  );
}

function TeamGrid({ companyId }: { companyId: string }) {
  const agentsQuery = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const missionsQuery = useQuery({ queryKey: queryKeys.missions.page(companyId, { limit: 100 }), queryFn: () => missionsApi.list(companyId, { limit: 100 }) });
  const view = useQueryView(agentsQuery);
  const titles = useMemo(() => new Map((missionsQuery.data?.items ?? []).map((mission) => [mission.id, mission.title])), [missionsQuery.data]);
  const members = (agentsQuery.data ?? []).filter((agent) => agent.status !== "terminated");

  if (agentsQuery.isLoading) {
    return (
      <div className="space-y-px">
        <p className="orq-kicker border-b border-orq-ink pb-3">Who's on your team</p>
        {[0, 1, 2].map((key) => <Skeleton key={key} className="h-32 rounded-none" />)}
      </div>
    );
  }
  if (view.kind === "error") return <QueryErrorState size="page" error={view.error} action="load your team" onRetry={view.retry} retrying={view.isFetching} />;
  if (!members.length) {
    return <p className="text-base text-orq-ink-muted">Your team is empty. When you start work on a request, the specialists it needs join here.</p>;
  }
  return (
    <section aria-labelledby="orq-team-list">
      <p id="orq-team-list" className="orq-kicker border-b border-orq-ink pb-3">
        Who's on your team · {members.length === 1 ? "1 member" : `${members.length} members`}
      </p>
      <ol>
        {members.map((agent, index) => {
          const missionId = memberMissionId(agent);
          return <MemberRow key={agent.id} agent={agent} index={index} requestTitle={missionId ? titles.get(missionId) ?? null : null} />;
        })}
      </ol>
    </section>
  );
}

export function OrqestraTeam() {
  const { companyId: selectedCompanyId } = useWorkspace();
  return (
    <OrqestraFrame title="Team">
      <header className="mb-14 grid items-end gap-6 lg:grid-cols-12">
        <h1 className="orq-display text-6xl leading-none text-orq-ink sm:text-7xl lg:col-span-7 lg:text-8xl">
          Your <em className="italic">team</em>
        </h1>
        <p className="text-lg text-orq-ink-soft lg:col-span-5 lg:text-xl">
          The specialists who work on your requests. Each one has a monthly spending limit.
        </p>
      </header>
      {selectedCompanyId ? <TeamGrid companyId={selectedCompanyId} /> : null}
    </OrqestraFrame>
  );
}
