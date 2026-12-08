import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse } from "@playwright/test";

async function json<T = Record<string, any>>(response: APIResponse): Promise<T> {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

// This spec toggles `enableMissions`, but only missions code reads that flag and
// no other spec touches missions, so it runs with the parallel specs.
let cleanup: { companyId: string; enableMissions: boolean } | undefined;

test.afterEach(async ({ request }, testInfo) => {
  const state = cleanup;
  cleanup = undefined;
  if (!state) return;
  testInfo.setTimeout(15_000);
  const results = await Promise.allSettled([
    request.patch("/api/instance/settings/experimental", { data: { enableMissions: state.enableMissions }, timeout: 5_000 }),
    request.patch(`/api/companies/${state.companyId}`, { data: { status: "archived" }, timeout: 5_000 }),
  ]);
  const failures = results.flatMap((result, index) => result.status === "rejected"
    ? [`Cleanup ${index}: ${String(result.reason)}`]
    : result.value.ok() ? [] : [`Cleanup ${index}: HTTP ${result.value.status()}`]);
  if (!failures.length) return;
  await testInfo.attach("cleanup-failure", { body: Buffer.from(JSON.stringify({ companyId: state.companyId, failures })), contentType: "application/json" }).catch(() => undefined);
  // Keep the original journey failure; a cleanup error still fails a passing test.
  if (testInfo.status === "passed") throw new Error(failures.join("\n"));
});

test("starts a mission from one prompt, waits for the Strategist without hiring anyone else, and cancels it", async ({ page }) => {
  page.setDefaultTimeout(10_000);
  await page.route("**/api/announcements/current", async (route) => {
    await route.fulfill({ json: null });
  });
  const api = page.request;
  const original = await json(await api.get("/api/instance/settings/experimental"));
  const company = await json(await api.post("/api/companies", { data: { name: `Missions ${randomUUID()}` } }));
  const companyPath = `/api/companies/${company.id}`;
  cleanup = { companyId: company.id, enableMissions: original.enableMissions === true };

  await json(await api.patch("/api/instance/settings/experimental", { data: { enableMissions: true } }));

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/${company.issuePrefix}/issues`);
  await page.getByRole("button", { name: "More workspace pages", exact: true }).click();
  await page.getByRole("link", { name: /^Missions\b/ }).first().click();
  await expect(page).toHaveURL(new RegExp(`/${company.issuePrefix}/missions$`));
  await expect(page.getByText("No missions yet. Describe an outcome above to plan your first one.")).toBeVisible();

  const prompt = page.getByRole("textbox", { name: "Mission prompt", exact: true });
  const start = page.getByRole("button", { name: "Start mission", exact: true });
  await prompt.fill("Too short");
  await expect(start).toBeDisabled();
  const promptText = `Plan a spring product launch landing page ${randomUUID().slice(0, 8)}`;
  await prompt.fill(promptText);
  await start.click();
  await expect(prompt).toHaveValue("");

  const [summary] = await json<Array<Record<string, any>>>(await api.get(`${companyPath}/missions`));
  expect(summary, "the form creates exactly one mission").toBeTruthy();
  const row = page.getByRole("link", { name: new RegExp(summary.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) });
  await expect(row).toBeVisible();
  await row.click();
  await expect(page).toHaveURL(new RegExp(`/${company.issuePrefix}/missions/${summary.id}$`));
  await expect(page.getByRole("heading", { level: 1, name: summary.title })).toBeVisible();
  await expect(page.locator("header").getByRole("paragraph").filter({ hasText: promptText })).toBeVisible();

  // The reconciler provisions the Strategist; planning waits until it is ready.
  await expect(page.getByText("Waiting for the Strategist", { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Needed before planning" })).toBeVisible();
  const agents = await json<Array<Record<string, any>>>(await api.get(`${companyPath}/agents`));
  expect(agents.map((agent) => agent.name), "planning hires nobody but the Strategist").toEqual(["Strategist"]);

  await page.getByRole("button", { name: "Cancel mission", exact: true }).click();
  await expect(page.getByText("Cancelled", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel mission", exact: true })).toHaveCount(0);

  const mission = await json(await api.get(`${companyPath}/missions/${summary.id}`));
  expect(mission.phase).toBe("cancelled");
  const rootTask = await json(await api.get(`/api/issues/${mission.rootIssueId}`));
  expect(rootTask.status).toBe("cancelled");
});
