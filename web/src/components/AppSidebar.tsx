import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { LifeBuoy, LogOut, Plus, Search, X } from "lucide-react";
import { Link, NavLink } from "react-router-dom";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { missionsApi } from "../api/missions";
import { useWorkspace } from "../context/WorkspaceContext";
import { formatCredits, isLowBalance } from "../lib/credits";
import { queryKeys } from "../lib/queryKeys";
import { requestStatus, sortRequests, type RequestStatus } from "../lib/status";
import { cn } from "../lib/utils";
import { useCredits } from "./CreditBalance";
import { ORQESTRA_NAV, Wordmark, useSignOut } from "./OrqestraFrame";
import { QueryErrorState, useQueryView } from "./QueryView";
import { ReportProblem } from "./ReportProblem";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";

/** How many of the newest requests the sidebar lists. */
export const SIDEBAR_LIMIT = 50;

/** The mark beside each request: its status by shape as well as color. */
export const STATUS_DOT: Record<RequestStatus, string> = {
  needs_you: "size-1.75 rotate-45 bg-orq-coral",
  planning: "size-2 rounded-full border border-dashed border-orq-ink-muted",
  working: "size-2 rounded-full border-2 border-orq-accent",
  done: "size-2 rounded-full bg-orq-success",
  stopped: "size-2 bg-orq-ink-muted",
};

const ROW = "orq-focus flex items-center gap-2.5 rounded-xl px-3 text-sm transition-colors";

function Recents({ onNavigate }: { onNavigate: () => void }) {
  const { companyId } = useWorkspace();
  const [filter, setFilter] = useState("");
  const listQuery = useQuery({
    queryKey: queryKeys.missions.page(companyId, { limit: SIDEBAR_LIMIT }),
    queryFn: () => missionsApi.list(companyId, { limit: SIDEBAR_LIMIT }),
  });
  const view = useQueryView(listQuery);
  const items = useMemo(() => sortRequests(listQuery.data?.items ?? []), [listQuery.data]);
  const wanted = filter.trim().toLowerCase();
  const shown = wanted ? items.filter((item) => item.title.toLowerCase().includes(wanted)) : items;

  return (
    <>
      <div className="px-3">
        <label className="mt-2 flex h-10 items-center gap-2 rounded-xl px-3 text-orq-ink-muted focus-within:bg-orq-raised focus-within:outline-2 focus-within:outline-orq-accent">
          <Search className="size-4 shrink-0" aria-hidden="true" />
          <span className="sr-only">Search your requests</span>
          <input
            type="search"
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="Search requests"
            className="w-full bg-transparent text-sm text-orq-ink outline-none placeholder:text-orq-ink-muted"
          />
        </label>
      </div>
      <nav aria-label="Your requests" className="min-h-0 flex-1 overflow-y-auto px-3">
        <p className="px-3 pb-1.5 pt-4.5 text-xs font-semibold uppercase tracking-wider text-orq-ink-muted">Requests</p>
        {listQuery.isLoading ? (
          <div className="space-y-2 px-3">{[0, 1, 2].map((key) => <Skeleton key={key} className="h-8 rounded-lg" />)}</div>
        ) : view.kind === "error" ? (
          <QueryErrorState error={view.error} action="load your requests" onRetry={view.retry} retrying={view.isFetching} />
        ) : !items.length ? (
          <p className="px-3 py-2 text-sm text-orq-ink-muted">Your requests appear here.</p>
        ) : !shown.length ? (
          <p className="px-3 py-2 text-sm text-orq-ink-muted">No request called “{filter.trim()}”.</p>
        ) : (
          <ul>
            {shown.map((item) => {
              const status = requestStatus(item);
              return (
                <li key={item.id}>
                  <NavLink
                    to={`/work/${item.id}`}
                    onClick={onNavigate}
                    className={({ isActive }) => cn(
                      ROW,
                      "min-h-10",
                      isActive ? "bg-orq-stone font-semibold text-orq-ink" : "text-orq-ink-soft hover:bg-orq-stone",
                    )}
                  >
                    <span className={cn("shrink-0", STATUS_DOT[status])} aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{item.title}</span>
                    {status === "needs_you" ? <span className="sr-only">, needs you</span> : null}
                  </NavLink>
                </li>
              );
            })}
          </ul>
        )}
      </nav>
    </>
  );
}

function Me() {
  const { user } = useWorkspace();
  const credits = useCredits();
  const signOut = useSignOut();
  const name = user.name || user.email || "";
  const low = credits.data?.enabled ? isLowBalance(credits.data) : false;
  return (
    <div className="flex items-center gap-2.5 pl-6 pr-3 pt-2">
      <span className="grid size-9 shrink-0 place-items-center rounded-full bg-orq-ink text-xs font-semibold text-orq-surface" aria-hidden="true">
        {name.trim().charAt(0).toUpperCase() || "?"}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-semibold text-orq-ink">{name}</span>
        {credits.data?.enabled ? (
          <Link to="/settings#credits" className={cn("orq-focus block text-xs tabular-nums hover:underline", low ? "text-orq-warn" : "text-orq-ink-muted")}>
            {formatCredits(credits.data.balanceMicro)} credits{low ? ", running low" : ""}
          </Link>
        ) : null}
      </span>
      <button
        type="button"
        onClick={() => signOut.mutate()}
        disabled={signOut.isPending}
        title="Sign out"
        className="orq-focus grid size-11 shrink-0 place-items-center rounded-full text-orq-ink-muted hover:bg-orq-stone hover:text-orq-ink"
      >
        <LogOut className="size-4" aria-hidden="true" />
        <span className="sr-only">Sign out</span>
      </button>
    </div>
  );
}

/**
 * The signed-in app's navigation, on the left like a chat app: a new request,
 * your requests, the main pages, then you. On a small screen it is a drawer.
 */
export function AppSidebar({ open, onClose }: { open: boolean; onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  return (
    <>
      {open ? <div className="fixed inset-0 z-40 bg-orq-ink/35 lg:hidden" aria-hidden="true" onClick={onClose} /> : null}
      <aside
        aria-label="Requests and navigation"
        className={cn(
          "fixed inset-y-0 left-0 z-50 flex w-72 max-w-full flex-col border-r border-orq-border bg-orq-sunken pb-4 transition-transform duration-200 lg:static lg:w-68 lg:translate-x-0",
          open ? "translate-x-0" : "invisible -translate-x-full lg:visible",
        )}
      >
        <div className="flex items-center justify-between pb-3.5 pl-5 pr-3 pt-4.5">
          <Wordmark />
          <button ref={closeRef} type="button" onClick={onClose} className="orq-focus grid size-11 place-items-center rounded-full hover:bg-orq-stone lg:hidden">
            <X className="size-4.5" aria-hidden="true" />
            <span className="sr-only">Close the menu</span>
          </button>
        </div>
        <div className="px-3">
          <Link to="/" onClick={onClose} className="orq-focus flex h-11 items-center gap-2.5 rounded-xl border border-orq-border-strong bg-orq-raised px-3.5 text-sm font-medium text-orq-ink hover:border-orq-ink">
            <Plus className="size-4.5" aria-hidden="true" />New request
          </Link>
        </div>
        <Recents onNavigate={onClose} />
        <nav aria-label="Main" className="grid border-t border-orq-border-strong px-3 py-2.5">
          {ORQESTRA_NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              onClick={onClose}
              className={({ isActive }) => cn(ROW, "min-h-9.5", isActive ? "bg-orq-stone text-orq-ink" : "text-orq-ink-soft hover:bg-orq-stone")}
            >
              <item.icon className="size-4.5" strokeWidth={1.7} aria-hidden="true" />{item.label}
            </NavLink>
          ))}
          <ReportProblem onOpen={onClose} className={cn(ROW, "min-h-9.5 text-left text-orq-ink-soft hover:bg-orq-stone")}>
            <LifeBuoy className="size-4.5" strokeWidth={1.7} aria-hidden="true" />Report a problem
          </ReportProblem>
        </nav>
        <div className="px-3 pb-1"><WorkspaceSwitcher /></div>
        <Me />
      </aside>
    </>
  );
}
