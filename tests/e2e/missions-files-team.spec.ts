import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse, type Route } from "@playwright/test";
import type { MissionView } from "@paperclipai/shared";

async function json<T = Record<string, any>>(response: APIResponse): Promise<T> {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

// M4: a request with a file, and one approval for its whole new team.
// The file part is real: the mission is created on hold, the file is uploaded
// to its root task, and inputs-ready ends the hold. A team approval needs the
// Strategist's runs and real hires, which an e2e server cannot produce, so the
// staffing mission and its approval are stubbed for the board pages. The server
// side of both is covered by server/src/__tests__/missions-m4.test.ts.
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

function staffingMission(companyId: string, missionId: string, approvalId: string): MissionView {
  const now = new Date().toISOString();
  const role = (roleKey: string, title: string, agentName: string) => ({
    roleKey, title, mode: "hire" as const, status: "awaiting_approval" as const, agentId: randomUUID(), agentName,
    hireApprovalId: approvalId, spendingClass: "subscription" as const, failureCode: null,
  });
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
    prompt: "Write a press release from the attached brief",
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
    team: [role("writer", "Writer", "Writer (new)"), role("editor", "Editor", "Editor (new)")],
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
    // Fields M5 and M6 added to the view.
    billingMismatch: null,
    agentChanges: [],
    pendingConfirmations: [],
  } as unknown as MissionView;
}

test("holds a new request until its file is uploaded, then approves its whole team at once", async ({ page }) => {
  page.setDefaultTimeout(10_000);
  await page.route("**/api/announcements/current", async (route) => {
    await route.fulfill({ json: null });
  });
  const api = page.request;
  const original = await json(await api.get("/api/instance/settings/experimental"));
  const company = await json(await api.post("/api/companies", { data: { name: `Mission files ${randomUUID()}` } }));
  cleanup = { companyId: company.id, enableMissions: original.enableMissions === true };
  await json(await api.patch("/api/instance/settings/experimental", { data: { enableMissions: true } }));
  const companyPath = `/api/companies/${company.id}`;

  // A request sent with files waits for them before planning starts.
  const created = await json<MissionView>(await api.post(`${companyPath}/missions`, { data: {
    prompt: "Write a press release from the attached brief",
    idempotencyKey: `e2e-${randomUUID()}`,
    project: { mode: "create" },
    attachmentsPending: true,
  } }));
  expect(created.inputsHeldUntil).not.toBeNull();
  expect(created.step.issueId).toBeNull();

  const upload = await json(await api.post(`${companyPath}/issues/${created.rootIssueId}/attachments`, { multipart: {
    issueLevel: "true",
    file: { name: "brief.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n% spring launch brief\n") },
  } }));
  const files = await json<Array<{ id: string; originalFilename: string }>>(await api.get(`/api/issues/${created.rootIssueId}/attachments`));
  expect(files.map((file) => [file.id, file.originalFilename])).toEqual([[upload.id, "brief.pdf"]]);

  const ready = await json<MissionView>(await api.post(`${companyPath}/missions/${created.id}/inputs-ready`, { data: {} }));
  expect(ready.inputsHeldUntil).toBeNull();
  // A repeat changes nothing.
  expect((await json<MissionView>(await api.post(`${companyPath}/missions/${created.id}/inputs-ready`, { data: {} }))).inputsHeldUntil).toBeNull();
  await json(await api.post(`${companyPath}/missions/${created.id}/cancel`, { data: { expectedPhaseVersion: ready.phaseVersion } }));

  // Staffing asks once for the whole team (stubbed, see above).
  const missionId = randomUUID();
  const approvalId = randomUUID();
  const mission = staffingMission(company.id, missionId, approvalId);
  const now = new Date().toISOString();
  let approval = {
    id: approvalId, companyId: company.id, type: "hire_agents", requestedByAgentId: null, requestedByUserId: null, status: "pending",
    payload: { missionId, agents: mission.team.map((role) => ({ agentId: role.agentId, name: role.agentName, title: role.title,
      adapterType: "claude_local", budgetMonthlyCents: 5_000 })) },
    decisionNote: null, decidedByUserId: null, decidedAt: null, createdAt: now, updatedAt: now,
  };
  let approveCalls = 0;
  await page.route(`**${companyPath}/missions/${missionId}`, async (route: Route) => {
    await route.fulfill({ json: mission });
  });
  await page.route(`**/api/approvals/${approvalId}`, async (route: Route) => {
    await route.fulfill({ json: approval });
  });
  await page.route(`**/api/approvals/${approvalId}/comments`, async (route: Route) => {
    await route.fulfill({ json: [] });
  });
  await page.route(`**/api/approvals/${approvalId}/issues`, async (route: Route) => {
    await route.fulfill({ json: [] });
  });
  await page.route(`**/api/approvals/${approvalId}/approve`, async (route: Route) => {
    approveCalls += 1;
    approval = { ...approval, status: "approved", decidedAt: new Date().toISOString() };
    await route.fulfill({ json: approval });
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/${company.issuePrefix}/missions/${missionId}`);
  await expect(page.getByRole("heading", { level: 1, name: "Spring press release" })).toBeVisible();
  // Both new members wait on the same approval.
  const reviewLinks = page.getByRole("link", { name: "Review the hire" });
  await expect(reviewLinks).toHaveCount(2);
  await expect(reviewLinks.first()).toHaveAttribute("href", new RegExp(`/approvals/${approvalId}$`));
  await expect(reviewLinks.last()).toHaveAttribute("href", new RegExp(`/approvals/${approvalId}$`));

  await reviewLinks.first().click();
  await expect(page.getByText("Hire Team", { exact: false }).first()).toBeVisible();
  await expect(page.getByText("Writer (new)")).toBeVisible();
  await expect(page.getByText("Editor (new)")).toBeVisible();
  await page.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.poll(() => approveCalls).toBe(1);
  await expect(page).toHaveURL(/resolved=approved/);
});
