import { useEffect, useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { creditPackSchema, resolveBillingSettings, type BillingSettingsOverride, type CreditPack } from "@paperclipai/shared";
import { billingApi } from "@/api/billing";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { queryKeys } from "@/lib/queryKeys";

/** A pack while it is edited: the price in rupees, as typed. */
interface DraftPack {
  id: string;
  name: string;
  priceRupees: string;
  credits: string;
}

function toDraft(packs: CreditPack[]): DraftPack[] {
  return packs.map((pack) => ({ id: pack.id, name: pack.name, priceRupees: String(pack.priceMinor / 100), credits: String(pack.credits) }));
}

/** The packs to save, or the first problem to show. */
export function packsFromDraft(draft: DraftPack[]): { packs: CreditPack[] } | { error: string } {
  const packs: CreditPack[] = [];
  for (const [index, row] of draft.entries()) {
    const priceMinor = Math.round(Number(row.priceRupees) * 100);
    const parsed = creditPackSchema.safeParse({ id: row.id.trim(), name: row.name.trim(), priceMinor, credits: Number(row.credits) });
    if (!parsed.success) {
      const field = parsed.error.issues[0]?.path[0];
      const label = field === "priceMinor" ? "price" : String(field ?? "value");
      return { error: `Pack ${index + 1}: check its ${label}.` };
    }
    packs.push(parsed.data);
  }
  if (new Set(packs.map((pack) => pack.id)).size !== packs.length) return { error: "Each pack needs its own id." };
  return { packs };
}

/**
 * Instance setting `billing` (doc/plans/2026-12-10-orqestra-saas-step4-payments.md):
 * the credit packs people can buy. The provider and its keys come from the
 * server's environment, so this only shows whether one is configured.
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
  const savedKey = JSON.stringify(toDraft(resolved.packs));
  const [draft, setDraft] = useState<DraftPack[]>(() => toDraft(resolved.packs));
  useEffect(() => setDraft(JSON.parse(savedKey) as DraftPack[]), [savedKey]);
  const idPrefix = useId();
  const dirty = JSON.stringify(draft) !== savedKey;
  const checked = packsFromDraft(draft);

  const update = (index: number, patch: Partial<DraftPack>) => setDraft(draft.map((row, at) => (at === index ? { ...row, ...patch } : row)));

  return (
    <section>
      <div className="space-y-4">
        <div className="space-y-1.5">
          <h2 className="text-sm font-semibold">Buying credits</h2>
          <p className="max-w-2xl text-sm text-muted-foreground">
            Credit packs people can buy, in rupees. A team's owners and admins buy for the team. Credits are added only
            when the payment provider confirms the payment.
          </p>
          <p className="text-sm" role="status">
            {status.isLoading ? "Checking the payment provider…"
              : status.isError ? "Couldn't check the payment provider."
              : status.data?.provider ? `Payment provider: ${status.data.provider}.`
              : "No payment provider is configured, so people can't buy credits yet. Set PAPERCLIP_PAYMENTS_PROVIDER and its keys on the server."}
          </p>
        </div>

        {draft.length === 0 ? <p className="text-sm text-muted-foreground">No packs yet.</p> : (
          <div className="space-y-2">
            <div className="hidden grid-cols-[1fr_1.5fr_1fr_1fr_auto] gap-2 text-xs text-muted-foreground sm:grid">
              <span>Id</span><span>Name</span><span>Price (₹)</span><span>Credits</span><span className="w-9" />
            </div>
            {draft.map((row, index) => (
              <div key={index} className="grid grid-cols-2 gap-2 sm:grid-cols-[1fr_1.5fr_1fr_1fr_auto]">
                <Input aria-label={`Pack ${index + 1} id`} className="font-mono" placeholder="starter" value={row.id}
                  onChange={(event) => update(index, { id: event.target.value })} disabled={saving} />
                <Input aria-label={`Pack ${index + 1} name`} placeholder="Starter" value={row.name}
                  onChange={(event) => update(index, { name: event.target.value })} disabled={saving} />
                <Input aria-label={`Pack ${index + 1} price in rupees`} type="number" min="1" step="0.01" className="font-mono" placeholder="499"
                  value={row.priceRupees} onChange={(event) => update(index, { priceRupees: event.target.value })} disabled={saving} />
                <Input aria-label={`Pack ${index + 1} credits`} type="number" min="1" step="1" className="font-mono" placeholder="500"
                  value={row.credits} onChange={(event) => update(index, { credits: event.target.value })} disabled={saving} />
                <Button variant="ghost" size="icon" aria-label={`Remove pack ${index + 1}`} disabled={saving}
                  onClick={() => setDraft(draft.filter((_, at) => at !== index))}>
                  <Trash2 aria-hidden="true" />
                </Button>
              </div>
            ))}
          </div>
        )}
        <Button id={`${idPrefix}-add`} variant="outline" size="sm" disabled={saving || draft.length >= 20}
          onClick={() => setDraft([...draft, { id: "", name: "", priceRupees: "", credits: "" }])}>
          <Plus aria-hidden="true" />Add a pack
        </Button>

        {dirty && "error" in checked ? <p className="text-sm text-destructive">{checked.error}</p> : null}
        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={() => setDraft(JSON.parse(savedKey) as DraftPack[])}>
            Discard
          </Button>
          <Button size="sm" disabled={!dirty || saving || "error" in checked}
            onClick={() => { if ("packs" in checked) onChange({ ...override, currency: "INR", packs: checked.packs }); }}>
            {saving ? "Saving…" : "Save packs"}
          </Button>
        </div>
      </div>
    </section>
  );
}
