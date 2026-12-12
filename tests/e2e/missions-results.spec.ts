import { randomUUID } from "node:crypto";
import { expect, test, type APIResponse, type Route } from "@playwright/test";
import type { MissionView } from "@paperclipai/shared";

async function json<T = Record<string, any>>(response: APIResponse): Promise<T> {
  expect(response.ok(), `${response.status()}: ${await response.text()}`).toBe(true);
  return response.json();
}

// M5: the results of a mission. The download needs a launched mission with
// linked outputs, which an e2e server cannot produce, so that test stubs the
// mission; the zip itself is covered by
// server/src/__tests__/missions-routes.test.ts. The export round trip is real:
// a mission waiting for its Strategist is exported with the company and
// imported into a new one as history.
// Each test turns the instance-wide enableMissions flag on and restores it
// after, so the two run one after another.
test.describe.configure({ mode: "serial" });

let cleanup: { companyIds: string[]; enableMissions: boolean } | undefined;

test.afterEach(async ({ request }, testInfo) => {
  const state = cleanup;
  cleanup = undefined;
  if (!state) return;
  testInfo.setTimeout(15_000);
  const results = await Promise.allSettled([
    request.patch("/api/instance/settings/experimental", { data: { enableMissions: state.enableMissions }, timeout: 5_000 }),
    ...state.companyIds.map((companyId) => request.patch(`/api/companies/${companyId}`, { data: { status: "archived" }, timeout: 5_000 })),
  ]);
  const failures = results.flatMap((result, index) => result.status === "rejected"
    ? [`Cleanup ${index}: ${String(result.reason)}`]
    : result.value.ok() ? [] : [`Cleanup ${index}: HTTP ${result.value.status()}`]);
  if (failures.length && testInfo.status === "passed") throw new Error(failures.join("\n"));
});

function completedMission(companyId: string, missionId: string): MissionView {
  const now = new Date().toISOString();
  const issueId = randomUUID();
  return {
    id: missionId, companyId, title: "Spring launch landing page", parentMissionId: null, round: 1,
    phase: "completed", phaseVersion: 9, rootIssueId: randomUUID(), projectId: randomUUID(), createdAt: now, updatedAt: now,
    prompt: "Build a landing page for the spring launch with a signup form", creditsUsedMicro: null, goalId: randomUUID(),
    projectMode: "created", rounds: [{ id: missionId, round: 1, phase: "completed", title: "Spring launch landing page" }],
    resumePhase: null, stop: null, requirements: [],
    strategist: { agentId: randomUUID(), status: "ready", spendingClass: "subscription" },
    step: { name: null, sequence: 2, attempts: 0, issueId: null }, brief: null, plan: null, estimate: null,
    planning: { currency: "USD", budgetCents: 500, spentCents: "120", includesUnpricedUsage: false, accountingPending: false, softCap: false },
    executionBudgetCapCents: null, openInteraction: null, currency: "USD", approvedAt: now, terminalAt: now, team: [],
    nodes: [{ nodeKey: "build", title: "Build the page", kind: "production", roleKey: "dev", issueId, identifier: null, status: "done", assigneeAgentId: null, reworkRound: 0 }],
    execution: { budgetCents: 2_000, spentCents: "640", includesUnpricedUsage: false, accountingPending: false, budgetPaused: false, launchedAt: now, completedAt: now },
    report: null, launchBlockers: [], changeRequest: null, replans: { count: 0, max: 3 }, revisionPending: false,
    canRequestChanges: false, rework: { max: 2 }, revision: null, pendingConfirmations: [], billingMismatch: null,
    deliverables: [{ key: "site", title: "Landing page", kind: "deployed_app", required: true, outputs: [
      { type: "link", issueId, workProductId: randomUUID(), title: "Preview", url: "https://preview.example.test/spring" },
    ] }],
  } as unknown as MissionView;
}

test("lists a mission's deliverables and downloads them as one zip", async ({ page }) => {
  page.setDefaultTimeout(10_000);
  await page.route("**/api/announcements/current", async (route) => {
    await route.fulfill({ json: null });
  });
  const api = page.request;
  const original = await json(await api.get("/api/instance/settings/experimental"));
  const company = await json(await api.post("/api/companies", { data: { name: `Mission results ${randomUUID()}` } }));
  cleanup = { companyIds: [company.id], enableMissions: original.enableMissions === true };
  await json(await api.patch("/api/instance/settings/experimental", { data: { enableMissions: true } }));

  const missionId = randomUUID();
  const missionPath = `**/api/companies/${company.id}/missions/${missionId}`;
  await page.route(missionPath, async (route: Route) => {
    await route.fulfill({ json: completedMission(company.id, missionId) });
  });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/${company.issuePrefix}/missions/${missionId}`);
  await expect(page.getByRole("heading", { name: "Deliverables" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Preview (link)" })).toHaveAttribute("href", "https://preview.example.test/spring");

  // A download bypasses page.route, so this checks the link starts one at the
  // mission's results path; the stubbed mission has no zip on the server.
  const link = page.getByRole("link", { name: "Download all deliverables (.zip)" });
  await expect(link).toHaveAttribute("download", "");
  const [download] = await Promise.all([page.waitForEvent("download"), link.click()]);
  expect(new URL(download.url()).pathname).toBe(`/api/companies/${company.id}/missions/${missionId}/deliverables.zip`);
});

test("exports a mission with its company and imports it into a new company as history", async ({ page }) => {
  page.setDefaultTimeout(10_000);
  test.setTimeout(90_000);
  await page.route("**/api/announcements/current", async (route) => {
    await route.fulfill({ json: null });
  });
  const api = page.request;
  const original = await json(await api.get("/api/instance/settings/experimental"));
  const company = await json(await api.post("/api/companies", { data: { name: `Mission export ${randomUUID()}` } }));
  cleanup = { companyIds: [company.id], enableMissions: original.enableMissions === true };
  await json(await api.patch("/api/instance/settings/experimental", { data: { enableMissions: true } }));

  const prompt = `Plan a spring product launch landing page ${randomUUID().slice(0, 8)}`;
  const created = await json(await api.post(`/api/companies/${company.id}/missions`, {
    data: { prompt, idempotencyKey: `e2e-${randomUUID()}`, project: { mode: "create" } },
  }));
  const mission = created.mission ?? created;

  const exported = await json(await api.post(`/api/companies/${company.id}/exports`, {
    data: { include: { company: true, agents: true, projects: true, issues: true, skills: false } },
  }));
  expect(Object.keys(exported.files)).toContain(`missions/${exported.manifest.missions[0].slug}.json`);
  expect(exported.manifest.missions.map((entry: { title: string }) => entry.title)).toEqual([mission.title]);
  expect(exported.manifest.issues.map((issue: { title: string }) => issue.title)).toContain(`Mission: ${mission.title}`);

  const imported = await json(await api.post("/api/companies/import", {
    data: {
      source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
      include: { company: true, agents: true, projects: true, issues: true, skills: false },
      target: { mode: "new_company", newCompanyName: `Imported ${randomUUID().slice(0, 8)}` },
      collisionStrategy: "rename",
    },
  }));
  const newCompanyId = imported.company.id as string;
  cleanup.companyIds.push(newCompanyId);
  const newCompany = await json(await api.get(`/api/companies/${newCompanyId}`));

  const missions = await json<{ items?: Array<Record<string, any>> } | Array<Record<string, any>>>(await api.get(`/api/companies/${newCompanyId}/missions`));
  const rows = Array.isArray(missions) ? missions : missions.items ?? [];
  expect(rows.map((row) => [row.title, row.phase])).toEqual([[mission.title, "cancelled"]]);
  const copy = await json(await api.get(`/api/companies/${newCompanyId}/missions/${rows[0]!.id}`));
  expect(copy.stop).toMatchObject({ code: "imported" });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`/${newCompany.issuePrefix}/missions/${rows[0]!.id}`);
  await expect(page.getByRole("heading", { level: 1, name: mission.title })).toBeVisible();
  await expect(page.getByText(/Imported from another company while it was running/)).toBeVisible();
});
