import type {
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

export const instanceAdminApi = {
  /** The viewer's admin roles and permissions. 403 when they hold no admin role. */
  me: () => api.get<InstanceAdminMe>("/instance/admin/me"),
  roles: () => api.get<InstanceAdminRoleHolder[]>("/instance/admin/roles"),
  setRoles: (userId: string, body: SetInstanceAdminRoles) =>
    api.put<InstanceAdminRoleHolder>(`/instance/admin/users/${encodeURIComponent(userId)}/roles`, body),
  audit: (filters: InstanceAuditFilters, cursor?: string | null, limit?: number) =>
    api.get<InstanceAuditPage>(`/instance/admin/audit${auditQueryString(filters, cursor, limit)}`),
};
