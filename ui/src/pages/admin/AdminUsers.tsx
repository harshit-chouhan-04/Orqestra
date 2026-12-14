import { useEffect, useId, useMemo, useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Activity, Ban, Search, UserPlus, Users } from "lucide-react";
import {
  ADMIN_USER_STATUSES,
  INSTANCE_ADMIN_ROLE_LABELS,
  type AdminPeopleSummary,
  type AdminUserRow,
  type AdminUserStatus,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { instanceAdminApi, type AdminUserFilters } from "@/api/instanceAdmin";
import { DataTable, type DataTableColumn } from "@/components/DataTable";
import { MetricCard } from "@/components/MetricCard";
import { ResourceHeader } from "@/components/ResourceHeader";
import { StatusBadge } from "@/components/StatusBadge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { signInMethodLabel, userStatusBadge } from "@/lib/admin-status";
import { queryKeys } from "@/lib/queryKeys";
import { useSearchParams } from "@/lib/router";
import { formatDate, formatDateTime, formatNumber, relativeTime } from "@/lib/utils";

const PAGE_SIZE = 50;
const SEARCH_DEBOUNCE_MS = 300;
const DAY_MS = 24 * 60 * 60 * 1000;

const STATUS_LABEL: Record<AdminUserStatus, string> = { active: "Active", suspended: "Suspended" };

/**
 * What the 30-day active count covers. Last-active tracking starts when the
 * instance first records it, so a recent or missing start must say so.
 */
export function activityCaveat(trackedSince: string | null, now: number = Date.now()): string {
  if (!trackedSince) return "Not recorded yet";
  if (now - new Date(trackedSince).getTime() < 30 * DAY_MS) return `Counted since ${formatDate(trackedSince)}`;
  return "Seen in the last 30 days";
}

/** A last-active cell: relative time, absolute time on hover. */
export function LastActive({ at }: { at: string | null }) {
  if (!at) return <span className="text-muted-foreground">Not recorded</span>;
  return <time dateTime={at} title={formatDateTime(at, { includeTimeZone: true })}>{relativeTime(at)}</time>;
}

export function RoleBadges({ roles }: { roles: AdminUserRow["instanceRoles"] }) {
  if (roles.length === 0) return <span className="text-muted-foreground">—</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {roles.map((role) => <Badge key={role} variant="secondary">{INSTANCE_ADMIN_ROLE_LABELS[role]}</Badge>)}
    </div>
  );
}

const USER_COLUMNS: readonly DataTableColumn<AdminUserRow>[] = [
  {
    id: "person",
    header: "Person",
    hideable: false,
    cell: (row) => (
      <span className="flex flex-col">
        <span>{row.name || row.email}</span>
        <span className="text-xs font-normal text-muted-foreground">{row.email}</span>
      </span>
    ),
  },
  { id: "status", header: "Status", cell: (row) => <StatusBadge {...userStatusBadge(row.status)} /> },
  { id: "workspaces", header: "Workspaces", align: "end", mono: true, cell: (row) => formatNumber(row.workspaceCount) },
  { id: "roles", header: "Admin roles", cell: (row) => <RoleBadges roles={row.instanceRoles} /> },
  {
    id: "signIn",
    header: "Sign-in",
    cell: (row) => (row.signInMethods.length ? row.signInMethods.map(signInMethodLabel).join(", ") : <span className="text-muted-foreground">—</span>),
  },
  { id: "joined", header: "Joined", mono: true, cell: (row) => formatDate(row.createdAt) },
  { id: "lastActive", header: "Last active", cell: (row) => <LastActive at={row.lastActiveAt} /> },
];

function PeopleSummary() {
  const summary = useQuery({ queryKey: queryKeys.instanceAdmin.peopleSummary, queryFn: () => instanceAdminApi.peopleSummary() });
  if (summary.isLoading) return <Skeleton className="h-24 w-full" />;
  if (summary.isError || !summary.data) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-destructive">The summary didn't load: {describeError(summary.error).body}</span>
        <Button size="sm" variant="outline" onClick={() => summary.refetch()}>Try again</Button>
      </div>
    );
  }
  return <SummaryCards data={summary.data} />;
}

function SummaryCards({ data }: { data: AdminPeopleSummary }) {
  return (
    <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <MetricCard appearance="card" icon={Users} value={formatNumber(data.totalUsers)} label="People" description="Everyone with an account" />
      <MetricCard appearance="card" icon={UserPlus} value={formatNumber(data.newUsers30d)} label="New in 30 days"
        description={`${formatNumber(data.newUsers7d)} in the last 7 days`} />
      <MetricCard appearance="card" icon={Activity} value={formatNumber(data.activeUsers30d)} label="Active in 30 days"
        description={activityCaveat(data.activityTrackedSince)} />
      <MetricCard appearance="card" icon={Ban} value={formatNumber(data.suspendedUsers)} label="Suspended" description="Can't sign in" />
    </div>
  );
}

/** People → Users: everyone with an account, searched and paged on the server. */
export function AdminUsersPage() {
  const searchId = useId();
  const [searchParams, setSearchParams] = useSearchParams();
  const urlQuery = searchParams.get("q") ?? "";
  const rawStatus = searchParams.get("status");
  const status = (ADMIN_USER_STATUSES as readonly string[]).includes(rawStatus ?? "") ? (rawStatus as AdminUserStatus) : undefined;
  const [draft, setDraft] = useState(urlQuery);

  // Keep the box in step when the URL changes from outside (back button, a link).
  useEffect(() => { setDraft((current) => (current.trim() === urlQuery ? current : urlQuery)); }, [urlQuery]);

  // Write the search to the URL once typing pauses; the query below follows the URL.
  useEffect(() => {
    if (draft.trim() === urlQuery) return;
    const timer = setTimeout(() => {
      setSearchParams((current) => {
        const next = new URLSearchParams(current);
        if (draft.trim()) next.set("q", draft.trim());
        else next.delete("q");
        return next;
      }, { replace: true });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draft, urlQuery, setSearchParams]);

  function setStatus(value: AdminUserStatus | undefined) {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (value) next.set("status", value);
      else next.delete("status");
      return next;
    }, { replace: true });
  }

  const filters = useMemo<AdminUserFilters>(() => ({ query: urlQuery || undefined, status }), [urlQuery, status]);
  const users = useInfiniteQuery({
    queryKey: queryKeys.instanceAdmin.users(filters as Record<string, string | undefined>),
    queryFn: ({ pageParam }) => instanceAdminApi.users(filters, pageParam, PAGE_SIZE),
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.nextCursor,
  });
  const rows = useMemo(() => users.data?.pages.flatMap((page) => page.items), [users.data]);
  const filtered = !!urlQuery || !!status;

  function clearFilters() {
    setDraft("");
    setSearchParams(new URLSearchParams(), { replace: true });
  }

  return (
    <>
      <ResourceHeader title="Users" description="Everyone with an account on this instance: their status, workspaces and admin roles." />
      <PeopleSummary />
      <DataTable
        label="Users"
        columns={USER_COLUMNS}
        rows={rows}
        rowKey={(row) => row.id}
        rowLabel={(row) => row.name || row.email}
        rowHref={(row) => `/admin/users/${encodeURIComponent(row.id)}`}
        isLoading={users.isLoading}
        error={users.error}
        onRetry={() => users.refetch()}
        errorAction="load the users"
        toolbar={(
          <div className="relative min-w-0 flex-1 sm:max-w-xs">
            <label htmlFor={searchId} className="sr-only">Search by name or email</label>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input id={searchId} type="search" className="pl-8" placeholder="Search by name or email" value={draft}
              onChange={(event) => setDraft(event.target.value)} />
          </div>
        )}
        filters={(
          <div role="group" aria-label="Status" className="flex flex-wrap gap-1">
            <Button type="button" size="sm" variant={!status ? "default" : "outline"} aria-pressed={!status} onClick={() => setStatus(undefined)}>All</Button>
            {ADMIN_USER_STATUSES.map((item) => (
              <Button key={item} type="button" size="sm" variant={status === item ? "default" : "outline"} aria-pressed={status === item}
                onClick={() => setStatus(item)}>{STATUS_LABEL[item]}</Button>
            ))}
          </div>
        )}
        empty={filtered
          ? { message: "No one matches this search and status.", action: "Clear filters", onAction: clearFilters }
          : { message: "No accounts yet. People show here once they sign up or are invited and sign in." }}
        pagination={{
          hasMore: !!users.hasNextPage,
          isLoadingMore: users.isFetchingNextPage,
          onLoadMore: () => { void users.fetchNextPage(); },
        }}
      />
    </>
  );
}
