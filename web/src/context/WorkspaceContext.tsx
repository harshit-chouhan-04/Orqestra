import { createContext, useContext, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Navigate, useLocation } from "react-router-dom";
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
  user: SessionUser;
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

  const value: Workspace = {
    companyId: workspace.data.companyId,
    name: workspace.data.name,
    issuePrefix: workspace.data.issuePrefix,
    user: session.data.user,
  };
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}
