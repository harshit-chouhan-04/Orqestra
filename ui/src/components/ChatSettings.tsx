import { useEffect, useId, useState } from "react";
import { resolveChatSettings, type ChatSettingsOverride } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ToggleSwitch } from "@/components/ui/toggle-switch";

interface Draft {
  model: string;
  maxReplyTokens: number;
  historyMessages: number;
}

/**
 * Instance setting `chat`: chat with the Designer in the consumer app
 * (doc/plans/2026-12-11-orqestra-saas-chat.md). With no explicit choice, chat
 * is on whenever credits are on. The whole override is sent on every save.
 */
export function ChatSettingsSection({
  override,
  creditsEnabled,
  onChange,
  saving,
  error,
}: {
  override: ChatSettingsOverride | undefined;
  creditsEnabled: boolean;
  onChange: (next: ChatSettingsOverride) => void;
  saving: boolean;
  error: string | null;
}) {
  const resolved = resolveChatSettings(override);
  const on = resolved.enabled ?? creditsEnabled;
  const saved: Draft = { model: resolved.model ?? "", maxReplyTokens: resolved.maxReplyTokens, historyMessages: resolved.historyMessages };
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState<Draft>(saved);
  useEffect(() => setDraft(JSON.parse(savedKey) as Draft), [savedKey]);
  const idPrefix = useId();
  const dirty = JSON.stringify(draft) !== savedKey;
  const invalid = !Number.isInteger(draft.maxReplyTokens) || draft.maxReplyTokens < 64 || draft.maxReplyTokens > 32_000
    || !Number.isInteger(draft.historyMessages) || draft.historyMessages < 1 || draft.historyMessages > 200;

  function save() {
    const next: ChatSettingsOverride = { maxReplyTokens: draft.maxReplyTokens, historyMessages: draft.historyMessages };
    if (override?.enabled !== undefined) next.enabled = override.enabled;
    if (draft.model.trim()) next.model = draft.model.trim();
    onChange(next);
  }

  const numberInput = (key: "maxReplyTokens" | "historyMessages", label: string, help: string, min: number, max: number) => (
    <div className="space-y-1.5">
      <Label htmlFor={`${idPrefix}-${key}`}>{label}</Label>
      <Input
        id={`${idPrefix}-${key}`}
        type="number"
        min={min}
        max={max}
        step="1"
        className="font-mono"
        value={Number.isFinite(draft[key]) ? String(draft[key]) : ""}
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
            <h2 className="text-sm font-semibold">Chat with the Designer</h2>
            <p className="max-w-2xl text-sm text-muted-foreground">
              People can chat with the Designer to think a task through. Replies on the platform key are charged in
              credits; replies on a workspace's own key cost the chat reply fee set under Credits.
              {override?.enabled === undefined ? " Until you choose, chat is on whenever credits are on." : null}
            </p>
          </div>
          <ToggleSwitch
            checked={on}
            onCheckedChange={() => onChange({ ...override, enabled: !on })}
            disabled={saving}
            aria-label="Toggle chat"
          />
        </div>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1.5 sm:col-span-2">
            <Label htmlFor={`${idPrefix}-model`}>Model</Label>
            <Input
              id={`${idPrefix}-model`}
              className="font-mono"
              placeholder="vendor/model"
              value={draft.model}
              onChange={(event) => setDraft({ ...draft, model: event.target.value })}
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground">
              An OpenRouter model id. Leave it empty to use the first priced model allowed on the platform key.
            </p>
          </div>
          {numberInput("maxReplyTokens", "Longest reply (tokens)", "Between 64 and 32,000. Credits are checked against this before each reply.", 64, 32_000)}
          {numberInput("historyMessages", "Earlier messages sent with each reply", "Between 1 and 200. More gives better context and costs more.", 1, 200)}
        </div>

        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
        <div className="flex items-center justify-end gap-2">
          <Button variant="ghost" size="sm" disabled={!dirty || saving} onClick={() => setDraft(saved)}>
            Discard
          </Button>
          <Button size="sm" disabled={!dirty || invalid || saving} onClick={save}>
            {saving ? "Saving…" : "Save chat settings"}
          </Button>
        </div>
      </div>
    </section>
  );
}
