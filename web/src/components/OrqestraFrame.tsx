import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Compass, FolderOpen, Home, Menu, MessageSquare, Settings, Sparkles, Users, Zap } from "lucide-react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { Button } from "@paperclipai/ui-kit/button";
import { authApi } from "../api/auth";
import { instanceSettingsApi } from "../api/instanceSettings";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { AppSidebar } from "./AppSidebar";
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

/** The Orqestra wordmark: serif, with the "e" in cobalt italic. */
export function Wordmark({ className }: { className?: string }) {
  return (
    <NavLink to="/" aria-label="Orqestra home" className={cn("orq-focus orq-display rounded-md text-2xl leading-none text-orq-ink", className)}>
      Orq<em className="text-orq-accent">e</em>stra
    </NavLink>
  );
}

/** Whether Orqestra is on; renders the right body for each case. */
function useFrameBody(title: string, children: ReactNode): ReactNode {
  const { enabled, loading } = useOrqestraEnabled();
  useEffect(() => {
    document.title = title === "Home" ? "Orqestra" : `${title} · Orqestra`;
  }, [title]);
  if (loading) return <PageSkeleton variant="detail" />;
  if (!enabled) {
    return <EmptyState icon={Sparkles} message="Orqestra isn't turned on yet. Ask your administrator to turn on Missions and Orqestra." />;
  }
  return children;
}

const SidebarContext = createContext<() => void>(() => {});

/** Opens the app sidebar on a small screen, for a page that draws its own top bar (`app` layout). */
export function useOpenSidebar(): () => void {
  return useContext(SidebarContext);
}

/** The top bar on a small screen, where the sidebar is a drawer. */
function MobileBar({ onMenu }: { onMenu: () => void }) {
  return (
    <header className="sticky top-0 z-30 flex min-h-14 items-center gap-2 border-b border-orq-border bg-orq-surface/90 px-2 backdrop-blur lg:hidden">
      <Button variant="ghost" size="icon" className="size-11" onClick={onMenu} aria-label="Open the menu">
        <Menu aria-hidden="true" />
      </Button>
      <Wordmark />
    </header>
  );
}

/**
 * The shell of every signed-in Orqestra page: the sidebar on the left, the page on the right.
 * - `page`: one page width (most pages).
 * - `wide`: full-width sections (Home).
 * - `app`: the page fills the space and draws its own top bar (a request's conversation).
 */
export function OrqestraFrame({ title, children, layout = "page" }: { title: string; children: ReactNode; layout?: "page" | "wide" | "app" }) {
  const body = useFrameBody(title, children);
  const ready = body === children;
  const [menuOpen, setMenuOpen] = useState(false);
  const openMenu = useCallback(() => setMenuOpen(true), []);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const { pathname } = useLocation();
  useEffect(() => { setMenuOpen(false); }, [pathname]);

  let content: ReactNode;
  if (layout === "app" && ready) content = <div className="flex h-full min-w-0">{body}</div>;
  else if (layout === "wide" && ready) content = <main id="orq-main" className="h-full overflow-y-auto">{body}</main>;
  else {
    content = (
      <main id="orq-main" className="h-full overflow-y-auto">
        <div className="orq-page mx-auto w-full px-4 pb-20 pt-8 sm:pt-12 md:px-6 lg:px-10">{body}</div>
      </main>
    );
  }

  return (
    <SidebarContext.Provider value={openMenu}>
      <div className="orq-surface flex h-dvh overflow-hidden">
        <AppSidebar open={menuOpen} onClose={closeMenu} />
        <div className="flex min-w-0 flex-1 flex-col">
          {layout === "app" && ready ? null : <MobileBar onMenu={openMenu} />}
          <div className="min-h-0 flex-1">{content}</div>
        </div>
      </div>
    </SidebarContext.Provider>
  );
}

/** A page heading in the display recipe, with an optional kicker and a line under it. */
export function OrqestraHeading({ title, lede, action, kicker }: { title: string; lede?: ReactNode; action?: ReactNode; kicker?: string }) {
  return (
    <header className="mb-10 flex flex-wrap items-end justify-between gap-4 border-b border-orq-ink pb-6">
      <div className="space-y-3">
        {kicker ? <p className="orq-kicker">{kicker}</p> : null}
        <h1 className="orq-display text-4xl text-orq-ink sm:text-5xl">{title}</h1>
        {lede ? <p className="orq-reading text-base text-orq-ink-muted sm:text-lg">{lede}</p> : null}
      </div>
      {action}
    </header>
  );
}
