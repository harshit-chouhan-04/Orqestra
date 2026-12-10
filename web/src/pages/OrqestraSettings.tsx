import { CreditsPanel } from "@/components/CreditBalance";
import { MoveCreditsPanel, TeamMembersPanel } from "@/components/TeamPanels";
import { ModelKeyPanel } from "@/components/ModelKeyPanel";
import { useEffect, useId, useState } from "react";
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
import { OrqestraFrame, OrqestraHeading, useSignOut } from "../components/OrqestraFrame";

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
    return <Skeleton className="h-48 rounded-xl" />;
  }
  const data = settingsQuery.data!;
  const dirty = JSON.stringify(form) !== JSON.stringify(initialForm(data));

  return (
    <form
      className="space-y-6"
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
        <div key={field.key} className="space-y-1.5">
          <label htmlFor={`${fieldId}-${field.key}`} className="block text-sm font-medium text-orq-ink">{field.label}</label>
          <div className="relative w-48">
            <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-orq-ink-muted">$</span>
            <Input
              id={`${fieldId}-${field.key}`}
              value={form[field.key]}
              onChange={(event) => setForm({ ...form, [field.key]: event.target.value })}
              inputMode="decimal"
              aria-invalid={errors[field.key] ? true : undefined}
              aria-describedby={`${fieldId}-${field.key}-help`}
              className="min-h-11 pl-6 font-mono"
            />
          </div>
          <p id={`${fieldId}-${field.key}-help`} className={cn("text-sm", errors[field.key] ? "text-orq-danger" : "text-orq-ink-muted")}>
            {errors[field.key] ?? field.help}
          </p>
        </div>
      ))}
      <div className="space-y-1.5">
        <label htmlFor={`${fieldId}-active`} className="block text-sm font-medium text-orq-ink">Requests running at once</label>
        <Input
          id={`${fieldId}-active`}
          value={form.maxActiveMissionsPerCompany}
          onChange={(event) => setForm({ ...form, maxActiveMissionsPerCompany: event.target.value })}
          inputMode="numeric"
          aria-invalid={errors.maxActiveMissionsPerCompany ? true : undefined}
          className="min-h-11 w-24 font-mono"
        />
        <p className={cn("text-sm", errors.maxActiveMissionsPerCompany ? "text-orq-danger" : "text-orq-ink-muted")}>
          {errors.maxActiveMissionsPerCompany ?? "New requests wait their turn once this many are underway."}
        </p>
      </div>
      <p className="text-sm text-orq-ink-muted">You set the spending limit for each request's work when you start it. {SPEND_LIMIT_NOTE}</p>
      {save.isError ? <p role="alert" className="text-sm text-orq-danger">Not saved: {errorText(save.error)}</p> : null}
      {save.isSuccess && !dirty ? <p role="status" className="text-sm text-orq-success">Saved.</p> : null}
      <div className="flex items-center justify-between gap-3">
        <Button type="button" variant="ghost" className="min-h-11" disabled={!dirty || save.isPending} onClick={() => { setForm(initialForm(data)); setErrors({}); }}>
          Discard changes
        </Button>
        <Button type="submit" variant="orq" className="min-h-11" disabled={!dirty || save.isPending}>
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
    <div role="radiogroup" aria-label="Appearance" className="flex gap-2">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={theme === option.value}
          onClick={() => setTheme(option.value)}
          className={cn(
            "orq-focus inline-flex min-h-11 items-center gap-2 rounded-lg border px-4 text-sm transition-colors",
            theme === option.value ? "border-orq-accent bg-orq-accent-soft text-orq-ink" : "border-orq-border text-orq-ink-muted hover:text-orq-ink",
          )}
        >
          <option.icon className="size-4" aria-hidden="true" />
          {option.label}
        </button>
      ))}
    </div>
  );
}


function Account() {
  const { user, name } = useWorkspace();
  const signOut = useSignOut();
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-orq-border bg-orq-raised p-4">
      <div className="min-w-0 space-y-0.5">
        <p className="truncate text-base text-orq-ink">{user.name || user.email}</p>
        <p className="truncate text-sm text-orq-ink-muted">{user.email} · {name}</p>
      </div>
      <Button variant="outline" className="min-h-11" onClick={() => signOut.mutate()} disabled={signOut.isPending}>Sign out</Button>
    </div>
  );
}

export function OrqestraSettings() {
  const { companyId: selectedCompanyId, kind, role } = useWorkspace();
  const isTeam = kind === "team";
  // In a team only owners and admins manage the model key; the server enforces it too.
  const canManageKey = !isTeam || role === "owner" || role === "admin";
  return (
    <OrqestraFrame title="Settings">
      <OrqestraHeading title="Settings" />
      {selectedCompanyId ? (
        <div className="orq-reading space-y-10">
          {isTeam ? (
            <section id="members" aria-labelledby="orq-settings-members" className="scroll-mt-6 space-y-4 rounded-2xl border border-orq-border bg-orq-raised p-5 sm:p-6">
              <h2 id="orq-settings-members" className="orq-display text-xl font-semibold text-orq-ink">Members</h2>
              <TeamMembersPanel />
            </section>
          ) : null}
          <section id="credits" aria-labelledby="orq-settings-credits" className="scroll-mt-6 space-y-4 rounded-2xl border border-orq-border bg-orq-raised p-5 sm:p-6">
            <h2 id="orq-settings-credits" className="orq-display text-xl font-semibold text-orq-ink">Credits</h2>
            <CreditsPanel />
            {isTeam ? <MoveCreditsPanel /> : null}
          </section>
          {canManageKey ? <section id="model-key" aria-labelledby="orq-settings-model-key" className="scroll-mt-6 space-y-4 rounded-2xl border border-orq-border bg-orq-raised p-5 sm:p-6">
            <h2 id="orq-settings-model-key" className="orq-display text-xl font-semibold text-orq-ink">Model key</h2>
            <ModelKeyPanel companyId={selectedCompanyId} />
          </section> : null}
          <section aria-labelledby="orq-settings-spending" className="space-y-4 rounded-2xl border border-orq-border bg-orq-raised p-5 sm:p-6">
            <h2 id="orq-settings-spending" className="orq-display text-xl font-semibold text-orq-ink">Spending</h2>
            <SpendingSettings companyId={selectedCompanyId} />
          </section>
          <section aria-labelledby="orq-settings-appearance" className="space-y-4">
            <h2 id="orq-settings-appearance" className="orq-display text-xl font-semibold text-orq-ink">Appearance</h2>
            <Appearance />
          </section>
          <section aria-labelledby="orq-settings-account" className="space-y-4">
            <h2 id="orq-settings-account" className="orq-display text-xl font-semibold text-orq-ink">Account</h2>
            <Account />
          </section>
        </div>
      ) : null}
    </OrqestraFrame>
  );
}
