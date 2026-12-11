import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import {
  creditPackSchema,
  creditPlanSchema,
  resolveBillingSettings,
  type BillingSettingsOverride,
  type CreditPack,
  type CreditPlan,
} from "@paperclipai/shared";
import { billingApi } from "@/api/billing";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { queryKeys } from "@/lib/queryKeys";

/** A pack or plan while it is edited: the price in rupees, as typed. A plan also names the provider's plan id. */
interface DraftRow {
  id: string;
  name: string;
  priceRupees: string;
  credits: string;
  providerPlanId?: string;
}

const FIELD_LABEL: Record<string, string> = { priceMinor: "price", providerPlanId: "Razorpay plan id" };

function toDraft(rows: Array<CreditPack | CreditPlan>): DraftRow[] {
  return rows.map((row) => ({
    id: row.id, name: row.name, priceRupees: String(row.priceMinor / 100), credits: String(row.credits),
    ...("providerPlanId" in row ? { providerPlanId: row.providerPlanId } : {}),
  }));
}

type Parsed<T> = { success: true; data: T } | { success: false; error: { issues: Array<{ path: PropertyKey[] }> } };

function fromDraft<T extends { id: string }>(
  draft: DraftRow[],
  noun: "Pack" | "Plan",
  parse: (value: unknown) => Parsed<T>,
): { rows: T[] } | { error: string } {
  const rows: T[] = [];
  for (const [index, row] of draft.entries()) {
    const parsed = parse({
      id: row.id.trim(), name: row.name.trim(), priceMinor: Math.round(Number(row.priceRupees) * 100), credits: Number(row.credits),
      ...(row.providerPlanId === undefined ? {} : { providerPlanId: row.providerPlanId.trim() }),
    });
    if (!parsed.success) {
      const field = String(parsed.error.issues[0]?.path[0] ?? "value");
      return { error: `${noun} ${index + 1}: check its ${FIELD_LABEL[field] ?? field}.` };
    }
    rows.push(parsed.data);
  }
  if (new Set(rows.map((row) => row.id)).size !== rows.length) return { error: `Each ${noun.toLowerCase()} needs its own id.` };
  return { rows };
}

/** The packs to save, or the first problem to show. */
export function packsFromDraft(draft: DraftRow[]): { packs: CreditPack[] } | { error: string } {
  const result = fromDraft<CreditPack>(draft, "Pack", (value) => creditPackSchema.safeParse(value));
  return "error" in result ? result : { packs: result.rows };
}

/** The monthly plans to save, or the first problem to show. */
export function plansFromDraft(draft: DraftRow[]): { plans: CreditPlan[] } | { error: string } {
  const result = fromDraft<CreditPlan>(draft, "Plan", (value) => creditPlanSchema.safeParse(value));
  return "error" in result ? result : { plans: result.rows };
}

function RowsEditor({
  noun,
  rows,
  onChange,
  disabled,
  max,
}: {
  noun: "Pack" | "Plan";
  rows: DraftRow[];
  onChange: (rows: DraftRow[]) => void;
  disabled: boolean;
  max: number;
}) {
  const plan = noun === "Plan";
  const columns = plan ? "sm:grid-cols-[1fr_1.3fr_1fr_1fr_1.3fr_auto]" : "sm:grid-cols-[1fr_1.5fr_1fr_1fr_auto]";
  const update = (index: number, patch: Partial<DraftRow>) => onChange(rows.map((row, at) => (at === index ? { ...row, ...patch } : row)));
  const label = (index: number, field: string) => `${noun} ${index + 1} ${field}`;
  return (
    <div className="space-y-2">
      {rows.length === 0 ? <p className="text-sm text-muted-foreground">No {noun.toLowerCase()}s yet.</p> : (
        <>
          <div className={`hidden gap-2 text-xs text-muted-foreground sm:grid ${columns}`}>
            <span>Id</span><span>Name</span><span>{plan ? "Price a month (₹)" : "Price (₹)"}</span>
            <span>{plan ? "Credits a month" : "Credits"}</span>{plan ? <span>Razorpay plan id</span> : null}<span className="w-9" />
          </div>
          {rows.map((row, index) => (
            <div key={index} className={`grid grid-cols-2 gap-2 ${columns}`}>
              <Input aria-label={label(index, "id")} className="font-mono" placeholder={plan ? "monthly" : "starter"} value={row.id}
                onChange={(event) => update(index, { id: event.target.value })} disabled={disabled} />
              <Input aria-label={label(index, "name")} placeholder={plan ? "Monthly" : "Starter"} value={row.name}
                onChange={(event) => update(index, { name: event.target.value })} disabled={disabled} />
              <Input aria-label={label(index, "price in rupees")} type="number" min="1" step="0.01" className="font-mono"
                placeholder={plan ? "999" : "499"} value={row.priceRupees}
                onChange={(event) => update(index, { priceRupees: event.target.value })} disabled={disabled} />
              <Input aria-label={label(index, "credits")} type="number" min="1" step="1" className="font-mono"
                placeholder={plan ? "1200" : "500"} value={row.credits}
                onChange={(event) => update(index, { credits: event.target.value })} disabled={disabled} />
              {plan ? (
                <Input aria-label={label(index, "Razorpay plan id")} className="font-mono" placeholder="plan_…" value={row.providerPlanId ?? ""}
                  onChange={(event) => update(index, { providerPlanId: event.target.value })} disabled={disabled} />
              ) : null}
              <Button variant="ghost" size="icon" aria-label={`Remove ${noun.toLowerCase()} ${index + 1}`} disabled={disabled}
                onClick={() => onChange(rows.filter((_, at) => at !== index))}>
                <Trash2 aria-hidden="true" />
              </Button>
            </div>
          ))}
        </>
      )}
      <Button variant="outline" size="sm" disabled={disabled || rows.length >= max}
        onClick={() => onChange([...rows, { id: "", name: "", priceRupees: "", credits: "", ...(plan ? { providerPlanId: "" } : {}) }])}>
        <Plus aria-hidden="true" />Add a {noun.toLowerCase()}
      </Button>
    </div>
  );
}

/**
 * Instance setting `billing` (doc/plans/2026-12-10-orqestra-saas-step4-payments.md):
 * the credit packs and monthly plans people can buy. The provider and its keys
 * come from the server's environment, so this only shows whether one is configured.
 */
export function BillingSettingsSection({
  override,
  onChange,
  saving,
  error,
}: {
  override: BillingSettingsOverride | undefined;
  onChange: (next: BillingSettingsOverride) => void;
  saving: boolean;
  error: string | null;
}) {
  const status = useQuery({ queryKey: queryKeys.instanceBilling, queryFn: () => billingApi.status() });
  const resolved = resolveBillingSettings(override);
  const savedKey = JSON.stringify({ packs: toDraft(resolved.packs), plans: toDraft(resolved.plans) });
  const [draft, setDraft] = useState<{ packs: DraftRow[]; plans: DraftRow[] }>(() => JSON.parse(savedKey));
  useEffect(() => setDraft(JSON.parse(savedKey)), [savedKey]);
  const dirty = JSON.stringify(draft) !== savedKey;
  const packs = packsFromDraft(draft.packs);
  const plans = plansFromDraft(draft.plans);
  const problem = "error" in packs ? packs.error : "error" in plans ? plans.error : null;

  return (
    <section>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <h2 className="text-sm font-semibold">Buying credits</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Credit packs and monthly plans people can buy, in rupees. A team's owners and admins buy for the team. Credits
            are added only when the payment provider confirms a payment.
          </p>
          <p className="text-sm" role="status">
            {status.isLoading ? "Checking the payment provider…"
              : status.isError ? "Couldn't check the payment provider."
              : status.data?.provider ? `Payment provider: ${status.data.provider}.`
              : "No payment provider is configured, so people can't buy credits yet. Set PAPERCLIP_PAYMENTS_PROVIDER and its keys on the server."}
          </p>
        </div>

        <div className="space-y-2">
          <h3 className="text-sm font-medium">Packs</h3>
          <RowsEditor noun="Pack" rows={draft.packs} onChange={(rows) => setDraft({ ...draft, packs: rows })} disabled={saving} max={20} />
        </div>
        <div className="space-y-2">
          <h3 className="text-sm font-medium">Monthly plans</h3>
          <p className="max-w-2xl text-xs text-muted-foreground">
            Create each plan in the Razorpay dashboard first, billed monthly at the same price, and paste its plan id here. Each
            monthly payment adds the plan's credits.
          </p>
          <RowsEditor noun="Plan" rows={draft.plans} onChange={(rows) => setDraft({ ...draft, plans: rows })} disabled={saving} max={10} />
        </div>

        {dirty && problem ? <p className="text-sm text-destructive">{problem}</p> : null}
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={() => setDraft(JSON.parse(savedKey))}>
            Discard
          </Button>
          <Button size="sm" disabled={!dirty || saving || problem !== null}
            onClick={() => {
              if ("packs" in packs && "plans" in plans) onChange({ ...override, currency: "INR", packs: packs.packs, plans: plans.plans });
            }}>
            {saving ? "Saving…" : "Save packs and plans"}
          </Button>
        </div>
      </div>
    </section>
  );
}
