import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Navigate, Outlet, useLocation } from "@/lib/router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { ApiError } from "@/api/client";
import { authApi } from "@/api/auth";
import { boardAccessQueryOptions } from "@/api/board-access-query";
import { useBootstrapQuery } from "@/api/bootstrap-query";
import { healthApi } from "@/api/health";
import { isTemporaryApiError } from "@/api/response";
import { useConnectivityStore } from "@/lib/connectivity";
import { reconnectDelayFor, retryWhileTransient } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";
import { BootstrapPendingPage } from "@/components/BootstrapPendingPage";
import { PaperclipLoading } from "@/components/AnimatedPaperclipIcon";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { CloudSignIn } from "@/components/CloudSignIn";
import { useSuppressConnectionBanner } from "@/components/ConnectionStatusBanner";
import { clearCloudSignInAttempt } from "@/lib/cloud-sign-in";
import { BRAND_NAME } from "@/lib/brand";
import { useSignOut } from "@/hooks/useSignOut";
import { adminMeQueryOptions } from "@/hooks/useAdminMe";

/** Poll while the server reports `starting`; outages are polled by `lib/connectivity`. */
const SERVER_STARTING_POLL_MS = 5_000;

export function CloudAccessError({
  temporary,
  retrying,
  onRetry,
}: {
  temporary: boolean;
  retrying: boolean;
  onRetry: () => void;
}) {
  useSuppressConnectionBanner(temporary);
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-4 px-4 py-16">
      <RefreshCw className="size-6 text-muted-foreground" aria-hidden="true" />
      <div className="flex flex-col gap-2" role="status">
        <h1 className="text-xl font-semibold">
          {temporary ? `Reconnecting to ${BRAND_NAME}` : `Unable to load ${BRAND_NAME}`}
        </h1>
        <p className="text-sm text-muted-foreground">
          {temporary
            ? "The server may be restarting or your connection was interrupted. We’ll try again every few seconds and reconnect automatically."
            : "We couldn’t check your access to this instance. Try again, or contact your instance administrator if this continues."}
        </p>
      </div>
      <div>
        <Button variant="outline" onClick={onRetry} disabled={retrying}>
          {retrying ? "Connecting…" : "Try again"}
        </Button>
      </div>
    </div>
  );
}

function NoBoardAccessPage() {
  return (
    <div className="mx-auto max-w-xl py-10">
      <Card className="block p-6">
        <h1 className="text-xl font-semibold">No organization access</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          This account is signed in, but it does not have an active organization membership or instance-admin access on
          this {BRAND_NAME} instance.
        </p>
        <p className="mt-2 text-sm text-muted-foreground">
          Use an organization invite or sign in with an account that already belongs to this org.
        </p>
      </Card>
    </div>
  );
}

/** The consumer app's home on its own host, keeping this page's scheme and port. */
export function consumerAppUrl(consumerHostname: string, current: string = window.location.href): string {
  const url = new URL(current);
  url.hostname = consumerHostname;
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function AdminsOnlyPage({ consumerHostname }: { consumerHostname: string }) {
  const signOut = useSignOut();
  return (
    <div className="mx-auto max-w-xl py-10">
      <Card className="block p-6">
        <h1 className="text-xl font-semibold">This app is for administrators</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          You're signed in, but this account isn't an administrator of this {BRAND_NAME} instance. Your
          requests, results and team are in the {BRAND_NAME} app.
        </p>
        <div className="mt-4 flex flex-wrap gap-2">
          <Button asChild>
            <a href={consumerAppUrl(consumerHostname)}>Open {BRAND_NAME}</a>
          </Button>
          <Button variant="outline" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
            {signOut.isPending ? "Signing out…" : "Sign out"}
          </Button>
        </div>
        {signOut.error ? (
          <p className="mt-2 text-sm text-destructive" role="alert">
            Couldn't sign out. Try again.
          </p>
        ) : null}
      </Card>
    </div>
  );
}

export function CloudAccessGate({ allowMembershipRequest = false }: { allowMembershipRequest?: boolean } = {}) {
  const location = useLocation();
  const queryClient = useQueryClient();
  const connectivity = useConnectivityStore();
  const [hasOpenedBoard, setHasOpenedBoard] = useState(false);
  // The board cannot open without these checks, so transient failures retry
  // until they succeed (never a 401/403). During an outage the retries pause
  // and the connectivity store's single probe loop decides when to resume.
  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
    refetchInterval: (query) => {
      const data = query.state.data;
      if (data?.status === "starting") return SERVER_STARTING_POLL_MS;
      return data?.deploymentMode === "authenticated" && data.bootstrapStatus === "bootstrap_pending"
        ? 2000
        : false;
    },
    refetchIntervalInBackground: true,
  });

  const isAuthenticatedMode = healthQuery.data?.deploymentMode === "authenticated";
  const isBootstrapPending = isAuthenticatedMode && healthQuery.data?.bootstrapStatus === "bootstrap_pending";
  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    enabled: isAuthenticatedMode,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  });

  useEffect(() => {
    if (sessionQuery.data) clearCloudSignInAttempt();
  }, [sessionQuery.data]);

  const sessionBootstrap = sessionQuery.isSuccess ? sessionQuery.data?.boardBootstrap : undefined;
  const bootstrap = sessionBootstrap?.userId === sessionQuery.data?.user.id
    && sessionBootstrap?.boardAccess.userId === sessionQuery.data?.user.id ? sessionBootstrap : undefined;
  const boardAccessQuery = useBootstrapQuery({
    ...boardAccessQueryOptions(
      sessionQuery.data?.user.id ?? null,
      sessionQuery.data?.boardBootstrap,
      sessionQuery.dataUpdatedAt,
      () => { void queryClient.invalidateQueries({ queryKey: queryKeys.auth.session }); },
    ),
    enabled: isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  }, bootstrap ? { identity: bootstrap, data: bootstrap.boardAccess, updatedAt: sessionQuery.dataUpdatedAt } : undefined);
  // A delegated admin role (finance, support, ...) also opens the admin app,
  // and a role holder with no organization also gets past the gate. Only asked
  // when board access alone would turn the person away.
  const adminsOnlyHost = healthQuery.data?.adminApp?.adminsOnly === true;
  const needsAdminRoleCheck = !!boardAccessQuery.data && !boardAccessQuery.data.isInstanceAdmin
    && (adminsOnlyHost || boardAccessQuery.data.companyIds.length === 0);
  const checksAdminRole = isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data
    && needsAdminRoleCheck && !allowMembershipRequest;
  const adminMeQuery = useQuery({
    ...adminMeQueryOptions(),
    enabled: checksAdminRole,
    retry: retryWhileTransient,
    retryDelay: reconnectDelayFor,
  });
  const claimMutation = useMutation({
    mutationFn: () => accessApi.claimBootstrapAdmin(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.auth.session });
      await queryClient.invalidateQueries({ queryKey: queryKeys.health });
      await queryClient.invalidateQueries({ queryKey: queryKeys.companies.all });
      await queryClient.invalidateQueries({ queryKey: queryKeys.companies.stats });
      await queryClient.invalidateQueries({ queryKey: queryKeys.access.currentBoardAccess });
    },
  });

  const activeQueries = [
    healthQuery,
    ...(isAuthenticatedMode ? [sessionQuery] : []),
    ...(isAuthenticatedMode && !isBootstrapPending && sessionQuery.data ? [boardAccessQuery] : []),
    ...(checksAdminRole ? [adminMeQuery] : []),
  ];
  const isServerStarting = healthQuery.data?.status === "starting";
  // A background outage must not unmount editors and discard drafts. Cached
  // access is only retained for transport failures; 401/403 still fail closed.
  const blockingError = activeQueries.find((query) => query.error && !isTemporaryApiError(query.error))?.error;
  // Nothing cached yet and the check is retrying a transient failure, or is
  // paused because the connectivity store has confirmed an outage.
  const isWaitingForConnection = activeQueries.some((query) => query.data === undefined
    && (query.fetchStatus === "paused" || isTemporaryApiError(query.error ?? query.failureReason)));
  const isLoading =
    healthQuery.isLoading ||
    (isAuthenticatedMode && sessionQuery.isLoading) ||
    (isAuthenticatedMode && !isBootstrapPending && !!sessionQuery.data && boardAccessQuery.isLoading) ||
    (checksAdminRole && adminMeQuery.isLoading);
  // With a consumer app configured this is the admin app: only instance admins
  // and holders of an admin role get in. The server still enforces access on
  // every route.
  const hasAdminRole = checksAdminRole && (adminMeQuery.data?.roles.length ?? 0) > 0;
  const hasBoardAccess = allowMembershipRequest || !isAuthenticatedMode
    || !!boardAccessQuery.data?.isInstanceAdmin
    || hasAdminRole
    || (!adminsOnlyHost && (boardAccessQuery.data?.companyIds.length ?? 0) > 0);
  const canAccessBoard = !isLoading && !blockingError && !isBootstrapPending
    && (!isAuthenticatedMode || !!sessionQuery.data) && hasBoardAccess;
  useEffect(() => {
    if (!canAccessBoard) setHasOpenedBoard(false);
    else if (healthQuery.data?.status === "ok") setHasOpenedBoard(true);
  }, [canAccessBoard, healthQuery.data?.status]);
  // A restarting server answers health with `starting`. Hand that to the
  // connectivity store so the app-level banner shows and its probe loop
  // refreshes everything once health reports `ok`.
  useEffect(() => {
    if (isServerStarting) connectivity.reportServerStarting();
  }, [isServerStarting, connectivity]);

  if (blockingError || isWaitingForConnection || (isServerStarting && !hasOpenedBoard)) {
    return (
      <CloudAccessError
        temporary={!blockingError}
        // A query sleeping between retries is still "fetching"; only an attempt
        // the user is waiting on counts.
        retrying={activeQueries.some((query) => query.isFetching && query.failureCount === 0)}
        onRetry={() => {
          connectivity.probeNow();
          for (const query of activeQueries) {
            if (query.error || query.data === undefined || (query === healthQuery && isServerStarting)) {
              // Skip the rest of the current backoff step: the user asked now.
              void query.refetch({ cancelRefetch: true });
            }
          }
        }}
      />
    );
  }

  if (isLoading) {
    return <PaperclipLoading />;
  }

  if (isAuthenticatedMode && healthQuery.data?.cloud && !sessionQuery.data) {
    return <CloudSignIn cloud={healthQuery.data.cloud} returnTo={`${location.pathname}${location.search}${location.hash}`} />;
  }

  if (isBootstrapPending) {
    const health = healthQuery.data;
    if (!health) {
      return <PaperclipLoading />;
    }
    const claimError = claimMutation.error instanceof ApiError
      ? { status: claimMutation.error.status, message: claimMutation.error.message }
      : claimMutation.error instanceof Error
        ? { message: claimMutation.error.message }
        : null;
    return (
      <BootstrapPendingPage
        claimAvailable={health.deploymentExposure === "private"}
        hasActiveInvite={health.bootstrapInviteActive}
        session={sessionQuery.data}
        claimState={claimMutation.isSuccess ? "success" : claimMutation.isPending ? "claiming" : "idle"}
        claimError={claimError}
        onClaim={() => claimMutation.mutate()}
      />
    );
  }

  if (isAuthenticatedMode && !sessionQuery.data) {
    const next = encodeURIComponent(`${location.pathname}${location.search}`);
    return <Navigate to={`/auth?next=${next}`} replace />;
  }

  // Private invitation pages may let signed-in nonmembers request access.
  // Their token APIs still enforce membership before granting any authority.
  if (!hasBoardAccess) {
    const consumerHostname = healthQuery.data?.adminApp?.consumerHostname;
    return consumerHostname ? <AdminsOnlyPage consumerHostname={consumerHostname} /> : <NoBoardAccessPage />;
  }

  // Outages after the board opened are shown by the app-level
  // `ConnectionStatusBanner`, not here.
  return <Outlet />;
}
