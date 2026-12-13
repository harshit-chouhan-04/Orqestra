import type { ReactNode } from "react";
import { StatusBadge } from "@/components/StatusBadge";

export interface ResourceHeaderProps {
  title: string;
  /** One line under the title saying what the page or resource is for. */
  description?: ReactNode;
  /** A machine ID, shown monospace after the title. */
  resourceId?: string;
  /** A status key from the shared status vocabulary, with an optional label. */
  status?: { status: string; label?: string };
  /** Buttons for the page or resource, right-aligned. */
  actions?: ReactNode;
}

/** The heading row of an admin page or resource: title, ID, status and actions. */
export function ResourceHeader({ title, description, resourceId, status, actions }: ResourceHeaderProps) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-semibold">{title}</h1>
          {resourceId ? <span className="font-mono text-xs text-muted-foreground">{resourceId}</span> : null}
          {status ? <StatusBadge status={status.status} label={status.label} /> : null}
        </div>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}
