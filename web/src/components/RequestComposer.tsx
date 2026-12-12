import { useEffect, useId, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, ChevronDown } from "lucide-react";
import { MISSION_PROMPT_MAX_LENGTH, type MissionView } from "@paperclipai/shared";
import { missionsApi } from "../api/missions";
import { projectsApi } from "../api/projects";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { createUuid } from "../lib/uuid";
import { cn } from "../lib/utils";
import { parseDollars } from "../lib/spend";
import { useNavigate } from "react-router-dom";
import { Button } from "@paperclipai/ui-kit/button";
import { Textarea } from "@paperclipai/ui-kit/textarea";
import { Input } from "@paperclipai/ui-kit/input";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@paperclipai/ui-kit/collapsible";
import { OutOfCreditsNotice, useOutOfCredits } from "./CreditBalance";
import { MAX_REQUEST_FILES, RequestFileList, type RequestFile } from "./RequestFiles";
import { BUTTON_PRIMARY, CHIP } from "./PlatformSections";

/** The server's minimum prompt length (`createMissionSchema`). */
export const MIN_REQUEST_LENGTH = 10;

export function requestPromptError(prompt: string): string | null {
  const length = prompt.trim().length;
  if (length === 0) return null;
  if (length < MIN_REQUEST_LENGTH) return "Add a little more detail so your team knows what you need.";
  if (length > MISSION_PROMPT_MAX_LENGTH) return "That's longer than a request can be. Shorten it a little.";
  return null;
}

export interface RequestComposerSeed {
  prompt: string;
  /** Set when this request follows up on an earlier one. */
  followUpOf?: { id: string; title: string } | null;
  draftId?: string | null;
}

export interface RequestExample {
  label: string;
  prompt: string;
}

function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong. Try again.";
}

/**
 * The request box, drawn as a sheet: describe what you need, optionally add
 * files, set a spending limit or pick a project, and send. Sending creates a mission; nothing is spent on the work itself
 * until the plan is approved and work is started.
 */
export function RequestComposer({
  companyId,
  seed,
  examples = [],
  size = "hero",
}: {
  companyId: string;
  seed?: RequestComposerSeed | null;
  /** Starting points under the sheet: a short label, and the request it fills in. */
  examples?: readonly RequestExample[];
  size?: "hero" | "compact";
}) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const fieldId = useId();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [prompt, setPrompt] = useState(seed?.prompt ?? "");
  const [limit, setLimit] = useState("");
  // Only text the person typed or picked becomes a draft; opening a starting point does not.
  const [edited, setEdited] = useState(false);
  const [draftId, setDraftId] = useState(() => seed?.draftId ?? createUuid());
  // One key per request: a retried send of the same request returns the same request.
  const [idempotencyKey] = useState(() => `orqestra-${createUuid()}`);
  const followUpOf = seed?.followUpOf ?? null;

  // Whether the server holds a draft with this id, and the save in flight, which a send waits for.
  const draftSaved = useRef(Boolean(seed?.draftId));
  const pendingSave = useRef<Promise<unknown>>(Promise.resolve());
  const sending = useRef(false);
  const [draftError, setDraftError] = useState<string | null>(null);

  useEffect(() => {
    if (!seed) return;
    setPrompt(seed.prompt);
    if (seed.draftId) {
      setDraftId(seed.draftId);
      draftSaved.current = true;
      setEdited(true);
    }
    textareaRef.current?.focus();
  }, [seed]);

  // Keep the unsent request on the server (M4), so a closed tab or another device does not lose it.
  useEffect(() => {
    if (!edited) return;
    const handle = window.setTimeout(() => {
      if (sending.current) return;
      const text = prompt.trim();
      if (!text && !draftSaved.current) return;
      const save = text
        ? missionsApi.saveDraft(companyId, draftId, { prompt: text, parentMissionId: followUpOf?.id ?? null }).then(() => {
          draftSaved.current = true;
        })
        : missionsApi.deleteDraft(companyId, draftId).then(() => {
          draftSaved.current = false;
        });
      pendingSave.current = save.then(
        () => {
          setDraftError(null);
          void queryClient.invalidateQueries({ queryKey: queryKeys.missions.drafts(companyId) });
        },
        (failure: unknown) => setDraftError(errorText(failure)),
      );
    }, 600);
    return () => window.clearTimeout(handle);
  }, [companyId, draftId, prompt, edited, followUpOf?.id, queryClient]);

  // M4: a request may do its work in a project the workspace already has. "" is a new project.
  const [projectId, setProjectId] = useState("");
  const projects = useQuery({
    queryKey: queryKeys.projects.summaries(companyId),
    queryFn: () => projectsApi.summaries(companyId),
    enabled: !followUpOf,
  });
  const existingProjects = (projects.data?.projects ?? []).filter((project) => project.status !== "archived");

  const limitCents = limit.trim() ? parseDollars(limit) : null;
  const limitInvalid = limit.trim() !== "" && (limitCents === null || limitCents <= 0);

  // M4: files go on the request's root task after it is created; planning waits until they are in.
  const [files, setFiles] = useState<RequestFile[]>([]);
  const [sent, setSent] = useState<MissionView | null>(null);
  const setFile = (key: string, patch: Partial<RequestFile>) =>
    setFiles((current) => current.map((item) => (item.key === key ? { ...item, ...patch } : item)));

  const done = (mission: MissionView) => {
    // The server deleted the draft with the request.
    queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(companyId) });
    navigate(`/work/${mission.id}`);
  };

  const create = useMutation({
    mutationFn: async () => {
      sending.current = true;
      let mission = sent;
      if (!mission) {
        // A save still in flight lands first, so the send deletes the draft after it, not before.
        await pendingSave.current;
        mission = await missionsApi.create(companyId, {
          prompt: prompt.trim(),
          idempotencyKey,
          draftId,
          // A follow-up is a new round in the earlier request's project (M3); otherwise a new project or one picked (M4).
          ...(followUpOf ? { parentMissionId: followUpOf.id }
            : { project: projectId ? { mode: "attach" as const, projectId } : { mode: "create" as const } }),
          ...(limitCents ? { executionBudgetCapCents: limitCents } : {}),
          ...(files.length ? { attachmentsPending: true } : {}),
        });
        setSent(mission);
      }
      if (!files.length) return { mission, complete: true };
      let failed = 0;
      for (const item of files) {
        if (item.status === "uploaded") continue;
        setFile(item.key, { status: "uploading", error: null });
        try {
          await missionsApi.uploadFile(companyId, mission.rootIssueId, item.file);
          setFile(item.key, { status: "uploaded" });
        } catch (failure) {
          failed += 1;
          setFile(item.key, { status: "failed", error: errorText(failure) });
        }
      }
      if (failed) return { mission, complete: false };
      return { mission: await missionsApi.inputsReady(companyId, mission.id), complete: true };
    },
    onError: () => {
      if (!sent) sending.current = false;
    },
    onSuccess: ({ mission, complete }) => {
      if (complete) done(mission);
    },
  });

  // Planning starts without the files that did not upload.
  const sendWithout = useMutation({
    mutationFn: () => missionsApi.inputsReady(companyId, sent!.id),
    onSuccess: done,
  });

  const error = requestPromptError(prompt);
  const outOfCredits = useOutOfCredits();
  const canSend = prompt.trim().length >= MIN_REQUEST_LENGTH && !error && !limitInvalid && !create.isPending && !outOfCredits && !sent;
  const failedFiles = files.filter((item) => item.status === "failed");
  const hero = size === "hero";

  return (
    <form
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSend) create.mutate();
      }}
    >
      {followUpOf ? (
        <p className="text-sm text-orq-ink-muted">Following up on <span className="font-medium text-orq-ink">{followUpOf.title}</span></p>
      ) : null}
      <Collapsible>
        {/* The request sheet: a head row, the request in serif type with a margin note, and a foot row of actions. */}
        <div className="border border-orq-border-strong bg-orq-raised shadow-orq-lift transition-colors focus-within:border-orq-ink">
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-b border-orq-border px-5 py-4 md:px-7">
            <span className="orq-kicker">{followUpOf ? "Follow-up request" : "New request"}</span>
            <p id={`${fieldId}-hint`} className={cn("text-sm sm:text-right", error ? "text-orq-warn" : "text-orq-ink-muted")} aria-live="polite">
              {error ?? "You'll see a plan and a cost estimate before any work starts."}
            </p>
          </div>
          <div className={cn("grid", hero && "lg:grid-cols-4")}>
            <div className={cn(hero && "lg:col-span-3")}>
              <label htmlFor={fieldId} className="sr-only">Describe what you need</label>
              <Textarea
                id={fieldId}
                ref={textareaRef}
                value={prompt}
                onChange={(event) => {
                  setPrompt(event.target.value);
                  setEdited(true);
                }}
                readOnly={sent !== null}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && canSend) {
                    event.preventDefault();
                    create.mutate();
                  }
                }}
                rows={hero ? 4 : 3}
                maxLength={MISSION_PROMPT_MAX_LENGTH}
                placeholder="For example: Plan a month of social posts for my bakery, with captions and a calendar."
                aria-describedby={`${fieldId}-hint`}
                aria-invalid={error ? true : undefined}
                className={cn(
                  "resize-none rounded-none border-0 bg-transparent px-5 pb-3 pt-6.5 font-orq-display font-normal tracking-tight text-orq-ink shadow-none placeholder:text-orq-ink-muted focus-visible:ring-0 md:px-7 dark:bg-transparent",
                  hero ? "min-h-48 text-2xl leading-tight md:text-2xl lg:text-3xl" : "min-h-28 text-xl leading-snug md:text-xl",
                )}
              />
            </div>
            {hero ? (
              <aside aria-label="How a request works" className="flex flex-col gap-3.5 border-t border-orq-border px-5 py-5.5 md:px-6 lg:border-l lg:border-t-0">
                <p className="orq-kicker">Write it your way</p>
                <p className="text-sm text-orq-ink-muted">Say what you want at the end, and anything you already have. Add files if they help.</p>
                <p className="orq-kicker mt-1.5">What happens next</p>
                <p className="text-sm text-orq-ink-muted">Your Planner asks what it needs to know, then shows the steps, the specialists and a cost estimate. Nothing starts until you approve it.</p>
              </aside>
            ) : null}
          </div>
          <div className="flex flex-wrap items-end justify-between gap-4 border-t border-orq-border py-3.5 pl-5 pr-4 md:pl-7 md:pr-4.5">
            <div className="flex flex-wrap items-end gap-2.5">
              <RequestFileList
                files={files}
                disabled={create.isPending || sent !== null}
                onAdd={(picked) => setFiles((current) => [
                  ...current,
                  ...picked.slice(0, MAX_REQUEST_FILES - current.length)
                    .map((file) => ({ key: createUuid(), file, status: "waiting" as const, error: null })),
                ])}
                onRemove={(key) => setFiles((current) => current.filter((item) => item.key !== key))}
              />
              <CollapsibleTrigger className={cn(CHIP, "group")}>
                More options
                <ChevronDown className="size-4 transition-transform group-data-[state=open]:rotate-180" aria-hidden="true" />
              </CollapsibleTrigger>
            </div>
            <button type="submit" disabled={!canSend} className={cn(BUTTON_PRIMARY, "disabled:cursor-not-allowed")}>
              {create.isPending ? (sent ? "Uploading files…" : "Sending…") : "Get started"}
              {create.isPending ? null : <ArrowRight className="size-4.5" aria-hidden="true" />}
            </button>
          </div>
          <CollapsibleContent className="border-t border-orq-border px-5 py-5 md:px-7">
            <label className="flex flex-wrap items-center gap-3 text-sm text-orq-ink">
              <span>Most I want to spend on the work</span>
              <span className="relative">
                <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-orq-ink-muted">$</span>
                <Input
                  value={limit}
                  onChange={(event) => setLimit(event.target.value)}
                  inputMode="decimal"
                  placeholder="No limit set"
                  aria-invalid={limitInvalid || undefined}
                  className="min-h-11 w-40 rounded-full pl-6 font-mono"
                />
              </span>
            </label>
            <p className="mt-2 text-sm text-orq-ink-muted">
              {limitInvalid
                ? "Enter an amount in dollars, like 25 or 25.50."
                : "Plans that would cost more than this are flagged before you approve them. You set the exact limit when you start work."}
            </p>
            {followUpOf ? null : (
              <div className="mt-4 space-y-1.5">
                <label htmlFor={`${fieldId}-project`} className="block text-sm text-orq-ink">Where the work goes</label>
                <select
                  id={`${fieldId}-project`}
                  className="orq-focus min-h-11 rounded-full border border-orq-border-strong bg-orq-surface px-4 text-sm text-orq-ink"
                  value={projectId}
                  onChange={(event) => setProjectId(event.target.value)}
                  aria-describedby={`${fieldId}-project-hint`}
                >
                  <option value="">A new project</option>
                  {existingProjects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
                </select>
                <p id={`${fieldId}-project-hint`} className="text-sm text-orq-ink-muted">
                  {projects.isError
                    ? `Your projects didn't load, so this request gets a new one: ${errorText(projects.error)}`
                    : projectId
                      ? "Your team works alongside what's already there. Starting work adds this request's spending limit to that project's limit."
                      : "This request gets a project of its own."}
                </p>
              </div>
            )}
          </CollapsibleContent>
        </div>
      </Collapsible>

      {sent && !create.isPending && (failedFiles.length || files.every((item) => item.status === "uploaded")) ? (
        <div role="alert" className="space-y-2 rounded-lg bg-orq-danger-soft px-3 py-2 text-sm text-orq-danger">
          {failedFiles.length ? (
            <>
              <p>Your request was sent, but {failedFiles.length === 1 ? "a file" : `${failedFiles.length} files`} didn't upload. Planning waits until you choose.</p>
              <ul className="list-disc pl-5">
                {failedFiles.map((item) => <li key={item.key}>{item.file.name}: {item.error}</li>)}
              </ul>
            </>
          ) : <p>Your request was sent and its files are uploaded.</p>}
          <div className="flex flex-wrap gap-2">
            {failedFiles.length ? (
              <Button type="button" variant="orq" className="min-h-11" onClick={() => create.mutate()}>Try again</Button>
            ) : null}
            <Button type="button" variant="outline" className="min-h-11" disabled={sendWithout.isPending} onClick={() => sendWithout.mutate()}>
              {failedFiles.length ? "Send without them" : "Start planning"}
            </Button>
          </div>
          {sendWithout.isError ? <p>{errorText(sendWithout.error)}</p> : null}
        </div>
      ) : null}

      {outOfCredits ? <OutOfCreditsNotice /> : null}

      {draftError ? (
        <p role="status" className="text-sm text-orq-warn">Your draft wasn't saved: {draftError}</p>
      ) : null}

      {create.isError ? (
        <p role="alert" className="rounded-lg bg-orq-danger-soft px-3 py-2 text-sm text-orq-danger">
          {sent
            ? `Your request was sent, but planning didn't start: ${errorText(create.error)}`
            : `Your request wasn't sent: ${errorText(create.error)} Your text is still here.`}
        </p>
      ) : null}

      {examples.length ? (
        <div className="flex flex-wrap items-center gap-2.5">
          <p className="orq-kicker mr-1.5">Or start from</p>
          <ul className="contents">
            {examples.map((example, index) => (
              <li key={example.prompt}>
                <button
                  type="button"
                  onClick={() => {
                    setPrompt(example.prompt);
                    setEdited(true);
                    textareaRef.current?.focus();
                  }}
                  title={example.prompt}
                  className={CHIP}
                >
                  <span className="orq-display text-sm text-orq-ink-muted">{String(index + 1).padStart(2, "0")}</span>
                  {example.label}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </form>
  );
}
