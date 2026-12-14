import type { AdminUserStatus } from "@paperclipai/shared";
import { pauseReasonLabel } from "@/lib/pause-reasons";

/** A badge for a person's account status, on the shared status vocabulary. */
export function userStatusBadge(status: AdminUserStatus): { status: string; label: string } {
  return status === "suspended" ? { status: "blocked", label: "Suspended" } : { status: "active", label: "Active" };
}

/** A badge for a workspace's status; a paused one says why. */
export function workspaceStatusBadge(status: string, pauseReason?: string | null): { status: string; label: string } {
  if (status === "paused") return { status: "paused", label: pauseReasonLabel(pauseReason) };
  if (status === "archived") return { status: "archived", label: "Archived" };
  if (status === "active") return { status: "active", label: "Active" };
  return { status, label: status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, " ") };
}

const SIGN_IN_METHOD_LABELS: Record<string, string> = {
  credential: "Email and password",
  email: "Email",
  google: "Google",
  github: "GitHub",
  microsoft: "Microsoft",
  apple: "Apple",
};

export function signInMethodLabel(method: string): string {
  return SIGN_IN_METHOD_LABELS[method] ?? method.charAt(0).toUpperCase() + method.slice(1);
}

/** Workspace kinds in words. */
export const WORKSPACE_KIND_LABELS: Record<"personal" | "team" | "company", string> = {
  personal: "Personal",
  team: "Team",
  company: "Company",
};

/** A machine label in words: `awaiting_approval` → "Awaiting approval". */
export function sentenceCase(value: string): string {
  const text = value.replace(/[_:-]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Agent roles in words: short role codes such as "pm" or "ceo" are acronyms. */
export function agentRoleLabel(role: string): string {
  return /^[a-z]{2,3}$/i.test(role) ? role.toUpperCase() : sentenceCase(role);
}

/** Mission phases on the shared status vocabulary. */
const MISSION_PHASE_STATUS: Record<string, string> = {
  initializing: "pending",
  awaiting_strategist: "waiting",
  understanding: "in_progress",
  clarifying: "waiting",
  planning: "in_progress",
  awaiting_approval: "pending_approval",
  approved: "approved",
  staffing: "in_progress",
  executing: "running",
  replanning: "in_progress",
  completed: "completed",
  blocked: "blocked",
  paused: "paused",
  cancelled: "cancelled",
  failed: "failed",
};

/** A badge for a request's mission phase. */
export function missionPhaseBadge(phase: string): { status: string; label: string } {
  return { status: MISSION_PHASE_STATUS[phase] ?? phase, label: sentenceCase(phase) };
}

/** A badge for a heartbeat run's status. An interrupted run reads as a warning. */
export function runStatusBadge(status: string): { status: string; label: string } {
  return { status: status === "interrupted" ? "warning" : status, label: sentenceCase(status) };
}

/** A badge for an agent's status. */
export function agentStatusBadge(status: string): { status: string; label: string } {
  return { status, label: sentenceCase(status) };
}
