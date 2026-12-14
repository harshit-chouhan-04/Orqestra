import { CreditsPanel } from "@/components/CreditBalance";
import { TeamMembersPanel } from "@/components/TeamPanels";
import { ModelKeyPanel } from "@/components/ModelKeyPanel";
import { MyReports } from "@/components/ReportProblem";
import { AppLogo, useApps } from "@/components/ConnectApp";
import { Link, useLocation } from "react-router-dom";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Moon, Sun } from "lucide-react";
import type { MissionSettingsOverride, MissionSettingsView } from "@paperclipai/shared";
import { missionsApi } from "../api/missions";
import { ApiError } from "../api/client";
import { useWorkspace } from "../context/WorkspaceContext";
import { useTheme } from "../context/ThemeContext";
import { queryKeys } from "../lib/queryKeys";
import { cn } from "../lib/utils";
import { parseDollars, SPEND_LIMIT_NOTE } from "../lib/spend";
import { Button } from "@paperclipai/ui-kit/button";
import { Input } from "@paperclipai/ui-kit/input";
import { Skeleton } from "@paperclipai/ui-kit/skeleton";
import { QueryErrorState, useQueryView } from "../components/QueryView";
import { OrqestraFrame, useSignOut } from "../components/OrqestraFrame";
import { orqFieldInput, orqFieldLabel, orqPillGhost, orqPillInk } from "../components/orqForm";

type MoneyKey = "planningBudgetDefaultCents" | "roleMonthlyBudgetCents";

const MONEY_FIELDS: Array<{ key: MoneyKey; label: string; help: string }> = [
  {
    key: "planningBudgetDefaultCents",
    label: "Planning allowance per request",
    help: "What the Planner may spend working out what you need and drafting the plan. Planning pauses when it's used up.",
  },
  {
    key: "roleMonthlyBudgetCents",
    label: "Monthly limit for each new team member",
    help: "Every specialist added for a request gets this monthly spending limit.",
  },
];

function errorText(error: unknown): string {
  return error instanceof ApiError || error instanceof Error ? error.message : "Something went wrong.";
}

const dollars = (cents: number) => (cents / 100).toFixed(2);

/** The settings a person edits here, as typed text, seeded from the effective values. */
function initialForm(view: MissionSettingsView) {
  return {
    planningBudgetDefaultCents: dollars(view.effective.planningBudgetDefaultCents),
    roleMonthlyBudgetCents: dollars(view.effective.roleMonthlyBudgetCents),
    maxActiveMissionsPerCompany: String(view.effective.maxActiveMissionsPerCompany),
  };
}

/** Validates the form; returns the override to save or the errors to show. */
export function spendingOverride(form: ReturnType<typeof initialForm>, planningMaxCents: number):
  { ok: true; settings: MissionSettingsOverride } | { ok: false; errors: Partial<Record<keyof ReturnType<typeof initialForm>, string>> } {
  const errors: Partial<Record<keyof ReturnType<typeof initialForm>, string>> = {};
  const planning = parseDollars(form.planningBudgetDefaultCents);
  const role = parseDollars(form.roleMonthlyBudgetCents);
  const active = Number(form.maxActiveMissionsPerCompany);
  if (planning === null || planning <= 0) errors.planningBudgetDefaultCents = "Enter an amount in dollars, more than $0.";
  else if (planning > planningMaxCents) errors.planningBudgetDefaultCents = `At most $${dollars(planningMaxCents)}.`;
  if (role === null || role <= 0) errors.roleMonthlyBudgetCents = "Enter an amount in dollars, more than $0.";
  if (!Number.isInteger(active) || active < 1 || active > 1000) errors.maxActiveMissionsPerCompany = "Enter a whole number from 1 to 1000.";
  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    settings: { planningBudgetDefaultCents: planning!, roleMonthlyBudgetCents: role!, maxActiveMissionsPerCompany: active },
  };
}

function SpendingSettings({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const fieldId = useId();
  const settingsQuery = useQuery({ queryKey: queryKeys.missions.settings(companyId), queryFn: () => missionsApi.settings(companyId) });
  const view = useQueryView(settingsQuery);
  const [form, setForm] = useState<ReturnType<typeof initialForm> | null>(null);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  useEffect(() => {
    if (settingsQuery.data && form === null) setForm(initialForm(settingsQuery.data));
  }, [settingsQuery.data, form]);

  const save = useMutation({
    mutationFn: (settings: MissionSettingsOverride) => missionsApi.updateSettings(companyId, {
      settings: { ...settingsQuery.data!.company.settings, ...settings },
      expectedVersion: settingsQuery.data!.company.version,
    }),
    onSuccess: (next) => {
      queryClient.setQueryData(queryKeys.missions.settings(companyId), next);
      setForm(initialForm(next));
    },
  });

  if (settingsQuery.isLoading || !form) {
    if (view.kind === "error") return <QueryErrorState error={view.error} action="load your spending settings" onRetry={view.retry} retrying={view.isFetching} />;
    return <Skeleton className="h-48 rounded-none" />;
  }
  const data = settingsQuery.data!;
  const dirty = JSON.stringify(form) !== JSON.stringify(initialForm(data));

  return (
    <form
      className="space-y-7"
      onSubmit={(event) => {
        event.preventDefault();
        const result = spendingOverride(form, data.effective.planningBudgetMaxCents);
        if (!result.ok) {
          setErrors(result.errors);
          return;
        }
        setErrors({});
        save.mutate(result.settings);
      }}
    >
      {MONEY_FIELDS.map((field) => (
        <div key={field.key} className="space-y-2">
          <label htmlFor={`${fieldId}-${field.key}`} className={orqFieldLabel}>{field.label}</label>
          <div className="relative w-52">
            <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-orq-ink-muted">$</span>
            <Input
              id={`${fieldId}-${field.key}`}
              value={form[field.key]}
              onChange={(event) => setForm({ ...form, [field.key]: event.target.value })}
              inputMode="decimal"
              aria-invalid={errors[field.key] ? true : undefined}
              aria-describedby={`${fieldId}-${field.key}-help`}
              className={cn(orqFieldInput, "pl-7 font-mono")}
            />
          </div>
          <p id={`${fieldId}-${field.key}-help`} className={cn("text-sm", errors[field.key] ? "text-orq-danger" : "text-orq-ink-muted")}>
            {errors[field.key] ?? field.help}
          </p>
        </div>
      ))}
      <div className="space-y-2">
        <label htmlFor={`${fieldId}-active`} className={orqFieldLabel}>Requests running at once</label>
        <Input
          id={`${fieldId}-active`}
          value={form.maxActiveMissionsPerCompany}
          onChange={(event) => setForm({ ...form, maxActiveMissionsPerCompany: event.target.value })}
          inputMode="numeric"
          aria-invalid={errors.maxActiveMissionsPerCompany ? true : undefined}
          className={cn(orqFieldInput, "w-28 font-mono")}
        />
        <p className={cn("text-sm", errors.maxActiveMissionsPerCompany ? "text-orq-danger" : "text-orq-ink-muted")}>
          {errors.maxActiveMissionsPerCompany ?? "New requests wait their turn once this many are underway."}
        </p>
      </div>
      <p className="text-sm text-orq-ink-muted">You set the spending limit for each request's work when you start it. {SPEND_LIMIT_NOTE}</p>
      {save.isError ? <p role="alert" className="text-sm text-orq-danger">Not saved: {errorText(save.error)}</p> : null}
      {save.isSuccess && !dirty ? <p role="status" className="text-sm text-orq-success">Saved.</p> : null}
      <div className="flex flex-wrap items-center justify-end gap-2.5 border-t border-orq-border pt-6">
        <Button type="button" variant="outline" className={cn(orqPillGhost, "h-12")} disabled={!dirty || save.isPending} onClick={() => { setForm(initialForm(data)); setErrors({}); }}>
          Discard changes
        </Button>
        <Button type="submit" className={orqPillInk} disabled={!dirty || save.isPending}>
          {save.isPending ? "Saving…" : "Save"}
        </Button>
      </div>
    </form>
  );
}

function Appearance() {
  const { theme, setTheme } = useTheme();
  const options = [
    { value: "light" as const, label: "Light", icon: Sun },
    { value: "dark" as const, label: "Dark", icon: Moon },
  ];
  return (
    <div role="radiogroup" aria-label="Appearance" className="flex flex-wrap gap-2">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={theme === option.value}
          onClick={() => setTheme(option.value)}
          className={cn(
            "orq-focus inline-flex min-h-11 items-center gap-2 rounded-full border px-4.5 text-sm font-medium transition-colors",
            theme === option.value
              ? "border-orq-ink bg-orq-ink text-orq-surface"
              : "border-orq-border-strong bg-orq-raised text-orq-ink-soft hover:border-orq-ink hover:text-orq-ink",
          )}
        >
          <option.icon className="size-4" aria-hidden="true" />
          {option.label}
        </button>
      ))}
    </div>
  );
}


/** Settings → Apps: what is connected, with a link to connect more. */
function AppsSummary() {
  const appsQuery = useApps();
  const view = useQueryView(appsQuery);
  if (appsQuery.isLoading) return <Skeleton className="h-16 rounded-none" />;
  if (view.kind === "error") return <QueryErrorState error={view.error} action="load your apps" onRetry={view.retry} retrying={view.isFetching} />;
  const connected = appsQuery.data!.apps.filter((app) => app.connection);
  const attention = connected.filter((app) => app.connection!.needsAttention);
  return (
    <div className="space-y-3">
      <p className="text-sm text-orq-ink-muted">
        {connected.length
          ? `Your automations can use ${connected.length === 1 ? "1 connected app" : `${connected.length} connected apps`}.`
          : "Connect the apps your automations work with, like Linear or Notion."}
        {attention.length ? <span className="text-orq-warn"> {attention.map((app) => app.name).join(", ")} {attention.length === 1 ? "needs" : "need"} signing in again.</span> : null}
      </p>
      {connected.length ? (
        <ul className="flex flex-wrap gap-2" aria-label="Connected apps">
          {connected.map((app) => (
            <li key={app.slug} className="inline-flex min-h-10 items-center gap-2 rounded-full border border-orq-border-strong bg-orq-raised py-1 pl-1.5 pr-4 text-sm text-orq-ink">
              <AppLogo app={app} className="size-6 border-0" />{app.name}
            </li>
          ))}
        </ul>
      ) : null}
      <Button asChild variant="outline" className={orqPillGhost}><Link to="/settings/apps">{connected.length ? "Manage apps" : "Connect apps"}</Link></Button>
    </div>
  );
}

/** One line of a settings section: what it is on the left, what to do about it on the right. */
function SettingRow({ title, detail, action }: { title: string; detail?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex min-h-16 flex-wrap items-center justify-between gap-4 border-t border-orq-border py-2.5">
      <div className="min-w-0">
        <p className="truncate text-base font-medium text-orq-ink">{title}</p>
        {detail ? <p className="truncate text-sm text-orq-ink-muted">{detail}</p> : null}
      </div>
      {action}
    </div>
  );
}

function Account() {
  const { user, name } = useWorkspace();
  const signOut = useSignOut();
  return (
    <div>
      <SettingRow title="Name" detail={user.name || "Not set"} />
      <SettingRow title="Email" detail={user.email} />
      <SettingRow
        title="Signed in"
        detail={`Working in ${name}`}
        action={<Button variant="outline" className={orqPillGhost} onClick={() => signOut.mutate()} disabled={signOut.isPending}>Sign out</Button>}
      />
    </div>
  );
}

/** A settings section: a serif heading under an ink rule, a line on what it is for, then its controls. */
function Block({ id, title, lead, children }: { id: string; title: string; lead?: string; children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  // A link from inside the app, such as /settings#reports, doesn't scroll by itself.
  const { hash, key } = useLocation();
  useEffect(() => {
    if (hash === `#${id}`) ref.current?.scrollIntoView?.({ block: "start" });
  }, [hash, id, key]);
  return (
    <section
      ref={ref}
      id={id}
      aria-labelledby={`orq-settings-${id}`}
      className="scroll-mt-8 space-y-5 border-t border-orq-ink py-10 first:border-t-0 first:pt-3"
    >
      <div className="space-y-2">
        <h2 id={`orq-settings-${id}`} className="orq-display text-4xl text-orq-ink sm:text-5xl">{title}</h2>
        {lead ? <p className="text-base text-orq-ink-soft">{lead}</p> : null}
      </div>
      {children}
    </section>
  );
}

export function OrqestraSettings() {
  const { companyId: selectedCompanyId, kind, role } = useWorkspace();
  const isTeam = kind === "team";
  // In a team only owners and admins manage the model key; the server enforces it too.
  const canManageKey = !isTeam || role === "owner" || role === "admin";
  const sections: Array<{ id: string; label: string; lead?: string; body: ReactNode }> = selectedCompanyId ? [
    { id: "account", label: "Account", lead: "Who you're signed in as.", body: <Account /> },
    ...(isTeam ? [{ id: "members", label: "Members", lead: "The people in this team and what each one can do.", body: <TeamMembersPanel /> }] : []),
    { id: "credits", label: "Credits", lead: "Your balance, buying more, and where your credits went.", body: <CreditsPanel /> },
    { id: "spending", label: "Spending", lead: "Defaults for new requests. You set each request's limit when you start it.", body: <SpendingSettings companyId={selectedCompanyId} /> },
    ...(canManageKey ? [{ id: "model-key", label: "Model key", lead: "Use your own key for the models your team uses.", body: <ModelKeyPanel companyId={selectedCompanyId} /> }] : []),
    { id: "apps", label: "Apps", body: <AppsSummary /> },
    { id: "appearance", label: "Appearance", body: <Appearance /> },
    { id: "reports", label: "Your reports", lead: "Problems you reported from this workspace, and our answers.", body: <MyReports /> },
  ] : [];
  return (
    <OrqestraFrame title="Settings">
      <div className="grid gap-10 lg:grid-cols-12 lg:gap-6">
        <div className="lg:col-span-3">
          <h1 className="orq-display text-5xl leading-none text-orq-ink sm:text-6xl lg:text-7xl">Settings</h1>
          {sections.length ? (
            <nav aria-label="Settings sections" className="sticky top-8 mt-8 hidden lg:block">
              <ol>
                {sections.map((section, index) => (
                  <li key={section.id}>
                    <a
                      href={`#${section.id}`}
                      className="orq-focus flex min-h-11 items-center gap-3 text-base text-orq-ink-soft hover:text-orq-ink"
                    >
                      <span className="orq-display w-4.5 text-sm tabular-nums text-orq-ink-muted" aria-hidden="true">{index + 1}</span>
                      {section.label}
                    </a>
                  </li>
                ))}
              </ol>
            </nav>
          ) : null}
        </div>
        {sections.length ? (
          <div className="min-w-0 lg:col-span-8 lg:col-start-5">
            {sections.map((section) => (
              <Block key={section.id} id={section.id} title={section.label} lead={section.lead}>{section.body}</Block>
            ))}
          </div>
        ) : null}
      </div>
    </OrqestraFrame>
  );
}
