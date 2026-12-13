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
