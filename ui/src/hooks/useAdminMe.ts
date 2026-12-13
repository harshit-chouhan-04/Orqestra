import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import type { InstanceAdminMe, InstancePermission } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { instanceAdminApi } from "@/api/instanceAdmin";
import { queryKeys } from "@/lib/queryKeys";

/** Statuses that mean "this person holds no admin role", not a failure. */
const NO_ROLE_STATUSES = new Set([401, 403, 404]);

/** The viewer's admin roles, or null when they hold none. Other failures still throw. */
export async function fetchAdminMeOrNull(): Promise<InstanceAdminMe | null> {
  try {
    return await instanceAdminApi.me();
  } catch (error) {
    if (error instanceof ApiError && NO_ROLE_STATUSES.has(error.status)) return null;
    throw error;
  }
}

/** One query definition so the access gate and the admin shell share a cache entry. */
export function adminMeQueryOptions() {
  return {
    queryKey: queryKeys.instanceAdmin.me,
    queryFn: fetchAdminMeOrNull,
    staleTime: 60_000,
  } as const;
}

/** Whether `me` grants `permission`. No roles grant nothing. */
export function adminCan(me: InstanceAdminMe | null | undefined, permission: InstancePermission): boolean {
  return !!me && me.permissions.includes(permission);
}

export function useAdminMe() {
  return useQuery(adminMeQueryOptions());
}

/**
 * The viewer's admin permissions for showing or hiding admin UI. The server
 * still checks every route; this only avoids offering actions that would fail.
 */
export function useAdminPermissions() {
  const query = useAdminMe();
  const me = query.data;
  const can = useCallback((permission: InstancePermission) => adminCan(me, permission), [me]);
  return { me, can, query };
}
