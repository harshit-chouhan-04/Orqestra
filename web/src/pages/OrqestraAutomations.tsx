import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, MessageSquare, Pause, Play, Trash2, Zap } from "lucide-react";
import { Link, useNavigate, useParams } from "react-router-dom";
import type { DesignerAutomationView } from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@paperclipai/ui-kit/alert-dialog";
import { appNames, automationErrorText, automationsApi } from "../api/automations";
import { AutomationStatePill, AutomationSteps } from "../components/Automation";
import { EmptyState } from "../components/EmptyState";
import { OrqestraFrame } from "../components/OrqestraFrame";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { useWorkspace } from "../context/WorkspaceContext";
import { estimateText, formatWhen, runStatusText, scheduleText } from "../lib/automations";
import { queryKeys } from "../lib/queryKeys";

function lastRunText(automation: DesignerAutomationView): string {
  if (!automation.lastRun) return "Hasn't run yet";
  return `${runStatusText(automation.lastRun.status)} · ${formatWhen(automation.lastRun.completedAt ?? automation.lastRun.triggeredAt)}`;
}

/** The automations people set up in chat, and one automation with its runs. */
export function OrqestraAutomations() {
  const { automationId } = useParams<{ automationId?: string }>();
  return (
    <OrqestraFrame title="Automations">
      {automationId ? <AutomationDetail key={automationId} automationId={automationId} /> : <AutomationList />}
    </OrqestraFrame>
  );
}

function AutomationList() {
  const { companyId } = useWorkspace();
  const navigate = useNavigate();
  const list = useQuery({ queryKey: queryKeys.automations.list(companyId), queryFn: () => automationsApi.list(companyId) });
  const view = useQueryView(list);
  if (view.kind === "error") return <QueryErrorState error={view.error} size="page" action="load automations" onRetry={view.retry} retrying={view.isFetching} />;
  if (view.kind !== "ready") return <PageSkeleton variant="list" />;
  return (
    <section className="space-y-6">
      <div className="space-y-2 pt-2">
        <h1 className="orq-display text-3xl font-semibold text-orq-ink">Automations</h1>
        <p className="orq-reading max-w-prose text-base text-orq-ink-muted">
          Work that repeats, set up with the Designer in Chat. Each run posts its result in the chat it came from.
        </p>
      </div>
      {view.data!.length === 0 ? (
        <EmptyState icon={Zap} message="Nothing set up yet. Tell the Designer about work you do again and again, and it drafts an automation for you to approve." action="Open Chat" onAction={() => navigate("/chat")} />
      ) : (
        <ul className="space-y-3">
          {view.data!.map((automation) => (
            <li key={automation.id}>
              <Link
                to={`/automations/${automation.id}`}
                className="orq-focus block space-y-2 rounded-2xl border border-orq-border bg-orq-raised p-4 transition-colors hover:border-orq-accent"
              >
                <div className="flex items-start justify-between gap-3">
                  <h2 className="text-base font-semibold text-orq-ink">{automation.name}</h2>
                  <AutomationStatePill state={automation.state} />
                </div>
                <p className="text-sm text-orq-ink-muted">
                  {automation.draft ? scheduleText(automation.draft.trigger) : null}
                  {automation.nextRunAt ? ` · Next run ${formatWhen(automation.nextRunAt)}` : null}
                </p>
                <p className="text-sm text-orq-ink-muted">Last run: {lastRunText(automation)}</p>
                {automation.pausedReason === "credits_exhausted" ? <p className="text-sm text-orq-warn">Paused because your credits ran out.</p> : null}
                {automation.missingApps.length ? <p className="text-sm text-orq-warn">Needs {appNames(automation.missingApps)} connected.</p> : null}
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function AutomationDetail({ automationId }: { automationId: string }) {
  const { companyId } = useWorkspace();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [deleting, setDeleting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const detailKey = queryKeys.automations.detail(companyId, automationId);
  const detail = useQuery({
    queryKey: detailKey,
    queryFn: () => automationsApi.get(companyId, automationId),
    refetchInterval: (query) => (["issue_created", "received"].includes(query.state.data?.lastRun?.status ?? "") ? 5_000 : false),
  });
  const view = useQueryView(detail);
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: detailKey }),
    queryClient.invalidateQueries({ queryKey: queryKeys.automations.list(companyId) }),
  ]);
  const action = useMutation({
    mutationFn: async (kind: "run" | "pause" | "resume" | "approve") => {
      const automation = detail.data!;
      if (kind === "approve") return automationsApi.approveDraft(companyId, automation.conversationId!, automation.draftMessageId!);
      return automationsApi[kind](companyId, automationId);
    },
    onSuccess: (_result, kind) => {
      setNotice(kind === "run" ? "Running it now. The result shows in its chat when it's done." : null);
      void refresh();
    },
  });
  const remove = useMutation({
    mutationFn: () => automationsApi.remove(companyId, automationId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.automations.list(companyId) });
      navigate("/automations", { replace: true });
    },
  });

  if (view.kind === "error") return <QueryErrorState error={view.error} size="page" action="open this automation" onRetry={view.retry} retrying={view.isFetching} />;
  if (view.kind !== "ready") return <PageSkeleton variant="detail" />;
  const automation = detail.data!;
  const draft = automation.draft;
  const busy = action.isPending || remove.isPending;
  const blocked = automation.missingApps.length > 0;

  return (
    <section className="space-y-6">
      <header className="space-y-3 border-b border-orq-border pb-4">
        <Link to="/automations" className="orq-focus inline-flex min-h-11 items-center gap-1.5 text-sm text-orq-ink-muted hover:text-orq-ink">
          <ArrowLeft className="size-4" aria-hidden="true" />All automations
        </Link>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-1">
            <h1 className="orq-display text-2xl font-semibold text-orq-ink">{automation.name}</h1>
            {draft ? <p className="orq-reading text-base text-orq-ink-muted">{draft.summary}</p> : null}
          </div>
          <AutomationStatePill state={automation.state} />
        </div>
        {automation.canManage ? (
          <div className="flex flex-wrap gap-2">
            {automation.state === "tried" && automation.conversationId && automation.draftMessageId ? (
              <Button variant="orq" className="min-h-11" disabled={busy || blocked} onClick={() => action.mutate("approve")}>
                <CheckCircle2 aria-hidden="true" />Approve
              </Button>
            ) : null}
            <Button variant="outline" className="min-h-11" disabled={busy || blocked} onClick={() => action.mutate("run")}>
              <Play aria-hidden="true" />Run now
            </Button>
            {automation.state === "active" ? (
              <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => action.mutate("pause")}>
                <Pause aria-hidden="true" />Pause
              </Button>
            ) : null}
            {automation.state === "paused" ? (
              <Button variant="outline" className="min-h-11" disabled={busy || blocked} onClick={() => action.mutate("resume")}>
                <Play aria-hidden="true" />Resume
              </Button>
            ) : null}
            <Button variant="ghost" className="min-h-11 text-orq-danger" disabled={busy} onClick={() => { remove.reset(); setDeleting(true); }}>
              <Trash2 aria-hidden="true" />Delete
            </Button>
          </div>
        ) : (
          <p className="text-sm text-orq-ink-muted">Only the person who set it up, or a team owner or admin, can change it.</p>
        )}
        {action.isError ? <p role="alert" className="text-sm text-orq-warn">{automationErrorText(action.error)}</p> : null}
        {notice && !action.isError ? <p role="status" className="text-sm text-orq-ink-muted">{notice}</p> : null}
        {automation.pausedReason === "credits_exhausted" ? (
          <p className="text-sm text-orq-warn">Paused because your credits ran out. Add credits, then resume it.</p>
        ) : null}
        {blocked ? <p className="text-sm text-orq-warn">Connect {appNames(automation.missingApps)} to run it. Connecting apps is coming soon.</p> : null}
      </header>

      {draft ? (
        <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-orq-ink-muted">When</dt>
          <dd className="text-orq-ink">{scheduleText(draft.trigger)}{automation.nextRunAt ? ` · Next run ${formatWhen(automation.nextRunAt)}` : null}</dd>
          <dt className="text-orq-ink-muted">Cost</dt>
          <dd className="text-orq-ink">{estimateText(draft.estimate)}</dd>
          {automation.conversationId ? (
            <>
              <dt className="text-orq-ink-muted">Results</dt>
              <dd>
                <Link to={`/chat/${automation.conversationId}`} className="orq-focus inline-flex items-center gap-1.5 text-orq-accent underline-offset-4 hover:underline">
                  <MessageSquare className="size-4" aria-hidden="true" />In the chat it came from
                </Link>
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}

      {draft ? (
        <div className="space-y-3">
          <h2 className="text-base font-semibold text-orq-ink">Steps</h2>
          <AutomationSteps draft={draft} />
        </div>
      ) : null}

      <div className="space-y-3">
        <h2 className="text-base font-semibold text-orq-ink">Recent runs</h2>
        {automation.runs.length === 0 ? (
          <p className="text-sm text-orq-ink-muted">It hasn't run yet.</p>
        ) : (
          <ul className="divide-y divide-orq-border rounded-2xl border border-orq-border">
            {automation.runs.map((run) => (
              <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm">
                <span className="text-orq-ink">{runStatusText(run.status)}</span>
                <span className="text-orq-ink-muted">{formatWhen(run.completedAt ?? run.triggeredAt)}</span>
                {run.failureReason ? <span className="w-full text-orq-ink-muted">{run.failureReason}</span> : null}
              </li>
            ))}
          </ul>
        )}
      </div>

      <AlertDialog open={deleting} onOpenChange={(open) => { if (!remove.isPending) setDeleting(open); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{automation.name}”?</AlertDialogTitle>
            <AlertDialogDescription>It stops running. Results already in the chat stay there.</AlertDialogDescription>
          </AlertDialogHeader>
          {remove.isError ? <p role="alert" className="text-sm text-orq-danger">{automationErrorText(remove.error)}</p> : null}
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <Button variant="destructive" className="min-h-11" disabled={remove.isPending} onClick={() => remove.mutate()}>
              {remove.isPending ? "Deleting…" : "Delete automation"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
