import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import type { WorkspaceKind, WorkspaceSummary } from "@paperclipai/shared";
import { useQuery } from "@tanstack/react-query";
import { Navigate, useLocation, useNavigate } from "react-router-dom";
import { Sparkles } from "lucide-react";
import { authApi, type SessionUser } from "../api/auth";
import { ApiError } from "../api/client";
import { workspaceApi } from "../api/workspace";
import { queryKeys } from "../lib/queryKeys";
import { EmptyState } from "../components/EmptyState";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState } from "../components/QueryView";

export interface Workspace {
  companyId: string;
  name: string;
  issuePrefix: string;
  kind: WorkspaceKind;
  /** The person's role here: owner, admin, member or viewer. */
  role: string;
  user: SessionUser;
  /** The personal workspace first, then each team. Only the personal one while the list is unavailable. */
  workspaces: WorkspaceSummary[];
  /** The team list's state, for the switcher. */
  list: { error: unknown; retry: () => void; canCreateTeam: boolean };
  /** Opens another workspace, by its prefix, on Home. */
  switchTo: (issuePrefix: string) => void;
}

const STORAGE_PREFIX = "orqestra:workspace:";

function readStoredChoice(userId: string): string | null {
  try {
    return window.localStorage.getItem(`${STORAGE_PREFIX}${userId}`);
  } catch {
    return null;
  }
}

function storeChoice(userId: string, issuePrefix: string) {
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${userId}`, issuePrefix);
  } catch {
    // Private mode or a full store: the choice lasts for this page only.
  }
}

/**
 * Which workspace to open: the link's `?w=` prefix, else the last choice on
 * this device, else the personal one. A prefix the person cannot use is ignored.
 */
export function pickWorkspace(workspaces: WorkspaceSummary[], wanted: (string | null)[]): WorkspaceSummary {
  for (const prefix of wanted) {
    const match = prefix ? workspaces.find((workspace) => workspace.issuePrefix.toUpperCase() === prefix.toUpperCase()) : undefined;
    if (match) return match;
  }
  return workspaces[0]!;
}

const WorkspaceContext = createContext<Workspace | null>(null);

/** The signed-in person's workspace. Only pages inside `RequireWorkspace` call this. */
export function useWorkspace(): Workspace {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error("useWorkspace needs a RequireWorkspace above it");
  return value;
}

/** Where to come back to after signing in: a same-app path only. */
export function safeNextPath(raw: string | null): string {
  return raw && raw.startsWith("/") && !raw.startsWith("//") ? raw : "/";
}

function Centered({ children }: { children: ReactNode }) {
  return <main className="orq-surface min-h-dvh"><div className="orq-page mx-auto w-full px-4 pt-16 md:px-6">{children}</div></main>;
}

/**
 * Signed-out visitors go to sign-in, keeping where they were headed. Signed-in
 * people get their own workspace (made on the first visit) before any page renders.
 */
export function RequireWorkspace({ children }: { children: ReactNode }) {
  const location = useLocation();
  const session = useQuery({ queryKey: queryKeys.auth.session, queryFn: authApi.getSession });
  const userId = session.data?.user.id ?? null;
  const workspace = useQuery({
    queryKey: [...queryKeys.workspace, userId],
    queryFn: workspaceApi.ensure,
    enabled: !!userId,
    staleTime: Infinity,
    retry: (count, error) => !(error instanceof ApiError && error.status < 500) && count < 2,
  });
  const list = useQuery({
    queryKey: queryKeys.workspaces(userId ?? ""),
    queryFn: workspaceApi.list,
    enabled: !!userId && workspace.isSuccess,
    retry: false,
  });
  const navigate = useNavigate();
  const [chosen, setChosen] = useState<string | null>(null);
  const switchTo = useCallback((issuePrefix: string) => {
    if (userId) storeChoice(userId, issuePrefix);
    setChosen(issuePrefix);
    navigate("/");
  }, [navigate, userId]);

  if (session.isLoading) return <Centered><PageSkeleton /></Centered>;
  if (session.isError) {
    return <Centered><QueryErrorState size="page" error={session.error} action="check your sign-in" onRetry={() => void session.refetch()} /></Centered>;
  }
  if (!session.data) {
    const next = `${location.pathname}${location.search}`;
    return <Navigate to={next === "/" ? "/sign-in" : `/sign-in?next=${encodeURIComponent(next)}`} replace />;
  }
  if (workspace.isLoading) return <Centered><PageSkeleton /></Centered>;
  if (workspace.isError || !workspace.data) {
    const code = workspace.error instanceof ApiError ? workspace.error.code : null;
    if (code === "personal_workspace_disabled" || code === "cloud_managed") {
      return (
        <Centered>
          <EmptyState icon={Sparkles} message="Your account is ready, but this Orqestra doesn't give new accounts a workspace yet. Ask your administrator to turn on personal workspaces." />
        </Centered>
      );
    }
    return <Centered><QueryErrorState size="page" error={workspace.error} action="open your workspace" onRetry={() => void workspace.refetch()} /></Centered>;
  }

  // Wait for the list only briefly: if it fails, the personal workspace still works.
  if (list.isLoading) return <Centered><PageSkeleton /></Centered>;
  const personal: WorkspaceSummary = {
    companyId: workspace.data.companyId,
    name: workspace.data.name,
    issuePrefix: workspace.data.issuePrefix,
    kind: "personal",
    role: "owner",
  };
  const listed = list.data?.workspaces ?? [];
  const workspaces = [personal, ...listed.filter((item) => item.companyId !== personal.companyId)];
  const fromLink = new URLSearchParams(location.search).get("w");
  const current = pickWorkspace(workspaces, [chosen, fromLink, readStoredChoice(session.data.user.id)]);
  const value: Workspace = {
    companyId: current.companyId,
    name: current.name,
    issuePrefix: current.issuePrefix,
    kind: current.kind,
    role: current.role,
    user: session.data.user,
    workspaces,
    list: { error: list.error, retry: () => void list.refetch(), canCreateTeam: list.data?.canCreateTeam === true },
    switchTo,
  };
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}
