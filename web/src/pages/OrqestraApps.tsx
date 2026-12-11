import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Search, TriangleAlert } from "lucide-react";
import { Link } from "react-router-dom";
import type { ConsumerAppView } from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@paperclipai/ui-kit/alert-dialog";
import { appErrorText, appsApi } from "../api/apps";
import { AppLogo, ConnectAppButton, useApps } from "../components/ConnectApp";
import { OrqestraFrame, OrqestraHeading } from "../components/OrqestraFrame";
import { PageSkeleton } from "../components/PageSkeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { useWorkspace } from "../context/WorkspaceContext";
import { formatWhen } from "../lib/automations";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";

type AppCategory = ConsumerAppView["categories"][number];

const CATEGORY_LABEL: Record<AppCategory, string> = {
  productivity: "Productivity",
  communication: "Communication",
  developer: "Developer",
  data: "Data",
  content: "Content",
  analytics: "Analytics",
  commerce: "Commerce",
  ai: "AI",
  other: "Other",
};

/** Apps to show for a search and category: available ones first, then featured, then by name. */
export function filterApps(apps: ConsumerAppView[], search: string, category: AppCategory | null): ConsumerAppView[] {
  const term = search.trim().toLowerCase();
  return apps
    .filter((app) => !app.connection)
    .filter((app) => !category || app.categories.includes(category))
    .filter((app) => !term || app.name.toLowerCase().includes(term) || app.description.toLowerCase().includes(term))
    .sort((a, b) => Number(!a.method) - Number(!b.method) || Number(b.featured) - Number(a.featured) || a.name.localeCompare(b.name));
}

/** Settings → Apps: what the workspace has connected, and the apps it can connect. */
export function OrqestraApps() {
  const appsQuery = useApps();
  const view = useQueryView(appsQuery);
  return (
    <OrqestraFrame title="Apps">
      <Link to="/settings" className="orq-focus mb-4 inline-flex min-h-11 items-center gap-1.5 text-sm text-orq-ink-muted hover:text-orq-ink">
        <ArrowLeft className="size-4" aria-hidden="true" />Settings
      </Link>
      <OrqestraHeading
        title="Apps"
        lede="Connect the apps your automations work with. Each app is connected once for the whole workspace."
      />
      {appsQuery.isLoading ? <PageSkeleton /> : view.kind === "error" ? (
        <QueryErrorState error={view.error} action="load your apps" onRetry={view.retry} retrying={view.isFetching} />
      ) : (
        <AppsBody apps={appsQuery.data!.apps} canManage={appsQuery.data!.canManage} />
      )}
    </OrqestraFrame>
  );
}

function AppsBody({ apps, canManage }: { apps: ConsumerAppView[]; canManage: boolean }) {
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<AppCategory | null>(null);
  const connected = apps.filter((app) => app.connection).sort((a, b) => a.name.localeCompare(b.name));
  const categories = useMemo(
    () => (Object.keys(CATEGORY_LABEL) as AppCategory[]).filter((key) => apps.some((app) => !app.connection && app.categories.includes(key))),
    [apps],
  );
  const shown = filterApps(apps, search, category);
  return (
    <div className="space-y-10">
      {!canManage ? (
        <p className="rounded-lg bg-orq-surface px-3 py-2 text-sm text-orq-ink-muted">
          Only a team owner or admin can connect or remove apps. Ask one of them to connect what you need.
        </p>
      ) : null}
      <section aria-labelledby="orq-apps-connected" className="space-y-3">
        <h2 id="orq-apps-connected" className="orq-display text-xl font-semibold text-orq-ink">Connected</h2>
        {connected.length ? (
          <ul className="space-y-2">
            {connected.map((app) => <ConnectedApp key={app.slug} app={app} canManage={canManage} />)}
          </ul>
        ) : (
          <p className="text-sm text-orq-ink-muted">No apps connected yet.</p>
        )}
      </section>
      <section aria-labelledby="orq-apps-add" className="space-y-4">
        <h2 id="orq-apps-add" className="orq-display text-xl font-semibold text-orq-ink">Add an app</h2>
        <div className="relative max-w-md">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-orq-ink-muted" aria-hidden="true" />
          <Input
            aria-label="Search apps"
            placeholder="Search apps"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            className="min-h-11 pl-9"
          />
        </div>
        <div role="group" aria-label="Category" className="flex flex-wrap gap-2">
          {[null, ...categories].map((key) => (
            <button
              key={key ?? "all"}
              type="button"
              aria-pressed={category === key}
              onClick={() => setCategory(key)}
              className={cn(
                "orq-focus min-h-11 rounded-full border px-4 text-sm transition-colors",
                category === key ? "border-orq-accent bg-orq-accent-soft text-orq-ink" : "border-orq-border text-orq-ink-muted hover:text-orq-ink",
              )}
            >
              {key ? CATEGORY_LABEL[key] : "All"}
            </button>
          ))}
        </div>
        {shown.length ? (
          <ul className="grid gap-3 sm:grid-cols-2">
            {shown.map((app) => <AvailableApp key={app.slug} app={app} canManage={canManage} />)}
          </ul>
        ) : (
          <p className="text-sm text-orq-ink-muted">No apps match that search.</p>
        )}
      </section>
    </div>
  );
}

function ConnectedApp({ app, canManage }: { app: ConsumerAppView; canManage: boolean }) {
  const { companyId } = useWorkspace();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => appsApi.remove(companyId, app.slug),
    onSuccess: () => Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.list(companyId) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.automations.list(companyId) }),
    ]),
  });
  const connection = app.connection!;
  return (
    <li className="space-y-3 rounded-xl border border-orq-border bg-orq-raised p-4">
      <div className="flex flex-wrap items-center gap-3">
        <AppLogo app={app} />
        <div className="min-w-0 flex-1">
          <p className="text-base font-medium text-orq-ink">{app.name}</p>
          {connection.needsAttention ? (
            <p className="flex items-center gap-1.5 text-sm text-orq-warn">
              <TriangleAlert className="size-4" aria-hidden="true" />Needs signing in again. Automations that use it can't run until then.
            </p>
          ) : (
            <p className="text-sm text-orq-ink-muted">Connected {formatWhen(connection.connectedAt)}</p>
          )}
        </div>
        {canManage ? (
          <AlertDialog>
            <AlertDialogTrigger asChild>
              <Button variant="ghost" className="min-h-11" disabled={remove.isPending}>{remove.isPending ? "Removing…" : "Remove"}</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Remove {app.name}?</AlertDialogTitle>
                <AlertDialogDescription>
                  Automations that use {app.name} stop working until someone connects it again.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep it</AlertDialogCancel>
                <AlertDialogAction onClick={() => remove.mutate()}>Remove {app.name}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        ) : null}
      </div>
      {canManage && connection.needsAttention ? <ConnectAppButton app={app} variant="orq" /> : null}
      {remove.isError ? <p role="alert" className="text-sm text-orq-danger">{appErrorText(remove.error, app.name)}</p> : null}
    </li>
  );
}

function AvailableApp({ app, canManage }: { app: ConsumerAppView; canManage: boolean }) {
  return (
    <li className={cn("flex flex-col gap-3 rounded-xl border border-orq-border bg-orq-raised p-4", !app.method && "opacity-60")}>
      <div className="flex items-start gap-3">
        <AppLogo app={app} />
        <div className="min-w-0 space-y-0.5">
          <p className="text-base font-medium text-orq-ink">{app.name}</p>
          <p className="line-clamp-2 text-sm text-orq-ink-muted">{app.description}</p>
        </div>
      </div>
      {!app.method ? (
        <p className="text-sm text-orq-ink-muted">Not available on this Orqestra yet.</p>
      ) : canManage ? (
        <ConnectAppButton app={app} />
      ) : null}
    </li>
  );
}
