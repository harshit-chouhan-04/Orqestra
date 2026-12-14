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
