// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import { Route, Routes, useLocation } from "react-router-dom";
import { RequireWorkspace } from "../context/WorkspaceContext";
import { DISCOVER_CATEGORIES } from "../lib/discover";
import { OrqestraDiscover } from "../pages/OrqestraDiscover";
import { byLabel, byText, click, fakeServer, locationOf, render, settle, type, type Rendered } from "./harness";

const SESSION = { session: { id: "s1", userId: "u1" }, user: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" } };
const SIGNED_IN = {
  "GET /api/auth/get-session": { body: SESSION },
  "POST /api/me/workspace/ensure": { body: { companyId: "c1", issuePrefix: "ADA", name: "Ada's workspace", created: false } },
  "GET /api/instance/settings/experimental": { body: { enableMissions: true, enableOrqestraHome: true } },
  "GET /api/companies/c1/credits": { body: { enabled: true, balanceMicro: "50000000", creditValueUsdCents: 1, signupGrantCredits: 100, canStart: true } },
  "GET /api/companies/c1/missions": { body: { items: [], nextCursor: null, counts: { active: 0, completed: 0, stopped: 0 } } },
};

let view: Rendered | null = null;
afterEach(() => {
  view?.unmount();
  view = null;
  vi.unstubAllGlobals();
});

/** Shows the prompt Home would seed from router state. */
function HomeProbe() {
  const state = useLocation().state as { prompt?: string } | null;
  return <p data-testid="seed">{state?.prompt ?? "none"}</p>;
}

async function open() {
  fakeServer(SIGNED_IN);
  view = render(
    <Routes>
      <Route path="/discover" element={<RequireWorkspace><OrqestraDiscover /></RequireWorkspace>} />
      <Route path="/" element={<HomeProbe />} />
    </Routes>,
    { path: "/discover", route: "/*" },
  );
  await settle();
  return view.container;
}

const promptLink = (container: HTMLElement, prompt: string) =>
  Array.from(container.querySelectorAll<HTMLAnchorElement>("#orq-main a")).find((a) => a.textContent?.includes(prompt)) ?? null;

describe("Discover", () => {
  it("lists every category with its starting points", async () => {
    const container = await open();
    for (const category of DISCOVER_CATEGORIES) {
      expect(container.querySelector(`#discover-${category.key}`)?.textContent).toBe(category.title);
    }
    expect(promptLink(container, DISCOVER_CATEGORIES[0]!.prompts[0]!)).not.toBeNull();
    expect(byText(container, "Describe your own request in your words.")).not.toBeNull();
  });

  it("seeds the Home request box with the picked starting point", async () => {
    const container = await open();
    const prompt = DISCOVER_CATEGORIES[1]!.prompts[0]!;
    await click(promptLink(container, prompt));
    expect(locationOf(container)).toBe("/");
    expect(container.querySelector('[data-testid="seed"]')?.textContent).toBe(prompt);
  });

  it("filters by category chip and by search, and offers the search as a request when nothing matches", async () => {
    const container = await open();
    const chip = byText(container, DISCOVER_CATEGORIES[2]!.chip, "button");
    await click(chip);
    expect(chip?.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelectorAll("section[id]").length).toBe(1);
    expect(container.querySelector(`#${DISCOVER_CATEGORIES[2]!.key}`)).not.toBeNull();

    await click(byText(container, "Everything", "button"));
    await type(byLabel(container, "Search starting points"), "Japan");
    expect(container.querySelectorAll("section[id]").length).toBe(1);
    expect(promptLink(container, "Plan a two-week trip to Japan")).not.toBeNull();

    await type(byLabel(container, "Search starting points"), "underwater basket weaving");
    const start = byText(container, "Start “underwater basket weaving” as a request", "a");
    expect(start).not.toBeNull();
    await click(start);
    expect(container.querySelector('[data-testid="seed"]')?.textContent).toBe("underwater basket weaving");
  });
});
