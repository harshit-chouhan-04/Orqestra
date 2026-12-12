import { useEffect, useMemo, useState } from "react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Rocket } from "lucide-react";
import type {
  MissionPhase,
  MissionRequirementCode,
  MissionRoleStaffingStatus,
  MissionSpendingClass,
  MissionStopCode,
  MissionSummary,
  MissionView,
} from "@paperclipai/shared";
import {
  MISSION_PROMPT_MAX_LENGTH,
  missionDeliverableOutputHref,
  missionDeliverablesDownloadPath,
  missionModelSourceLabel,
  suggestedRevisionBudgetCents,
} from "@paperclipai/shared";
import { missionsApi } from "../api/missions";
import { projectsApi } from "../api/projects";
import { ApiError } from "../api/client";
import { useCompany } from "../context/CompanyContext";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { formatCents, issueUrl } from "../lib/utils";
import { createUuid } from "../lib/uuid";
import { buildDocumentAnnotationHash } from "../lib/document-annotation-hash";
import { Link, useNavigate, useParams } from "@/lib/router";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { StatusBadge } from "../components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Checkbox } from "@/components/ui/checkbox";

/** Mission phases mapped onto the shared status vocabulary so badges read the same everywhere. */
const PHASE_STATUS: Record<MissionPhase, string> = {
  initializing: "queued",
  awaiting_strategist: "pending",
  understanding: "running",
  clarifying: "pending",
  planning: "running",
  awaiting_approval: "pending",
  approved: "pending",
  staffing: "running",
  executing: "running",
  replanning: "running",
  completed: "completed",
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
  approved: "Plan approved, ready to launch",
  staffing: "Staffing the team",
  executing: "Working",
  replanning: "Revising the plan",
  completed: "Completed",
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
  role_model_unset: "A role has no eligible model. Add a model preference for its tier in mission settings, then retry.",
  role_spending_class_changed: "A hire would be billed differently from the approved estimate, or its credentials cannot be copied. Retry after fixing the source agent.",
  role_hire_rejected: "A hire was rejected or withdrawn. Retry to request it again.",
  role_agent_unavailable: "An agent the plan uses cannot take work (paused, removed or not approved).",
  role_hire_failed: "A hire could not be created. Retry, or check the activity log for the reason.",
  execution_budget_reached: "The execution budget is used up. Raise it from the project's budget incident; the mission resumes on its own.",
  mission_budget_reached: "The mission spent its own execution budget. The shared project keeps running other work. Raise the mission's budget to resume.",
  credits_exhausted: "The workspace is out of credits. The mission resumes on its own once credits are added.",
  node_cancelled: "A mission task was cancelled. Reopen it, then retry.",
  verification_failed: "A verifier did not accept the work. Review its task, reopen it when fixed, then retry.",
  stalled: "No mission task changed for too long. Check the tasks, then retry.",
  rework_limit_reached: "A verifier still did not accept the work after the allowed rework rounds. Review its task, then retry.",
  rework_used_downstream: "A verifier rejected work that later tasks already used. Review those tasks, then retry.",
  replan_limit: "Tasks started while a revision waited, and the mission used its plan revisions. Retry to revise the plan once more.",
  run_billing_unexpected: "A run was billed differently from the class the approved estimate predicted. Check the agent's credentials, then resume to accept its billing.",
  role_agent_changed: "Someone edited an agent of this mission, and it is now billed differently from the approved estimate. Accept the edit to go on, or undo it.",
  imported: "Imported from another company while it was running. It is history now; start a follow-up round to continue the work.",
};

const ROLE_STATUS_LABEL: Record<MissionRoleStaffingStatus, string> = {
  pending: "Waiting",
  hiring: "Hiring",
  awaiting_approval: "Waiting for hire approval",
  ready: "Ready",
  failed: "Failed",
};

const SPENDING_CLASS_LABEL: Record<MissionSpendingClass, string> = {
  live_priced: "priced",
  end_priced: "priced at run end",
  subscription: "subscription, cost not known",
  unpriced: "unpriced, cost not known",
};

const LAUNCH_BLOCKER_COPY: Record<string, string> = {
  mission_plan_missing: "The approved plan could not be read.",
  estimate_over_cap: "The estimate is over the execution budget cap.",
  role_model_unset: "No eligible model for role",
  role_unpriced: "Unpriced model for role (priced models are required)",
};

function launchBlockerText(code: string): string {
  const [key, role] = code.split(":");
  const copy = LAUNCH_BLOCKER_COPY[key!] ?? key!;
  return role ? `${copy} ${role}.` : copy;
}

function errorMessage(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong.";
}

function newIdempotencyKey(): string {
  return `mission-${createUuid()}`;
}

function PhaseBadge({ phase }: { phase: MissionPhase }) {
  return <StatusBadge status={PHASE_STATUS[phase] ?? "pending"} label={PHASE_LABEL[phase] ?? phase} />;
}

export function NewMissionForm({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [prompt, setPrompt] = useState("");
  // One key per draft: a retried submit of the same draft returns the same mission.
  const [idempotencyKey, setIdempotencyKey] = useState(newIdempotencyKey);
  // M4: a mission may work in a project the company already has; "new" creates one.
  const [projectChoice, setProjectChoice] = useState("new");
  const projects = useQuery({ queryKey: queryKeys.projects.list(companyId), queryFn: () => projectsApi.list(companyId) });
  const create = useMutation({
    mutationFn: () => missionsApi.create(companyId, {
      prompt: prompt.trim(),
      idempotencyKey,
      project: projectChoice === "new" ? { mode: "create" } : { mode: "attach", projectId: projectChoice },
    }),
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
      <div className="flex flex-wrap items-center gap-2">
        <Select value={projectChoice} onValueChange={setProjectChoice}>
          <SelectTrigger className="w-64" aria-label="Mission project">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="new">A new project</SelectItem>
            {(projects.data ?? []).map((project) => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">
          {projects.isError
            ? `Projects did not load (${errorMessage(projects.error)}); the mission gets a new project.`
            : projectChoice === "new"
              ? "The mission creates its own project."
              : "Launch adds the mission's execution budget to this project's budget. The mission stops at its own budget."}
        </p>
      </div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-muted-foreground">Nothing is hired and no work starts until you approve the plan and launch it.</p>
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

  // Newest first, a page at a time (M4).
  const missionsQuery = useInfiniteQuery({
    queryKey: queryKeys.missions.page(selectedCompanyId ?? "", {}),
    queryFn: ({ pageParam }) => missionsApi.list(selectedCompanyId!, pageParam ? { cursor: pageParam } : {}),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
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
  const missions = missionsQuery.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <div className="space-y-6">
      <NewMissionForm companyId={selectedCompanyId} />
      {missions.length === 0 ? (
        <EmptyState placement="upper" icon={Rocket} message="No missions yet. Describe an outcome above to plan your first one." />
      ) : (
        <>
          <ul className="space-y-1">
            {missions.map((mission) => <MissionRow key={mission.id} mission={mission} />)}
          </ul>
          {missionsQuery.hasNextPage ? (
            <Button variant="outline" size="sm" onClick={() => void missionsQuery.fetchNextPage()} disabled={missionsQuery.isFetchingNextPage}>
              {missionsQuery.isFetchingNextPage ? "Loading…" : "Load more"}
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}

/** M5 decision 13: confirmations a step asked for, such as a publish, each linked to its task to answer. */
export function PendingConfirmationsSection({ confirmations }: { confirmations: MissionView["pendingConfirmations"] }) {
  if (!confirmations.length) return null;
  return (
    <Section title="Waiting for your OK">
      <ul className="space-y-1 text-sm">
        {confirmations.map((confirmation) => (
          <li key={confirmation.interactionId}>
            {confirmation.prompt ?? "A step asks you to confirm it."}{" "}
            <Link to={issueUrl({ id: confirmation.issueId })} className="underline underline-offset-4">
              Answer on {confirmation.nodeKey ? `step ${confirmation.nodeKey}` : "the task"}
            </Link>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** M5 decision 10: each deliverable and the outputs its tasks linked, with the results download. */
export function DeliverablesSection({ mission }: { mission: Pick<MissionView, "companyId" | "id" | "deliverables"> }) {
  if (!mission.deliverables?.length) return null;
  const anyOutput = mission.deliverables.some((deliverable) => deliverable.outputs.length);
  return (
    <Section title="Deliverables">
      <ul className="space-y-2 text-sm">
        {mission.deliverables.map((deliverable) => (
          <li key={deliverable.key}>
            <span className="font-medium">{deliverable.title}</span>
            <span className="text-muted-foreground"> · {deliverable.kind}{deliverable.required ? "" : ", optional"}</span>
            {deliverable.outputs.length ? (
              <ul className="ml-4 list-disc">
                {deliverable.outputs.map((output) => {
                  const href = missionDeliverableOutputHref(output);
                  const label = output.type === "document" ? `${output.title ?? output.key} (document ${output.key})` : `${output.title} (${output.type})`;
                  return (
                    <li key={output.type === "document" ? `${output.issueId}:${output.key}` : output.workProductId}>
                      {href ? <a className="underline" href={href}>{label}</a> : label}
                    </li>
                  );
                })}
              </ul>
            ) : <p className="ml-4 text-muted-foreground">Not produced yet.</p>}
          </li>
        ))}
      </ul>
      {anyOutput ? <a className="text-sm underline" href={missionDeliverablesDownloadPath(mission)} download>Download all deliverables (.zip)</a> : null}
    </Section>
  );
}

/** M6: each agent edit that paused the mission, with Undo for an agent the mission hired. */
export function AgentChangesList({ mission }: { mission: Pick<MissionView, "companyId" | "id" | "phaseVersion" | "agentChanges"> }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const undo = useMutation({
    mutationFn: (roleKey: string) => missionsApi.undoAgentChange(mission.companyId, mission.id, mission.phaseVersion, roleKey),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
    },
    onError: (error) => pushToast({ title: "The edit was not undone", body: errorMessage(error), tone: "error" }),
  });
  if (!mission.agentChanges?.length) return null;
  return (
    <ul className="space-y-2 text-sm">
      {mission.agentChanges.map((change) => (
        <li key={change.roleKey} className="flex flex-wrap items-center gap-2">
          <span className="text-muted-foreground">
            Role {change.roleKey} was {change.fromClass ? SPENDING_CLASS_LABEL[change.fromClass] : "billed another way"} and is now {SPENDING_CLASS_LABEL[change.toClass]}.
          </span>
          {change.canUndo ? (
            <Button size="sm" variant="outline" onClick={() => undo.mutate(change.roleKey)} disabled={undo.isPending}>Undo the edit</Button>
          ) : <span className="text-muted-foreground">This agent was not hired by the mission; change it on its own page.</span>}
        </li>
      ))}
    </ul>
  );
}

/** M5: which agent's run paused the mission, and how its billing differed from the estimate. */
export function BillingMismatchLine({ mismatch }: { mismatch: NonNullable<MissionView["billingMismatch"]> }) {
  const billed = [
    mismatch.observed.pricedMeteredEvents ? "priced API usage" : null,
    mismatch.observed.unpricedMeteredEvents ? "unpriced API usage" : null,
    mismatch.observed.subscriptionEvents ? "subscription usage" : null,
  ].filter(Boolean).join(" and ");
  return (
    <p className="text-sm text-muted-foreground">
      {mismatch.roleKey ? `Role ${mismatch.roleKey}` : "The Strategist"} was approved as {SPENDING_CLASS_LABEL[mismatch.expectedClass]}, but
      {" "}run <span className="font-mono">{mismatch.runId.slice(0, 8)}</span> recorded {billed || "no usage"}.
    </p>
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
  if (terminal) return mission.stop?.code === "imported" ? <ContinueImported mission={mission} /> : null;
  return (
    <div className="flex items-center gap-2">
      {mission.phase === "blocked" ? (
        <Button size="sm" onClick={() => run.mutate("retry")} disabled={run.isPending}>Retry</Button>
      ) : null}
      {/* Budget and credits pauses end on their own; the server refuses a manual resume. */}
      {mission.phase === "paused" && mission.stop?.code !== "execution_budget_reached" && mission.stop?.code !== "credits_exhausted"
        && mission.stop?.code !== "mission_budget_reached" ? (
        <Button size="sm" onClick={() => run.mutate("resume")} disabled={run.isPending}>
          {mission.stop?.code === "role_agent_changed" ? "Accept and resume" : "Resume"}
        </Button>
      ) : null}
      {mission.phase === "paused" && mission.stop?.code === "mission_budget_reached" ? <RaiseMissionBudget mission={mission} /> : null}
      {mission.phase === "blocked" || mission.phase === "paused" ? <MoveMission mission={mission} /> : null}
      <Button size="sm" variant="outline" onClick={() => run.mutate("cancel")} disabled={run.isPending}>Cancel mission</Button>
    </div>
  );
}

/** M6 decision 8: a mission imported while it ran goes on as a new round with its plan, without the Strategist. */
export function ContinueImported({ mission }: { mission: Pick<MissionView, "companyId" | "id"> }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pushToast } = useToastActions();
  const go = useMutation({
    mutationFn: () => missionsApi.continueImported(mission.companyId, mission.id),
    onSuccess: (round) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
      navigate(`/missions/${round.id}`);
    },
    onError: (error) => pushToast({ title: "The mission did not continue", body: errorMessage(error), tone: "error" }),
  });
  return <Button size="sm" onClick={() => go.mutate()} disabled={go.isPending}>Continue in a new round</Button>;
}

/** M6 decision 7: a stopped mission moves to another project of the company; its tasks go with it. */
export function MoveMission({ mission }: { mission: Pick<MissionView, "companyId" | "id" | "phaseVersion" | "projectId"> }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const projects = useQuery({
    queryKey: queryKeys.projects.list(mission.companyId),
    queryFn: () => projectsApi.list(mission.companyId),
    enabled: open,
  });
  const move = useMutation({
    mutationFn: () => missionsApi.move(mission.companyId, mission.id, mission.phaseVersion, target),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
      setOpen(false);
    },
    onError: (error) => pushToast({ title: "The mission did not move", body: errorMessage(error), tone: "error" }),
  });
  if (!open) return <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Move to another project</Button>;
  const choices = (projects.data ?? []).filter((project) => project.id !== mission.projectId && !project.archivedAt);
  return (
    <div className="flex items-center gap-2">
      <Select value={target} onValueChange={setTarget}>
        <SelectTrigger aria-label="Project" className="w-56"><SelectValue placeholder={projects.isLoading ? "Loading projects…" : "Pick a project"} /></SelectTrigger>
        <SelectContent>
          {choices.map((project) => <SelectItem key={project.id} value={project.id}>{project.name}</SelectItem>)}
        </SelectContent>
      </Select>
      <Button size="sm" onClick={() => move.mutate()} disabled={!target || move.isPending}>Move</Button>
      <Button size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={move.isPending}>Cancel</Button>
    </div>
  );
}

/** M4: a mission stopped at its own budget in a shared project resumes with a larger execution budget. */
export function RaiseMissionBudget({ mission }: { mission: MissionView }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const current = mission.execution?.budgetCents ?? 0;
  const spent = Number(mission.execution?.spentCents ?? "0");
  const floor = Math.max(current, spent);
  const [dollars, setDollars] = useState(() => (Math.ceil((floor * 1.5) / 100)).toFixed(2));
  const cents = /^\d+(\.\d{1,2})?$/.test(dollars.trim()) ? Math.round(Number(dollars.trim()) * 100) : null;
  const valid = cents !== null && cents > floor;
  const raise = useMutation({
    mutationFn: (budgetCents: number) => missionsApi.resumeWithBudget(mission.companyId, mission.id, mission.phaseVersion, budgetCents),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
    },
    onError: (error) => pushToast({ title: "The mission did not resume", body: errorMessage(error), tone: "error" }),
  });
  return (
    <form
      className="flex items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) raise.mutate(cents!);
      }}
    >
      <Input
        value={dollars}
        onChange={(event) => setDollars(event.target.value)}
        inputMode="decimal"
        aria-label="New execution budget in dollars"
        aria-invalid={!valid || undefined}
        title={`More than ${formatCents(floor)}`}
        className="h-8 w-28 font-mono"
      />
      <Button type="submit" size="sm" disabled={!valid || raise.isPending}>Raise budget and resume</Button>
    </form>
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

function LaunchForm({ mission }: { mission: MissionView }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const estimate = mission.estimate;
  const suggested = mission.revisionPending
    ? suggestedRevisionBudgetCents(mission)
    : mission.executionBudgetCapCents ?? estimate?.pricedPortion?.highCents ?? 0;
  const [dollars, setDollars] = useState(() => (suggested > 0 ? (suggested / 100).toFixed(2) : ""));
  const [acknowledged, setAcknowledged] = useState(false);
  const cents = Math.round(Number(dollars) * 100);
  const needsAcknowledgement = estimate?.completeness !== "complete";
  const uncapped = (mission.plan?.roles ?? []).filter((role) =>
    role.resolvedModel && (role.resolvedModel.spendingClass === "subscription" || role.resolvedModel.spendingClass === "unpriced"));
  const launch = useMutation({
    mutationFn: () => missionsApi.launch(mission.companyId, mission.id, {
      expectedPhaseVersion: mission.phaseVersion,
      executionBudgetCents: cents,
      acknowledgeUnpricedWork: acknowledged,
    }),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
      pushToast(mission.revisionPending
        ? { title: "Revision applied", body: "The plan's tasks are updated.", tone: "success" }
        : { title: "Mission launched", body: "The team is being staffed.", tone: "success" });
    },
    onError: (error) => pushToast({ title: "Could not launch the mission", body: errorMessage(error), tone: "error" }),
  });
  if (mission.launchBlockers.length) {
    return (
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {mission.launchBlockers.map((code) => <li key={code}>{launchBlockerText(code)}</li>)}
      </ul>
    );
  }
  const invalid = !Number.isFinite(cents) || cents <= 0
    || (mission.executionBudgetCapCents !== null && cents > mission.executionBudgetCapCents)
    || (needsAcknowledgement && !acknowledged);
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (!invalid && !launch.isPending) launch.mutate();
      }}
    >
      <p className="text-sm text-muted-foreground">
        {mission.revisionPending
          ? "Applying updates changed tasks, cancels removed ones, creates new ones and hires any new roles. The budget is the total for the mission, including what it has spent."
          : "Launching hires the new roles (each hire goes to Approvals when your organization requires it), creates the tasks and lets the agents work."}
        {" "}The mission project stops all work when the execution budget is used up.
      </p>
      <label className="flex items-center gap-2 text-sm">
        <span>Execution budget (USD)</span>
        <Input
          className="w-32 font-mono"
          inputMode="decimal"
          value={dollars}
          onChange={(event) => setDollars(event.target.value)}
          aria-label="Execution budget in dollars"
        />
        {mission.executionBudgetCapCents !== null ? (
          <span className="text-muted-foreground">at most <span className="font-mono">{formatCents(mission.executionBudgetCapCents)}</span></span>
        ) : null}
      </label>
      {uncapped.length ? (
        <p className="text-sm text-muted-foreground">
          Not capped by this budget: {uncapped.map((role) => `${role.title} (${SPENDING_CLASS_LABEL[role.resolvedModel!.spendingClass]})`).join(", ")}.
          Their cost is not known in advance.
        </p>
      ) : null}
      <p className="text-xs text-muted-foreground">Roles priced at run end are counted when a run ends, so one run can go past the budget.</p>
      <div className="flex items-center justify-between gap-3">
        {needsAcknowledgement ? (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={acknowledged} onCheckedChange={(value) => setAcknowledged(value === true)} aria-label="Acknowledge unpriced work" />
            <span>I understand some work's cost is not known and not capped.</span>
          </label>
        ) : <span />}
        <Button type="submit" size="sm" disabled={invalid || launch.isPending}>
          {launch.isPending ? (mission.revisionPending ? "Applying…" : "Launching…") : (mission.revisionPending ? "Apply revision" : "Launch mission")}
        </Button>
      </div>
    </form>
  );
}

/** M3: a change request revises the running plan; the agents keep working meanwhile. */
function ChangeRequestForm({ mission }: { mission: MissionView }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const send = useMutation({
    mutationFn: () => missionsApi.requestChanges(mission.companyId, mission.id, mission.phaseVersion, text.trim()),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
      setOpen(false);
      setText("");
      pushToast({ title: "Changes requested", body: "The Strategist is revising the plan. The agents keep working.", tone: "success" });
    },
    onError: (error) => pushToast({ title: "The changes were not requested", body: errorMessage(error), tone: "error" }),
  });
  if (!open) {
    return <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Ask for changes</Button>;
  }
  return (
    <form
      className="space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (text.trim() && !send.isPending) send.mutate();
      }}
    >
      <Textarea
        value={text}
        onChange={(event) => setText(event.target.value)}
        maxLength={5000}
        rows={3}
        aria-label="What should change"
        placeholder="What should change in the plan?"
      />
      <p className="text-xs text-muted-foreground">
        Revision {mission.replans.count + 1} of {mission.replans.max}. Done and started steps stay as they are. You approve the revised plan before anything changes.
      </p>
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)} disabled={send.isPending}>Cancel</Button>
        <Button type="submit" size="sm" disabled={!text.trim() || send.isPending}>{send.isPending ? "Sending…" : "Send"}</Button>
      </div>
    </form>
  );
}

/** M3 decision 8: what a revision changes in the running plan. */
function RevisionSection({ mission }: { mission: MissionView }) {
  const revision = mission.revision!;
  const groups: Array<[string, Array<{ title: string }>]> = [
    ["Changed", revision.changed],
    ["New", revision.added],
    ["Removed", revision.removed],
    ["New roles", revision.newRoles],
    ["Roles no longer used", revision.droppedRoles],
  ];
  const extra = revision.extraCents;
  return (
    <div className="space-y-2 text-sm">
      {mission.changeRequest ? <p className="whitespace-pre-wrap text-muted-foreground">Requested: {mission.changeRequest}</p> : null}
      <p className="text-muted-foreground">{revision.keptCount} step{revision.keptCount === 1 ? "" : "s"} stay as they are.</p>
      {groups.filter(([, items]) => items.length).map(([label, items]) => (
        <div key={label}>
          <p className="font-medium">{label}</p>
          <ul className="list-disc pl-5">{items.map((item) => <li key={item.title}>{item.title}</li>)}</ul>
        </div>
      ))}
      <p>
        {extra
          ? <>Extra estimate: <span className="font-mono">{formatCents(extra.expectedCents)}</span> <span className="text-muted-foreground">(<span className="font-mono">{formatCents(extra.lowCents)}</span> to <span className="font-mono">{formatCents(extra.highCents)}</span>)</span></>
          : <span className="text-muted-foreground">The extra cost is not known: some steps use subscription or unpriced models.</span>}
      </p>
    </div>
  );
}

/** M3 decision 17: the rounds of this request, oldest first. */
function RoundsSection({ mission }: { mission: MissionView }) {
  return (
    <ol className="space-y-1 text-sm">
      {mission.rounds.map((round) => (
        <li key={round.id} className="flex items-center justify-between gap-3">
          {round.id === mission.id
            ? <span className="font-medium">Round {round.round} (this one)</span>
            : <Link to={`/missions/${round.id}`} className="underline underline-offset-4">Round {round.round}: {round.title}</Link>}
          <PhaseBadge phase={round.phase} />
        </li>
      ))}
    </ol>
  );
}

function TeamSection({ mission }: { mission: MissionView }) {
  const [changing, setChanging] = useState<string | null>(null);
  return (
    <ul className="space-y-1 text-sm">
      {mission.team.map((role) => (
        <li key={role.roleKey} className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <span className="truncate">
            {role.title}
            {role.agentId ? (
              <> · <Link to={`/agents/${role.agentId}`} className="underline underline-offset-4">{role.agentName ?? "agent"}</Link></>
            ) : null}
          </span>
          <span className="flex items-center gap-2 text-xs text-muted-foreground">
            {role.spendingClass ? <span className="font-mono">{SPENDING_CLASS_LABEL[role.spendingClass]}</span> : null}
            {role.status === "awaiting_approval" && role.hireApprovalId ? (
              <Link to={`/approvals/${role.hireApprovalId}`} className="underline underline-offset-4">Review the hire</Link>
            ) : <span>{ROLE_STATUS_LABEL[role.status]}</span>}
            {role.canChange && changing !== role.roleKey ? (
              <Button size="sm" variant="ghost" onClick={() => setChanging(role.roleKey)}>Change</Button>
            ) : null}
          </span>
        </div>
        {changing === role.roleKey ? (
          <RoleChangeForm mission={mission} roleKey={role.roleKey} onDone={() => setChanging(null)} />
        ) : null}
        </li>
      ))}
    </ul>
  );
}

const candidateKey = (model: { adapterType: string; model: string; connection: { connectionId: string } | null }) =>
  `${model.adapterType}|${model.model}|${model.connection?.connectionId ?? ""}`;

/** M6 decision 3: move a hired role to another model of its harness, and pick the catalog skills the mission adds. */
export function RoleChangeForm({ mission, roleKey, onDone }: { mission: Pick<MissionView, "companyId" | "id" | "phaseVersion">; roleKey: string; onDone: () => void }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const options = useQuery({
    queryKey: queryKeys.missions.roleOptions(mission.companyId, mission.id, roleKey),
    queryFn: () => missionsApi.roleOptions(mission.companyId, mission.id, roleKey),
  });
  const [picked, setPicked] = useState<string | null>(null);
  const [skills, setSkills] = useState<string[] | null>(null);
  const change = useMutation({
    mutationFn: () => {
      const data = options.data!;
      const model = data.models.find((entry) => candidateKey(entry) === picked)
        ?? data.models.find((entry) => entry.adapterType === data.current.adapterType && entry.model === data.current.model)!;
      return missionsApi.changeRole(mission.companyId, mission.id, roleKey, {
        expectedPhaseVersion: mission.phaseVersion, adapterType: model.adapterType, model: model.model,
        connectionId: model.connection?.connectionId ?? null, skills: skills ?? data.current.skills,
      });
    },
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
      onDone();
    },
    onError: (error) => pushToast({ title: "The role was not changed", body: errorMessage(error), tone: "error" }),
  });
  if (options.isLoading) return <p className="text-xs text-muted-foreground">Loading the models…</p>;
  if (options.error || !options.data) return <p className="text-xs text-destructive">{errorMessage(options.error)}</p>;
  const data = options.data;
  if (!data.canChange) return <p className="text-xs text-muted-foreground">{data.reason}</p>;
  const sameHarness = data.models.filter((model) => model.adapterType === data.current.adapterType);
  const current = sameHarness.find((model) => model.model === data.current.model);
  const value = picked ?? (current ? candidateKey(current) : "");
  const chosenSkills = skills ?? data.current.skills;
  return (
    <div className="space-y-3 rounded-md border border-border p-3">
      <label className="block space-y-1 text-xs">
        <span className="text-muted-foreground">Model</span>
        <Select value={value} onValueChange={setPicked}>
          <SelectTrigger aria-label="Model"><SelectValue placeholder="Pick a model" /></SelectTrigger>
          <SelectContent>
            {sameHarness.map((model) => (
              <SelectItem key={candidateKey(model)} value={candidateKey(model)}>
                {model.model}{model.connection ? ` · ${model.connection.name}` : ""} · {SPENDING_CLASS_LABEL[model.spendingClass]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </label>
      {data.catalogSkills.length ? (
        <fieldset className="space-y-1 text-xs">
          <legend className="text-muted-foreground">Skills the mission adds</legend>
          {data.catalogSkills.map((skill) => (
            <label key={skill.id} className="flex items-center gap-2">
              <Checkbox
                checked={chosenSkills.includes(skill.id)}
                onCheckedChange={(checked) => setSkills(checked ? [...chosenSkills, skill.id] : chosenSkills.filter((id) => id !== skill.id))}
              />
              <span>{skill.name}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onDone} disabled={change.isPending}>Cancel</Button>
        <Button size="sm" onClick={() => change.mutate()} disabled={change.isPending || !value}>Change the role</Button>
      </div>
    </div>
  );
}

function ProgressSection({ mission }: { mission: MissionView }) {
  const done = mission.nodes.filter((node) => node.status === "done").length;
  if (!mission.nodes.some((node) => node.issueId)) {
    return <p className="text-sm text-muted-foreground">Tasks are created once every role is staffed.</p>;
  }
  return (
    <div className="space-y-2">
      <p className="text-sm text-muted-foreground">{done} of {mission.nodes.length} tasks done.</p>
      <ul className="space-y-1 text-sm">
        {mission.nodes.map((node) => (
          <li key={node.nodeKey} className="flex items-center justify-between gap-3">
            {node.issueId ? (
              <Link to={issueUrl({ id: node.issueId, identifier: node.identifier })} className="truncate underline-offset-4 hover:underline">
                {node.identifier ? <span className="font-mono text-xs text-muted-foreground">{node.identifier} </span> : null}
                {node.title}
              </Link>
            ) : <span className="truncate text-muted-foreground">{node.title}</span>}
            <span className="flex shrink-0 items-center gap-2">
              {node.reworkRound > 0 && node.status !== "done" ? (
                <span className="text-xs text-muted-foreground">
                  {node.kind === "verification" ? "Recheck" : "Rework"} round {node.reworkRound} of {mission.rework.max}
                </span>
              ) : null}
              {node.status ? <StatusBadge status={node.status} /> : null}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function ExecutionSpend({ mission }: { mission: MissionView }) {
  const execution = mission.execution!;
  return (
    <p className="text-sm">
      <span className="font-mono">{formatCents(Number(execution.spentCents))}</span>{" "}
      <span className="text-muted-foreground">
        of <span className="font-mono">{formatCents(execution.budgetCents)}</span>
        {execution.budgetPaused ? ", budget reached: work is paused" : ""}
        {execution.accountingPending ? ", still being counted" : ""}
        {execution.includesUnpricedUsage ? ", plus unpriced usage" : ""}
        . Subscription runs are not counted.
      </span>
    </p>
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
        {mission.canRequestChanges ? <ChangeRequestForm mission={mission} /> : null}
      </header>

      {mission.rounds.length > 1 ? (
        <Section title="Rounds">
          <RoundsSection mission={mission} />
        </Section>
      ) : null}

      <PendingConfirmationsSection confirmations={mission.pendingConfirmations} />

      <DeliverablesSection mission={mission} />

      {mission.stop ? (
        <Section title="Why it stopped">
          <p className="text-sm">{STOP_COPY[mission.stop.code] ?? mission.stop.code}</p>
          {mission.billingMismatch ? <BillingMismatchLine mismatch={mission.billingMismatch} /> : null}
          <AgentChangesList mission={mission} />
        </Section>
      ) : null}

      {mission.requirements.length > 0 && !mission.execution ? (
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

      {mission.plan && !mission.execution ? (
        <Section title="Proposed team">
          <p className="text-sm text-muted-foreground">
            {mission.plan.nodeCount} steps, up to {mission.plan.maxParallel} at once, {mission.plan.newHireCount} new hire{mission.plan.newHireCount === 1 ? "" : "s"}.
          </p>
          <ul className="space-y-1 text-sm">
            {mission.plan.roles.map((role) => (
              <li key={role.roleKey} className="flex items-center justify-between gap-3">
                <span className="truncate">{role.title}</span>
                <span className="font-mono text-xs text-muted-foreground">
                  {role.staffing === "hire" ? "new hire" : "existing agent"} · {role.resolvedModel
                    ? `${role.resolvedModel.model} on ${missionModelSourceLabel(role.resolvedModel)}`
                    : role.unresolvedReason ?? "no model"}
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <Section title="Estimated execution cost">
        <EstimateSummary mission={mission} />
      </Section>

      {mission.revision ? (
        <Section title="What the revision changes">
          <RevisionSection mission={mission} />
        </Section>
      ) : mission.phase === "replanning" && mission.changeRequest ? (
        <Section title="Revising the plan">
          <p className="whitespace-pre-wrap text-sm text-muted-foreground">Requested: {mission.changeRequest}</p>
        </Section>
      ) : null}

      {mission.phase === "approved" ? (
        <Section title={mission.revisionPending ? "Apply the revision" : "Launch"}>
          <LaunchForm mission={mission} />
        </Section>
      ) : null}

      {mission.team.length > 0 ? (
        <Section title="Team">
          <TeamSection mission={mission} />
        </Section>
      ) : null}

      {mission.execution ? (
        <Section title="Progress">
          <ProgressSection mission={mission} />
        </Section>
      ) : null}

      {mission.execution ? (
        <Section title="Execution spend">
          <ExecutionSpend mission={mission} />
        </Section>
      ) : null}

      {mission.report && rootTaskHref ? (
        <Section title="Report">
          <Link to={`${rootTaskHref}${buildDocumentAnnotationHash({ documentKey: "report", threadId: null, commentId: null })}`} className="text-sm underline underline-offset-4">Read the mission report</Link>
        </Section>
      ) : null}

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
