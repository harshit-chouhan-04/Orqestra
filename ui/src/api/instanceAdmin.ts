import type {
  AdminAgentListQuery,
  AdminAgentPage,
  AdminAgentSummary,
  AdminPeopleSummary,
  AdminRequestDetail,
  AdminRequestListQuery,
  AdminRequestPage,
  AdminRequestSummary,
  AdminRunControlInput,
  AdminRunDetail,
  AdminRunListQuery,
  AdminRunPage,
  AdminRunSummary,
  AdminSuspendInput,
  AdminUserDetail,
  AdminUserListQuery,
  AdminUserPage,
  AdminWorkspaceDetail,
  InstanceAdminMe,
  InstanceAdminRoleHolder,
  InstanceAuditPage,
  InstanceAuditQuery,
  SetInstanceAdminRoles,
} from "@paperclipai/shared";
import { api } from "./client";

/** Audit filters as the admin app sends them; every field is optional. */
export type InstanceAuditFilters = Partial<Omit<InstanceAuditQuery, "limit" | "cursor">>;

/** The audit query string, keeping only filters that are set. */
export function auditQueryString(filters: InstanceAuditFilters, cursor?: string | null, limit?: number): string {
  const params = new URLSearchParams();
  for (const key of ["actorId", "action", "targetType", "targetId", "outcome", "from", "to"] as const) {
    const value = filters[key];
    if (value) params.set(key, value);
  }
  if (cursor) params.set("cursor", cursor);
  if (limit) params.set("limit", String(limit));
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** User list filters as the admin app sends them. */
export type AdminUserFilters = Partial<Pick<AdminUserListQuery, "query" | "status">>;

/** The user list query string, keeping only filters that are set. */
export function userListQueryString(filters: AdminUserFilters, cursor?: string | null, limit?: number): string {
  const params = new URLSearchParams();
  if (filters.query?.trim()) params.set("query", filters.query.trim());
  if (filters.status) params.set("status", filters.status);
  if (cursor) params.set("cursor", cursor);
  if (limit) params.set("limit", String(limit));
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** Request list filters as the admin app sends them. */
export type AdminRequestFilters = Partial<Pick<AdminRequestListQuery, "query" | "phase" | "companyId" | "from" | "to">>;
/** Agent list filters as the admin app sends them. */
export type AdminAgentFilters = Partial<Pick<AdminAgentListQuery, "query" | "status" | "companyId">>;
/** Run list filters as the admin app sends them. */
export type AdminRunFilters = Partial<Pick<AdminRunListQuery, "status" | "companyId" | "agentId" | "from" | "to">>;

/** A list query string from string filters, keeping only those that are set. */
export function filterQueryString(filters: Record<string, string | undefined>, cursor?: string | null, limit?: number): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) {
    const trimmed = value?.trim();
    if (trimmed) params.set(key, trimmed);
  }
  if (cursor) params.set("cursor", cursor);
  if (limit) params.set("limit", String(limit));
  const query = params.toString();
  return query ? `?${query}` : "";
}

/** The run retry response (202): the new run's id, or null with the reason the wakeup was skipped. */
export interface AdminRunRetryResult {
  runId: string | null;
  skipped?: string | null;
}

const userPath = (userId: string) => `/instance/admin/users/${encodeURIComponent(userId)}`;
const workspacePath = (companyId: string) => `/instance/admin/workspaces/${encodeURIComponent(companyId)}`;
const requestPath = (requestId: string) => `/instance/admin/requests/${encodeURIComponent(requestId)}`;
const runPath = (runId: string) => `/instance/admin/runs/${encodeURIComponent(runId)}`;

export const instanceAdminApi = {
  /** The viewer's admin roles and permissions. 403 when they hold no admin role. */
  me: () => api.get<InstanceAdminMe>("/instance/admin/me"),
  roles: () => api.get<InstanceAdminRoleHolder[]>("/instance/admin/roles"),
  setRoles: (userId: string, body: SetInstanceAdminRoles) =>
    api.put<InstanceAdminRoleHolder>(`/instance/admin/users/${encodeURIComponent(userId)}/roles`, body),
  audit: (filters: InstanceAuditFilters, cursor?: string | null, limit?: number) =>
    api.get<InstanceAuditPage>(`/instance/admin/audit${auditQueryString(filters, cursor, limit)}`),
  peopleSummary: () => api.get<AdminPeopleSummary>("/instance/admin/people/summary"),
  users: (filters: AdminUserFilters, cursor?: string | null, limit?: number) =>
    api.get<AdminUserPage>(`/instance/admin/users${userListQueryString(filters, cursor, limit)}`),
  user: (userId: string) => api.get<AdminUserDetail>(userPath(userId)),
  suspendUser: (userId: string, body: AdminSuspendInput) => api.post<AdminUserDetail>(`${userPath(userId)}/suspend`, body),
  unsuspendUser: (userId: string, body: AdminSuspendInput) => api.post<AdminUserDetail>(`${userPath(userId)}/unsuspend`, body),
  workspace: (companyId: string) => api.get<AdminWorkspaceDetail>(workspacePath(companyId)),
  suspendWorkspace: (companyId: string, body: AdminSuspendInput) =>
    api.post<AdminWorkspaceDetail>(`${workspacePath(companyId)}/suspend`, body),
  unsuspendWorkspace: (companyId: string, body: AdminSuspendInput) =>
    api.post<AdminWorkspaceDetail>(`${workspacePath(companyId)}/unsuspend`, body),
  requestSummary: () => api.get<AdminRequestSummary>("/instance/admin/requests/summary"),
  requests: (filters: AdminRequestFilters, cursor?: string | null, limit?: number) =>
    api.get<AdminRequestPage>(`/instance/admin/requests${filterQueryString(filters, cursor, limit)}`),
  request: (requestId: string) => api.get<AdminRequestDetail>(requestPath(requestId)),
  agentSummary: () => api.get<AdminAgentSummary>("/instance/admin/agents/summary"),
  agents: (filters: AdminAgentFilters, cursor?: string | null, limit?: number) =>
    api.get<AdminAgentPage>(`/instance/admin/agents${filterQueryString(filters, cursor, limit)}`),
  runSummary: () => api.get<AdminRunSummary>("/instance/admin/runs/summary"),
  runs: (filters: AdminRunFilters, cursor?: string | null, limit?: number) =>
    api.get<AdminRunPage>(`/instance/admin/runs${filterQueryString(filters, cursor, limit)}`),
  run: (runId: string) => api.get<AdminRunDetail>(runPath(runId)),
  cancelRun: (runId: string, body: AdminRunControlInput) => api.post<unknown>(`${runPath(runId)}/cancel`, body),
  retryRun: (runId: string, body: AdminRunControlInput) => api.post<AdminRunRetryResult>(`${runPath(runId)}/retry`, body),
};
