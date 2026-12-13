import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { AdminRunDetail, AdminRunEvent } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { AdminReasonDialog } from "@/components/AdminReasonDialog";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { InlineBanner } from "@/components/InlineBanner";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { runStatusBadge, sentenceCase } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";
import { formatCents, formatDateTime, formatNumber, formatTokens } from "@/lib/utils";
import { DetailSection, OverviewItem } from "./AdminUserDetail";
import { WorkspaceLink } from "./AdminRequests";
import { formatRunDuration, shortId } from "./admin-work";

type CostLine = AdminRunDetail["costs"][number];

const COST_COLUMNS: readonly DataTableColumn<CostLine>[] = [
  { id: "provider", header: "Provider", hideable: false, cell: (row) => row.provider },
  { id: "model", header: "Model", mono: true, cell: (row) => row.model },
  { id: "input", header: "Input tokens", align: "end", mono: true, cell: (row) => formatTokens(row.inputTokens) },
  { id: "output", header: "Output tokens", align: "end", mono: true, cell: (row) => formatTokens(row.outputTokens) },
  { id: "cost", header: "AI cost", align: "end", mono: true, cell: (row) => formatCents(row.costCents) },
];

const EVENT_COLUMNS: readonly DataTableColumn<AdminRunEvent>[] = [
  { id: "seq", header: "#", mono: true, hideable: false, cell: (row) => formatNumber(row.seq) },
  { id: "type", header: "Type", cell: (row) => sentenceCase(row.eventType) },
  { id: "tool", header: "Tool", mono: true, cell: (row) => row.toolName ?? <span className="text-muted-foreground">—</span> },
  { id: "level", header: "Level", cell: (row) => (row.level ? sentenceCase(row.level) : <span className="text-muted-foreground">—</span>) },
  { id: "time", header: "Time", mono: true, cell: (row) => formatDateTime(row.createdAt) },
];

/** Refusal codes the run control routes send, in words. */
export const RUN_CONTROL_REFUSALS: Record<string, string> = {
  run_not_active: "This run has already stopped, so there is nothing to cancel. Refresh to see where it ended.",
  run_not_retryable: "This run can't be retried here. The admin console retries failed runs only; a cancelled or timed-out run is retried from its workspace.",
  run_active: "This run is still queued or running. Cancel it first, or wait for it to stop.",
  agent_missing: "The agent that ran this no longer exists, so there is nothing to retry with.",
  invalid_org_chain: "The agent's reporting chain is broken. Fix it in the workspace before retrying.",
  task_missing: "The task this run worked on no longer exists.",
  task_closed: "The task this run worked on is done or cancelled, so a new run would stop at once. Reopen the task in its workspace first.",
  chat_run: "This run answered a chat message. Chat runs can't be retried from the admin console; the person can send the message again.",
  task_reassigned: "The task this run worked on now belongs to another agent, so retrying here would start the wrong agent.",
};

const STOPPED_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "interrupted"]);

type ControlAction = "cancel" | "retry";
type Notice = { action: "cancel" } | { action: "retry"; newRunId: string } | { action: "retry_skipped"; skipped: string | null };

function RunControlDialog({ run, action, onDone, onClose }: {
  run: AdminRunDetail;
  action: ControlAction;
  onDone: (notice: Notice) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: async (reason: string): Promise<Notice> => {
      if (action === "cancel") {
        await instanceAdminApi.cancelRun(run.id, { reason });
        return { action: "cancel" };
      }
      const result = await instanceAdminApi.retryRun(run.id, { reason });
      if (!result.runId) return { action: "retry_skipped", skipped: result.skipped ?? null };
      return { action: "retry", newRunId: result.runId };
    },
    onSuccess: async (notice) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.run(run.id) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.runsAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.runSummary }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.auditAll }),
      ]);
      onDone(notice);
    },
  });
  const target = `run ${shortId(run.id)} by ${run.agentName}`;
  return (
    <AdminReasonDialog
      title={action === "cancel" ? `Cancel ${target}?` : `Retry ${target}?`}
      description={action === "cancel"
        ? `Stops this run in ${run.companyName} now. Work it already finished stays; anything in progress is dropped.`
        : `Queues a new run for ${run.agentName} in ${run.companyName} with the same task. This run stays as it is.`}
      confirmLabel={action === "cancel" ? "Cancel run" : "Retry run"}
      pendingLabel={action === "cancel" ? "Cancelling…" : "Queuing retry…"}
      destructive={action === "cancel"}
      reasonPlaceholder={action === "cancel" ? "Why this run is being stopped" : "Why this run should start again"}
      isPending={mutation.isPending}
      error={mutation.error}
      codeMessages={RUN_CONTROL_REFUSALS}
      onSubmit={(reason) => mutation.mutate(reason)}
      onClose={onClose}
    />
  );
}

function Timestamp({ at, missing = "—" }: { at: string | null; missing?: string }) {
  return at ? <span className="font-mono">{formatDateTime(at)}</span> : <span className="text-muted-foreground">{missing}</span>;
}

/** Work → Runs → one run: status, timing, cost and events, with cancel and retry. No logs or model output. */
export function AdminRunDetailPage() {
  const { runId = "" } = useParams<{ runId: string }>();
  const { can } = useAdminPermissions();
  const [dialog, setDialog] = useState<ControlAction | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const run = useQuery({
    queryKey: queryKeys.instanceAdmin.run(runId),
    queryFn: () => instanceAdminApi.run(runId),
    enabled: !!runId,
  });
  // A notice belongs to the run it was raised on.
  useEffect(() => { setNotice(null); setDialog(null); }, [runId]);

  if (run.isLoading) return <Skeleton className="h-64 w-full" />;
  if (run.isError || !run.data) {
    const description = describeError(run.error, { action: "load this run" });
    return (
      <div role="alert" className="flex flex-col items-start gap-2 rounded-md border border-border p-4">
        <p className="text-sm font-medium">{description.title}</p>
        <p className="text-sm text-muted-foreground">{description.body}</p>
        <div className="flex gap-2">
          <Button size="sm" variant="outline" onClick={() => run.refetch()}>Try again</Button>
          <Button size="sm" variant="ghost" asChild><Link to="/admin/runs">Back to runs</Link></Button>
        </div>
      </div>
    );
  }

  const detail = run.data;
  const canControl = can("admin.runs.control");
  const stopped = STOPPED_STATUSES.has(detail.status);
  const totalTokens = detail.inputTokens + detail.outputTokens;

  return (
    <>
      <ResourceHeader
        title={`Run by ${detail.agentName}`}
        resourceId={detail.id}
        description={<>In <WorkspaceLink companyId={detail.companyId} name={detail.companyName} linked={can("admin.workspaces.read")} /> · {sentenceCase(detail.invocationSource)}{detail.triggerDetail ? ` (${detail.triggerDetail})` : ""}</>}
        status={runStatusBadge(detail.status)}
        actions={canControl ? (
          <>
            {detail.canRetry ? <Button variant="outline" onClick={() => { setNotice(null); setDialog("retry"); }}>Retry run</Button> : null}
            {detail.canCancel ? <Button variant="destructive" onClick={() => { setNotice(null); setDialog("cancel"); }}>Cancel run</Button> : null}
          </>
        ) : undefined}
      />

      {notice?.action === "retry" ? (
        <InlineBanner
          tone="info"
          title="Retry queued"
          actions={<Button size="sm" variant="outline" asChild><Link to={`/admin/runs/${encodeURIComponent(notice.newRunId)}`}>Open the new run</Link></Button>}
        >
          A new run <span className="font-mono">{shortId(notice.newRunId)}</span> is queued. The reason is in the audit log.
        </InlineBanner>
      ) : null}
      {notice?.action === "retry_skipped" ? (
        <InlineBanner tone="warning" title="No new run started">
          The agent did not start a new run{notice.skipped ? <> (<span className="font-mono">{notice.skipped}</span>)</> : null}. The attempt is in the audit log.
        </InlineBanner>
      ) : null}
      {notice?.action === "cancel" ? (
        <InlineBanner tone="info" title="Cancel requested">
          The run is stopping. Its status updates here once it has stopped; the reason is in the audit log.
        </InlineBanner>
      ) : null}
      {canControl && stopped && !detail.canRetry && detail.retryBlockedReason ? (
        <InlineBanner tone="info" title="Retry isn't available">{RUN_CONTROL_REFUSALS[detail.retryBlockedReason] ?? "This run can't be retried from the admin console."}</InlineBanner>
      ) : null}

      <InlineBanner tone="info" icon={false} compact>
        Logs, prompts and model output are not shown in the admin console. This page shows status, timing, cost, tool names and redacted errors only.
      </InlineBanner>

      <DetailSection title="Overview">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <OverviewItem label="Queued"><Timestamp at={detail.createdAt} /></OverviewItem>
          <OverviewItem label="Started"><Timestamp at={detail.startedAt} missing="Not started" /></OverviewItem>
          <OverviewItem label="Finished"><Timestamp at={detail.finishedAt} missing={stopped ? "—" : "Still going"} /></OverviewItem>
          <OverviewItem label="Duration"><span className="font-mono">{formatRunDuration(detail.durationMs)}</span></OverviewItem>
          <OverviewItem label="Runtime mode">{sentenceCase(detail.runtimeMode)}</OverviewItem>
          <OverviewItem label="Exit code">{detail.exitCode == null ? <span className="text-muted-foreground">—</span> : <span className="font-mono">{detail.exitCode}</span>}</OverviewItem>
          <OverviewItem label="AI cost"><span className="font-mono">{formatCents(detail.costCents)}</span></OverviewItem>
          <OverviewItem label="Tokens">
            <span className="font-mono">{formatTokens(totalTokens)}</span>
            <span className="block font-mono text-xs text-muted-foreground">{formatTokens(detail.inputTokens)} in · {formatTokens(detail.outputTokens)} out</span>
          </OverviewItem>
          <OverviewItem label="Error code">{detail.errorCode ? <span className="font-mono">{detail.errorCode}</span> : <span className="text-muted-foreground">None</span>}</OverviewItem>
          {detail.retryOfRunId ? (
            <OverviewItem label="Retry of">
              <Link to={`/admin/runs/${encodeURIComponent(detail.retryOfRunId)}`} className="font-mono underline-offset-4 hover:underline">{shortId(detail.retryOfRunId)}</Link>
            </OverviewItem>
          ) : null}
          {detail.cancelledBy ? (
            <OverviewItem label="Cancelled by">
              {sentenceCase(detail.cancelledBy.type)}
              {detail.cancelledBy.userId ? <span className="block font-mono text-xs text-muted-foreground">{detail.cancelledBy.userId}</span> : null}
            </OverviewItem>
          ) : null}
          <OverviewItem label="Agent">
            <Link to={`/admin/runs?agentId=${encodeURIComponent(detail.agentId)}`} className="underline-offset-4 hover:underline">{detail.agentName}</Link>
          </OverviewItem>
        </dl>
      </DetailSection>

      {detail.error ? (
        <DetailSection title="Error">
          <pre className="whitespace-pre-wrap break-words rounded-md border border-border bg-muted p-3 font-mono text-xs">{detail.error}</pre>
          <p className="text-xs text-muted-foreground">Secrets are redacted and the message is cut to 500 characters.</p>
        </DetailSection>
      ) : null}

      <DetailSection title="Cost">
        <DataTable
          label="Cost lines"
          columns={COST_COLUMNS}
          rows={detail.costs}
          rowKey={(row) => `${row.provider}-${row.model}`}
          density="compact"
          empty={{ message: "No cost recorded for this run. A run that never called a model costs nothing." }}
        />
      </DetailSection>

      <DetailSection title="Events">
        <DataTable
          label="Run events"
          columns={EVENT_COLUMNS}
          rows={detail.events}
          rowKey={(row) => String(row.seq)}
          density="compact"
          empty={{ message: "No events recorded. Events show here as the run calls tools and changes status." }}
        />
      </DetailSection>

      {dialog ? (
        <RunControlDialog
          run={detail}
          action={dialog}
          onDone={(next) => { setDialog(null); setNotice(next); }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </>
  );
}
