// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { customDateRange, DateRangePicker, dateRangeForPreset, type DateRangeValue } from "./DateRangePicker";

const NOW = new Date(2026, 11, 13, 15, 30);

describe("date range presets", () => {
  it("reaches back from now, with Today starting at local midnight", () => {
    expect(dateRangeForPreset("today", NOW)).toEqual({ preset: "today", from: new Date(2026, 11, 13).toISOString(), to: NOW.toISOString() });
    expect(dateRangeForPreset("7d", NOW).from).toBe(new Date(2026, 11, 6).toISOString());
    expect(dateRangeForPreset("30d", NOW).from).toBe(new Date(2026, 10, 13).toISOString());
    expect(dateRangeForPreset("90d", NOW).from).toBe(new Date(2026, 8, 14).toISOString());
  });

  it("covers the whole last day of a custom range, and drops an end before the start", () => {
    expect(customDateRange("2026-12-01", "2026-12-05")).toEqual({
      preset: "custom",
      from: new Date(2026, 11, 1).toISOString(),
      to: new Date(2026, 11, 5, 23, 59, 59, 999).toISOString(),
    });
    expect(customDateRange("2026-12-05", "2026-12-01").to).toBeUndefined();
  });
});

describe("DateRangePicker", () => {
  let container: HTMLDivElement;
  let root: Root;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it("emits ISO ranges for presets and shows day inputs for Custom", () => {
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState<DateRangeValue>(() => dateRangeForPreset("30d", NOW));
      return <DateRangePicker value={value} now={() => NOW} onChange={(next) => { onChange(next); setValue(next); }} />;
    }
    act(() => root.render(<Harness />));
    const press = (label: string) => act(() => [...container.querySelectorAll("button")].find((node) => node.textContent === label)!.click());
    expect(container.querySelector('button[aria-pressed="true"]')?.textContent).toBe("30 days");
    press("7 days");
    expect(onChange).toHaveBeenLastCalledWith(dateRangeForPreset("7d", NOW));
    expect(container.querySelectorAll('input[type="date"]').length).toBe(0);
    press("Custom");
    const inputs = container.querySelectorAll<HTMLInputElement>('input[type="date"]');
    expect(inputs.length).toBe(2);
    expect(inputs[0]!.value).toBe("2026-12-06");
    expect(inputs[1]!.value).toBe("2026-12-13");
  });
});
