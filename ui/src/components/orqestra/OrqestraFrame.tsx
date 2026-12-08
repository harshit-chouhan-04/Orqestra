import { useEffect, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Compass, FolderOpen, Home, Settings, Sparkles, Users } from "lucide-react";
import { instanceSettingsApi } from "../../api/instanceSettings";
import { useBreadcrumbs } from "../../context/BreadcrumbContext";
import { useCompany } from "../../context/CompanyContext";
import { queryKeys } from "../../lib/queryKeys";
import { cn } from "../../lib/utils";
import { NavLink, useNavigate } from "@/lib/router";
import { EmptyState } from "../EmptyState";
import { PageSkeleton } from "../PageSkeleton";

export const ORQESTRA_NAV = [
  { to: "/orqestra", label: "Home", icon: Home, end: true },
  { to: "/orqestra/work", label: "My Work", icon: FolderOpen, end: false },
  { to: "/orqestra/discover", label: "Discover", icon: Compass, end: false },
  { to: "/orqestra/team", label: "Team", icon: Users, end: false },
  { to: "/orqestra/settings", label: "Settings", icon: Settings, end: false },
] as const;

/** Whether the Orqestra pages are on: they need Missions and their own flag. */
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

/**
 * The shell of every Orqestra page: its own five-item navigation, the warm
 * surface and one page width. The app's sidebar stays, so the operator pages
 * remain one click away.
 */
export function OrqestraFrame({
  title,
  breadcrumb,
  children,
}: {
  title: string;
  breadcrumb?: Array<{ label: string; href?: string }>;
  children: ReactNode;
}) {
  const { setBreadcrumbs } = useBreadcrumbs();
  const { selectedCompanyId } = useCompany();
  const { enabled, loading } = useOrqestraEnabled();
  const navigate = useNavigate();
  // Callers pass a fresh array each render; compare by content so this runs only on a real change.
  const breadcrumbKey = JSON.stringify(breadcrumb ?? [{ label: title }]);
  useEffect(() => {
    setBreadcrumbs(JSON.parse(breadcrumbKey) as Array<{ label: string; href?: string }>);
  }, [setBreadcrumbs, breadcrumbKey]);

  let body: ReactNode = children;
  if (loading) body = <PageSkeleton variant="detail" />;
  else if (!enabled) {
    body = (
      <EmptyState
        placement="upper"
        icon={Sparkles}
        message="Orqestra is not turned on. An instance admin can turn on Missions and Orqestra home in Experimental settings."
        action="Open Experimental settings"
        hideActionIcon
        onAction={() => navigate("/company/settings/instance/experimental")}
      />
    );
  } else if (!selectedCompanyId) {
    body = <EmptyState placement="upper" icon={Sparkles} message="Choose an organization to see your work." />;
  }

  return (
    // Bleeds over the layout's own padding (p-4, md:p-6) so the warm surface fills the pane.
    <div className="orq-surface -m-4 min-h-full md:-m-6">
      <div className="orq-page mx-auto w-full px-4 pb-16 md:px-6">
        <OrqestraNav />
        <div className="pt-8 sm:pt-10">{body}</div>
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
