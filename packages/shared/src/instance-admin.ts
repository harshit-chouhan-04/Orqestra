import { z } from "zod";

/**
 * Admin Console roles and permissions (doc/plans/2026-12-13-orqestra-admin-console.md §4.4).
 *
 * `instance_admin` is the Super Admin and keeps every existing instance-admin
 * check. The other roles grant only the permission keys mapped below; they never
 * set `actor.isInstanceAdmin`, so they cannot reach routes guarded by
 * `assertInstanceAdmin`.
 */
export const INSTANCE_ADMIN_ROLES = [
  "instance_admin",
  "platform_admin",
  "operations_admin",
  "finance_admin",
  "support_admin",
  "analyst",
] as const;
export type InstanceAdminRole = (typeof INSTANCE_ADMIN_ROLES)[number];

export const INSTANCE_ADMIN_ROLE_LABELS: Record<InstanceAdminRole, string> = {
  instance_admin: "Super Admin",
  platform_admin: "Platform Admin",
  operations_admin: "Operations Admin",
  finance_admin: "Finance Admin",
  support_admin: "Support Admin",
  analyst: "Read-only Analyst",
};

export const INSTANCE_ADMIN_ROLE_DESCRIPTIONS: Record<InstanceAdminRole, string> = {
  instance_admin: "Everything, including roles and instance settings.",
  platform_admin: "Runs the platform: workspaces, settings, feature flags and models. Cannot manage roles.",
  operations_admin: "Watches and controls work: workspaces, runs and health.",
  finance_admin: "Billing, orders, refunds, credits and cost reports. No settings or models.",
  support_admin: "Reads account and workspace details to help people. No content, no billing changes.",
  analyst: "Reads dashboards, usage and reports. Changes nothing.",
};

export const INSTANCE_PERMISSIONS = [
  "admin.console.view",
  "admin.audit.read",
  "admin.roles.read",
  "admin.roles.manage",
  "admin.users.read",
  "admin.users.suspend",
  "admin.workspaces.read",
  "admin.workspaces.suspend",
  "admin.credits.adjust",
  "admin.billing.read",
  "admin.billing.refund",
  "admin.runs.read",
  "admin.runs.control",
  "admin.models.manage",
  "admin.settings.read",
  "admin.settings.manage",
  "admin.flags.manage",
  "admin.analytics.read",
  "admin.reports.export",
  "admin.content.read",
] as const;
export type InstancePermission = (typeof INSTANCE_PERMISSIONS)[number];

const ALL = INSTANCE_PERMISSIONS;
const READ_ONLY: InstancePermission[] = ["admin.console.view", "admin.analytics.read"];

/** Fixed role-to-permission map. Changing it is a code change, reviewed like any other. */
export const INSTANCE_ROLE_PERMISSIONS: Record<InstanceAdminRole, readonly InstancePermission[]> = {
  instance_admin: ALL,
  platform_admin: ALL.filter((key) => key !== "admin.roles.manage" && key !== "admin.content.read"),
  operations_admin: [
    ...READ_ONLY, "admin.audit.read", "admin.users.read", "admin.workspaces.read", "admin.workspaces.suspend",
    "admin.runs.read", "admin.runs.control", "admin.settings.read",
  ],
  finance_admin: [
    ...READ_ONLY, "admin.audit.read", "admin.workspaces.read", "admin.users.read", "admin.billing.read",
    "admin.billing.refund", "admin.credits.adjust", "admin.reports.export",
  ],
  support_admin: [...READ_ONLY, "admin.users.read", "admin.workspaces.read", "admin.runs.read", "admin.billing.read"],
  analyst: [...READ_ONLY, "admin.workspaces.read", "admin.billing.read", "admin.runs.read"],
};

export function isInstanceAdminRole(value: unknown): value is InstanceAdminRole {
  return typeof value === "string" && (INSTANCE_ADMIN_ROLES as readonly string[]).includes(value);
}

/** The union of permissions for a set of role rows; unknown role strings grant nothing. */
export function instancePermissionsFor(roles: readonly string[]): InstancePermission[] {
  const granted = new Set<InstancePermission>();
  for (const role of roles) {
    if (!isInstanceAdminRole(role)) continue;
    for (const key of INSTANCE_ROLE_PERMISSIONS[role]) granted.add(key);
  }
  return INSTANCE_PERMISSIONS.filter((key) => granted.has(key));
}

/** What the admin app needs to know about the person using it. */
export interface InstanceAdminMe {
  userId: string;
  roles: InstanceAdminRole[];
  permissions: InstancePermission[];
}

export interface InstanceAdminRoleHolder {
  userId: string;
  name: string | null;
  email: string | null;
  roles: InstanceAdminRole[];
  grantedAt: string;
}

export const setInstanceAdminRolesSchema = z.object({
  roles: z.array(z.enum(INSTANCE_ADMIN_ROLES)).max(INSTANCE_ADMIN_ROLES.length),
  reason: z.string().trim().min(3).max(500),
}).strict();
export type SetInstanceAdminRoles = z.infer<typeof setInstanceAdminRolesSchema>;

/* ---------------- Instance audit log (§4.1) ---------------- */

export const INSTANCE_AUDIT_OUTCOMES = ["succeeded", "refused", "failed"] as const;
export type InstanceAuditOutcome = (typeof INSTANCE_AUDIT_OUTCOMES)[number];

export const INSTANCE_AUDIT_ACTOR_TYPES = ["user", "agent", "system"] as const;
export type InstanceAuditActorType = (typeof INSTANCE_AUDIT_ACTOR_TYPES)[number];

export interface InstanceAuditEvent {
  id: string;
  actorType: InstanceAuditActorType;
  actorId: string;
  actorName: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  companyId: string | null;
  outcome: InstanceAuditOutcome;
  /** Operational metadata only: never secrets, credentials or content. */
  metadata: Record<string, unknown>;
  requestId: string | null;
  createdAt: string;
}

export const instanceAuditQuerySchema = z.object({
  actorId: z.string().trim().min(1).max(200).optional(),
  action: z.string().trim().min(1).max(200).optional(),
  targetType: z.string().trim().min(1).max(100).optional(),
  targetId: z.string().trim().min(1).max(200).optional(),
  outcome: z.enum(INSTANCE_AUDIT_OUTCOMES).optional(),
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
export type InstanceAuditQuery = z.infer<typeof instanceAuditQuerySchema>;

export interface InstanceAuditPage {
  items: InstanceAuditEvent[];
  nextCursor: string | null;
}

/** Default number of days instance audit events are kept. */
export const INSTANCE_AUDIT_RETENTION_DAYS_DEFAULT = 400;

/* ---------------- Phase 2: people and workspaces (§4.2, §4.3) ---------------- */

export type AdminWorkspaceKind = "personal" | "team" | "company";
export const ADMIN_USER_STATUSES = ["active", "suspended"] as const;
export type AdminUserStatus = (typeof ADMIN_USER_STATUSES)[number];

/** Pause reason written when an admin suspends a workspace. */
export const ADMIN_WORKSPACE_PAUSE_REASON = "admin" as const;

export const adminUserListQuerySchema = z.object({
  query: z.string().trim().max(200).optional(),
  status: z.enum(ADMIN_USER_STATUSES).optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
export type AdminUserListQuery = z.infer<typeof adminUserListQuerySchema>;

export interface AdminUserRow {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  status: AdminUserStatus;
  createdAt: string;
  /** Null when the person has not been seen since activity tracking began. */
  lastActiveAt: string | null;
  workspaceCount: number;
  instanceRoles: InstanceAdminRole[];
  /** Sign-in methods from linked accounts, e.g. "credential", "google". */
  signInMethods: string[];
}

export interface AdminUserPage {
  items: AdminUserRow[];
  nextCursor: string | null;
}

export interface AdminPeopleSummary {
  totalUsers: number;
  newUsers7d: number;
  newUsers30d: number;
  /** Counts from last_active_at; people not seen since tracking began are not counted. */
  activeUsers1d: number;
  activeUsers7d: number;
  activeUsers30d: number;
  suspendedUsers: number;
  /** When last-active tracking began on this instance (earliest recorded activity), or null. */
  activityTrackedSince: string | null;
}

export interface AdminSuspension {
  suspendedAt: string;
  suspendedBy: { id: string; name: string | null } | null;
  reason: string;
}

export interface AdminUserWorkspace {
  companyId: string;
  name: string;
  issuePrefix: string;
  kind: AdminWorkspaceKind;
  status: string;
  membershipRole: string | null;
  membershipStatus: string;
  joinedAt: string;
}

/** A session's metadata. Never the token, never the IP address. */
export interface AdminUserSession {
  id: string;
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  /** A short device summary derived from the user agent, e.g. "Chrome on macOS". */
  device: string | null;
  current: boolean;
}

export interface AdminUserDetail extends AdminUserRow {
  image: string | null;
  suspension: AdminSuspension | null;
  workspaces: AdminUserWorkspace[];
  /** Counts over the last 30 days, across the person's workspaces. */
  requestsCreated30d: number;
  aiCostCents30d: number;
  creditPurchases: { count: number; amountMinor: number; currency: string | null };
  sessions: AdminUserSession[];
}

export interface AdminWorkspaceMember {
  userId: string;
  name: string | null;
  email: string | null;
  membershipRole: string | null;
  status: string;
  joinedAt: string;
  userStatus: AdminUserStatus;
}

export interface AdminWorkspaceDetail {
  companyId: string;
  name: string;
  issuePrefix: string;
  kind: AdminWorkspaceKind;
  status: string;
  pauseReason: string | null;
  pausedAt: string | null;
  createdAt: string;
  owner: { userId: string; name: string; email: string } | null;
  members: AdminWorkspaceMember[];
  balanceMicro: string;
  requestsByPhase: Record<string, number>;
  agentCount: number;
  /** Run counts by status over the last 30 days. */
  runs30d: Record<string, number>;
  aiCostCents30d: number;
  recentLedger: Array<{ id: string; kind: string; amountMicro: string; note: string | null; createdAt: string }>;
  orders: Array<{ id: string; status: string; credits: number; amountMinor: number; currency: string; createdAt: string; paidAt: string | null }>;
}

export const adminSuspendSchema = z.object({
  reason: z.string().trim().min(3).max(500),
}).strict();
export type AdminSuspendInput = z.infer<typeof adminSuspendSchema>;

/* ---------------- Phase 3: work and runs ---------------- */
// Every Work screen is read under admin.runs.read; cancel and retry need
// admin.runs.control. These shapes carry metadata only: never a request's
// prompt, a run's log, stdout/stderr, model output or document content.

const ADMIN_WORK_DATE = z.string().datetime({ offset: true });

export const adminRequestListQuerySchema = z.object({
  query: z.string().trim().max(200).optional(),
  /** A mission phase from MISSION_PHASES. */
  phase: z.string().trim().max(40).optional(),
  companyId: z.string().uuid().optional(),
  from: ADMIN_WORK_DATE.optional(),
  to: ADMIN_WORK_DATE.optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
export type AdminRequestListQuery = z.infer<typeof adminRequestListQuerySchema>;

export interface AdminRequestRow {
  id: string;
  /** The request's short title. The prompt is never returned. */
  title: string;
  phase: string;
  companyId: string;
  companyName: string;
  issuePrefix: string;
  createdBy: { userId: string; name: string | null } | null;
  createdAt: string;
  phaseEnteredAt: string;
  planningBudgetCents: number;
  executionBudgetCapCents: number | null;
  /** AI cost recorded against the request's project. */
  costCents: number;
  stopCode: string | null;
}

export interface AdminRequestPage {
  items: AdminRequestRow[];
  nextCursor: string | null;
}

export interface AdminRequestSummary {
  /** Request counts by phase, all time. */
  byPhase: Record<string, number>;
  created30d: number;
  completed30d: number;
  failed30d: number;
}

export interface AdminRequestTimelineEntry {
  /** e.g. "phase", "proposal", "node", "approval". */
  kind: string;
  /** A short machine label, e.g. the phase name or the approval status. */
  label: string;
  at: string;
}

export interface AdminRequestDetail extends AdminRequestRow {
  projectId: string;
  rootIssueId: string;
  currentStep: string | null;
  stepAttempts: number;
  approvedAt: string | null;
  launchedAt: string | null;
  completedAt: string | null;
  cancelledAt: string | null;
  /** Plan nodes by status. */
  nodesByStatus: Record<string, number>;
  /** Run counts by status for agents working on this request. */
  runsByStatus: Record<string, number>;
  timeline: AdminRequestTimelineEntry[];
}

export const adminAgentListQuerySchema = z.object({
  query: z.string().trim().max(200).optional(),
  status: z.string().trim().max(40).optional(),
  companyId: z.string().uuid().optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
export type AdminAgentListQuery = z.infer<typeof adminAgentListQuerySchema>;

export interface AdminAgentRow {
  id: string;
  name: string;
  role: string;
  title: string | null;
  status: string;
  lifecycleState: string;
  adapterType: string;
  /** The model id from the adapter config, if one is set. */
  model: string | null;
  companyId: string;
  companyName: string;
  issuePrefix: string;
  budgetMonthlyCents: number;
  lastHeartbeatAt: string | null;
  createdAt: string;
  /** Last 30 days. */
  runs30d: number;
  failedRuns30d: number;
  costCents30d: number;
}

export interface AdminAgentPage {
  items: AdminAgentRow[];
  nextCursor: string | null;
}

export interface AdminAgentSummary {
  byStatus: Record<string, number>;
  /** Agent counts by model id; agents with no model are under "unset". */
  byModel: Record<string, number>;
}

export const adminRunListQuerySchema = z.object({
  /** A run status from HEARTBEAT_RUN_STATUSES. */
  status: z.string().trim().max(40).optional(),
  companyId: z.string().uuid().optional(),
  agentId: z.string().uuid().optional(),
  from: ADMIN_WORK_DATE.optional(),
  to: ADMIN_WORK_DATE.optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
export type AdminRunListQuery = z.infer<typeof adminRunListQuerySchema>;

export interface AdminRunRow {
  id: string;
  status: string;
  agentId: string;
  agentName: string;
  companyId: string;
  companyName: string;
  issuePrefix: string;
  issueId: string | null;
  invocationSource: string;
  triggerDetail: string | null;
  errorCode: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  costCents: number;
  inputTokens: number;
  outputTokens: number;
}

export interface AdminRunPage {
  items: AdminRunRow[];
  nextCursor: string | null;
}

export interface AdminRunSummary {
  /** Counts right now. */
  queued: number;
  running: number;
  /** Last 24 hours. */
  succeeded24h: number;
  failed24h: number;
  cancelled24h: number;
  /** Median duration of runs that finished in the last 24 hours, or null. */
  medianDurationMs24h: number | null;
}

export interface AdminRunEvent {
  seq: number;
  /** The event type only, e.g. "tool_call", "status". Never its payload. */
  eventType: string;
  /** A tool name when the event is a tool call, otherwise null. */
  toolName: string | null;
  level: string | null;
  createdAt: string;
}

export interface AdminRunDetail extends AdminRunRow {
  runtimeMode: string;
  /** The error message after secret redaction, cut to 500 characters. Null when none. */
  error: string | null;
  exitCode: number | null;
  retryOfRunId: string | null;
  cancelledBy: { type: string; userId: string | null } | null;
  /** Cost lines for this run, by provider and model. */
  costs: Array<{ provider: string; model: string; inputTokens: number; outputTokens: number; costCents: number }>;
  events: AdminRunEvent[];
  canCancel: boolean;
  canRetry: boolean;
  /** Why Retry is not available, when canRetry is false and the run has stopped. */
  retryBlockedReason: string | null;
}

export const adminRunControlSchema = z.object({
  reason: z.string().trim().min(3).max(500),
}).strict();
export type AdminRunControlInput = z.infer<typeof adminRunControlSchema>;

/* ---------------- Phase 4: money and models ---------------- */
// Orders and plans are read under admin.billing.read, usage and cost under
// admin.analytics.read, and the models page under admin.models.manage.
// Never returned: provider webhook payloads, provider keys or credentials (only
// whether one is set), card or bank details, prompts or model output.
// Money stays in minor units with its currency; AI cost stays in US cents.

const ADMIN_MONEY_DATE = z.string().datetime({ offset: true });

export const ADMIN_ORDER_STATUSES = ["created", "paid", "failed", "refund_pending", "refunded", "partly_refunded"] as const;
export type AdminOrderStatus = (typeof ADMIN_ORDER_STATUSES)[number];

export const adminOrderListQuerySchema = z.object({
  /** Matches the workspace name, the pack name or the order id. */
  query: z.string().trim().max(200).optional(),
  status: z.enum(ADMIN_ORDER_STATUSES).optional(),
  companyId: z.string().uuid().optional(),
  from: ADMIN_MONEY_DATE.optional(),
  to: ADMIN_MONEY_DATE.optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
}).strict();
export type AdminOrderListQuery = z.infer<typeof adminOrderListQuerySchema>;

export interface AdminOrderRow {
  id: string;
  companyId: string;
  companyName: string;
  buyer: { userId: string; name: string | null; email: string | null };
  packId: string;
  packName: string;
  credits: number;
  amountMinor: number;
  refundedMinor: number;
  currency: string;
  status: AdminOrderStatus;
  provider: string;
  createdAt: string;
  paidAt: string | null;
}

export interface AdminOrderPage {
  items: AdminOrderRow[];
  nextCursor: string | null;
}

/** Money in one currency over the range. Every figure is a sum of recorded orders and plan charges. */
export interface AdminMoneyTotals {
  currency: string;
  /** Paid one-time orders plus monthly plan charges. */
  grossMinor: number;
  refundedMinor: number;
  netMinor: number;
  paidOrders: number;
  planCharges: number;
}

export interface AdminOrderSummary {
  from: string;
  to: string;
  /** Orders created in the range, by status. */
  byStatus: Record<AdminOrderStatus, number>;
  /** One entry per currency seen in the range; empty when nothing was paid. */
  totals: AdminMoneyTotals[];
  /** Same totals for the period of equal length just before `from`. */
  previousTotals: AdminMoneyTotals[];
  activePlans: number;
  flaggedEvents: number;
}

/** A provider event as metadata: the payload is never returned. */
export interface AdminPaymentEventRow {
  id: string;
  provider: string;
  providerEventId: string;
  type: string;
  /** `credited`, `refunded`, `failed`, `ignored`, `no_order` or `amount_mismatch`. */
  outcome: string;
  receivedAt: string;
}

/** A credit ledger entry that the order or plan caused. */
export interface AdminLedgerEntryRow {
  id: string;
  kind: string;
  /** Signed credits, as a decimal string to keep micro-credit precision. */
  credits: string;
  note: string | null;
  createdAt: string;
}

export interface AdminOrderDetail extends AdminOrderRow {
  events: AdminPaymentEventRow[];
  ledger: AdminLedgerEntryRow[];
  /** Whether the viewer could refund it now: paid or partly refunded, with money left. */
  canRefund: boolean;
}

export interface AdminPlanChargeRow {
  id: string;
  amountMinor: number;
  refundedMinor: number;
  credits: number;
  chargedAt: string;
}

export interface AdminSubscriptionDetail {
  id: string;
  companyId: string;
  companyName: string;
  buyer: { userId: string; name: string | null; email: string | null };
  planId: string;
  planName: string;
  credits: number;
  amountMinor: number;
  currency: string;
  provider: string;
  status: string;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  createdAt: string;
  charges: AdminPlanChargeRow[];
  events: AdminPaymentEventRow[];
}

export const ADMIN_USAGE_GROUPS = ["day", "workspace", "user", "project", "agent", "model", "provider"] as const;
export type AdminUsageGroup = (typeof ADMIN_USAGE_GROUPS)[number];

export const ADMIN_USAGE_PAID_BY = ["platform", "workspace", "subscription", "unknown"] as const;
export type AdminUsagePaidBy = (typeof ADMIN_USAGE_PAID_BY)[number];

export const adminUsageQuerySchema = z.object({
  groupBy: z.enum(ADMIN_USAGE_GROUPS).default("day"),
  /** Defaults to 30 days before `to`; the range may span at most 366 days. */
  from: ADMIN_MONEY_DATE.optional(),
  to: ADMIN_MONEY_DATE.optional(),
  companyId: z.string().uuid().optional(),
  paidBy: z.enum(ADMIN_USAGE_PAID_BY).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
}).strict();
export type AdminUsageQuery = z.infer<typeof adminUsageQuerySchema>;

export interface AdminUsageFigures {
  costCents: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Recorded cost rows. */
  events: number;
  /** Distinct runs with cost. */
  runs: number;
}

export interface AdminUsageRow extends AdminUsageFigures {
  /** The group's id: a date (YYYY-MM-DD, UTC), a company, user, project or agent id, a model or a provider. Null for rows with no value. */
  key: string | null;
  /** A readable name; null when the group has none (a deleted agent, a run with no person). */
  label: string | null;
  /** For workspace, project, agent and user groups: the workspace it belongs to, when there is exactly one. */
  companyId: string | null;
  companyName: string | null;
}

export interface AdminUsageReport {
  from: string;
  to: string;
  groupBy: AdminUsageGroup;
  totals: AdminUsageFigures;
  previousTotals: AdminUsageFigures;
  /** Cost split by who paid, over the whole range. */
  byPaidBy: Record<AdminUsagePaidBy, number>;
  /** Credits charged in the range (usage and fee ledger entries), as a positive decimal string. */
  creditsCharged: string;
  /** The same as creditsCharged, for the period of equal length just before `from`. */
  previousCreditsCharged: string;
  /** Rows sorted by cost, highest first (by date for `day`), at most `limit`. */
  rows: AdminUsageRow[];
  /** True when more groups exist than `limit`. */
  truncated: boolean;
}

export interface AdminModelPrice {
  /** US dollars per million tokens, as the price list gives them. */
  inputPerMillionUsd: number | null;
  outputPerMillionUsd: number | null;
}

export interface AdminPlatformModelRow {
  /** As configured, e.g. `openrouter/<vendor>/<model>`. */
  model: string;
  /** The price list's entry, or null when the list has no price for it. */
  price: AdminModelPrice | null;
  /** Usage in the range on any key. */
  usage: AdminUsageFigures;
}

export interface AdminProviderRow {
  provider: string;
  usage: AdminUsageFigures;
  models: number;
  lastUsedAt: string | null;
}

export interface AdminModelsOverview {
  from: string;
  to: string;
  credits: {
    enabled: boolean;
    markup: number;
    creditValueUsdCents: number;
    runCeilingCredits: number;
  };
  /** Whether the deployment set the platform OpenRouter key. The key itself is never returned. */
  platformKeyConfigured: boolean;
  /** The payment provider the deployment configured, or null. */
  paymentProvider: string | null;
  priceList: {
    state: string;
    version: string | null;
    modelCount: number;
    retrievedAt: string | null;
    lastError: string | null;
  };
  platformModels: AdminPlatformModelRow[];
  /** Models with usage in the range, by cost, including ones not on the platform list. */
  topModels: Array<{ model: string; provider: string; usage: AdminUsageFigures; onPlatformList: boolean }>;
  providers: AdminProviderRow[];
}

export const adminModelsQuerySchema = z.object({
  from: ADMIN_MONEY_DATE.optional(),
  to: ADMIN_MONEY_DATE.optional(),
}).strict();
export type AdminModelsQuery = z.infer<typeof adminModelsQuerySchema>;

export const adminPriceRefreshSchema = z.object({
  reason: z.string().trim().min(3).max(500),
}).strict();
export type AdminPriceRefreshInput = z.infer<typeof adminPriceRefreshSchema>;
