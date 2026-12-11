import { useEffect, useId, useState } from "react";
import { resolveAutomationsSettings, type AutomationsSettingsOverride } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

interface Draft {
  model: string;
  minIntervalMinutes: number;
}

const MIN_INTERVAL = 60;
const MAX_INTERVAL = 10_080;

/**
 * Instance setting `automations`: automations people set up in chat with the
 * Designer (doc/plans/2026-12-11-orqestra-saas-automations.md). With no
 * explicit choice they are on wherever chat is. The whole override is sent on
 * every save.
 */
export function AutomationsSettingsSection({
  override,
  onChange,
  saving,
  error,
}: {
  override: AutomationsSettingsOverride | undefined;
  onChange: (next: AutomationsSettingsOverride) => void;
  saving: boolean;
  error: string | null;
}) {
  const resolved = resolveAutomationsSettings(override);
  const on = resolved.enabled ?? true;
  const saved: Draft = { model: resolved.model ?? "", minIntervalMinutes: resolved.minIntervalMinutes };
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<Draft>(saved);
  useEffect(() => setDraft(JSON.parse(savedKey) as Draft), [savedKey]);
  const idPrefix = useId();
  const dirty = JSON.stringify(draft) !== savedKey;
  const invalid = !Number.isInteger(draft.minIntervalMinutes)
    || draft.minIntervalMinutes < MIN_INTERVAL || draft.minIntervalMinutes > MAX_INTERVAL;

  function save() {
    const next: AutomationsSettingsOverride = { minIntervalMinutes: draft.minIntervalMinutes };
    if (override?.enabled !== undefined) next.enabled = override.enabled;
    if (draft.model.trim()) next.model = draft.model.trim();
    onChange(next);
  }

  return (
    <section>
      <div className="space-y-4">
        <div className="flex items-start justify-between gap-4">
          <div className="space-y-1.5">
            <h2 className="text-sm font-semibold">Automations from chat</h2>
            <p className="max-w-2xl text-sm text-muted-foreground">
              The Designer can draft work that repeats as an automation. A person tries it once or approves it, and the
              workspace's built-in Automations agent runs it on the platform key, charged in credits like any run.
              {override?.enabled === undefined ? " Until you choose, automations are on wherever chat is." : null}
            </p>
          </div>
          <ToggleSwitch
            checked={on}
            onCheckedChange={() => onChange({ ...override, enabled: !on })}
            disabled={saving}
            aria-label="Toggle automations"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor={`${idPrefix}-model`}>Runner model</Label>
            <Input
              id={`${idPrefix}-model`}
              className="font-mono"
              placeholder="vendor/model"
              value={draft.model}
              onChange={(event) => setDraft({ ...draft, model: event.target.value })}
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground">
              An OpenRouter model id for the Automations agent and the estimate on each draft. Leave it empty to use the
              first model allowed on the platform key. It applies when a workspace's Automations agent is first set up.
            </p>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-interval`}>Shortest time between runs (minutes)</Label>
            <Input
              id={`${idPrefix}-interval`}
              type="number"
              min={MIN_INTERVAL}
              max={MAX_INTERVAL}
              step="1"
              className="font-mono"
              value={Number.isFinite(draft.minIntervalMinutes) ? String(draft.minIntervalMinutes) : ""}
              onChange={(event) => setDraft({ ...draft, minIntervalMinutes: event.target.value === "" ? Number.NaN : Number(event.target.value) })}
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground">Between 60 (hourly) and 10,080 (weekly). The Designer can't draft a schedule more often than this.</p>
          </div>
        </div>

        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={() => setDraft(saved)}>
            Discard
          </Button>
          <Button size="sm" disabled={!dirty || invalid || saving} onClick={save}>
            {saving ? "Saving…" : "Save automation settings"}
          </Button>
        </div>
      </div>
    </section>
  );
}
