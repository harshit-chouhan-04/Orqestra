import type { ComponentType } from "react";
import { Button } from "@paperclipai/ui-kit/button";

export function EmptyState({
  icon: Icon,
  message,
  action,
  onAction,
}: {
  icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  message: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-4 pt-10 text-center">
      <Icon className="size-8 text-orq-accent" aria-hidden />
      <p className="text-base text-orq-ink-muted">{message}</p>
      {action && onAction ? <Button variant="orq" className="min-h-11" onClick={onAction}>{action}</Button> : null}
    </div>
  );
}
