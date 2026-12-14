import { useId, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { ADMIN_REPORT_PERMISSIONS, ADMIN_REPORTS, type AdminReportName, type InstancePermission } from "@paperclipai/shared";
import { instanceAdminApi, type AdminReportFile } from "@/api/instanceAdmin";
import { AdminReasonDialog } from "@/components/AdminReasonDialog";
import { DateRangePicker, dateRangeForPreset, type DateRangeValue } from "@/components/DateRangePicker";
import { InlineBanner } from "@/components/InlineBanner";
import { ResourceHeader } from "@/components/ResourceHeader";
import { Button } from "@/components/ui/button";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { downloadBlob } from "@/lib/download-blob";
import { queryKeys } from "@/lib/queryKeys";
import { formatDate, formatNumber } from "@/lib/utils";
import { counted } from "./admin-work";

const REPORT_COPY: Record<AdminReportName, { title: string; description: string }> = {
  users: { title: "People", description: "Accounts created in the date range: status, sign-up, last activity and workspace count. Includes names and email addresses." },
  workspaces: { title: "Workspaces", description: "Workspaces created in the date range: kind, status, members, requests and credit balance." },
  requests: { title: "Requests", description: "Requests created in the date range: title, phase, budgets and AI cost. Titles are in people's own words." },
  runs: { title: "Runs", description: "AI worker runs created in the date range: status, timing, AI cost and tokens." },
  orders: { title: "Orders", description: "Credit orders created in the date range: pack, amount, refunds and status." },
  usage: { title: "Usage & cost", description: "AI cost and tokens in the date range, by day, workspace, provider and model." },
};

/** Why a report is closed to the viewer, by the read permission it needs. */
const PERMISSION_REASON: Partial<Record<InstancePermission, string>> = {
  "admin.users.read": "Your role doesn't include reading people's accounts.",
  "admin.workspaces.read": "Your role doesn't include reading workspaces.",
  "admin.runs.read": "Your role doesn't include reading requests and runs.",
  "admin.billing.read": "Your role doesn't include reading orders and billing.",
  "admin.analytics.read": "Your role doesn't include reading usage and cost.",
};

function ReportRow({ name, allowed, rangeReady, onExport }: { name: AdminReportName; allowed: boolean; rangeReady: boolean; onExport: () => void }) {
  const reasonId = useId();
  const copy = REPORT_COPY[name];
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 px-4 py-3" data-report={name}>
      <div className="min-w-0 flex-1 basis-64 text-sm">
        <p className="font-medium">{copy.title}</p>
        <p className="text-muted-foreground">{copy.description}</p>
        {allowed ? null : (
          <p id={reasonId} className="text-muted-foreground">
            {PERMISSION_REASON[ADMIN_REPORT_PERMISSIONS[name]] ?? "Your role doesn't include this data."} Ask a Super Admin for a role that does.
          </p>
        )}
      </div>
      <Button size="sm" variant="outline" aria-label={`Export ${copy.title}`} aria-describedby={allowed ? undefined : reasonId}
        disabled={!allowed || !rangeReady} onClick={onExport}>
        <Download className="h-4 w-4" aria-hidden />Export
      </Button>
    </li>
  );
}

interface ExportResult {
  name: AdminReportName;
  file: AdminReportFile;
}

function ExportDialog({ name, from, to, onDone, onClose }: {
  name: AdminReportName;
  from: string;
  to: string;
  onDone: (result: ExportResult) => void;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const mutation = useMutation({
    mutationFn: (reason: string) => instanceAdminApi.exportReport(name, { from, to, reason }),
    onSuccess: (file) => {
      downloadBlob(file.blob, file.filename);
      void queryClient.invalidateQueries({ queryKey: queryKeys.instanceAdmin.auditAll });
      onDone({ name, file });
    },
  });
  const { title, description } = REPORT_COPY[name];
  return (
    <AdminReasonDialog
      title={`Export ${title}?`}
      description={`${description} The file covers ${formatDate(from)} to ${formatDate(to)}.`}
      confirmLabel="Export file"
      pendingLabel="Exporting…"
      reasonPlaceholder="What the file is for"
      isPending={mutation.isPending}
      error={mutation.error}
      onSubmit={(reason) => mutation.mutate(reason)}
      onClose={onClose}
    />
  );
}

function ExportResultBanner({ name, file }: ExportResult) {
  const { title } = REPORT_COPY[name];
  const saved = <span className="break-all font-mono">{file.filename}</span>;
  if (file.truncated) {
    return (
      <InlineBanner tone="warning" title={`The ${title} file is not complete`}>
        {saved} stops at the row limit{file.rows === null ? "" : ` of ${formatNumber(file.rows)} rows`} and keeps the newest ones. Pick a shorter date range and export again to get the rest.
      </InlineBanner>
    );
  }
  return (
    <InlineBanner tone="info" title={`${title} exported`}>
      {file.rows === null ? <>Saved as {saved}.</>
        : file.rows === 0 ? <>{saved} has no rows: nothing was recorded in this date range.</>
          : <>{counted(file.rows, "row")} saved in {saved}.</>}
    </InlineBanner>
  );
}

/** Governance → Reports: CSV files of what the admin console shows. Each export needs a reason and is audited. */
export function AdminReportsPage() {
  const { can } = useAdminPermissions();
  const [range, setRange] = useState<DateRangeValue>(() => dateRangeForPreset("30d"));
  const [exporting, setExporting] = useState<AdminReportName | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);
  const { from, to } = range;
  const rangeReady = !!from && !!to;
  return (
    <>
      <ResourceHeader title="Reports" description="Download what the admin console shows as CSV files. Each export needs a reason and goes to the audit log." />
      <div className="flex flex-col gap-2">
        <DateRangePicker value={range} onChange={setRange} label="Date range" />
        {rangeReady ? null : <p className="text-sm text-muted-foreground">Pick both days to export a report.</p>}
      </div>
      <div aria-live="polite">{result ? <ExportResultBanner {...result} /> : null}</div>
      <ul aria-label="Reports" className="divide-y divide-border rounded-md border border-border">
        {ADMIN_REPORTS.map((name) => (
          <ReportRow key={name} name={name} allowed={can(ADMIN_REPORT_PERMISSIONS[name])} rangeReady={rangeReady}
            onExport={() => { setResult(null); setExporting(name); }} />
        ))}
      </ul>
      {exporting && from && to ? (
        <ExportDialog
          name={exporting}
          from={from}
          to={to}
          onDone={(next) => { setExporting(null); setResult(next); }}
          onClose={() => setExporting(null)}
        />
      ) : null}
    </>
  );
}
