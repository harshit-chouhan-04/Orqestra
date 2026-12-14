import type {
  AdminPeopleSummary,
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

const userPath = (userId: string) => `/instance/admin/users/${encodeURIComponent(userId)}`;
const workspacePath = (companyId: string) => `/instance/admin/workspaces/${encodeURIComponent(companyId)}`;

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
};
