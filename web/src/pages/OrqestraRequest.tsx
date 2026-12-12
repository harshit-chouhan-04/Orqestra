import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Hand, MessageSquarePlus, RotateCcw } from "lucide-react";
import type { MissionView } from "@paperclipai/shared";
import { missionsApi } from "../api/missions";
import { approvalsApi } from "../api/approvals";
import { ApiError } from "../api/client";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import {
  attentionReason,
  JOURNEY_STAGES,
  journeyStage,
  phaseHeadline,
  REQUIREMENT_COPY,
  requestStatus,
  STOP_COPY,
} from "../lib/status";
import { useRequestDocuments } from "../lib/useRequestDocuments";
import { Link, useParams } from "react-router-dom";
import { Button } from "@paperclipai/ui-kit/button";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { Textarea } from "@paperclipai/ui-kit/textarea";
import { RaiseLimit } from "../components/RaiseLimit";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@paperclipai/ui-kit/collapsible";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@paperclipai/ui-kit/alert-dialog";
import { InteractionResolver } from "../components/InteractionResolver";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { StatusPill } from "../components/StatusPill";
import { BriefSummary, PlanReview } from "../components/PlanReview";
import { extraText, StartWorkDialog } from "../components/StartWorkDialog";
import { SpendMeter } from "../components/SpendMeter";
import { StepList, TeamList } from "../components/WorkProgress";
import { ResultsView } from "../components/ResultsView";

/** How often an unfinished request rechecks its state while the page is open. */
const LIVE_REFRESH_MS = 15_000;

function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong.";
}

function Card({ title, children, id }: { title: string; children: React.ReactNode; id?: string }) {
  return (
    <section id={id} aria-labelledby={id ? `${id}-title` : undefined} className="space-y-5 rounded-2xl border border-orq-border bg-orq-raised p-5 sm:p-6">
      <h2 id={id ? `${id}-title` : undefined} className="orq-display text-xl font-semibold text-orq-ink">{title}</h2>
      {children}
    </section>
  );
}

function Journey({ mission }: { mission: MissionView }) {
  const current = journeyStage(mission);
  const finished = mission.phase === "completed";
  return (
    <ol aria-label="Progress of this request" className="flex flex-wrap items-center gap-x-2 gap-y-2">
      {JOURNEY_STAGES.map((stage, index) => {
        const done = index < current || (finished && index === current);
        const active = index === current && !finished;
        return (
          <li key={stage} className="flex items-center gap-2" aria-current={active ? "step" : undefined}>
            <span className={cn(
              "flex size-7 items-center justify-center rounded-full text-xs font-medium",
              done && "bg-orq-accent text-orq-accent-foreground",
              active && "border-2 border-orq-accent text-orq-accent",
              !done && !active && "border border-orq-border text-orq-ink-muted",
            )}>
              {done ? <Check className="size-4" aria-hidden="true" /> : index + 1}
            </span>
            <span className={cn("text-sm", active ? "font-medium text-orq-ink" : "text-orq-ink-muted")}>
              {stage}
              {done ? <span className="sr-only"> (done)</span> : null}
            </span>
            {index < JOURNEY_STAGES.length - 1 ? <span className="hidden h-px w-6 bg-orq-border sm:block" aria-hidden="true" /> : null}
          </li>
        );
      })}
    </ol>
  );
}

/** M3: ask for changes while work runs or is stopped. The Planner revises the plan; you approve it first. */
function ChangeRequestDialog({ mission }: { mission: MissionView }) {
  const queryClient = useQueryClient();
  const fieldId = useId();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const send = useMutation({
    mutationFn: () => missionsApi.requestChanges(mission.companyId, mission.id, mission.phaseVersion, text.trim()),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
      setOpen(false);
      setText("");
    },
  });
  const left = mission.replans.max - mission.replans.count;
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!send.isPending) setOpen(next); }}>
      <Button variant="outline" className="min-h-11" onClick={() => setOpen(true)} disabled={left <= 0}>
        <MessageSquarePlus aria-hidden="true" />Ask for changes
      </Button>
      <AlertDialogContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (text.trim() && !send.isPending) send.mutate();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>What should change?</AlertDialogTitle>
            <AlertDialogDescription>
              Your Planner updates the plan while your team keeps working. Finished and started steps stay as they are. You see what changes, and what it costs, before anything switches.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <label htmlFor={fieldId} className="text-sm font-medium">Your changes</label>
            <Textarea id={fieldId} value={text} onChange={(event) => setText(event.target.value)} maxLength={5000} rows={4} />
            <p className="text-sm text-orq-ink-muted">{left === 1 ? "This is the last change you can ask for on this request." : `You can ask for changes ${left} more times on this request.`}</p>
          </div>
          {send.isError ? <p role="alert" className="text-sm text-orq-danger">Nothing changed: {errorText(send.error)}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={send.isPending}>Not now</AlertDialogCancel>
            <Button type="submit" variant="orq" disabled={!text.trim() || send.isPending}>{send.isPending ? "Sending…" : "Send changes"}</Button>
          </AlertDialogFooter>
        </form>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** M3 decision 8: what an updated plan changes, and what it adds to the cost. */
function RevisionChanges({ mission }: { mission: MissionView }) {
  const revision = mission.revision!;
  const groups: Array<[string, Array<{ title: string }>]> = [
    ["Updated steps", revision.changed],
    ["New steps", revision.added],
    ["Steps no longer needed", revision.removed],
    ["New team members", revision.newRoles],
  ];
  return (
    <div className="space-y-4">
      {mission.changeRequest ? (
        <p className="orq-reading whitespace-pre-wrap rounded-xl bg-orq-surface p-4 text-base text-orq-ink">{mission.changeRequest}</p>
      ) : null}
      <p className="text-base text-orq-ink">
        {revision.keptCount} {revision.keptCount === 1 ? "step stays" : "steps stay"} as {revision.keptCount === 1 ? "it is" : "they are"}. {extraText(mission)}
      </p>
      {groups.filter(([, items]) => items.length).map(([label, items]) => (
        <div key={label} className="space-y-1">
          <p className="text-sm font-medium text-orq-ink">{label}</p>
          <ul className="list-disc space-y-1 pl-5 text-base text-orq-ink">{items.map((item) => <li key={item.title}>{item.title}</li>)}</ul>
        </div>
      ))}
    </div>
  );
}

/** M3 decision 17: the rounds of this request, oldest first. */
function Rounds({ mission }: { mission: MissionView }) {
  if (mission.rounds.length < 2) return null;
  return (
    <nav aria-label="Rounds of this request">
      <ol className="flex flex-wrap items-center gap-2 text-sm">
        {mission.rounds.map((round) => (
          <li key={round.id}>
            {round.id === mission.id ? (
              <span aria-current="page" className="inline-flex min-h-11 items-center rounded-full bg-orq-accent px-3 font-medium text-orq-accent-foreground">Round {round.round}</span>
            ) : (
              <Link to={`/work/${round.id}`} className="orq-focus inline-flex min-h-11 items-center rounded-full border border-orq-border px-3 text-orq-ink-muted hover:text-orq-ink">
                Round {round.round}
              </Link>
            )}
          </li>
        ))}
      </ol>
    </nav>
  );
}

function RequestActions({ mission }: { mission: MissionView }) {
  const queryClient = useQueryClient();
  const run = useMutation({
    mutationFn: (action: "cancel" | "retry" | "resume") => missionsApi[action](mission.companyId, mission.id, mission.phaseVersion),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.detail(mission.companyId, mission.id), next);
      queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
    },
  });
  if (mission.terminalAt) return null;
  // These pauses end on their own: the budget incident or new credits continue the work.
  const budgetPause = mission.stop?.code === "execution_budget_reached" || mission.stop?.code === "credits_exhausted";
  // M4: a request in a shared project stops at its own limit; it continues with a larger one.
  const ownLimit = mission.phase === "paused" && mission.stop?.code === "mission_budget_reached";
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {mission.phase === "blocked" ? (
          <Button variant="orq" className="min-h-11" onClick={() => run.mutate("retry")} disabled={run.isPending}>
            <RotateCcw aria-hidden="true" />Try again
          </Button>
        ) : null}
        {mission.canRequestChanges ? <ChangeRequestDialog mission={mission} /> : null}
        {mission.phase === "paused" && !budgetPause && !ownLimit ? (
          <Button variant="orq" className="min-h-11" onClick={() => run.mutate("resume")} disabled={run.isPending}>Resume</Button>
        ) : null}
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" className="min-h-11" disabled={run.isPending}>Cancel request</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Cancel this request?</AlertDialogTitle>
              <AlertDialogDescription>
                Your team stops working on it and any steps not yet done are cancelled. Spending already recorded stays. You can't restart a cancelled request, but you can send a new one.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep working</AlertDialogCancel>
              <AlertDialogAction onClick={() => run.mutate("cancel")}>Cancel request</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
      {run.isError ? <p role="alert" className="text-sm text-orq-danger">Nothing changed: {errorText(run.error)}</p> : null}
      {ownLimit ? <RaiseLimit mission={mission} /> : null}
    </div>
  );
}


/** Approve or decline what planning is waiting on, right here. */
function RequirementDecision({ mission, approvalId }: { mission: MissionView; approvalId: string }) {
  const queryClient = useQueryClient();
  const decide = useMutation({
    mutationFn: (approve: boolean) => (approve
      ? approvalsApi.approve(approvalId)
      : approvalsApi.reject(approvalId, "Declined from the request page")),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.missions.detail(mission.companyId, mission.id) }),
  });
  if (decide.isSuccess) return <p className="mt-1 text-sm text-orq-ink-muted">{decide.variables ? "Approved." : "Declined."}</p>;
  return (
    <span className="mt-2 flex flex-wrap items-center gap-2">
      <Button size="sm" variant="orq" className="min-h-11" disabled={decide.isPending} onClick={() => decide.mutate(true)}>Approve</Button>
      <Button size="sm" variant="outline" className="min-h-11" disabled={decide.isPending} onClick={() => decide.mutate(false)}>Decline</Button>
      {decide.isError ? <span role="alert" className="text-sm text-orq-danger">Nothing changed: {errorText(decide.error)}</span> : null}
    </span>
  );
}

function AttentionBanner({ mission }: { mission: MissionView }) {
  const reason = attentionReason(mission);
  if (!reason) return null;
  return (
    <div role="status" className="flex gap-3 rounded-2xl bg-orq-warn-soft p-4 sm:p-5">
      <Hand className="mt-0.5 size-5 shrink-0 text-orq-warn" aria-hidden="true" />
      <div className="space-y-1">
        <p className="text-base font-semibold text-orq-ink">Needs you</p>
        <p className="text-base text-orq-ink">{reason}</p>
      </div>
    </div>
  );
}

function RequestBody({ mission }: { mission: MissionView }) {
  const { brief, plan, report } = useRequestDocuments(mission);
  const showResults = mission.phase === "completed" || (mission.terminalAt !== null && mission.execution !== null);
  const showPlan = !!mission.plan && !mission.execution;
  const personRequirements = mission.phase === "awaiting_strategist" ? mission.requirements : [];

  return (
    <div className="space-y-6">
      {showResults ? <ResultsView mission={mission} brief={brief.data ?? null} plan={plan.data ?? null} report={report.data ?? null} /> : null}

      {mission.revision ? (
        <Card title="What changes" id="orq-revision"><RevisionChanges mission={mission} /></Card>
      ) : mission.phase === "replanning" && mission.changeRequest ? (
        <Card title="Updating the plan">
          <p className="text-base text-orq-ink-muted">Your Planner is working on these changes. Your team keeps going meanwhile.</p>
          <p className="orq-reading whitespace-pre-wrap rounded-xl bg-orq-surface p-4 text-base text-orq-ink">{mission.changeRequest}</p>
        </Card>
      ) : null}

      {mission.openInteraction ? (
        <Card title={mission.phase === "awaiting_approval" ? (mission.revision ? "Approve the changes" : "Approve the plan") : "A few questions"} id="orq-decision">
          <p className="text-sm text-orq-ink-muted">
            {mission.phase === "awaiting_approval"
              ? mission.revision
                ? "Read what changes above, then approve it or ask for something different. Approving spends nothing and changes nothing yet."
                : "Read the plan below, then approve it or ask for a different one. Approving spends nothing."
              : "Your answers help the Planner get it right."}
          </p>
          <InteractionResolver mission={mission} interactionId={mission.openInteraction.id} />
        </Card>
      ) : null}

      {mission.pendingConfirmations.map((confirmation) => (
        <Card key={confirmation.interactionId} title="Confirm a step" id={`orq-confirm-${confirmation.interactionId}`}>
          <p className="text-sm text-orq-ink-muted">A step of this request waits for your OK before it acts, such as publishing a result.</p>
          <InteractionResolver mission={mission} interactionId={confirmation.interactionId} issueId={confirmation.issueId} />
        </Card>
      ))}

      {mission.phase === "approved" ? (
        <Card title={mission.revisionPending ? "Ready to apply" : "Ready to start"} id="orq-start">
          <p className="text-base text-orq-ink-muted">
            {mission.revisionPending
              ? "Your changes are approved. Check the spending limit and apply them when you're ready. Until then your team keeps working on the current plan."
              : "Your plan is approved. Set a spending limit and start when you're ready."}
          </p>
          <StartWorkDialog mission={mission} />
        </Card>
      ) : null}

      {personRequirements.length ? (
        <Card title="Before planning can start">
          <ul className="list-disc space-y-1.5 pl-5 text-base text-orq-ink">
            {personRequirements.map((requirement) => (
              <li key={requirement.code}>
                {REQUIREMENT_COPY[requirement.code] ?? "Your Planner needs attention."}
                {requirement.approvalId ? <RequirementDecision mission={mission} approvalId={requirement.approvalId} /> : null}
              </li>
            ))}
          </ul>
        </Card>
      ) : null}

      {mission.execution && !showResults ? (
        <>
          <Card title="Progress"><StepList mission={mission} /></Card>
          {mission.team.length ? <Card title="Your team"><TeamList mission={mission} /></Card> : null}
        </>
      ) : null}

      {showPlan ? (
        <Card title="The plan">
          {plan.isLoading ? <Skeleton className="h-40" /> : <PlanReview mission={mission} plan={plan.data ?? null} />}
        </Card>
      ) : null}

      {mission.brief ? (
        <Card title="What we understood">
          {brief.isLoading ? <Skeleton className="h-24" /> : brief.data ? <BriefSummary brief={brief.data} /> : (
            <p className="text-sm text-orq-ink-muted">The summary couldn't be loaded. The full brief is on the request's task.</p>
          )}
        </Card>
      ) : !mission.terminalAt ? (
        <Card title="What we understood">
          <p className="text-base text-orq-ink-muted">Your Planner is reading your request. A summary appears here when it's ready.</p>
        </Card>
      ) : null}

      {mission.execution && showResults ? (
        <Card title="Steps"><StepList mission={mission} /></Card>
      ) : null}

      <Card title="Spending"><SpendMeter mission={mission} /></Card>
    </div>
  );
}

export function OrqestraRequest() {
  const { missionId } = useParams<{ missionId: string }>();
  const { companyId: selectedCompanyId } = useWorkspace();
  const missionQuery = useQuery({
    queryKey: queryKeys.missions.detail(selectedCompanyId ?? "", missionId ?? ""),
    queryFn: () => missionsApi.get(selectedCompanyId!, missionId!),
    enabled: !!selectedCompanyId && !!missionId,
    refetchInterval: (query) => (query.state.data && query.state.data.terminalAt === null ? LIVE_REFRESH_MS : false),
  });
  const view = useQueryView(missionQuery);
  const mission = missionQuery.data;
  const [promptOpen, setPromptOpen] = useState(false);

  let content: React.ReactNode;
  if (missionQuery.isLoading || view.kind === "reconnecting") content = <PageSkeleton variant="detail" />;
  else if (view.kind === "error" || !mission) {
    content = <QueryErrorState size="page" error={view.kind === "error" ? view.error : null} action="load this request" onRetry={view.retry} retrying={view.isFetching} />;
  } else {
    content = (
      <div className="space-y-8">
        <header className="space-y-5">
          <div className="flex flex-wrap items-center gap-3">
            <StatusPill status={requestStatus(mission)} />
            <span className="text-sm text-orq-ink-muted">{phaseHeadline(mission)}</span>
          </div>
          <h1 className="orq-display text-3xl font-semibold text-orq-ink">{mission.title}</h1>
          <Rounds mission={mission} />
          <Collapsible open={promptOpen} onOpenChange={setPromptOpen}>
            <CollapsibleTrigger className="orq-focus group inline-flex min-h-11 items-center gap-1 rounded-md text-sm text-orq-ink-muted hover:text-orq-ink">
              Your request
              <ChevronDown className="size-4 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <p className="orq-reading whitespace-pre-wrap rounded-xl bg-orq-raised p-4 text-base text-orq-ink">{mission.prompt}</p>
            </CollapsibleContent>
          </Collapsible>
          <Journey mission={mission} />
        </header>

        <AttentionBanner mission={mission} />
        {mission.stop && mission.terminalAt ? (
          <p className="rounded-xl border border-orq-border bg-orq-raised p-4 text-base text-orq-ink">{STOP_COPY[mission.stop.code]}</p>
        ) : null}

        <RequestBody mission={mission} />

        <footer className="border-t border-orq-border pt-6">
          <RequestActions mission={mission} />
        </footer>
      </div>
    );
  }

  return (
    <OrqestraFrame title={mission?.title ?? "Request"}>
      {content}
    </OrqestraFrame>
  );
}
