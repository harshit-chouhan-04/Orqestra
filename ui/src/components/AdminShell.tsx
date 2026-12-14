import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Menu } from "lucide-react";
import type { InstancePermission } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { SidebarNavItem } from "@/components/SidebarNavItem";
import { SidebarSection } from "@/components/SidebarSection";
import { useOptionalBreadcrumbs } from "@/context/BreadcrumbContext";
import { useSidebar } from "@/context/SidebarContext";
import { useAdminPermissions } from "@/hooks/useAdminMe";
import { useSignOut } from "@/hooks/useSignOut";
import { firstAdminPath, legacyAdminTabPath, visibleAdminNav, type AdminNavGroup } from "@/lib/admin-nav";
import { BRAND_NAME } from "@/lib/brand";
import { Navigate, Outlet, useLocation, useSearchParams } from "@/lib/router";

function AdminNav({ groups }: { groups: AdminNavGroup[] }) {
  return (
    <nav aria-label="Admin" className="flex flex-col gap-3 py-2">
      {groups.map((group) => (
        <SidebarSection key={group.label} label={group.label}>
          {group.items.map((item) => (
            <SidebarNavItem key={item.to} to={item.to} label={item.label} icon={item.icon} />
          ))}
        </SidebarSection>
      ))}
    </nav>
  );
}

function AdminIdentity() {
  return (
    <div className="px-4 py-3">
      <p className="text-sm font-semibold">{BRAND_NAME} admin</p>
      <p className="text-xs text-muted-foreground">Runs this instance</p>
    </div>
  );
}

function ShellMessage({ title, body, action }: { title: string; body: string; action?: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-xl flex-col gap-3 px-4 py-16" role="alert">
      <h1 className="text-xl font-semibold">{title}</h1>
      <p className="text-sm text-muted-foreground">{body}</p>
      {action ? <div>{action}</div> : null}
    </div>
  );
}

/**
 * The admin console's frame: the admin identity, a left navigation grouped by
 * area with only the pages the viewer may open, and the page itself. On narrow
 * screens the navigation opens from a menu button.
 */
export function AdminShell() {
  const { me, can, query } = useAdminPermissions();
  const { isMobile } = useSidebar();
  const location = useLocation();
  const signOut = useSignOut();
  const [navOpen, setNavOpen] = useState(false);
  const groups = useMemo(() => visibleAdminNav(can), [can]);

  useEffect(() => { setNavOpen(false); }, [location.pathname]);

  const setBreadcrumbs = useOptionalBreadcrumbs()?.setBreadcrumbs;
  const pageLabel = useMemo(
    () => groups.flatMap((group) => group.items).find((item) => location.pathname.startsWith(item.to))?.label ?? null,
    [groups, location.pathname],
  );
  useEffect(() => {
    setBreadcrumbs?.(pageLabel ? [{ label: "Admin" }, { label: pageLabel }] : [{ label: "Admin" }]);
  }, [pageLabel, setBreadcrumbs]);

  if (query.isLoading) {
    return (
      <div className="flex flex-col gap-3 p-6" aria-busy="true">
        <Skeleton className="h-8 w-48" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (query.isError) {
    const error = describeError(query.error, { action: "load your admin access" });
    return (
      <ShellMessage
        title={error.title}
        body={error.body}
        action={<Button variant="outline" onClick={() => query.refetch()}>Try again</Button>}
      />
    );
  }
  if (!me || groups.length === 0) {
    return (
      <ShellMessage
        title="No admin pages for this account"
        body={`This account holds no admin role that opens a page here. Ask a Super Admin of this ${BRAND_NAME} instance to give you a role.`}
        action={<Button variant="outline" onClick={() => signOut.mutate()} disabled={signOut.isPending}>Sign out</Button>}
      />
    );
  }

  const signOutButton = (
    <Button variant="ghost" size="sm" onClick={() => signOut.mutate()} disabled={signOut.isPending}>
      {signOut.isPending ? "Signing out…" : "Sign out"}
    </Button>
  );

  return (
    <div className="flex h-dvh flex-col overflow-hidden md:flex-row">
      {isMobile ? (
        <>
          <div className="z-20 flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-2 py-2">
            <div className="flex items-center gap-1">
              <Button variant="ghost" size="icon" aria-label="Open admin navigation" onClick={() => setNavOpen(true)}>
                <Menu className="h-4 w-4" />
              </Button>
              <span className="text-sm font-semibold">{BRAND_NAME} admin</span>
            </div>
            {signOutButton}
          </div>
          <Sheet open={navOpen} onOpenChange={setNavOpen}>
            <SheetContent side="left" className="w-72 gap-0 p-0">
              <SheetTitle className="sr-only">Admin navigation</SheetTitle>
              <SheetDescription className="sr-only">Pages of the {BRAND_NAME} admin console</SheetDescription>
              <AdminIdentity />
              <AdminNav groups={groups} />
            </SheetContent>
          </Sheet>
        </>
      ) : (
        <aside className="flex h-full w-60 shrink-0 flex-col border-r border-border bg-sidebar">
          <AdminIdentity />
          <div className="min-h-0 flex-1 overflow-y-auto">
            <AdminNav groups={groups} />
          </div>
          <div className="border-t border-border px-2 py-2">{signOutButton}</div>
        </aside>
      )}
      <main className="min-h-0 min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-6 md:px-8">
          <Outlet />
        </div>
      </main>
    </div>
  );
}

/** `/admin`: the first page the viewer may open. Old `?tab=` links keep working. */
export function AdminIndexRedirect() {
  const { can } = useAdminPermissions();
  const [searchParams] = useSearchParams();
  const legacy = legacyAdminTabPath(searchParams.get("tab"));
  const target = legacy ?? firstAdminPath(can);
  // The shell has already turned away a viewer with no page to open.
  if (!target) return null;
  return <Navigate to={target} replace />;
}

/** A page the viewer reached by link without the permission it needs. */
export function RequireAdminPermission({ permission, children }: { permission: InstancePermission; children: ReactNode }) {
  const { can } = useAdminPermissions();
  if (!can(permission)) {
    return (
      <ShellMessage
        title="You can't open this page"
        body="Your admin role doesn't include this page. Pick another page from the menu, or ask a Super Admin for a role that includes it."
      />
    );
  }
  return <>{children}</>;
}
