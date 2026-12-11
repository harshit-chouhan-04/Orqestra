// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatSettingsOverride } from "@paperclipai/shared";
import { ChatSettingsSection } from "./ChatSettings";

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

function mount(override: ChatSettingsOverride | undefined, creditsEnabled: boolean) {
  const onChange = vi.fn();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<ChatSettingsSection override={override} creditsEnabled={creditsEnabled} onChange={onChange} saving={false} error={null} />));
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

describe("chat settings", () => {
  it("follows credits until chosen, and turning it off saves an explicit choice", () => {
    const { onChange, el } = mount(undefined, true);
    const toggle = el.querySelector('[aria-label="Toggle chat"]') as HTMLElement;
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(el.textContent).toContain("Until you choose, chat is on whenever credits are on.");
    act(() => toggle.click());
    expect(onChange).toHaveBeenCalledWith({ enabled: false });
  });

  it("saves the model and limits, leaving the model out when it is empty", () => {
    const { onChange, el } = mount({ enabled: true, model: "openai/old" }, false);
    const [model, maxTokens] = Array.from(el.querySelectorAll("input")) as HTMLInputElement[];
    setValue(model!, "  ");
    setValue(maxTokens!, "900");
    act(() => button(el, "Save chat settings").click());
    expect(onChange).toHaveBeenCalledWith({ enabled: true, maxReplyTokens: 900, historyMessages: 40 });
  });

  it("won't save a reply limit out of range", () => {
    const { el } = mount(undefined, true);
    const maxTokens = el.querySelectorAll("input")[1] as HTMLInputElement;
    setValue(maxTokens, "10");
    expect(button(el, "Save chat settings").disabled).toBe(true);
  });
});
