import { CheckCircle2, CircleDot, Hand, Loader2, Square } from "lucide-react";
import { REQUEST_STATUS_LABEL, type RequestStatus } from "../lib/status";
import { cn } from "../lib/utils";

const TONE: Record<RequestStatus, string> = {
  needs_you: "bg-orq-warn-soft text-orq-warn",
  planning: "bg-orq-accent-soft text-orq-accent",
  working: "bg-orq-accent-soft text-orq-accent",
  done: "bg-orq-success-soft text-orq-success",
  stopped: "bg-orq-stone text-orq-ink-muted",
};

const ICON = {
  needs_you: Hand,
  planning: CircleDot,
  working: Loader2,
  done: CheckCircle2,
  stopped: Square,
} as const;

/** The one status vocabulary of Orqestra pages. Icon plus words, never color alone. */
export function StatusPill({ status, className }: { status: RequestStatus; className?: string }) {
  const Icon = ICON[status];
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium", TONE[status], className)}>
      <Icon className={cn("size-3.5", status === "working" && "motion-safe:animate-spin")} aria-hidden="true" />
      {REQUEST_STATUS_LABEL[status]}
    </span>
  );
}

/** The five marks of the Studio status vocabulary: shape and color together. */
export type MarkState = "done" | "working" | "waiting" | "queued" | "review";

const MARK_SHAPE: Record<MarkState, string> = {
  done: "size-2.5 rounded-full bg-orq-success",
  working: "relative size-2.5 rounded-full border-2 border-orq-accent",
  waiting: "size-2.25 rotate-45 bg-orq-coral",
  queued: "size-2.5 rounded-full border border-dashed border-orq-ink-muted",
  review: "size-2.5 border-2 border-orq-ink",
};

const MARK_TEXT: Record<MarkState, string> = {
  done: "text-orq-success",
  working: "text-orq-accent-deep",
  waiting: "text-orq-warn",
  queued: "text-orq-ink-muted",
  review: "text-orq-ink",
};

/** Which mark a request's status takes. */
export const REQUEST_MARK: Record<RequestStatus, MarkState> = {
  needs_you: "waiting",
  planning: "working",
  working: "working",
  done: "done",
  stopped: "queued",
};

/** A status as a small mark and its words, with no pill around it. */
export function StatusMark({ state, label, className }: { state: MarkState; label: string; className?: string }) {
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-2 whitespace-nowrap text-sm font-medium", MARK_TEXT[state], className)}>
      <span aria-hidden="true" className={cn("shrink-0", MARK_SHAPE[state])}>
        {state === "working" ? <span className="absolute inset-px rounded-full bg-orq-accent motion-safe:animate-pulse" /> : null}
      </span>
      {label}
    </span>
  );
}

/** A request's status as a mark, in the words of the status vocabulary. */
export function RequestStatusMark({ status, className }: { status: RequestStatus; className?: string }) {
  return <StatusMark state={REQUEST_MARK[status]} label={REQUEST_STATUS_LABEL[status]} className={className} />;
}
