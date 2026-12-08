import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { MISSION_STRATEGIST_BUILT_IN_KEY, type Agent, type AgentStatus } from "@paperclipai/shared";
import { agentsApi } from "../../api/agents";
import { missionsApi } from "../../api/missions";
import { useCompany } from "../../context/CompanyContext";
import { queryKeys } from "../../lib/queryKeys";
import { money } from "../../lib/orqestra/spend";
import { Link } from "@/lib/router";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState, useQueryView } from "../../components/QueryView";
import { OrqestraFrame, OrqestraHeading } from "../../components/orqestra/OrqestraFrame";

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

function MemberCard({ agent, requestTitle }: { agent: Agent; requestTitle: string | null }) {
  const missionId = memberMissionId(agent);
  const display = memberDisplay(agent);
  return (
    <li className="flex h-full flex-col gap-3 rounded-xl border border-orq-border bg-orq-raised p-5">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-orq-accent-soft text-base font-semibold text-orq-accent" aria-hidden="true">
          {display.name.slice(0, 1).toUpperCase()}
        </span>
        <div className="min-w-0 space-y-0.5">
          <p className="truncate text-base font-semibold text-orq-ink">{display.name}</p>
          <p className="text-sm text-orq-ink-muted">{display.title} · {MEMBER_STATUS[agent.status]}</p>
        </div>
      </div>
      {display.description ? <p className="line-clamp-3 text-sm text-orq-ink">{display.description}</p> : null}
      {missionId && requestTitle ? (
        <p className="text-sm text-orq-ink-muted">
          Joined for <Link to={`/orqestra/work/${missionId}`} className="text-orq-accent underline underline-offset-4">{requestTitle}</Link>
        </p>
      ) : null}
      <div className="mt-auto flex flex-wrap items-center justify-between gap-2 pt-2 text-sm">
        <span className="text-orq-ink-muted">
          This month <span className="font-mono text-orq-ink">{money(agent.spentMonthlyCents)}</span>
          {agent.budgetMonthlyCents > 0 ? <> of <span className="font-mono">{money(agent.budgetMonthlyCents)}</span></> : null}
        </span>
        <Link to={`/agents/${agent.id}`} className="orq-focus inline-flex min-h-11 items-center gap-1 rounded-md text-orq-ink-muted hover:text-orq-ink">
          Advanced <ChevronRight className="size-4" aria-hidden="true" />
        </Link>
      </div>
    </li>
  );
}

function TeamGrid({ companyId }: { companyId: string }) {
  const agentsQuery = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const missionsQuery = useQuery({ queryKey: queryKeys.missions.list(companyId), queryFn: () => missionsApi.list(companyId) });
  const view = useQueryView(agentsQuery);
  const titles = useMemo(() => new Map((missionsQuery.data ?? []).map((mission) => [mission.id, mission.title])), [missionsQuery.data]);
  const members = (agentsQuery.data ?? []).filter((agent) => agent.status !== "terminated");

  if (agentsQuery.isLoading) return <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">{[0, 1, 2].map((key) => <Skeleton key={key} className="h-40 rounded-xl" />)}</div>;
  if (view.kind === "error") return <QueryErrorState size="page" error={view.error} action="load your team" onRetry={view.retry} retrying={view.isFetching} />;
  if (!members.length) {
    return <p className="text-base text-orq-ink-muted">Your team is empty. When you start work on a request, the specialists it needs join here.</p>;
  }
  return (
    <ul className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
      {members.map((agent) => {
        const missionId = memberMissionId(agent);
        return <MemberCard key={agent.id} agent={agent} requestTitle={missionId ? titles.get(missionId) ?? null : null} />;
      })}
    </ul>
  );
}

export function OrqestraTeam() {
  const { selectedCompanyId } = useCompany();
  return (
    <OrqestraFrame title="Team">
      <OrqestraHeading
        title="Your AI team"
        lede="The specialists who work on your requests. Each one has a monthly spending limit. AI models and settings are under Advanced."
      />
      {selectedCompanyId ? <TeamGrid companyId={selectedCompanyId} /> : null}
    </OrqestraFrame>
  );
}
