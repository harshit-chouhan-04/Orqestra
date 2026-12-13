import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export const DATE_RANGE_PRESETS = ["today", "7d", "30d", "90d", "custom"] as const;
export type DateRangePreset = (typeof DATE_RANGE_PRESETS)[number];

const PRESET_LABELS: Record<DateRangePreset, string> = {
  today: "Today",
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
  custom: "Custom",
};

const PRESET_DAYS: Record<Exclude<DateRangePreset, "custom">, number> = { today: 0, "7d": 7, "30d": 30, "90d": 90 };

/** A chosen range as ISO timestamps. `from` and `to` are absent until a custom range has both days. */
export interface DateRangeValue {
  preset: DateRangePreset;
  from?: string;
  to?: string;
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

/** `YYYY-MM-DD` in local time, for a date input. */
function toDayInput(iso: string | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function parseDayInput(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
}

/**
 * The range for a preset, ending now. Today starts at local midnight; the
 * others reach back that many days. Computed when chosen, so a value stays the
 * same across renders.
 */
export function dateRangeForPreset(preset: Exclude<DateRangePreset, "custom">, now: Date = new Date()): DateRangeValue {
  const from = startOfLocalDay(now);
  from.setDate(from.getDate() - PRESET_DAYS[preset]);
  return { preset, from: from.toISOString(), to: now.toISOString() };
}

/** A custom range from two local days, inclusive of the whole last day. */
export function customDateRange(fromDay: string, toDay: string): DateRangeValue {
  const from = parseDayInput(fromDay);
  const to = parseDayInput(toDay);
  let toIso: string | undefined;
  if (to && (!from || to >= from)) {
    const end = new Date(to);
    end.setDate(end.getDate() + 1);
    end.setMilliseconds(-1);
    toIso = end.toISOString();
  }
  return { preset: "custom", from: from?.toISOString(), to: toIso };
}

export interface DateRangePickerProps {
  value: DateRangeValue;
  onChange: (value: DateRangeValue) => void;
  /** Injected clock for tests and stories. */
  now?: () => Date;
  label?: string;
}

/** Preset date ranges (today, 7, 30, 90 days) or two custom days. Emits ISO `from` and `to`. */
export function DateRangePicker({ value, onChange, now = () => new Date(), label = "Date range" }: DateRangePickerProps) {
  const idPrefix = useId();
  const fromDay = toDayInput(value.from);
  const toDay = toDayInput(value.to);
  return (
    <div className="flex flex-wrap items-end gap-2">
      <div role="group" aria-label={label} className="flex flex-wrap gap-1">
        {DATE_RANGE_PRESETS.map((preset) => (
          <Button
            key={preset}
            type="button"
            size="sm"
            variant={value.preset === preset ? "default" : "outline"}
            aria-pressed={value.preset === preset}
            onClick={() => {
              if (preset === "custom") onChange({ preset: "custom", from: value.from, to: value.to });
              else onChange(dateRangeForPreset(preset, now()));
            }}
          >
            {PRESET_LABELS[preset]}
          </Button>
        ))}
      </div>
      {value.preset === "custom" ? (
        <div className="flex flex-wrap items-end gap-2">
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${idPrefix}-from`} className="text-xs">From</Label>
            <Input
              id={`${idPrefix}-from`}
              type="date"
              className="font-mono"
              value={fromDay}
              max={toDay || undefined}
              onChange={(event) => onChange(customDateRange(event.target.value, toDay))}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${idPrefix}-to`} className="text-xs">To</Label>
            <Input
              id={`${idPrefix}-to`}
              type="date"
              className="font-mono"
              value={toDay}
              min={fromDay || undefined}
              onChange={(event) => onChange(customDateRange(fromDay, event.target.value))}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
}
