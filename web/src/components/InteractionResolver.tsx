import { useId, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AskUserQuestionsAnswer,
  AskUserQuestionsInteraction,
  AskUserQuestionsQuestion,
  MissionView,
  RequestConfirmationInteraction,
} from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { Textarea } from "@paperclipai/ui-kit/textarea";
import { ApiError } from "../api/client";
import { issuesApi } from "../api/issues";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { QueryErrorState, useQueryView } from "./QueryView";

function errorText(error: unknown): string {
  if (error instanceof ApiError && error.code === "interaction_already_resolved") {
    return "This was already answered. The page will catch up in a moment.";
  }
  return error instanceof Error ? error.message : "Something went wrong.";
}

/** One question's draft: the chosen options and any typed text. */
interface Draft {
  optionIds: string[];
  text: string;
}

/** Whether a question is free text only: no options to pick from. */
function isTextQuestion(question: AskUserQuestionsQuestion): boolean {
  return question.options.length === 0;
}

/** Whether the typed text field shows for this question with this draft. */
function showsText(question: AskUserQuestionsQuestion, draft: Draft): boolean {
  if (isTextQuestion(question)) return true;
  const freeTextOption = question.options.find((option) => option.freeText);
  if (freeTextOption) return draft.optionIds.includes(freeTextOption.id);
  return question.allowOther !== false;
}

/** The answers to send, and the first required question left unanswered. */
export function buildAnswers(
  questions: AskUserQuestionsQuestion[],
  drafts: Record<string, Draft>,
): { answers: AskUserQuestionsAnswer[]; missing: AskUserQuestionsQuestion | null } {
  const answers: AskUserQuestionsAnswer[] = [];
  let missing: AskUserQuestionsQuestion | null = null;
  for (const question of questions) {
    const draft = drafts[question.id] ?? { optionIds: [], text: "" };
    const text = showsText(question, draft) ? draft.text.trim() : "";
    if (draft.optionIds.length === 0 && !text) {
      if (question.required && !missing) missing = question;
      continue;
    }
    answers.push({ questionId: question.id, optionIds: draft.optionIds, ...(text ? { otherText: text } : {}) });
  }
  return { answers, missing };
}

function QuestionField({
  question,
  draft,
  onChange,
}: {
  question: AskUserQuestionsQuestion;
  draft: Draft;
  onChange: (next: Draft) => void;
}) {
  const textId = useId();
  const single = question.selectionMode === "single";
  const freeTextOption = question.options.find((option) => option.freeText);
  const textLabel = isTextQuestion(question) ? "Your answer" : freeTextOption ? freeTextOption.label : "Something else";

  function toggle(optionId: string) {
    const chosen = draft.optionIds.includes(optionId);
    const optionIds = single
      ? (chosen ? [] : [optionId])
      : (chosen ? draft.optionIds.filter((id) => id !== optionId) : [...draft.optionIds, optionId]);
    onChange({ ...draft, optionIds });
  }

  return (
    <fieldset className="space-y-3">
      <legend className="text-base font-medium text-orq-ink">
        {question.prompt}
        {question.required ? <span className="text-orq-ink-muted"> (required)</span> : null}
      </legend>
      {question.helpText ? <p className="text-sm text-orq-ink-muted">{question.helpText}</p> : null}
      {question.options.length ? (
        <div role={single ? "radiogroup" : "group"} aria-label={question.prompt} className="space-y-2">
          {question.options.map((option) => {
            const chosen = draft.optionIds.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                role={single ? "radio" : "checkbox"}
                aria-checked={chosen}
                onClick={() => toggle(option.id)}
                className={cn(
                  "orq-focus flex min-h-11 w-full flex-col items-start gap-0.5 rounded-lg border p-3 text-left transition-colors",
                  chosen ? "border-orq-accent bg-orq-accent-soft" : "border-orq-border hover:border-orq-accent",
                )}
              >
                <span className="text-base text-orq-ink">{option.label}</span>
                {option.description ? <span className="text-sm text-orq-ink-muted">{option.description}</span> : null}
              </button>
            );
          })}
        </div>
      ) : null}
      {showsText(question, draft) ? (
        <div className="space-y-1.5">
          <label htmlFor={textId} className="block text-sm text-orq-ink-muted">{textLabel}</label>
          {isTextQuestion(question) ? (
            <Textarea id={textId} value={draft.text} onChange={(event) => onChange({ ...draft, text: event.target.value })} rows={3} />
          ) : (
            <Input id={textId} value={draft.text} onChange={(event) => onChange({ ...draft, text: event.target.value })} className="min-h-11" />
          )}
        </div>
      ) : null}
    </fieldset>
  );
}

function QuestionsForm({ interaction, onResolved }: { interaction: AskUserQuestionsInteraction; onResolved: () => void }) {
  const questions = interaction.payload.questions;
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [missingId, setMissingId] = useState<string | null>(null);
  const respond = useMutation({
    mutationFn: (answers: AskUserQuestionsAnswer[]) =>
      issuesApi.respondToInteraction(interaction.issueId, interaction.id, answers),
    onSuccess: onResolved,
  });

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    const { answers, missing } = buildAnswers(questions, drafts);
    setMissingId(missing?.id ?? null);
    if (!missing) respond.mutate(answers);
  }

  const missing = questions.find((question) => question.id === missingId);
  return (
    <form className="space-y-6" onSubmit={onSubmit}>
      {questions.map((question) => (
        <QuestionField
          key={question.id}
          question={question}
          draft={drafts[question.id] ?? { optionIds: [], text: "" }}
          onChange={(next) => setDrafts((current) => ({ ...current, [question.id]: next }))}
        />
      ))}
      {missing ? <p role="alert" className="text-sm text-orq-danger">Answer “{missing.prompt}” first.</p> : null}
      {respond.isError ? <p role="alert" className="text-sm text-orq-danger">Not sent: {errorText(respond.error)}</p> : null}
      <Button type="submit" variant="orq" className="min-h-11" disabled={respond.isPending}>
        {respond.isPending ? "Sending…" : interaction.payload.submitLabel || "Send answers"}
      </Button>
    </form>
  );
}

function ConfirmationForm({ interaction, onResolved }: { interaction: RequestConfirmationInteraction; onResolved: () => void }) {
  const payload = interaction.payload;
  const reasonId = useId();
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const decide = useMutation({
    mutationFn: (accept: boolean) => (accept
      ? issuesApi.acceptInteraction(interaction.issueId, interaction.id)
      : issuesApi.rejectInteraction(interaction.issueId, interaction.id, reason.trim() || undefined)),
    onSuccess: onResolved,
  });
  const reasonRequired = payload.rejectRequiresReason === true;
  const askReason = reasonRequired || payload.allowDeclineReason !== false;
  const rejectLabel = payload.rejectLabel || "Ask for a different plan";

  return (
    <div className="space-y-4">
      <p className="text-base text-orq-ink">{payload.prompt}</p>
      {payload.detailsMarkdown ? (
        <p className="orq-reading whitespace-pre-wrap text-sm text-orq-ink-muted">{payload.detailsMarkdown}</p>
      ) : null}
      {declining && askReason ? (
        <div className="space-y-1.5">
          <label htmlFor={reasonId} className="block text-sm text-orq-ink">
            {payload.rejectReasonLabel || "What should change?"}
            {reasonRequired ? null : <span className="text-orq-ink-muted"> (optional)</span>}
          </label>
          <Textarea
            id={reasonId}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            placeholder={payload.declineReasonPlaceholder ?? undefined}
            rows={3}
          />
        </div>
      ) : null}
      {decide.isError ? <p role="alert" className="text-sm text-orq-danger">Nothing changed: {errorText(decide.error)}</p> : null}
      <div className="flex flex-wrap gap-2">
        {declining ? (
          <>
            <Button
              variant="orq"
              className="min-h-11"
              disabled={decide.isPending || (reasonRequired && !reason.trim())}
              onClick={() => decide.mutate(false)}
            >
              {decide.isPending ? "Sending…" : rejectLabel}
            </Button>
            <Button variant="outline" className="min-h-11" disabled={decide.isPending} onClick={() => setDeclining(false)}>Back</Button>
          </>
        ) : (
          <>
            <Button variant="orq" className="min-h-11" disabled={decide.isPending} onClick={() => decide.mutate(true)}>
              {decide.isPending ? "Sending…" : payload.acceptLabel || "Approve"}
            </Button>
            <Button
              variant="outline"
              className="min-h-11"
              disabled={decide.isPending}
              onClick={() => (askReason ? setDeclining(true) : decide.mutate(false))}
            >
              {rejectLabel}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Answers the decision a request is waiting on: its questions or the plan
 * approval. A smaller sibling of the admin app's resolver, for the two kinds
 * missions open.
 */
export function InteractionResolver({ mission, interactionId, issueId = mission.rootIssueId }: {
  mission: MissionView;
  interactionId: string;
  /** M5: a step's own confirmation lives on the step's task, not the request's. */
  issueId?: string;
}) {
  const queryClient = useQueryClient();
  const listQuery = useQuery({
    queryKey: queryKeys.interactions.list(issueId),
    queryFn: () => issuesApi.listInteractions(issueId),
  });
  const view = useQueryView(listQuery);

  function onResolved() {
    void queryClient.invalidateQueries({ queryKey: queryKeys.interactions.list(issueId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.missions.detail(mission.companyId, mission.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.missions.list(mission.companyId) });
  }

  if (listQuery.isLoading) return <Skeleton className="h-32 rounded-xl" />;
  if (view.kind === "error") {
    return <QueryErrorState error={view.error} action="load the questions" onRetry={view.retry} retrying={view.isFetching} />;
  }
  const interaction = listQuery.data?.find((row) => row.id === interactionId);
  if (!interaction || interaction.status !== "pending") {
    return <p className="text-sm text-orq-ink-muted">Answered. Your team is picking it up.</p>;
  }
  if (interaction.kind === "ask_user_questions") return <QuestionsForm interaction={interaction} onResolved={onResolved} />;
  if (interaction.kind === "request_confirmation") return <ConfirmationForm interaction={interaction} onResolved={onResolved} />;
  return <p className="text-sm text-orq-ink-muted">This kind of decision can't be answered here yet. Your administrator can answer it.</p>;
}
