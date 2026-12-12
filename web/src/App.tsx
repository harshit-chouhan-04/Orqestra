import { lazy, Suspense, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Navigate, Route, Routes } from "react-router-dom";
import { authApi } from "./api/auth";
import { queryKeys } from "./lib/queryKeys";
import { RequireWorkspace } from "./context/WorkspaceContext";
import { PageSkeleton } from "./components/PageSkeleton";
import { AuthPage } from "./pages/AuthPages";

// Signed-in pages load on first visit, so sign-in stays small and fast.
const OrqestraLanding = lazy(() => import("./pages/OrqestraLanding").then((module) => ({ default: module.OrqestraLanding })));
const OrqestraHome = lazy(() => import("./pages/OrqestraHome").then((module) => ({ default: module.OrqestraHome })));
const OrqestraWork = lazy(() => import("./pages/OrqestraWork").then((module) => ({ default: module.OrqestraWork })));
const OrqestraRequest = lazy(() => import("./pages/OrqestraRequest").then((module) => ({ default: module.OrqestraRequest })));
const OrqestraDiscover = lazy(() => import("./pages/OrqestraDiscover").then((module) => ({ default: module.OrqestraDiscover })));
const OrqestraTeam = lazy(() => import("./pages/OrqestraTeam").then((module) => ({ default: module.OrqestraTeam })));
const JoinTeam = lazy(() => import("./pages/JoinTeam").then((module) => ({ default: module.JoinTeam })));
const OrqestraChat = lazy(() => import("./pages/OrqestraChat").then((module) => ({ default: module.OrqestraChat })));
const OrqestraApps = lazy(() => import("./pages/OrqestraApps").then((module) => ({ default: module.OrqestraApps })));
const OrqestraAutomations = lazy(() => import("./pages/OrqestraAutomations").then((module) => ({ default: module.OrqestraAutomations })));
const OrqestraSettings = lazy(() => import("./pages/OrqestraSettings").then((module) => ({ default: module.OrqestraSettings })));

const pageFallback = <div className="orq-surface min-h-dvh"><div className="orq-page mx-auto px-4 pt-16"><PageSkeleton /></div></div>;

function Signed({ children }: { children: ReactNode }) {
  return (
    <RequireWorkspace>
      <Suspense fallback={pageFallback}>
        {children}
      </Suspense>
    </RequireWorkspace>
  );
}

/**
 * `/`: the public landing page for a signed-out visitor, Home for a signed-in
 * person. A failed session check falls through to `Signed`, which explains it.
 */
export function HomeOrLanding() {
  const session = useQuery({ queryKey: queryKeys.auth.session, queryFn: authApi.getSession });
  if (session.isLoading) return pageFallback;
  if (!session.isError && !session.data) {
    return <Suspense fallback={pageFallback}><OrqestraLanding /></Suspense>;
  }
  return <Signed><OrqestraHome /></Signed>;
}

/**
 * The consumer app's routes. The landing page, sign-in and sign-up are open;
 * every other page needs a signed-in person and their workspace.
 */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/sign-in" element={<AuthPage mode="sign-in" />} />
      <Route path="/sign-up" element={<AuthPage mode="sign-up" />} />
      <Route path="/" element={<HomeOrLanding />} />
      <Route path="/chat" element={<Signed><OrqestraChat /></Signed>} />
      <Route path="/chat/:conversationId" element={<Signed><OrqestraChat /></Signed>} />
      <Route path="/automations" element={<Signed><OrqestraAutomations /></Signed>} />
      <Route path="/automations/:automationId" element={<Signed><OrqestraAutomations /></Signed>} />
      <Route path="/work" element={<Signed><OrqestraWork /></Signed>} />
      <Route path="/work/:missionId" element={<Signed><OrqestraRequest /></Signed>} />
      <Route path="/discover" element={<Signed><OrqestraDiscover /></Signed>} />
      <Route path="/team" element={<Signed><OrqestraTeam /></Signed>} />
      <Route path="/settings" element={<Signed><OrqestraSettings /></Signed>} />
      <Route path="/settings/apps" element={<Signed><OrqestraApps /></Signed>} />
      <Route path="/join/:token" element={<Signed><JoinTeam /></Signed>} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
