import { CreditBalance } from "./CreditBalance";
import { WorkspaceSwitcher } from "./WorkspaceSwitcher";
import { useEffect, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Compass, FolderOpen, Home, LogOut, MessageSquare, Settings, Sparkles, Users, Zap } from "lucide-react";
import { NavLink, useNavigate } from "react-router-dom";
import { Button } from "@paperclipai/ui-kit/button";
import { authApi } from "../api/auth";
import { instanceSettingsApi } from "../api/instanceSettings";
import { useWorkspace } from "../context/WorkspaceContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { EmptyState } from "./EmptyState";
import { PageSkeleton } from "./PageSkeleton";

export const ORQESTRA_NAV = [
  { to: "/", label: "Home", icon: Home, end: true },
  { to: "/chat", label: "Chat", icon: MessageSquare, end: false },
  { to: "/work", label: "My Work", icon: FolderOpen, end: false },
  { to: "/automations", label: "Automations", icon: Zap, end: false },
  { to: "/discover", label: "Discover", icon: Compass, end: false },
  { to: "/team", label: "Team", icon: Users, end: false },
  { to: "/settings", label: "Settings", icon: Settings, end: false },
] as const;

/** Whether this Orqestra is turned on: it needs Missions and its own flag. */
export function useOrqestraEnabled() {
  const query = useQuery({
    queryKey: queryKeys.instance.experimentalSettings,
    queryFn: () => instanceSettingsApi.getExperimental(),
  });
  return {
    loading: query.isLoading,
    enabled: query.data?.enableMissions === true && query.data?.enableOrqestraHome === true,
  };
}

/** Signs out, clears every cached answer, and returns to sign-in. */
export function useSignOut() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  return useMutation({
    mutationFn: () => authApi.signOut(),
    onSettled: () => {
      queryClient.clear();
      navigate("/sign-in", { replace: true });
    },
  });
}

function OrqestraNav() {
  return (
    <nav aria-label="Orqestra" className="border-b border-orq-border">
      <ul className="flex gap-0.5 overflow-x-auto sm:gap-1 sm:px-1">
        {ORQESTRA_NAV.map((item) => (
          <li key={item.to}>
            <NavLink
              to={item.to}
              end={item.end}
              className={({ isActive }) => cn(
                "orq-focus -mb-px inline-flex min-h-11 items-center gap-2 whitespace-nowrap border-b-2 px-2 text-sm transition-colors sm:px-3",
                isActive
                  ? "border-orq-accent font-medium text-orq-ink"
                  : "border-transparent text-orq-ink-muted hover:text-orq-ink",
              )}
            >
              <item.icon className="hidden size-4 sm:block" aria-hidden="true" />
              {item.label}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function TopBar() {
  const { user } = useWorkspace();
  const signOut = useSignOut();
  return (
    <header className="flex min-h-14 items-center justify-between gap-2 sm:gap-4">
      <div className="flex min-w-0 items-center gap-1 sm:gap-2">
        <NavLink to="/" className="orq-focus orq-display rounded-md text-lg font-semibold text-orq-ink">Orqestra</NavLink>
        <WorkspaceSwitcher />
      </div>
      {/* On a phone the controls on the right keep their size; the workspace name gives way. */}
      <div className="flex shrink-0 items-center gap-1 sm:gap-2">
        <CreditBalance />
        <span className="hidden truncate text-sm text-orq-ink-muted sm:block">{user.name || user.email}</span>
        <Button variant="ghost" className="min-h-11 min-w-11 px-2 sm:px-3" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
          <LogOut aria-hidden="true" />
          {/* Icon only on a phone; the name stays for screen readers. */}
          <span className="sr-only sm:not-sr-only">Sign out</span>
        </Button>
      </div>
    </header>
  );
}

/** The shell of every Orqestra page: the top bar, the six-item navigation, the warm surface and one page width. */
export function OrqestraFrame({ title, children }: { title: string; children: ReactNode }) {
  const { enabled, loading } = useOrqestraEnabled();
  useEffect(() => {
    document.title = title === "Home" ? "Orqestra" : `${title} · Orqestra`;
  }, [title]);

  let body: ReactNode = children;
  if (loading) body = <PageSkeleton variant="detail" />;
  else if (!enabled) {
    body = <EmptyState icon={Sparkles} message="Orqestra isn't turned on yet. Ask your administrator to turn on Missions and Orqestra." />;
  }

  return (
    <div className="orq-surface min-h-dvh">
      <div className="orq-page mx-auto w-full px-4 pb-16 md:px-6">
        <TopBar />
        <OrqestraNav />
        <main className="pt-8 sm:pt-10">{body}</main>
      </div>
    </div>
  );
}

/** A page heading in the display recipe, with an optional line under it. */
export function OrqestraHeading({ title, lede, action }: { title: string; lede?: ReactNode; action?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div className="space-y-2">
        <h1 className="orq-display text-3xl font-semibold text-orq-ink">{title}</h1>
        {lede ? <p className="orq-reading text-base text-orq-ink-muted">{lede}</p> : null}
      </div>
      {action}
    </header>
  );
}
