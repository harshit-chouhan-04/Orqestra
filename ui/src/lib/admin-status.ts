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

/* ---------------- Money and models ---------------- */

/** A label from a map, or the code in sentence case when the map doesn't know it. Never a raw code. */
export function labelFor(map: Readonly<Record<string, string>>, value: string): string {
  return map[value] ?? sentenceCase(value);
}

/** Credit order statuses in words. */
export const ORDER_STATUS_LABEL: Record<"created" | "paid" | "failed" | "refund_pending" | "refunded" | "partly_refunded", string> = {
  created: "Not paid",
  paid: "Paid",
  failed: "Failed",
  refund_pending: "Refund pending",
  refunded: "Refunded",
  partly_refunded: "Partly refunded",
};

const ORDER_STATUS_TONE: Record<string, string> = {
  created: "pending",
  paid: "succeeded",
  failed: "failed",
  refund_pending: "pending",
  refunded: "cancelled",
  partly_refunded: "warning",
};

/** A badge for a credit order's status. */
export function orderStatusBadge(status: string): { status: string; label: string } {
  return { status: ORDER_STATUS_TONE[status] ?? status, label: labelFor(ORDER_STATUS_LABEL, status) };
}

/** Monthly plan statuses in words. */
export const PLAN_STATUS_LABEL: Record<string, string> = {
  created: "Not paid",
  active: "Active",
  halted: "Payment failing",
  cancelled: "Cancelled",
  completed: "Ended",
};

const PLAN_STATUS_TONE: Record<string, string> = {
  created: "pending",
  active: "active",
  halted: "failed",
  cancelled: "cancelled",
  completed: "completed",
};

/** A badge for a monthly plan's status. */
export function planStatusBadge(status: string): { status: string; label: string } {
  return { status: PLAN_STATUS_TONE[status] ?? status, label: labelFor(PLAN_STATUS_LABEL, status) };
}

/** What happened to a payment provider event, in words. */
export const PAYMENT_EVENT_OUTCOME_LABEL: Record<string, string> = {
  credited: "Credits added",
  refunded: "Refund recorded",
  failed: "Payment failed",
  ignored: "Nothing to do",
  no_order: "No matching order",
  amount_mismatch: "Amount didn't match; no credits changed",
  unmatched_refund: "Refund for an unknown payment",
  refund_failed: "Refund failed at the provider",
};

/** Credit ledger entry kinds in words. */
export const LEDGER_KIND_LABEL: Record<string, string> = {
  grant: "Free credits",
  usage: "AI usage",
  fee: "Platform fee",
  adjustment: "Manual adjustment",
  purchase: "Purchase",
  plan_refill: "Monthly plan refill",
  refund: "Refund",
  transfer_out: "Moved to another workspace",
  transfer_in: "Moved from another workspace",
};

const PROVIDER_LABEL: Record<string, string> = {
  razorpay: "Razorpay",
  stripe: "Stripe",
  openrouter: "OpenRouter",
  openai: "OpenAI",
  anthropic: "Anthropic",
  google: "Google",
  gemini: "Gemini",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  xai: "xAI",
  cursor: "Cursor",
  github: "GitHub",
  unknown: "Unknown",
};

/** A payment or model provider's name as people write it. */
export function providerLabel(provider: string): string {
  return PROVIDER_LABEL[provider.toLowerCase()] ?? sentenceCase(provider);
}

/** The model price list's state in words. */
export const PRICE_LIST_STATE_LABEL: Record<string, string> = {
  fresh: "Up to date",
  due: "Due for a refresh",
  stale: "Out of date; platform models are not priced",
  missing: "Not fetched yet",
  disabled: "Credits are off, so no price list is kept",
};

/** A badge tone for the price list's state. */
export function priceListStateBadge(state: string): { status: string; label: string } {
  const tone: Record<string, string> = { fresh: "succeeded", due: "pending", stale: "failed", missing: "warning", disabled: "paused" };
  return { status: tone[state] ?? state, label: labelFor(PRICE_LIST_STATE_LABEL, state) };
}

/** Who paid for AI usage, in words. */
export const PAID_BY_LABEL: Record<"platform" | "workspace" | "subscription" | "unknown", string> = {
  platform: "Platform key",
  workspace: "Workspace key",
  subscription: "Subscription",
  unknown: "Unknown",
};

/* ---------------- Health, integrations, safety ---------------- */

/** A health check's state in words. */
export const HEALTH_STATE_LABEL: Record<string, string> = {
  ok: "Working",
  warning: "Needs a look",
  problem: "Problem",
  unknown: "Not known",
};

/** A badge for a health check's state. */
export function healthStateBadge(state: string): { status: string; label: string } {
  const tone: Record<string, string> = { ok: "ok", warning: "warning", problem: "failed", unknown: "unchecked" };
  return { status: tone[state] ?? state, label: labelFor(HEALTH_STATE_LABEL, state) };
}

/** What a database backup warning means, in words. */
export const BACKUP_WARNING_LABEL: Record<string, string> = {
  database_backup_missing: "No backup was found",
  database_backup_stale: "The last backup is too old",
  database_backup_last_failure: "The last backup failed",
  database_backup_check_failed: "The backups couldn't be checked",
};

const CONNECTION_HEALTH_LABEL: Record<string, string> = {
  healthy: "Working",
  ok: "Working",
  degraded: "Working with problems",
  failed: "Not working",
  error: "Not working",
  missing_secret: "Key is missing",
  unknown: "Not checked yet",
  unchecked: "Not checked yet",
};

/** A badge for an app connection's health. */
export function connectionHealthBadge(healthStatus: string): { status: string; label: string } {
  const tone: Record<string, string> = { missing_secret: "failed", unknown: "unchecked" };
  return { status: tone[healthStatus] ?? healthStatus, label: labelFor(CONNECTION_HEALTH_LABEL, healthStatus) };
}

const CONNECTION_STATUS_LABEL: Record<string, string> = {
  draft: "Being set up",
  active: "On",
  disabled: "Off",
  archived: "Archived",
};

/** Whether a connection is in use. A switched-off one reads Off whatever its setup state. */
export function connectionStatusLabel(status: string, enabled: boolean): string {
  return status === "active" && !enabled ? "Off" : labelFor(CONNECTION_STATUS_LABEL, status);
}

/** Where a failed delivery came from, in words. */
export const DELIVERY_SOURCE_LABEL: Record<"app_event" | "plugin_webhook", string> = {
  app_event: "App event",
  plugin_webhook: "Plugin webhook",
};

/** Who uses an API key, in words. */
export const API_KEY_KIND_LABEL: Record<"agent" | "person", string> = {
  agent: "AI worker",
  person: "Person",
};

export const API_KEY_STATE_LABEL: Record<"active" | "expired" | "revoked", string> = {
  active: "Active",
  expired: "Expired",
  revoked: "Revoked",
};

/** A badge for an API key's state. */
export function apiKeyStateBadge(state: string): { status: string; label: string } {
  const tone: Record<string, string> = { active: "active", expired: "warning", revoked: "cancelled" };
  return { status: tone[state] ?? state, label: labelFor(API_KEY_STATE_LABEL, state) };
}

const PLUGIN_STATUS_LABEL: Record<string, string> = {
  installed: "Installed, not started",
  ready: "Working",
  disabled: "Off",
  error: "Not working",
  upgrade_pending: "Waiting for an upgrade",
  uninstalled: "Removed",
};

/** A badge for a plugin's status. */
export function pluginStatusBadge(status: string): { status: string; label: string } {
  const tone: Record<string, string> = { installed: "pending", ready: "ok", disabled: "paused", upgrade_pending: "pending", uninstalled: "archived" };
  return { status: tone[status] ?? status, label: labelFor(PLUGIN_STATUS_LABEL, status) };
}

/** What an approval asks for, in words. */
export const APPROVAL_TYPE_LABEL: Record<string, string> = {
  hire_agent: "Hire an AI worker",
  hire_agents: "Hire several AI workers",
  approve_ceo_strategy: "Approve the strategy",
  budget_override_required: "Spend over a budget",
  request_board_approval: "Decision for the workspace",
};

export const APPROVAL_STATUS_LABEL: Record<string, string> = {
  pending: "Waiting",
  revision_requested: "Changes asked for",
  approved: "Approved",
  rejected: "Declined",
  cancelled: "Cancelled",
};

/** A badge for an approval's status. */
export function approvalStatusBadge(status: string): { status: string; label: string } {
  return { status, label: labelFor(APPROVAL_STATUS_LABEL, status) };
}

/** Problem report statuses in words. */
export const PROBLEM_REPORT_STATUS_LABEL: Record<string, string> = {
  new: "New",
  in_progress: "Being looked at",
  closed: "Closed",
};

const PROBLEM_REPORT_STATUS_TONE: Record<string, string> = {
  new: "pending",
  closed: "completed",
};

/** A badge for a problem report's status. */
export function problemReportStatusBadge(status: string): { status: string; label: string } {
  return { status: PROBLEM_REPORT_STATUS_TONE[status] ?? status, label: labelFor(PROBLEM_REPORT_STATUS_LABEL, status) };
}

/** What a budget covers, in words. */
export const BUDGET_SCOPE_LABEL: Record<string, string> = {
  company: "Workspace",
  agent: "AI worker",
  project: "Project",
};

/** The period a budget counts, in words. */
export const BUDGET_WINDOW_LABEL: Record<string, string> = {
  calendar_month_utc: "Calendar month (UTC)",
  lifetime: "All time",
};

/** Which budget line was crossed, in words. */
export const BUDGET_THRESHOLD_LABEL: Record<string, string> = {
  soft: "Passed the warning level",
  hard: "Reached the limit",
};

/** A badge for a budget incident's status. */
export function budgetIncidentStatusBadge(status: string): { status: string; label: string } {
  const tone: Record<string, string> = { open: "warning", resolved: "succeeded", dismissed: "cancelled" };
  return { status: tone[status] ?? status, label: sentenceCase(status) };
}
