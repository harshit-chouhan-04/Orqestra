import { useId, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "react-router-dom";
import {
  PROBLEM_REPORT_KINDS, PROBLEM_REPORT_MESSAGE_MAX, PROBLEM_REPORT_MESSAGE_MIN,
  type MissionView, type MyProblemReport, type ProblemReportKind,
} from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@paperclipai/ui-kit/dialog";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { Textarea } from "@paperclipai/ui-kit/textarea";
import { ApiError } from "../api/client";
import { problemReportsApi } from "../api/problemReports";
import { useWorkspace } from "../context/WorkspaceContext";
import { openRequestId, PROBLEM_KIND_LABEL, PROBLEM_STATUS_LABEL, reportPage } from "../lib/problemReports";
import { queryKeys } from "../lib/queryKeys";
import { timeAgo } from "../lib/timeAgo";
import { cn } from "../lib/utils";
import { orqFieldInput, orqFieldLabel } from "./orqForm";
import { QueryErrorState, useQueryView } from "./QueryView";

function sendErrorText(error: unknown): string {
  if (error instanceof ApiError && error.status === 429) return error.message;
  if (error instanceof ApiError && error.status === 404) return "Not sent: the request this is about can't be found. Leave it out and try again.";
  return "Not sent. Your report is still here. Check your connection and try again.";
}

/** What the person has written so far. Closing the dialog keeps it until it is sent. */
interface Draft { kind: ProblemReportKind | ""; message: string }
const EMPTY: Draft = { kind: "", message: "" };

/**
 * A button that opens the report form. The form says what is sent besides the
 * words: the kind of page and, unless left out, the request that is open.
 * Someone who can only view a workspace cannot send one, so sees no button.
 */
export function ReportProblem({ children, className, onOpen }: { children: ReactNode; className?: string; onOpen?: () => void }) {
  const { companyId, role } = useWorkspace();
  const { pathname } = useLocation();
  const queryClient = useQueryClient();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY);
  const [withRequest, setWithRequest] = useState(true);
  const [checked, setChecked] = useState(false);

  const missionId = openRequestId(pathname);
  // Only a request that loaded can be named: the server refuses any other.
  const mission = missionId ? queryClient.getQueryData<MissionView>(queryKeys.missions.detail(companyId, missionId)) : undefined;

  const send = useMutation({
    mutationFn: (kind: ProblemReportKind) => problemReportsApi.create(companyId, {
      kind,
      message: draft.message.trim(),
      ...(mission && withRequest ? { missionId: mission.id } : {}),
      page: reportPage(pathname),
    }),
    onSuccess: () => {
      setDraft(EMPTY);
      setChecked(false);
      void queryClient.invalidateQueries({ queryKey: queryKeys.problemReports(companyId) });
    },
  });

  if (role === "viewer") return null;
  const kindError = draft.kind ? null : "Choose what it's about.";
  const messageError = draft.message.trim().length < PROBLEM_REPORT_MESSAGE_MIN ? "Say a little more, at least 10 characters." : null;

  function change(next: boolean) {
    if (send.isPending) return;
    if (next) {
      send.reset();
      setWithRequest(true);
      setChecked(false);
      onOpen?.();
    }
    setOpen(next);
  }

  return (
    <>
      <button type="button" className={className} onClick={() => change(true)}>{children}</button>
      <Dialog open={open} onOpenChange={change}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
          {send.isSuccess ? (
            <div className="space-y-4">
              <DialogHeader>
                <DialogTitle>Report sent</DialogTitle>
                <DialogDescription role="status">
                  Thank you. Follow it, and read any answer, in <Link to="/settings#reports" onClick={() => setOpen(false)} className="orq-focus text-orq-accent underline">Your reports</Link> in Settings.
                </DialogDescription>
              </DialogHeader>
              <DialogFooter><Button type="button" onClick={() => setOpen(false)}>Done</Button></DialogFooter>
            </div>
          ) : (
            <form
              className="space-y-4"
              noValidate
              onSubmit={(event) => {
                event.preventDefault();
                setChecked(true);
                if (draft.kind && !messageError && !send.isPending) send.mutate(draft.kind);
              }}
            >
              <DialogHeader>
                <DialogTitle>Report a problem</DialogTitle>
                <DialogDescription>This goes to the people who run Orqestra, not to your AI team.</DialogDescription>
              </DialogHeader>
              <div className="space-y-1.5">
                <label htmlFor={`${id}-kind`} className={orqFieldLabel}>What is it about?</label>
                <select
                  id={`${id}-kind`}
                  value={draft.kind}
                  onChange={(event) => setDraft({ ...draft, kind: event.target.value as Draft["kind"] })}
                  aria-invalid={checked && kindError ? true : undefined}
                  aria-describedby={checked && kindError ? `${id}-kind-error` : undefined}
                  className={cn(orqFieldInput, "w-full border")}
                >
                  <option value="" disabled>Choose one</option>
                  {PROBLEM_REPORT_KINDS.map((kind) => <option key={kind} value={kind}>{PROBLEM_KIND_LABEL[kind]}</option>)}
                </select>
                {checked && kindError ? <p id={`${id}-kind-error`} className="text-sm text-orq-danger">{kindError}</p> : null}
              </div>
              <div className="space-y-1.5">
                <label htmlFor={`${id}-message`} className={orqFieldLabel}>What happened?</label>
                <Textarea
                  id={`${id}-message`}
                  value={draft.message}
                  onChange={(event) => setDraft({ ...draft, message: event.target.value })}
                  rows={5}
                  maxLength={PROBLEM_REPORT_MESSAGE_MAX}
                  aria-invalid={checked && messageError ? true : undefined}
                  aria-describedby={`${id}-message-help`}
                  className={cn(orqFieldInput, "h-auto max-h-60 min-h-32 py-2.5")}
                />
                <p id={`${id}-message-help`} className={cn("text-sm", checked && messageError ? "text-orq-danger" : "text-orq-ink-muted")}>
                  {checked && messageError ? messageError : "Don't include passwords, keys or card details."}
                </p>
              </div>
              <div className="space-y-1 border-t border-orq-border pt-3 text-sm text-orq-ink-muted">
                <p>We also receive your name, your workspace, which page you're on and Orqestra's version.</p>
                {mission ? (
                  <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-orq-ink">
                    <input type="checkbox" checked={withRequest} onChange={(event) => setWithRequest(event.target.checked)} className="orq-focus size-4.5 shrink-0 accent-orq-accent" />
                    <span className="min-w-0">Say it's about “{mission.title}”. Only a reference is sent, not its contents.</span>
                  </label>
                ) : null}
              </div>
              {send.isError ? <p role="alert" className="text-sm text-orq-danger">{sendErrorText(send.error)}</p> : null}
              <DialogFooter>
                <Button type="button" variant="ghost" className="min-h-11" onClick={() => change(false)} disabled={send.isPending}>Cancel</Button>
                <Button type="submit" className="min-h-11" disabled={send.isPending}>{send.isPending ? "Sending…" : "Send report"}</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function Report({ report }: { report: MyProblemReport }) {
  return (
    <li className="space-y-2 border-t border-orq-border py-4">
      <p className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="text-base font-medium text-orq-ink">{PROBLEM_KIND_LABEL[report.kind]}</span>
        <span className="text-sm text-orq-ink-muted">{PROBLEM_STATUS_LABEL[report.status]} · {timeAgo(report.createdAt)}</span>
      </p>
      <p className="whitespace-pre-wrap break-words text-sm text-orq-ink-soft">{report.message}</p>
      {report.missionId ? <Link to={`/work/${report.missionId}`} className="orq-focus inline-block text-sm text-orq-accent hover:underline">Open the request</Link> : null}
      {report.answer ? (
        <div className="border-l-2 border-orq-accent pl-3.5">
          <p className="text-sm font-semibold text-orq-ink">Answer from Orqestra</p>
          <p className="whitespace-pre-wrap break-words text-sm text-orq-ink-soft">{report.answer}</p>
        </div>
      ) : null}
    </li>
  );
}

/** Settings → Your reports: what this person sent from this workspace, and the answers. */
export function MyReports() {
  const { companyId } = useWorkspace();
  const query = useQuery({ queryKey: queryKeys.problemReports(companyId), queryFn: () => problemReportsApi.mine(companyId) });
  const view = useQueryView(query);
  if (query.isLoading) return <Skeleton className="h-16 rounded-none" />;
  if (view.kind === "error") return <QueryErrorState error={view.error} action="load your reports" onRetry={view.retry} retrying={view.isFetching} />;
  const items = query.data?.items ?? [];
  if (!items.length) return <p className="text-sm text-orq-ink-muted">You haven't reported a problem from this workspace.</p>;
  return <ul aria-label="Your reports">{items.map((report) => <Report key={report.id} report={report} />)}</ul>;
}
