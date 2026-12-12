import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse, type Route } from "@playwright/test";
import type { MissionView } from "@paperclipai/shared";

async function json<T = Record<string, any>>(response: APIResponse): Promise<T> {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

// M6: the board approves part of a mission's team, and moves a stopped
// mission to another project. A team approval and a stopped mission need the
// Strategist's runs and real hires, which an e2e server cannot produce, so the
// mission views and the approval are stubbed; the project the mission moves to
// is real. The server side of both is covered by
// server/src/__tests__/missions-m6.test.ts.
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

function missionView(companyId: string, missionId: string, overrides: Partial<Record<keyof MissionView, unknown>>): MissionView {
  const now = new Date().toISOString();
  return {
    id: missionId,
    companyId,
    title: "Spring press release",
    parentMissionId: null,
    round: 1,
    phase: "staffing",
    phaseVersion: 5,
    rootIssueId: randomUUID(),
    projectId: randomUUID(),
    createdAt: now,
    updatedAt: now,
    prompt: "Write a press release",
    creditsUsedMicro: null,
    goalId: randomUUID(),
    projectMode: "created",
    rounds: [{ id: missionId, round: 1, phase: "staffing", title: "Spring press release" }],
    resumePhase: null,
    stop: null,
    requirements: [],
    strategist: { agentId: randomUUID(), status: "ready", spendingClass: "subscription" },
    step: { name: null, sequence: 2, attempts: 0, issueId: null },
    brief: null,
    plan: null,
    estimate: null,
    planning: { currency: "USD", budgetCents: 500, spentCents: "80", includesUnpricedUsage: false, accountingPending: false, softCap: false },
    executionBudgetCapCents: null,
    openInteraction: null,
    currency: "USD",
    approvedAt: now,
    terminalAt: null,
    team: [],
    nodes: [],
    execution: { budgetCents: 2_000, spentCents: "0", includesUnpricedUsage: false, accountingPending: false, budgetPaused: false, launchedAt: now, completedAt: null },
    report: null,
    launchBlockers: [],
    changeRequest: null,
    replans: { count: 0, max: 3 },
    revisionPending: false,
    canRequestChanges: false,
    rework: { max: 2 },
    revision: null,
    inputsHeldUntil: null,
    billingMismatch: null,
    agentChanges: [],
    pendingConfirmations: [],
    ...overrides,
  } as unknown as MissionView;
}

async function setUp(page: import("@playwright/test").Page, name: string) {
  page.setDefaultTimeout(10_000);
  await page.route("**/api/announcements/current", async (route) => {
    await route.fulfill({ json: null });
  });
  const api = page.request;
  const original = await json(await api.get("/api/instance/settings/experimental"));
  const company = await json(await api.post("/api/companies", { data: { name: `${name} ${randomUUID()}` } }));
  cleanup = { companyId: company.id, enableMissions: original.enableMissions === true };
  await json(await api.patch("/api/instance/settings/experimental", { data: { enableMissions: true } }));
  await page.setViewportSize({ width: 1440, height: 1000 });
  return { api, company, companyPath: `/api/companies/${company.id}` };
}

test("approves part of a mission's team, declining the agents the board unticks", async ({ page }) => {
  const { company } = await setUp(page, "Mission team");
  const approvalId = randomUUID();
  const missionId = randomUUID();
  const writer = randomUUID();
  const editor = randomUUID();
  const now = new Date().toISOString();
  let approval = {
    id: approvalId, companyId: company.id, type: "hire_agents", requestedByAgentId: null, requestedByUserId: null, status: "pending",
    payload: { missionId, agents: [
      { agentId: writer, name: "Writer (new)", title: "Writer", adapterType: "claude_local", budgetMonthlyCents: 5_000 },
      { agentId: editor, name: "Editor (new)", title: "Editor", adapterType: "claude_local", budgetMonthlyCents: 5_000 },
    ] },
    decisionNote: null, decidedByUserId: null, decidedAt: null, createdAt: now, updatedAt: now,
  };
  const sent: unknown[] = [];
  await page.route(`**/api/approvals/${approvalId}`, async (route: Route) => {
    await route.fulfill({ json: approval });
  });
  for (const tail of ["comments", "issues"]) {
    await page.route(`**/api/approvals/${approvalId}/${tail}`, async (route: Route) => {
      await route.fulfill({ json: [] });
    });
  }
  await page.route(`**/api/approvals/${approvalId}/approve`, async (route: Route) => {
    sent.push(route.request().postDataJSON());
    approval = { ...approval, status: "approved", decidedAt: new Date().toISOString() };
    await route.fulfill({ json: approval });
  });

  await page.goto(`/${company.issuePrefix}/approvals/${approvalId}`);
  await expect(page.getByText("Approving hires the ticked agents", { exact: false })).toBeVisible();
  await page.getByRole("checkbox", { name: "Hire Editor (new)" }).click();
  await expect(page.getByRole("checkbox", { name: "Hire Editor (new)" })).not.toBeChecked();
  await expect(page.getByRole("checkbox", { name: "Hire Writer (new)" })).toBeChecked();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ decisions: { [editor]: "declined" } });
  expect(Object.keys((sent[0] as { decisions: Record<string, string> }).decisions)).toEqual([editor]);
});

test("moves a stopped mission to another project of the company", async ({ page }) => {
  const { api, company, companyPath } = await setUp(page, "Mission move");
  const target = await json(await api.post(`${companyPath}/projects`, { data: { name: "Launch work" } }));
  const missionId = randomUUID();
  let mission = missionView(company.id, missionId, {
    phase: "blocked", phaseVersion: 9, stop: { code: "stalled", detail: null }, resumePhase: "executing",
  });
  const sent: unknown[] = [];
  await page.route(`**${companyPath}/missions/${missionId}`, async (route: Route) => {
    await route.fulfill({ json: mission });
  });
  await page.route(`**${companyPath}/missions/${missionId}/move`, async (route: Route) => {
    sent.push(route.request().postDataJSON());
    mission = { ...mission, projectId: target.id, projectMode: "attached", phaseVersion: 10 } as MissionView;
    await route.fulfill({ json: mission });
  });

  await page.goto(`/${company.issuePrefix}/missions/${missionId}`);
  await expect(page.getByRole("heading", { level: 1, name: "Spring press release" })).toBeVisible();
  await page.getByRole("button", { name: "Move to another project" }).click();
  await page.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "Launch work" }).click();
  await page.getByRole("button", { name: "Move", exact: true }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toEqual({ expectedPhaseVersion: 9, projectId: target.id });
  // The picker closes once the mission moved.
  await expect(page.getByRole("button", { name: "Move to another project" })).toBeVisible();
});
