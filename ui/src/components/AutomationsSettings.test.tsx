// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationsSettingsOverride } from "@paperclipai/shared";
import { AutomationsSettingsSection } from "./AutomationsSettings";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function mount(override: AutomationsSettingsOverride | undefined) {
  const onChange = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<AutomationsSettingsSection override={override} onChange={onChange} saving={false} error={null} />));
  return { onChange, el: container };
}

function setValue(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const button = (el: HTMLElement, text: string) =>
  Array.from(el.querySelectorAll("button")).find((node) => node.textContent?.trim() === text) as HTMLButtonElement;

describe("automation settings", () => {
  it("is on until chosen, and turning it off saves an explicit choice", () => {
    const { onChange, el } = mount(undefined);
    const toggle = el.querySelector('[aria-label="Toggle automations"]') as HTMLElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(el.textContent).toContain("Until you choose, automations are on wherever chat is.");
    act(() => toggle.click());
    expect(onChange).toHaveBeenCalledWith({ enabled: false });
  });

  it("saves the runner model and the shortest interval, leaving the model out when it is empty", () => {
    const { onChange, el } = mount({ enabled: true, model: "openai/old" });
    const [model, interval] = Array.from(el.querySelectorAll("input")) as HTMLInputElement[];
    expect(interval!.value).toBe("60");
    setValue(model!, "  ");
    setValue(interval!, "240");
    act(() => button(el, "Save automation settings").click());
    expect(onChange).toHaveBeenCalledWith({ enabled: true, minIntervalMinutes: 240 });
  });

  it("won't save an interval shorter than an hour or longer than a week", () => {
    const { el } = mount(undefined);
    const interval = el.querySelectorAll("input")[1] as HTMLInputElement;
    setValue(interval, "15");
    expect(button(el, "Save automation settings").disabled).toBe(true);
    setValue(interval, "20000");
    expect(button(el, "Save automation settings").disabled).toBe(true);
  });
});
