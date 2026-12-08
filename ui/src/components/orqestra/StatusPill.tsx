import { CheckCircle2, CircleDot, Hand, Loader2, Square } from "lucide-react";
import { REQUEST_STATUS_LABEL, type RequestStatus } from "../../lib/orqestra/status";
import { cn } from "../../lib/utils";

const TONE: Record<RequestStatus, string> = {
  needs_you: "bg-orq-warn-soft text-orq-warn",
  planning: "bg-orq-accent-soft text-orq-accent",
  working: "bg-orq-accent-soft text-orq-accent",
  done: "bg-orq-success-soft text-orq-success",
  stopped: "bg-orq-surface text-orq-ink-muted border border-orq-border",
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
