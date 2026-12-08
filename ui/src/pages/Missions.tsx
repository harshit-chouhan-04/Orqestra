import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Rocket } from "lucide-react";
import type { MissionPhase, MissionRequirementCode, MissionStopCode, MissionSummary, MissionView } from "@paperclipai/shared";
import { MISSION_PROMPT_MAX_LENGTH } from "@paperclipai/shared";
import { missionsApi } from "../api/missions";
import { ApiError } from "../api/client";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { formatCents, issueUrl } from "../lib/utils";
import { createUuid } from "../lib/uuid";
import { Link, useParams } from "@/lib/router";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { StatusBadge } from "../components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

/** Mission phases mapped onto the shared status vocabulary so badges read the same everywhere. */
const PHASE_STATUS: Record<MissionPhase, string> = {
  initializing: "queued",
  awaiting_strategist: "pending",
  understanding: "running",
  clarifying: "pending",
  planning: "running",
  awaiting_approval: "pending",
  approved: "completed",
  blocked: "error",
  paused: "paused",
  cancelled: "archived",
  failed: "failed",
};

const PHASE_LABEL: Record<MissionPhase, string> = {
  initializing: "Starting",
  awaiting_strategist: "Waiting for the Strategist",
  understanding: "Writing the brief",
  clarifying: "Waiting for your answers",
  planning: "Planning",
  awaiting_approval: "Waiting for your approval",
  approved: "Plan approved",
  blocked: "Stopped",
  paused: "Paused",
  cancelled: "Cancelled",
  failed: "Failed",
};

const REQUIREMENT_COPY: Record<MissionRequirementCode, string> = {
  strategist_not_provisioned: "The Strategist agent is being added to this organization.",
  strategist_requires_admin: "Adding the Strategist needs someone who can add agents.",
  strategist_pending_approval: "Approve the Strategist hire to let planning start.",
  strategist_rejected: "The Strategist hire was rejected.",
  strategist_needs_setup: "Finish setting up the Strategist's runtime.",
  strategist_preparing: "The Strategist is getting ready. Planning starts on its own when it is.",
  strategist_model_unpriced: "The Strategist's model has no price, so its spend cannot be capped. Choose a priced model or a subscription login.",
  strategist_budget_missing: "Give the Strategist a monthly budget.",
  strategist_limits_missing: "The Strategist needs run limits (timeout and turn cap).",
  strategist_runtime_unsupported: "The Strategist's runtime is not supported for missions.",
  strategist_paused: "The Strategist is paused.",
  strategist_terminated: "The Strategist was removed.",
};

const STOP_COPY: Record<MissionStopCode, string> = {
  root_cancelled: "The mission's task was cancelled.",
  user_cancelled: "You cancelled this mission.",
  strategist_rejected: "The Strategist hire was rejected.",
  strategist_setup_stalled: "The Strategist was not ready in time.",
  clarification_rounds_exceeded: "The brief still had open questions after the allowed rounds.",
  clarification_unanswered: "The clarifying questions were not answered in time.",
  step_attempts_exhausted: "The Strategist could not finish a step after several attempts.",
  brief_invalid: "The Strategist could not produce a valid brief.",
  plan_invalid: "The Strategist could not produce a valid plan.",
  estimate_over_cap: "The plan's estimate is over the execution budget cap.",
  plan_rejection_limit: "The plan was rejected too many times.",
  planning_budget_exhausted: "Planning used its whole budget.",
  budget_hard_stop: "A budget hard stop paused planning.",
  project_archived: "The mission's project was archived.",
};

function errorMessage(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong.";
}

function newIdempotencyKey(): string {
  return `mission-${createUuid()}`;
}

function PhaseBadge({ phase }: { phase: MissionPhase }) {
  return <StatusBadge status={PHASE_STATUS[phase] ?? "pending"} label={PHASE_LABEL[phase] ?? phase} />;
}

function NewMissionForm({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [prompt, setPrompt] = useState("");
  // One key per draft: a retried submit of the same draft returns the same mission.
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);
  const create = useMutation({
    mutationFn: () => missionsApi.create(companyId, { prompt: prompt.trim(), idempotencyKey, project: { mode: "create" } }),
    onSuccess: (mission) => {
      setPrompt("");
      setIdempotencyKey(newIdempotencyKey());
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(companyId) });
      pushToast({ title: "Mission started", body: mission.title, tone: "success" });
    },
    onError: (error) => pushToast({ title: "Could not start the mission", body: errorMessage(error), tone: "error" }),
  });
  const tooShort = prompt.trim().length < 10;
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!tooShort && !create.isPending) create.mutate();
      }}
    >
      <Textarea
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        maxLength={MISSION_PROMPT_MAX_LENGTH}
        rows={4}
        placeholder="Describe the outcome you want. The Strategist writes a brief, proposes a team and a plan, and estimates the cost for you to approve."
        aria-label="Mission prompt"
      />
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">Planning only: nothing is hired and no work starts until a later step.</p>
        <Button type="submit" size="sm" disabled={tooShort || create.isPending}>
          {create.isPending ? "Starting…" : "Start mission"}
        </Button>
      </div>
    </form>
  );
}

function MissionRow({ mission }: { mission: MissionSummary }) {
  return (
    <li>
      <Link to={`/missions/${mission.id}`} className="flex items-center justify-between gap-3 rounded-md px-2 py-2 hover:bg-accent">
        <span className="truncate text-sm">{mission.title}</span>
        <PhaseBadge phase={mission.phase} />
      </Link>
    </li>
  );
}

export function Missions() {
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs([{ label: "Missions" }]);
  }, [setBreadcrumbs]);

  const missionsQuery = useQuery({
    queryKey: queryKeys.missions.list(selectedCompanyId ?? ""),
    queryFn: () => missionsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId,
  });
  const view = useQueryView(missionsQuery);

  if (!selectedCompanyId) {
    return <EmptyState placement="upper" icon={Rocket} message="Select an organization to view missions." />;
  }
  if (missionsQuery.isLoading || view.kind === "reconnecting") return <PageSkeleton variant="list" />;
  if (view.kind === "error") {
    return <QueryErrorState size="page" error={view.error} action="load missions" onRetry={view.retry} retrying={view.isFetching} />;
  }
  const missions = missionsQuery.data ?? [];
  return (
    <div className="space-y-6">
      <NewMissionForm companyId={selectedCompanyId} />
      {missions.length === 0 ? (
        <EmptyState placement="upper" icon={Rocket} message="No missions yet. Describe an outcome above to plan your first one." />
      ) : (
        <ul className="space-y-1">
          {missions.map((mission) => <MissionRow key={mission.id} mission={mission} />)}
        </ul>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </section>
  );
}

function MissionActions({ mission }: { mission: MissionView }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const run = useMutation({
    mutationFn: (action: "cancel" | "retry" | "resume") => missionsApi[action](mission.companyId, mission.id, mission.phaseVersion),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
    },
    onError: (error) => pushToast({ title: "The mission did not change", body: errorMessage(error), tone: "error" }),
  });
  const terminal = mission.terminalAt !== null;
  if (terminal) return null;
  return (
    <div className="flex items-center gap-2">
      {mission.phase === "blocked" ? (
        <Button size="sm" onClick={() => run.mutate("retry")} disabled={run.isPending}>Retry</Button>
      ) : null}
      {mission.phase === "paused" ? (
        <Button size="sm" onClick={() => run.mutate("resume")} disabled={run.isPending}>Resume</Button>
      ) : null}
      <Button size="sm" variant="outline" onClick={() => run.mutate("cancel")} disabled={run.isPending}>Cancel mission</Button>
    </div>
  );
}

function EstimateSummary({ mission }: { mission: MissionView }) {
  const estimate = mission.estimate;
  if (!estimate) return <p className="text-sm text-muted-foreground">No estimate yet.</p>;
  const portion = estimate.pricedPortion;
  return (
    <div className="space-y-1 text-sm">
      {portion ? (
        <p>
          <span className="font-mono">{formatCents(portion.expectedCents)}</span>{" "}
          <span className="text-muted-foreground">
            expected (<span className="font-mono">{formatCents(portion.lowCents)}</span> to <span className="font-mono">{formatCents(portion.highCents)}</span>)
          </span>
        </p>
      ) : null}
      {estimate.completeness !== "complete" ? (
        <p className="text-muted-foreground">
          Priced {estimate.pricedNodeCount} of {estimate.totalNodeCount} steps. The rest use subscription or unpriced models, so this is not a total.
        </p>
      ) : null}
      {estimate.capCheck ? (
        <p className={estimate.capCheck.withinCap ? "text-muted-foreground" : "text-destructive"}>
          {estimate.capCheck.withinCap ? "Within" : "Over"} the execution cap of <span className="font-mono">{formatCents(estimate.capCheck.capCents)}</span>.
        </p>
      ) : null}
    </div>
  );
}

export function MissionDetail() {
  const { missionId } = useParams<{ missionId: string }>();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const missionQuery = useQuery({
    queryKey: queryKeys.missions.detail(selectedCompanyId ?? "", missionId ?? ""),
    queryFn: () => missionsApi.get(selectedCompanyId!, missionId!),
    enabled: !!selectedCompanyId && !!missionId,
  });
  const view = useQueryView(missionQuery);
  const mission = missionQuery.data;
  useEffect(() => {
    setBreadcrumbs([{ label: "Missions", href: "/missions" }, { label: mission?.title ?? "Mission" }]);
  }, [setBreadcrumbs, mission?.title]);
  const rootTaskHref = useMemo(() => (mission ? issueUrl({ id: mission.rootIssueId }) : null), [mission]);

  if (!selectedCompanyId) {
    return <EmptyState placement="upper" icon={Rocket} message="Select an organization to view missions." />;
  }
  if (missionQuery.isLoading || view.kind === "reconnecting") return <PageSkeleton variant="detail" />;
  if (view.kind === "error" || !mission) {
    return <QueryErrorState size="page" error={view.kind === "error" ? view.error : null} action="load the mission" onRetry={view.retry} retrying={view.isFetching} />;
  }

  return (
    <div className="space-y-6">
      <header className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <h1 className="text-lg font-semibold">{mission.title}</h1>
          <PhaseBadge phase={mission.phase} />
        </div>
        <p className="whitespace-pre-wrap text-sm text-muted-foreground">{mission.prompt}</p>
        <div className="flex items-center justify-between gap-3">
          {rootTaskHref ? (
            <Link to={rootTaskHref} className="text-sm underline underline-offset-4">
              {mission.openInteraction ? "Open the mission task to answer" : "Open the mission task"}
            </Link>
          ) : <span />}
          <MissionActions mission={mission} />
        </div>
      </header>

      {mission.stop ? (
        <Section title="Why it stopped">
          <p className="text-sm">{STOP_COPY[mission.stop.code] ?? mission.stop.code}</p>
        </Section>
      ) : null}

      {mission.requirements.length > 0 ? (
        <Section title="Needed before planning">
          <ul className="list-disc space-y-1 pl-5 text-sm">
            {mission.requirements.map((requirement) => (
              <li key={requirement.code}>
                {REQUIREMENT_COPY[requirement.code] ?? requirement.code}
                {requirement.approvalId ? (
                  <> <Link to={`/approvals/${requirement.approvalId}`} className="underline underline-offset-4">Review the approval</Link></>
                ) : null}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {mission.brief ? (
        <Section title="Brief">
          <p className="text-sm text-muted-foreground">
            {mission.brief.workType.replace(/_/g, " ")}, size {mission.brief.complexityTier}. The full brief is on the mission task.
          </p>
        </Section>
      ) : null}

      {mission.plan ? (
        <Section title="Proposed team">
          <p className="text-sm text-muted-foreground">
            {mission.plan.nodeCount} steps, up to {mission.plan.maxParallel} at once, {mission.plan.newHireCount} new hire{mission.plan.newHireCount === 1 ? "" : "s"}.
          </p>
          <ul className="space-y-1 text-sm">
            {mission.plan.roles.map((role) => (
              <li key={role.roleKey} className="flex items-center justify-between gap-3">
                <span className="truncate">{role.title}</span>
                <span className="font-mono text-xs text-muted-foreground">
                  {role.staffing === "hire" ? "new hire" : "existing agent"} · {role.resolvedModel?.model ?? role.unresolvedReason ?? "no model"}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <Section title="Estimated execution cost">
        <EstimateSummary mission={mission} />
      </Section>

      <Section title="Planning spend">
        <p className="text-sm">
          <span className="font-mono">{formatCents(Number(mission.planning.spentCents))}</span>{" "}
          <span className="text-muted-foreground">
            of <span className="font-mono">{formatCents(mission.planning.budgetCents)}</span>
            {mission.planning.softCap ? " (checked before each step)" : ""}
            {mission.planning.accountingPending ? ", still being counted" : ""}
            {mission.planning.includesUnpricedUsage ? ", plus unpriced usage" : ""}
          </span>
        </p>
      </Section>
    </div>
  );
}
