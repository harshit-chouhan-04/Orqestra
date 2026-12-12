import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse, type Route } from "@playwright/test";
import type { MissionView } from "@paperclipai/shared";

async function json<T = Record<string, any>>(response: APIResponse): Promise<T> {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

// The company, the flag and the page are real. A launched mission needs the
// Strategist's runs and a staffed team, which an e2e server cannot produce, so
// the mission endpoints are stubbed with a launched mission that stopped after
// its rework rounds ran out. The server side of a change request is covered by
// server/src/__tests__/missions-m3.test.ts.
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
  if (failures.length && testInfo.status === "passed") throw new Error(failures.join("\n"));
});

function stoppedMission(companyId: string, missionId: string): MissionView {
  const now = new Date().toISOString();
  const node = (nodeKey: string, title: string, status: string, kind: MissionView["nodes"][number]["kind"] = "production") => ({
    nodeKey, title, kind, roleKey: "dev", issueId: randomUUID(), identifier: null, status, assigneeAgentId: null, reworkRound: 0,
  });
  return {
    id: missionId,
    companyId,
    title: "Spring launch landing page",
    parentMissionId: null,
    round: 1,
    phase: "blocked",
    phaseVersion: 7,
    rootIssueId: randomUUID(),
    projectId: randomUUID(),
    createdAt: now,
    updatedAt: now,
    prompt: "Build a landing page for the spring launch with a signup form",
    creditsUsedMicro: null,
    goalId: randomUUID(),
    projectMode: "created",
    rounds: [{ id: missionId, round: 1, phase: "blocked", title: "Spring launch landing page" }],
    resumePhase: "executing",
    stop: { code: "rework_limit_reached", detail: null },
    requirements: [],
    strategist: { agentId: randomUUID(), status: "ready", spendingClass: "subscription" },
    step: { name: null, sequence: 2, attempts: 0, issueId: null },
    brief: null,
    plan: null,
    estimate: null,
    planning: { currency: "USD", budgetCents: 500, spentCents: "120", includesUnpricedUsage: false, accountingPending: false, softCap: false },
    executionBudgetCapCents: null,
    openInteraction: null,
    currency: "USD",
    approvedAt: now,
    terminalAt: null,
    team: [],
    nodes: [node("plan", "Plan the page", "done"), { ...node("build", "Build the page", "todo"), reworkRound: 2 }],
    execution: { budgetCents: 2_000, spentCents: "640", includesUnpricedUsage: false, accountingPending: false, budgetPaused: false, launchedAt: now, completedAt: null },
    report: null,
    launchBlockers: [],
    changeRequest: null,
    replans: { count: 0, max: 3 },
    revisionPending: false,
    canRequestChanges: true,
    rework: { max: 2 },
    revision: null,
  };
}

test("asks a stopped mission for changes, and shows the plan being revised", async ({ page }) => {
  page.setDefaultTimeout(10_000);
  await page.route("**/api/announcements/current", async (route) => {
    await route.fulfill({ json: null });
  });
  const api = page.request;
  const original = await json(await api.get("/api/instance/settings/experimental"));
  const company = await json(await api.post("/api/companies", { data: { name: `Mission changes ${randomUUID()}` } }));
  cleanup = { companyId: company.id, enableMissions: original.enableMissions === true };
  await json(await api.patch("/api/instance/settings/experimental", { data: { enableMissions: true } }));

  const missionId = randomUUID();
  let mission = stoppedMission(company.id, missionId);
  const changeBodies: unknown[] = [];
  const missionPath = `**/api/companies/${company.id}/missions/${missionId}`;
  await page.route(missionPath, async (route: Route) => {
    await route.fulfill({ json: mission });
  });
  await page.route(`${missionPath}/changes`, async (route: Route) => {
    const body = route.request().postDataJSON();
    changeBodies.push(body);
    mission = { ...mission, phase: "replanning", phaseVersion: mission.phaseVersion + 1, stop: null, resumePhase: null,
      changeRequest: body.text, replans: { count: 1, max: 3 }, canRequestChanges: false,
      step: { name: "replan", sequence: 3, attempts: 0, issueId: null } };
    await route.fulfill({ json: mission });
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/${company.issuePrefix}/missions/${missionId}`);
  await expect(page.getByRole("heading", { level: 1, name: "Spring launch landing page" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Why it stopped" })).toBeVisible();
  await expect(page.getByText("Rework round 2 of 2", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Ask for changes", exact: true }).click();
  const field = page.getByRole("textbox", { name: "What should change", exact: true });
  await expect(page.getByText("Revision 1 of 3.", { exact: false })).toBeVisible();
  const send = page.getByRole("button", { name: "Send", exact: true });
  await expect(send).toBeDisabled();
  await field.fill("Add a pricing section with three plans");
  await send.click();

  await expect(page.getByRole("heading", { name: "Revising the plan" })).toBeVisible();
  await expect(page.getByText("Requested: Add a pricing section with three plans")).toBeVisible();
  await expect(page.getByRole("button", { name: "Ask for changes", exact: true })).toHaveCount(0);
  expect(changeBodies).toEqual([{ expectedPhaseVersion: 7, text: "Add a pricing section with three plans" }]);
});
