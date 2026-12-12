import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { AlertTriangle, ArrowRight, CheckCircle2, Copy, Download, ExternalLink, FileText, MessageSquarePlus, ShieldCheck } from "lucide-react";
import type { CompanyArtifact, MissionBrief, MissionDeliverableOutput, MissionView } from "@paperclipai/shared";
import { missionDeliverableOutputHref, missionDeliverablesDownloadPath } from "@paperclipai/shared";
import { artifactsApi } from "../api/artifacts";
import { queryKeys } from "../lib/queryKeys";
import { copyTextToClipboard } from "../lib/clipboard";
import type { ParsedPlan } from "../lib/documents";
import { requestResults } from "../lib/results";
import { canFollowUp } from "../lib/status";
import { spendCaveats, totalSpentCents, money } from "../lib/spend";
import { creditsUsedText } from "../lib/credits";
import { useNavigate } from "react-router-dom";
import { useToastActions } from "../context/ToastContext";
import { Button } from "@paperclipai/ui-kit/button";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { QueryErrorState, useQueryView } from "./QueryView";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3">
      <h2 className="orq-display text-xl font-semibold text-orq-ink">{title}</h2>
      {children}
    </section>
  );
}

/**
 * One file the team produced. Open and Copy link use the file's own API path,
 * never an admin page, so they work in this app.
 */
function FileRow({ artifact }: { artifact: CompanyArtifact }) {
  const { pushToast } = useToastActions();
  const fileHref = artifact.openPath ?? artifact.downloadPath;
  return (
    <li className="flex flex-wrap items-center gap-3 p-4">
      <FileText className="size-5 shrink-0 text-orq-accent" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-base text-orq-ink">{artifact.title}</p>
        {artifact.previewText ? <p className="line-clamp-1 text-sm text-orq-ink-muted">{artifact.previewText}</p> : null}
      </div>
      <div className="flex flex-wrap gap-2">
        {artifact.openPath ? (
          <Button asChild size="sm" variant="outline" className="min-h-11">
            <a href={artifact.openPath} target="_blank" rel="noreferrer"><ExternalLink aria-hidden="true" />Open</a>
          </Button>
        ) : null}
        {artifact.downloadPath ? (
          <Button asChild size="sm" variant="outline" className="min-h-11">
            <a href={artifact.downloadPath} download><Download aria-hidden="true" />Download</a>
          </Button>
        ) : null}
        {fileHref ? (
          <Button
            size="sm"
            variant="ghost"
            className="min-h-11"
            onClick={async () => {
              try {
                await copyTextToClipboard(new URL(fileHref, window.location.origin).toString());
                pushToast({ title: "Link copied", body: "Only people in your workspace can open it.", tone: "success" });
              } catch {
                pushToast({ title: "Couldn't copy the link", tone: "error" });
              }
            }}
          >
            <Copy aria-hidden="true" />Copy link
          </Button>
        ) : null}
      </div>
    </li>
  );
}

/** Files and documents the request's own project produced, newest first. */
function DeliverableFiles({ mission }: { mission: MissionView }) {
  const filesQuery = useQuery({
    queryKey: queryKeys.missions.deliverables(mission.companyId, mission.projectId),
    queryFn: () => artifactsApi.list(mission.companyId, { projectId: mission.projectId, limit: 50 }),
  });
  const view = useQueryView(filesQuery);
  if (filesQuery.isLoading) return <Skeleton className="h-20 rounded-xl" />;
  if (view.kind === "error") return <QueryErrorState error={view.error} action="load the files" onRetry={view.retry} retrying={view.isFetching} />;
  const files = filesQuery.data?.artifacts ?? [];
  if (!files.length) {
    return <p className="text-base text-orq-ink-muted">Your team didn't attach any files. The results are in the report and in each step's details.</p>;
  }
  return <ul className="divide-y divide-orq-border rounded-xl border border-orq-border bg-orq-raised">{files.map((file) => <FileRow key={file.id} artifact={file} />)}</ul>;
}

/** M5: the outputs a step linked to one deliverable. */
export function DeliverableOutputs({ outputs }: { outputs: MissionDeliverableOutput[] }) {
  if (!outputs.length) return null;
  return (
    <ul className="space-y-1 text-sm">
      {outputs.map((output) => {
        const href = missionDeliverableOutputHref(output);
        const label = output.type === "document" ? `${output.title ?? output.key} (document)` : output.title;
        return (
          <li key={output.type === "document" ? `${output.issueId}:${output.key}` : output.workProductId} className="flex items-center gap-1.5 text-orq-ink">
            {output.type === "file" ? <Download className="size-4 shrink-0" aria-hidden="true" />
              : output.type === "link" ? <ExternalLink className="size-4 shrink-0" aria-hidden="true" />
                : <FileText className="size-4 shrink-0" aria-hidden="true" />}
            {href ? <a className="underline" href={href} {...(output.type === "file" ? { download: true } : { target: "_blank", rel: "noreferrer" })}>{label}</a> : label}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The results of a request: summary, files, what was and wasn't done, limits
 * and cost. Every claim comes from the plan and real step statuses.
 */
export function ResultsView({ mission, brief, plan, report }: { mission: MissionView; brief: MissionBrief | null; plan: ParsedPlan | null; report: string | null }) {
  const [reportOpen, setReportOpen] = useState(false);
  const navigate = useNavigate();
  const results = requestResults({ brief, plan, nodes: mission.nodes });
  const done = results.deliverables.filter((entry) => entry.state === "done");
  const notDone = results.deliverables.filter((entry) => entry.state !== "done");
  const caveats = spendCaveats(mission);
  const completed = mission.phase === "completed";
  const followable = canFollowUp(mission);
  // A later round of this request, if one was started.
  const nextRound = mission.rounds.find((round) => round.round === mission.round + 1) ?? null;

  return (
    <div className="space-y-10">
      <section className={completed ? "space-y-4 rounded-2xl bg-orq-success-soft p-6" : "space-y-4 rounded-2xl border border-orq-border bg-orq-raised p-6"}>
        <p className={completed ? "flex items-center gap-2 text-sm font-medium text-orq-success" : "flex items-center gap-2 text-sm font-medium text-orq-ink-muted"}>
          {completed ? <CheckCircle2 className="size-4" aria-hidden="true" /> : <AlertTriangle className="size-4" aria-hidden="true" />}
          {completed ? "Every step of the plan is done" : "This request stopped before every step was done"}
        </p>
        {brief ? <p className="orq-display text-2xl font-semibold text-orq-ink">{brief.outcomeSummary}</p> : null}
        <div className="flex flex-wrap gap-3">
          {report ? (
            <Button variant="orq" className="min-h-11" aria-expanded={reportOpen} onClick={() => setReportOpen((open) => !open)}>
              <FileText aria-hidden="true" />{reportOpen ? "Hide the full report" : "Read the full report"}
            </Button>
          ) : null}
          {nextRound ? (
            <Button variant="outline" className="min-h-11" onClick={() => navigate(`/work/${nextRound.id}`)}>
              <ArrowRight aria-hidden="true" />
              Go to round {nextRound.round}
            </Button>
          ) : (
            <Button
              variant="outline"
              className="min-h-11"
              onClick={() => navigate("/", { state: { prompt: "", ...(followable ? { followUpOf: { id: mission.id, title: mission.title } } : {}) } })}
            >
              <MessageSquarePlus aria-hidden="true" />
              {completed ? "Ask for changes" : followable ? "Continue this request" : "Send a new request"}
            </Button>
          )}
        </div>
        {report && reportOpen ? (
          <div className="orq-reading max-h-[32rem] overflow-y-auto whitespace-pre-wrap rounded-xl border border-orq-border bg-orq-raised p-4 text-base text-orq-ink">{report}</div>
        ) : null}
        {!nextRound ? (
          <p className="text-sm text-orq-ink-muted">
            {completed
              ? "Asking for changes starts a new round of this request. Your team builds on these results, with its own plan and estimate."
              : "A new request starts from scratch, with its own plan and estimate."}
          </p>
        ) : null}
      </section>

      <Section title="Files">
        {mission.deliverables?.some((deliverable) => deliverable.outputs.length) ? (
          <Button asChild variant="outline" className="min-h-11">
            <a href={missionDeliverablesDownloadPath(mission)} download><Download aria-hidden="true" />Download all results</a>
          </Button>
        ) : null}
        <DeliverableFiles mission={mission} />
      </Section>

      {results.deliverables.length ? (
        <Section title="What was delivered">
          <ul className="space-y-2">
            {done.map((entry) => (
              <li key={entry.key} className="flex gap-3 rounded-lg border border-orq-border bg-orq-raised p-4">
                <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-orq-success" aria-hidden="true" />
                <div className="space-y-1">
                  <p className="text-base font-medium text-orq-ink">{entry.title}</p>
                  <p className="text-sm text-orq-ink-muted">{entry.description}</p>
                  <DeliverableOutputs outputs={mission.deliverables?.find((deliverable) => deliverable.key === entry.key)?.outputs ?? []} />
                  {entry.checkedBy.length ? (
                    <p className="flex items-center gap-1.5 text-sm text-orq-success">
                      <ShieldCheck className="size-4" aria-hidden="true" />Checked by {entry.checkedBy.join(", ")}
                    </p>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      {notDone.length || results.unfinishedSteps.length ? (
        <Section title="Not done">
          <ul className="list-disc space-y-1.5 pl-5 text-base text-orq-ink">
            {notDone.map((entry) => (
              <li key={entry.key}>
                {entry.title}: {entry.state === "not_planned" ? "no step in the plan produced it." : "its steps did not all finish."}
              </li>
            ))}
            {results.unfinishedSteps.map((title) => <li key={title}>Step not finished: {title}</li>)}
          </ul>
        </Section>
      ) : null}

      <Section title="Good to know">
        <ul className="space-y-2 text-base text-orq-ink">
          {!results.planHadChecks ? (
            <li className="flex gap-2"><AlertTriangle className="mt-1 size-4 shrink-0 text-orq-warn" aria-hidden="true" />The plan had no check step, so nobody reviewed this work before it was marked done. Look it over before you use it.</li>
          ) : null}
          {(brief?.outOfScope ?? []).map((item) => <li key={item}>Not included: {item}</li>)}
          {(brief?.assumptions ?? []).map((item) => <li key={item}>Assumed: {item}</li>)}
          {!brief ? <li>The summary of what was asked for could not be loaded.</li> : null}
        </ul>
      </Section>

      <Section title="What it cost">
        <p className="text-base text-orq-ink">
          <span className="font-mono text-2xl">{money(totalSpentCents(mission))}</span>
          <span className="text-orq-ink-muted"> in total, planning included</span>
        </p>
        {mission.creditsUsedMicro !== null ? (
          <p className="text-sm text-orq-ink">{creditsUsedText(mission.creditsUsedMicro, mission.rounds.length)} from your workspace's balance.</p>
        ) : null}
        <ul className="space-y-1 text-sm text-orq-ink-muted">
          <li>Costs covered by a subscription are not included.</li>
          {caveats.pending ? <li>Some spending is still being counted, so this may go up.</li> : null}
          {caveats.unpriced ? <li>Some usage has no known price, so the real cost is higher.</li> : null}
        </ul>
      </Section>
    </div>
  );
}
