import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { cn } from "../lib/utils";

export type ToastTone = "info" | "success" | "error";

export interface ToastInput {
  title: string;
  body?: string;
  tone?: ToastTone;
}

interface ToastItem extends ToastInput {
  id: number;
}

const TOAST_MS = 4_000;
const ToastActionsContext = createContext<{ pushToast: (toast: ToastInput) => void } | null>(null);

/** A small toast stack: polite announcements that clear themselves. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const nextId = useRef(1);
  const pushToast = useCallback((toast: ToastInput) => {
    const id = nextId.current++;
    setToasts((current) => [...current.slice(-2), { ...toast, id }]);
    window.setTimeout(() => setToasts((current) => current.filter((item) => item.id !== id)), TOAST_MS);
  }, []);
  const actions = useMemo(() => ({ pushToast }), [pushToast]);
  return (
    <ToastActionsContext.Provider value={actions}>
      {children}
      <div aria-live="polite" className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex flex-col items-center gap-2 px-4">
        {toasts.map((toast) => (
          <div
            key={toast.id}
            role={toast.tone === "error" ? "alert" : "status"}
            className={cn(
              "pointer-events-auto w-full max-w-sm rounded-xl border bg-orq-raised p-4 shadow-lg",
              toast.tone === "error" ? "border-orq-danger" : "border-orq-border",
            )}
          >
            <p className="text-sm font-medium text-orq-ink">{toast.title}</p>
            {toast.body ? <p className="text-sm text-orq-ink-muted">{toast.body}</p> : null}
          </div>
        ))}
      </div>
    </ToastActionsContext.Provider>
  );
}

export function useToastActions() {
  const value = useContext(ToastActionsContext);
  if (!value) throw new Error("useToastActions needs a ToastProvider");
  return value;
}
