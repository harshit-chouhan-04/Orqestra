import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plug } from "lucide-react";
import type { ConsumerAppView } from "@paperclipai/shared";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { Label } from "@paperclipai/ui-kit/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@paperclipai/ui-kit/dialog";
import { appErrorText, appsApi, signInWithPopup, type SignInOutcome } from "@/api/apps";
import { useTheme } from "@/context/ThemeContext";
import { useWorkspace } from "@/context/WorkspaceContext";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

/** The workspace's apps, as the consumer app lists them. */
export function useApps(enabled = true) {
  const { companyId } = useWorkspace();
  return useQuery({ queryKey: queryKeys.apps.list(companyId), queryFn: () => appsApi.list(companyId), enabled });
}

/** The app's logo (its dark-theme one in dark mode), or its initial when the logo can't load. */
export function AppLogo({ app, className }: { app: Pick<ConsumerAppView, "name" | "logoUrl" | "darkLogoUrl">; className?: string }) {
  const { theme } = useTheme();
  const [failed, setFailed] = useState(false);
  const src = theme === "dark" && app.darkLogoUrl ? app.darkLogoUrl : app.logoUrl;
  const box = cn("flex size-9 shrink-0 items-center justify-center rounded-lg border border-orq-border bg-orq-surface", className);
  if (failed || !app.logoUrl) {
    return <span aria-hidden="true" className={cn(box, "text-sm font-semibold text-orq-ink-muted")}>{app.name.slice(0, 1).toUpperCase()}</span>;
  }
  return (
    <span aria-hidden="true" className={box}>
      <img src={src!} alt="" className="size-5 object-contain" onError={() => setFailed(true)} />
    </span>
  );
}

const SIGN_IN_TEXT: Record<Exclude<SignInOutcome, "connected">, (name: string) => string> = {
  declined: (name) => `${name} sign-in was cancelled.`,
  failed: (name) => `${name} didn't connect. Try again.`,
  closed: () => "",
};

/**
 * Connects one app as the workspace's shared account: a sign-in popup, a
 * short form for a key or address, or nothing to fill in. Resolves after the
 * apps list is read again.
 */
export function useConnectApp(app: ConsumerAppView) {
  const { companyId } = useWorkspace();
  const queryClient = useQueryClient();
  const [formOpen, setFormOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const refresh = () => Promise.all([
    queryClient.invalidateQueries({ queryKey: queryKeys.apps.list(companyId) }),
    queryClient.invalidateQueries({ queryKey: queryKeys.automations.list(companyId) }),
  ]);
  const connect = useMutation({
    mutationFn: async (values: { credentialValues?: Record<string, string>; link?: string }) => {
      const method = app.method;
      if (method?.kind === "oauth") {
        return signInWithPopup(async () => {
          const result = await appsApi.connect(companyId, app.slug);
          if (result.status !== "authorize") throw new Error("Unexpected answer");
          return result.authorizeUrl;
        });
      }
      await appsApi.connect(companyId, app.slug, values);
      return "connected" as const;
    },
    onMutate: () => setNotice(null),
    onSuccess: async (outcome) => {
      await refresh();
      if (outcome === "connected") {
        setFormOpen(false);
        setNotice(`${app.name} is connected.`);
      } else if (outcome !== "closed") {
        setNotice(SIGN_IN_TEXT[outcome](app.name));
      }
    },
  });
  const needsForm = app.method?.kind === "api_key" || (app.method?.kind === "none" && app.method.linkRequired);
  return {
    start: () => {
      if (!app.method) return;
      if (needsForm) {
        connect.reset();
        setFormOpen(true);
      } else connect.mutate({});
    },
    pending: connect.isPending,
    error: connect.isError && !formOpen ? appErrorText(connect.error, app.name) : null,
    notice,
    form: needsForm ? (
      <ConnectAppForm
        app={app}
        open={formOpen}
        onOpenChange={(next) => { if (!connect.isPending) setFormOpen(next); }}
        pending={connect.isPending}
        error={connect.isError ? appErrorText(connect.error, app.name) : null}
        onSubmit={(values) => connect.mutate(values)}
      />
    ) : null,
  };
}

/** A key or address to paste, from the fields the app's catalog entry lists. */
function ConnectAppForm({ app, open, onOpenChange, pending, error, onSubmit }: {
  app: ConsumerAppView;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  pending: boolean;
  error: string | null;
  onSubmit: (values: { credentialValues?: Record<string, string>; link?: string }) => void;
}) {
  const idPrefix = useId();
  const method = app.method!;
  const fields = method.kind === "api_key"
    ? method.fields
    : [{ key: "link", label: `${app.name} address`, secret: true, required: true, helperMd: `Paste the full address ${app.name} gave you. It works like a password: keep it private.` }];
  const [values, setValues] = useState<Record<string, string>>({});
  const complete = fields.every((field) => values[field.key]?.trim());
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!complete || pending) return;
            onSubmit(method.kind === "api_key"
              ? { credentialValues: Object.fromEntries(fields.map((field) => [field.key, values[field.key]!.trim()])) }
              : { link: values.link!.trim() });
          }}
        >
          <DialogHeader>
            <DialogTitle>Connect {app.name}</DialogTitle>
            <DialogDescription>
              Everyone's automations in this workspace use this account. It's stored encrypted and never shown again.
            </DialogDescription>
          </DialogHeader>
          {fields.map((field) => (
            <div key={field.key} className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-${field.key}`}>{field.label}</Label>
              <Input
                id={`${idPrefix}-${field.key}`}
                type={field.secret ? "password" : "text"}
                autoComplete="off"
                className="min-h-11 font-mono"
                placeholder={field.placeholder}
                value={values[field.key] ?? ""}
                onChange={(event) => setValues({ ...values, [field.key]: event.target.value })}
                aria-describedby={field.helperMd ? `${idPrefix}-${field.key}-help` : undefined}
              />
              {field.helperMd ? <p id={`${idPrefix}-${field.key}-help`} className="text-sm text-orq-ink-muted">{field.helperMd}</p> : null}
            </div>
          ))}
          {error ? <p role="alert" className="text-sm text-orq-danger">{error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" className="min-h-11" onClick={() => onOpenChange(false)} disabled={pending}>Cancel</Button>
            <Button type="submit" variant="orq" className="min-h-11" disabled={!complete || pending}>{pending ? "Checking…" : `Connect ${app.name}`}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Connect {app}", with its form, error and outcome under it. */
export function ConnectAppButton({ app, variant = "outline" }: { app: ConsumerAppView; variant?: "outline" | "orq" }) {
  const connect = useConnectApp(app);
  return (
    <div className="space-y-1">
      <Button variant={variant} className="min-h-11" disabled={connect.pending || !app.method} onClick={connect.start}>
        <Plug aria-hidden="true" />{connect.pending ? "Connecting…" : app.connection?.needsAttention ? `Reconnect ${app.name}` : `Connect ${app.name}`}
      </Button>
      {connect.error ? <p role="alert" className="text-sm text-orq-danger">{connect.error}</p> : null}
      {connect.notice ? <p role="status" className="text-sm text-orq-ink-muted">{connect.notice}</p> : null}
      {connect.form}
    </div>
  );
}
