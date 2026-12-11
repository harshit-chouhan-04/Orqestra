import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, CheckCircle2, CirclePause, Clock, Play, Zap } from "lucide-react";
import { Link } from "react-router-dom";
import type {
  AutomationDraftView,
  DesignerAutomationState,
  DesignerAutomationView,
  DesignerMessageView,
} from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { automationErrorText, automationsApi } from "../api/automations";
import { ConnectAppButton, useApps } from "./ConnectApp";
import { useWorkspace } from "../context/WorkspaceContext";
import { AUTOMATION_STATE_LABEL, estimateText, scheduleText } from "../lib/automations";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";

const STATE_TONE: Record<DesignerAutomationState, string> = {
  tried: "bg-orq-surface text-orq-ink-muted border border-orq-border",
  active: "bg-orq-success-soft text-orq-success",
  paused: "bg-orq-warn-soft text-orq-warn",
  archived: "bg-orq-surface text-orq-ink-muted border border-orq-border",
};
const STATE_ICON = { tried: Clock, active: CheckCircle2, paused: CirclePause, archived: Clock } as const;

/** An automation's state: icon plus words, never color alone. */
export function AutomationStatePill({ state, className }: { state: DesignerAutomationState; className?: string }) {
  const Icon = STATE_ICON[state];
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", STATE_TONE[state], className)}>
      <Icon className="size-3.5" aria-hidden="true" />
      {AUTOMATION_STATE_LABEL[state]}
    </span>
  );
}

/** The steps of a draft, each with the apps it uses. */
export function AutomationSteps({ draft }: { draft: AutomationDraftView | DesignerAutomationView["draft"] }) {
  if (!draft) return null;
  return (
    <ol className="space-y-2">
      {draft.steps.map((step, index) => (
        <li key={index} className="flex gap-3">
          <span aria-hidden="true" className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-orq-accent-soft text-xs font-medium text-orq-accent">{index + 1}</span>
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-medium text-orq-ink">{step.title}</p>
            {step.apps.length ? (
              <ul aria-label="Apps" className="flex flex-wrap gap-1.5">
                {step.apps.map((app) => (
                  <li key={app.slug ?? app.name} className="rounded-full border border-orq-border px-2 py-0.5 text-xs text-orq-ink-muted">
                    {app.name}{app.slug ? null : <span className="text-orq-warn"> · not on Orqestra</span>}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </li>
      ))}
    </ol>
  );
}

/** The catalog apps a draft's steps name, once each. */
export function draftAppSlugs(draft: AutomationDraftView): string[] {
  return [...new Set(draft.steps.flatMap((step) => step.apps.map((app) => app.slug).filter((slug): slug is string => Boolean(slug))))];
}

/**
 * The apps a draft needs that the workspace hasn't connected (or that need
 * signing in again), with a way to connect each, or who to ask.
 */
function DraftAppsToConnect({ draft }: { draft: AutomationDraftView }) {
  const slugs = draftAppSlugs(draft);
  const appsQuery = useApps(slugs.length > 0);
  if (!slugs.length || !appsQuery.data) return null;
  const { apps, canManage } = appsQuery.data;
  const missing = slugs
    .map((slug) => apps.find((app) => app.slug === slug))
    .filter((app): app is NonNullable<typeof app> => Boolean(app) && (!app!.connection || app!.connection.needsAttention));
  if (!missing.length) return null;
  return (
    <section aria-label="Apps to connect" className="space-y-2 rounded-xl bg-orq-surface p-3">
      <p className="text-sm text-orq-ink">
        {missing.length === 1 ? `It needs ${missing[0]!.name}.` : `It needs ${missing.map((app) => app.name).join(", ")}.`}
        {canManage ? " Connect it for the workspace first." : " Ask a team owner or admin to connect it."}
      </p>
      {canManage ? (
        <div className="flex flex-wrap gap-3">
          {missing.map((app) => app.method
            ? <ConnectAppButton key={app.slug} app={app} />
            : <p key={app.slug} className="text-sm text-orq-ink-muted">{app.name} isn't available on this Orqestra yet.</p>)}
        </div>
      ) : null}
    </section>
  );
}

/**
 * A draft the Designer proposed, with Try once and Approve. `automation` is
 * the one already made from this draft, if any.
 */
export function DraftCard({ message, conversationId, automation }: {
  message: DesignerMessageView;
  conversationId: string;
  automation: DesignerAutomationView | null;
}) {
  const { companyId } = useWorkspace();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<string | null>(null);
  const draft = message.draft!;
  const replaced = draft.state === "replaced";
  const done = () => void queryClient.invalidateQueries({ queryKey: queryKeys.automations.list(companyId) });
  const tryOnce = useMutation({
    mutationFn: () => automationsApi.tryDraft(companyId, conversationId, message.id),
    onSuccess: () => { setNotice("Running it once now. The result shows in this chat when it's done."); done(); },
  });
  const approve = useMutation({
    mutationFn: () => automationsApi.approveDraft(companyId, conversationId, message.id),
    onSuccess: (made) => {
      setNotice(made.draft?.trigger.kind === "schedule" ? `Approved. It runs ${scheduleText(made.draft.trigger).toLowerCase()}.` : "Approved. Run it from Automations whenever you want.");
      done();
    },
  });
  const error = tryOnce.error ?? approve.error;
  const busy = tryOnce.isPending || approve.isPending;
  const approved = automation !== null && automation.state !== "tried";

  return (
    <li>
      <article
        aria-label={`Automation draft: ${draft.name}`}
        className={cn("space-y-4 rounded-2xl border border-orq-border bg-orq-raised p-4", replaced && "opacity-70")}
      >
        <header className="space-y-1">
          <p className="flex items-center gap-1.5 text-xs font-medium uppercase tracking-wide text-orq-accent">
            <Zap className="size-3.5" aria-hidden="true" />Automation draft
          </p>
          <h3 className="orq-display text-lg font-semibold text-orq-ink">{draft.name}</h3>
          <p className="orq-reading text-sm text-orq-ink-muted">{draft.summary}</p>
        </header>
        <dl className="grid gap-x-4 gap-y-1 text-sm sm:grid-cols-[auto_1fr]">
          <dt className="text-orq-ink-muted">When</dt>
          <dd className="text-orq-ink">{scheduleText(draft.trigger)}</dd>
          <dt className="text-orq-ink-muted">Cost</dt>
          <dd className="text-orq-ink">{estimateText(draft.estimate)}</dd>
        </dl>
        <AutomationSteps draft={draft} />
        {!replaced && !approved ? <DraftAppsToConnect draft={draft} /> : null}
        <footer className="space-y-2 border-t border-orq-border pt-3">
          {replaced ? (
            <p className="text-sm text-orq-ink-muted">A newer draft replaced this one.</p>
          ) : approved ? (
            <div className="flex flex-wrap items-center gap-3">
              <AutomationStatePill state={automation.state} />
              <Link to={`/automations/${automation.id}`} className="orq-focus text-sm font-medium text-orq-accent underline-offset-4 hover:underline">Open automation</Link>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" className="min-h-11" disabled={busy} onClick={() => { setNotice(null); approve.reset(); tryOnce.mutate(); }}>
                <Play aria-hidden="true" />{tryOnce.isPending ? "Starting…" : automation ? "Try again" : "Try once"}
              </Button>
              <Button variant="orq" className="min-h-11" disabled={busy} onClick={() => { setNotice(null); tryOnce.reset(); approve.mutate(); }}>
                <CheckCircle2 aria-hidden="true" />{approve.isPending ? "Approving…" : "Approve"}
              </Button>
              {automation ? <Link to={`/automations/${automation.id}`} className="orq-focus text-sm text-orq-accent underline-offset-4 hover:underline">Open automation</Link> : null}
            </div>
          )}
          {error ? <p role="alert" className="text-sm text-orq-warn">{automationErrorText(error)}</p> : null}
          {notice && !error ? <p role="status" className="text-sm text-orq-ink-muted">{notice}</p> : null}
          {!replaced && !approved && !notice && !error ? (
            <p className="text-xs text-orq-ink-muted">Nothing runs until you choose. Try once runs it now without turning it on.</p>
          ) : null}
        </footer>
      </article>
    </li>
  );
}

const OUTCOME = {
  completed: { icon: CheckCircle2, tone: "text-orq-success", label: "Automation run" },
  failed: { icon: AlertTriangle, tone: "text-orq-warn", label: "Automation run didn't finish" },
  credits_exhausted: { icon: CirclePause, tone: "text-orq-warn", label: "Automation paused" },
} as const;

/** One automation run, reported in the chat it came from. */
export function RunResultItem({ message, automation }: { message: DesignerMessageView; automation: DesignerAutomationView | null }) {
  const result = message.runResult;
  const outcome = OUTCOME[result?.outcome ?? "completed"];
  return (
    <li className="space-y-2 border-l-2 border-orq-border pl-4">
      <p className={cn("flex items-center gap-1.5 text-xs font-medium", outcome.tone)}>
        <outcome.icon className="size-3.5" aria-hidden="true" />
        {outcome.label}{automation ? <span className="text-orq-ink-muted"> · {automation.name}</span> : null}
      </p>
      <p className="orq-reading whitespace-pre-wrap text-base text-orq-ink">{message.content}</p>
      {result ? (
        <Link to={`/automations/${result.automationId}`} className="orq-focus inline-block text-sm text-orq-accent underline-offset-4 hover:underline">
          Open automation
        </Link>
      ) : null}
    </li>
  );
}
