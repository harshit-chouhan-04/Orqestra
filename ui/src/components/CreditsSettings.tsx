import { useEffect, useId, useState } from "react";
import { resolveCreditsSettings, type CreditsSettings, type CreditsSettingsOverride } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

type NumberField = Exclude<keyof CreditsSettings, "enabled" | "ownKeyFee" | "platformModels">;

const NUMBER_FIELDS: Array<{ key: NumberField; label: string; help: string; step: string }> = [
  { key: "creditValueUsdCents", label: "Value of one credit (US cents)", help: "Marked-up model cost that one credit pays for.", step: "0.01" },
  { key: "markup", label: "Markup", help: "List cost is multiplied by this before it becomes credits.", step: "0.1" },
  { key: "signupGrantCredits", label: "Starting credits", help: "Given once to each personal workspace.", step: "1" },
  { key: "minimumToStartCredits", label: "Credits needed to start work", help: "Work that has no estimate of its own needs at least this much.", step: "1" },
  { key: "runCeilingCredits", label: "Most one run may spend", help: "A guard against a runaway run on the platform key.", step: "1" },
];

type Draft = Omit<CreditsSettings, "enabled" | "platformModels" | "ownKeyFee"> & {
  ownKeyRunCredits: number;
  ownKeyChatReplyCredits: number;
  platformModels: string;
};

function toDraft(settings: CreditsSettings): Draft {
  return {
    creditValueUsdCents: settings.creditValueUsdCents,
    markup: settings.markup,
    signupGrantCredits: settings.signupGrantCredits,
    minimumToStartCredits: settings.minimumToStartCredits,
    runCeilingCredits: settings.runCeilingCredits,
    ownKeyRunCredits: settings.ownKeyFee.runCredits,
    ownKeyChatReplyCredits: settings.ownKeyFee.chatReplyCredits,
    platformModels: settings.platformModels.join("\n"),
  };
}

/**
 * Instance setting `credits` (doc/plans/2026-12-09-orqestra-saas-step2-credits.md).
 * The whole override is sent on every save: the server replaces the key as one value.
 */
export function CreditsSettingsSection({
  override,
  onChange,
  saving,
  error,
}: {
  override: CreditsSettingsOverride | undefined;
  onChange: (next: CreditsSettingsOverride) => void;
  saving: boolean;
  error: string | null;
}) {
  const resolved = resolveCreditsSettings(override);
  const saved = toDraft(resolved);
  const [draft, setDraft] = useState<Draft>(saved);
  const savedKey = JSON.stringify(saved);
  useEffect(() => setDraft(JSON.parse(savedKey) as Draft), [savedKey]);
  const idPrefix = useId();
  const dirty = JSON.stringify(draft) !== savedKey;
  const invalid = Object.entries(draft).some(([key, value]) => key !== "platformModels" && !Number.isFinite(value));

  function save() {
    onChange({
      enabled: resolved.enabled,
      creditValueUsdCents: draft.creditValueUsdCents,
      markup: draft.markup,
      signupGrantCredits: draft.signupGrantCredits,
      minimumToStartCredits: draft.minimumToStartCredits,
      runCeilingCredits: draft.runCeilingCredits,
      ownKeyFee: { runCredits: draft.ownKeyRunCredits, chatReplyCredits: draft.ownKeyChatReplyCredits },
      platformModels: draft.platformModels.split("\n").map((line) => line.trim()).filter(Boolean),
    });
  }

  const numberInput = (key: keyof Draft, label: string, help: string, step: string) => (
    <div key={key} className="space-y-1.5">
      <Label htmlFor={`${idPrefix}-${key}`}>{label}</Label>
      <Input
        id={`${idPrefix}-${key}`}
        type="number"
        min="0"
        step={step}
        className="font-mono"
        value={Number.isFinite(draft[key] as number) ? String(draft[key]) : ""}
        onChange={(event) => setDraft({ ...draft, [key]: event.target.value === "" ? Number.NaN : Number(event.target.value) })}
        disabled={saving}
      />
      <p className="text-xs text-muted-foreground">{help}</p>
    </div>
  );

  return (
    <section>
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1.5">
            <h2 className="text-sm font-semibold">Credits</h2>
            <p className="max-w-2xl text-sm text-muted-foreground">
              Give each workspace a credit balance. Model usage on the platform key is charged in credits, and work
              does not start when a workspace is out of credits. This is off by default.
            </p>
          </div>
          <ToggleSwitch
            checked={resolved.enabled}
            onCheckedChange={() => onChange({ ...override, enabled: !resolved.enabled })}
            disabled={saving}
            aria-label="Toggle credits"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          {NUMBER_FIELDS.map((field) => numberInput(field.key, field.label, field.help, field.step))}
          {numberInput("ownKeyRunCredits", "Fee per run on an own key", "Credits for each agent run on a workspace's own key.", "1")}
          {numberInput("ownKeyChatReplyCredits", "Fee per chat reply on an own key", "Credits for each chat reply on a workspace's own key.", "1")}
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${idPrefix}-models`}>Models allowed on the platform key</Label>
          <Textarea
            id={`${idPrefix}-models`}
            className="font-mono"
            rows={3}
            placeholder="openrouter/vendor/model"
            value={draft.platformModels}
            onChange={(event) => setDraft({ ...draft, platformModels: event.target.value })}
            disabled={saving}
          />
          <p className="text-xs text-muted-foreground">One model per line.</p>
        </div>

        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={() => setDraft(saved)}>
            Discard
          </Button>
          <Button size="sm" disabled={!dirty || invalid || saving} onClick={save}>
            {saving ? "Saving…" : "Save credits settings"}
          </Button>
        </div>
      </div>
    </section>
  );
}
