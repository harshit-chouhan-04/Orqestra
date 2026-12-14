import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { PROBLEM_REPORT_ANSWER_MAX, type AdminProblemReportDetail, type UpdateProblemReport } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { problemReportStatusBadge, sentenceCase } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useParams } from "@/lib/router";
import { formatDateTime } from "@/lib/utils";
import { ResourceAuditLog } from "./AdminAudit";
import { ReporterLink } from "./AdminProblemReports";
import { WorkspaceLink } from "./AdminRequests";
import { DetailSection, OverviewItem } from "./AdminUserDetail";
import { Muted, PageError } from "./admin-money";

function useUpdateReport(id: string, onDone?: () => void) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateProblemReport) => instanceAdminApi.updateProblemReport(id, body),
    onSuccess: async (report) => {
      queryClient.setQueryData(queryKeys.instanceAdmin.problemReport(id), report);
      onDone?.();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.problemReportsAll }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.problemReportSummary }),
        queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.auditAll }),
      ]);
    },
    // Someone else changed it first: show what it is now.
    onError: (error) => {
      if (error instanceof ApiError && error.status === 409) void queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.problemReport(id) });
    },
  });
}

function CloseReportDialog({ report, onClose }: { report: AdminProblemReportDetail; onClose: () => void }) {
  const id = useId();
  const [answer, setAnswer] = useState("");
  const update = useUpdateReport(report.id, onClose);
  const text = answer.trim();
  const closable = report.status !== "closed";
  return (
    <Dialog open onOpenChange={(open) => { if (!open && !update.isPending) onClose(); }}>
      <DialogContent>
        <form className="space-y-4" onSubmit={(event) => {
          event.preventDefault();
          if (closable) update.mutate({ expectedStatus: report.status, status: "closed", ...(text ? { answer: text } : {}) });
        }}>
          <DialogHeader>
            <DialogTitle>Close this report</DialogTitle>
            <DialogDescription>
              {report.reporter.name || "The person who sent it"} sees your answer in their settings, without your name. They can't reply to it.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={id}>Answer (optional)</Label>
            <Textarea id={id} rows={5} value={answer} maxLength={PROBLEM_REPORT_ANSWER_MAX} onChange={(event) => setAnswer(event.target.value)} />
            <p className="text-xs text-muted-foreground">
              {report.answer ? "Leave it empty to keep the earlier answer." : "Leave it empty to close the report without an answer."}
            </p>
          </div>
          {update.error ? <p role="alert" className="text-sm text-destructive">{describeError(update.error).body}</p> : null}
          <DialogFooter className="sm:items-center sm:justify-between">
            <Button type="button" variant="ghost" onClick={onClose} disabled={update.isPending}>Cancel</Button>
            <Button type="submit" disabled={update.isPending || !closable}>{update.isPending ? "Closing…" : text ? "Answer and close" : "Close report"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Report({ report }: { report: AdminProblemReportDetail }) {
  const { can } = useAdminPermissions();
  const [closing, setClosing] = useState(false);
  const move = useUpdateReport(report.id);
  const canManage = can("admin.support.manage");
  return (
    <>
      <ResourceHeader
        title={`Problem report: ${sentenceCase(report.kind)}`}
        resourceId={report.id}
        description={<>Sent by <ReporterLink reporter={report.reporter} linked={can("admin.users.read")} /> on {formatDateTime(report.createdAt)}</>}
        status={problemReportStatusBadge(report.status)}
        actions={canManage ? (
          <>
            {report.status === "closed" ? null : <Button onClick={() => setClosing(true)}>Answer or close</Button>}
            {report.status === "in_progress" ? null : (
              <Button variant="outline" disabled={move.isPending} onClick={() => move.mutate({ expectedStatus: report.status, status: "in_progress" })}>
                {report.status === "new" ? "Start looking" : "Reopen"}
              </Button>
            )}
          </>
        ) : undefined}
      />
      {move.error ? <p role="alert" className="text-sm text-destructive">{describeError(move.error).body}</p> : null}

      <DetailSection title="What they wrote">
        <p className="whitespace-pre-wrap break-words rounded-md border border-border p-4 text-sm">{report.message}</p>
      </DetailSection>

      <DetailSection title="Answer">
        {report.answer ? (
          <>
            <p className="whitespace-pre-wrap break-words rounded-md border border-border p-4 text-sm">{report.answer}</p>
            {report.answeredAt ? <p className="text-xs text-muted-foreground">Sent {formatDateTime(report.answeredAt)}</p> : null}
          </>
        ) : <p className="text-sm text-muted-foreground">Not answered.</p>}
      </DetailSection>

      <DetailSection title="Details">
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <OverviewItem label="Workspace"><WorkspaceLink companyId={report.companyId} name={report.companyName} linked={can("admin.workspaces.read")} /></OverviewItem>
          <OverviewItem label="Request">
            {!report.missionId ? <Muted>None named</Muted>
              : can("admin.runs.read") ? <Link to={`/admin/requests/${encodeURIComponent(report.missionId)}`} className="underline-offset-4 hover:underline">Open the request's status</Link>
              : <span className="font-mono">{report.missionId}</span>}
          </OverviewItem>
          <OverviewItem label="Page in the app">{report.page ? <span className="font-mono">{report.page}</span> : <Muted>Not sent</Muted>}</OverviewItem>
          <OverviewItem label="Version"><span className="font-mono">{report.appVersion}</span></OverviewItem>
          <OverviewItem label="Closed">{report.closedAt ? <span className="font-mono">{formatDateTime(report.closedAt)}</span> : <Muted>Not closed</Muted>}</OverviewItem>
        </dl>
      </DetailSection>

      {can("admin.audit.read") ? (
        <DetailSection title="Audit"><ResourceAuditLog targetType="problem_report" targetId={report.id} label="Admin actions on this report" /></DetailSection>
      ) : null}
      {closing ? <CloseReportDialog report={report} onClose={() => setClosing(false)} /> : null}
    </>
  );
}

/** People → Problem reports → one report: what the person wrote, and the answer they get. */
export function AdminProblemReportDetailPage() {
  const { reportId = "" } = useParams<{ reportId: string }>();
  const report = useQuery({
    queryKey: queryKeys.instanceAdmin.problemReport(reportId),
    queryFn: () => instanceAdminApi.problemReport(reportId),
    enabled: !!reportId,
  });
  if (report.isLoading) return <Skeleton className="h-64 w-full" />;
  if (report.isError || !report.data) {
    return <PageError error={report.error} action="load this report" backTo="/admin/problem-reports" backLabel="Back to problem reports" onRetry={() => report.refetch()} />;
  }
  return <Report key={report.data.id} report={report.data} />;
}
