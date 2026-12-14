import type { InstancePermission } from "@paperclipai/shared";
import { Activity, BarChart3, Bot, Building2, Cpu, CreditCard, FileDown, Flag, Inbox, LayoutDashboard, LifeBuoy, PlayCircle, Plug, ScrollText, Settings, ShieldAlert, ShieldCheck, Users, type LucideIcon } from "lucide-react";

export interface AdminNavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** The permission that shows the item and opens its page. */
  permission: InstancePermission;
}

export interface AdminNavGroup {
  label: string;
  items: AdminNavItem[];
}

/**
 * The admin console's navigation. Only modules that exist are listed; later
 * phases add their own items here (doc/plans/2026-12-13-orqestra-admin-console.md §5).
 */
export const ADMIN_NAV: readonly AdminNavGroup[] = [
  {
    label: "Overview",
    items: [{ to: "/admin/overview", label: "Overview", icon: LayoutDashboard, permission: "admin.analytics.read" }],
  },
  {
    label: "People",
    items: [
      { to: "/admin/users", label: "Users", icon: Users, permission: "admin.users.read" },
      { to: "/admin/workspaces", label: "Workspaces", icon: Building2, permission: "admin.workspaces.read" },
      { to: "/admin/roles", label: "Roles", icon: ShieldCheck, permission: "admin.roles.read" },
      { to: "/admin/problem-reports", label: "Problem reports", icon: LifeBuoy, permission: "admin.support.read" },
    ],
  },
  {
    label: "Work",
    items: [
      { to: "/admin/requests", label: "Requests", icon: Inbox, permission: "admin.runs.read" },
      { to: "/admin/agents", label: "AI workforce", icon: Bot, permission: "admin.runs.read" },
      { to: "/admin/runs", label: "Runs", icon: PlayCircle, permission: "admin.runs.read" },
    ],
  },
  {
    label: "Money",
    items: [
      { to: "/admin/billing", label: "Orders & billing", icon: CreditCard, permission: "admin.billing.read" },
      { to: "/admin/usage", label: "Usage & cost", icon: BarChart3, permission: "admin.analytics.read" },
    ],
  },
  {
    label: "Platform",
    items: [
      { to: "/admin/health", label: "Health", icon: Activity, permission: "admin.settings.read" },
      { to: "/admin/integrations", label: "Integrations", icon: Plug, permission: "admin.settings.read" },
      { to: "/admin/models", label: "Models", icon: Cpu, permission: "admin.models.manage" },
      { to: "/admin/settings", label: "Settings", icon: Settings, permission: "admin.settings.manage" },
      { to: "/admin/flags", label: "Feature flags", icon: Flag, permission: "admin.flags.manage" },
    ],
  },
  {
    label: "Governance",
    items: [
      { to: "/admin/safety", label: "Approvals & safety", icon: ShieldAlert, permission: "admin.runs.read" },
      { to: "/admin/reports", label: "Reports", icon: FileDown, permission: "admin.reports.export" },
      { to: "/admin/audit", label: "Audit log", icon: ScrollText, permission: "admin.audit.read" },
    ],
  },
];

/** The groups and items the viewer may see; groups left empty are dropped. */
export function visibleAdminNav(can: (permission: InstancePermission) => boolean): AdminNavGroup[] {
  return ADMIN_NAV
    .map((group) => ({ ...group, items: group.items.filter((item) => can(item.permission)) }))
    .filter((group) => group.items.length > 0);
}

/** Where `/admin` sends the viewer: the first page they may open, or null. */
export function firstAdminPath(can: (permission: InstancePermission) => boolean): string | null {
  return visibleAdminNav(can)[0]?.items[0]?.to ?? null;
}

/** The old single-page admin home kept its sections in tabs; map them to pages. */
const LEGACY_TAB_PATHS: Record<string, string> = {
  workspaces: "/admin/workspaces",
  orders: "/admin/billing",
  settings: "/admin/settings",
  experimental: "/admin/flags",
};

export function legacyAdminTabPath(tab: string | null): string | null {
  return tab ? LEGACY_TAB_PATHS[tab] ?? null : null;
}
