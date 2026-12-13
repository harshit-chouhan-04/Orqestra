import type { PauseReason } from "@paperclipai/shared";

/** Why something is paused, in words people read. Exhaustive over `PauseReason`. */
export const PAUSE_REASON_LABELS: Record<PauseReason, string> = {
  manual: "Paused by hand",
  budget: "Paused by budget",
  system: "Paused by the system",
  company_archived: "Workspace archived",
  import: "Paused after import",
  setup: "Waiting for setup",
  admin: "Suspended by an admin",
};

/** A label for a stored pause reason; unknown values read as plain "Paused". */
export function pauseReasonLabel(reason: string | null | undefined): string {
  if (!reason) return "Paused";
  return (PAUSE_REASON_LABELS as Record<string, string>)[reason] ?? "Paused";
}
