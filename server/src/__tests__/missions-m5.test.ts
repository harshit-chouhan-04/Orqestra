import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog, agents, assets, authUsers, companies, companyMemberships, costEvents, createDb, heartbeatRuns, issueAttachments, missionNodes, missionRoles,
  issueThreadInteractions, issues, missionProposals, missionRunChecks, missions, toolApplications, toolCatalogEntries, toolConnectionInstalls, toolConnections, type Db,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { MODEL, missionFixtures } from "./helpers/missions-fixtures.js";
import { MISSION_NODE_ORIGIN_KIND, MISSION_PLANNING_SKILL_ID } from "@paperclipai/shared";
import { readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { builtInAgentService } from "../services/built-in-agents.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { createMissionUnitOfWork } from "../modules/missions/adapters/platform.js";
import { documentService } from "../services/documents.js";
import { workProductService } from "../services/work-products.js";
import { companyPortabilityService } from "../services/company-portability.js";
import { createMissions } from "../modules/missions/index.js";

// Wakeups would start a real agent run; these tests do not need them.
vi.mock("../services/issue-assignment-wakeup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/issue-assignment-wakeup.js")>()),
  queueIssueAssignmentWakeup: vi.fn(async () => null),
}));

const support = await getEmbeddedPostgresTestSupport();

/** Orqestra Missions M5 (doc/plans/2026-12-12-orqestra-missions-m5.md). */
(support.supported ? describe : describe.skip)("missions m5", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  let fixtures: ReturnType<typeof missionFixtures>;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "missions-m5-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "missions-m5";
    database = await startEmbeddedPostgresTestDatabase("missions-m5-impl-");
    db = createDb(database.connectionString);
    await instanceSettingsService(db).updateExperimental({ enableMissions: true });
    fixtures = missionFixtures(db);
  }, 60_000);
  afterEach(async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL client_min_messages = warning`);
      await tx.execute(sql`TRUNCATE companies CASCADE`);
    });
  });
  afterAll(async () => {
    await database?.cleanup();
    await rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = originalHome;
    if (originalInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = originalInstance;
  });

  describe("the billing check after each run (M5 slice 2)", () => {
    /** A launched mission at work; every role's approved class is "subscription". */
    async function executing() {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      for (const agent of await db.select({ id: agents.id }).from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${ready.mission.id}`)) {
        await fixtures.makeReady(agent.id);
      }
      await ready.missionsModule.reconcile(ready.mission.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      expect((await ready.missionsModule.get(ready.companyId, ready.mission.id)).phase).toBe("executing");
      const nodes = await db.select({ nodeKey: missionNodes.nodeKey, issueId: missionNodes.issueId }).from(missionNodes).where(eq(missionNodes.missionId, ready.mission.id));
      const [dev] = await db.select({ agentId: missionRoles.agentId }).from(missionRoles).where(and(eq(missionRoles.missionId, ready.mission.id), eq(missionRoles.roleKey, "dev")));
      return { ...ready, devAgentId: dev!.agentId!, nodeIssue: (key: string) => nodes.find((row) => row.nodeKey === key)!.issueId! };
    }

    /** A finished run on a task, and the cost its accounting recorded. */
    async function settledRun(companyId: string, agentId: string, issueId: string, billing: { billingType: string; costStatus: string },
      options: { accounted?: boolean } = {}) {
      const accounted = options.accounted ?? true;
      const [run] = await db.insert(heartbeatRuns).values({
        companyId, agentId, invocationSource: "assignment", status: "succeeded", issueId, contextSnapshot: { issueId },
        finishedAt: new Date(), costAccountingPending: !accounted, costAccountedAt: accounted ? new Date() : null,
      }).returning();
      await db.insert(costEvents).values({
        companyId, agentId, issueId, heartbeatRunId: run!.id, provider: "anthropic", biller: "anthropic", ...billing,
        model: "claude-sonnet-5-5", inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, costCents: 4, occurredAt: new Date(),
      });
      return run!.id;
    }

    it("pauses the mission when a run is billed in a way its approved class did not predict, and logs why", async () => {
      const m = await executing();
      const runId = await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "metered_api", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      const view = await m.missionsModule.get(m.companyId, m.mission.id);
      expect(view).toMatchObject({ phase: "paused", stop: { code: "run_billing_unexpected" } });
      expect(view.billingMismatch).toMatchObject({ runId, agentId: m.devAgentId, roleKey: "dev", expectedClass: "subscription", observed: { pricedMeteredEvents: 1 } });
      const logged = await db.select({ details: activityLog.details }).from(activityLog)
        .where(and(eq(activityLog.entityId, m.mission.id), eq(activityLog.action, "mission.run_billing_unexpected")));
      expect(logged).toEqual([{ details: expect.objectContaining({ runId, agentId: m.devAgentId, expectedClass: "subscription" }) }]);
    });

    it("records each settled run once, and keeps going when the billing matches", async () => {
      const m = await executing();
      const runId = await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "subscription_included", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      await m.missionsModule.reconcile(m.mission.id);
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).phase).toBe("executing");
      expect(await db.select({ runId: missionRunChecks.runId, contradicts: missionRunChecks.contradicts }).from(missionRunChecks)
        .where(eq(missionRunChecks.missionId, m.mission.id))).toEqual([{ runId, contradicts: false }]);
    });

    it("waits for a run's accounting to settle before checking it", async () => {
      const m = await executing();
      await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "metered_api", costStatus: "reported" }, { accounted: false });
      await m.missionsModule.reconcile(m.mission.id);
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).phase).toBe("executing");
      expect(await db.select().from(missionRunChecks).where(eq(missionRunChecks.missionId, m.mission.id))).toEqual([]);
    });

    it("ignores runs on tasks outside the mission", async () => {
      const m = await executing();
      const [other] = await db.execute<{ id: string }>(sql`insert into issues (company_id, title, status) values (${m.companyId}, 'Other work', 'todo') returning id`);
      await settledRun(m.companyId, m.devAgentId, other!.id, { billingType: "metered_api", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).phase).toBe("executing");
    });

    it("accepts the agent's billing when the person resumes, so its later runs do not pause the mission again", async () => {
      const m = await executing();
      await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "metered_api", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      const paused = await m.missionsModule.get(m.companyId, m.mission.id);
      await m.missionsModule.resume({ companyId: m.companyId, missionId: m.mission.id, expectedPhaseVersion: paused.phaseVersion,
        userId: "local-board", canManageBudgets: true } as never);
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).phase).toBe("executing");
      await settledRun(m.companyId, m.devAgentId, m.nodeIssue("build"), { billingType: "metered_api", costStatus: "reported" });
      await m.missionsModule.reconcile(m.mission.id);
      const view = await m.missionsModule.get(m.companyId, m.mission.id);
      expect(view.phase).toBe("executing");
      expect(view.billingMismatch).toBeNull();
    });
  });

  describe("AI connection candidates and hires (M5 slice 3)", () => {
    /** A company AI connection on an Anthropic API key, shared, open to every agent unless `allAgents` is false. */
    async function sharedConnection(companyId: string, options: { allAgents?: boolean; name?: string } = {}) {
      const userId = `owner-${randomUUID()}`;
      await db.insert(authUsers).values({ id: userId, name: "Owner", email: `${userId}@example.test`, createdAt: new Date(), updatedAt: new Date() });
      await db.update(companies).set({ defaultResponsibleUserId: userId }).where(eq(companies.id, companyId));
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner", status: "active" });
      const account = await aiConnectionService(db).save(companyId, userId, {
        provider: "anthropic", method: "api_key", name: options.name ?? "Team Claude", ownership: "shared", apiKey: "fixture-key",
        agentIds: [], allAgents: options.allAgents ?? true,
      } as never, "fixture-key") as { connectionId: string; grantId: string };
      return account;
    }

    async function company() {
      const companyId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Missions M5", issuePrefix: `C${companyId.slice(0, 4).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false });
      return companyId;
    }

    const snapshot = (companyId: string) => createMissionUnitOfWork(db).root.capabilitySnapshot(companyId, null, new Date());

    it("offers a shared connection open to every agent as a priced candidate, ahead of an agent's own key", async () => {
      const companyId = await company();
      await db.insert(agents).values({ companyId, name: "Writer", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: { model: MODEL } });
      const account = await sharedConnection(companyId);
      const { models } = await snapshot(companyId);
      expect(models).toEqual([expect.objectContaining({
        adapterType: "claude_local", model: MODEL, spendingClass: "live_priced",
        connection: { connectionId: account.connectionId, grantId: account.grantId, provider: "anthropic", method: "api_key", name: "Team Claude" },
      })]);
    });

    it("offers the harness's default model through a connection when no agent uses one", async () => {
      const companyId = await company();
      await sharedConnection(companyId);
      const { models } = await snapshot(companyId);
      expect(models).toEqual([expect.objectContaining({ adapterType: "claude_local", spendingClass: "live_priced", connection: expect.any(Object) })]);
    });

    it("skips a connection that is not open to every agent", async () => {
      const companyId = await company();
      await db.insert(agents).values({ companyId, name: "Writer", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: { model: MODEL } });
      await sharedConnection(companyId, { allAgents: false });
      const { models } = await snapshot(companyId);
      expect(models).toEqual([expect.objectContaining({ model: MODEL, spendingClass: "subscription" })]);
      expect(models[0]!.connection).toBeUndefined();
    });

    it("predicts an agent bound to a connection from the connection's method", async () => {
      const companyId = await company();
      const account = await sharedConnection(companyId, { allAgents: false });
      await db.insert(agents).values({ companyId, name: "Writer", role: "engineer", status: "idle", adapterType: "claude_local", adapterConfig: { model: MODEL },
        runtimeConfig: { aiConnection: { provider: "anthropic", method: "api_key", mode: "shared", ...account } } });
      const { agents: seen } = await snapshot(companyId);
      expect(seen).toEqual([expect.objectContaining({ spendingClass: "live_priced" })]);
    });

    /** An approved mission whose dev and qa roles resolved to the shared connection. */
    async function approvedOnConnection(options: { revoke?: boolean } = {}) {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      const account = await sharedConnection(ready.companyId);
      const connection = { connectionId: account.connectionId, grantId: account.grantId, provider: "anthropic", method: "api_key", name: "Team Claude" };
      const [row] = await db.select({ capabilitySnapshot: missions.capabilitySnapshot, estimate: missions.estimate }).from(missions).where(eq(missions.id, ready.mission.id));
      const snap = row!.capabilitySnapshot as { models: Array<Record<string, unknown>> };
      const estimate = row!.estimate as { planRoles: Array<Record<string, unknown>> };
      await db.update(missions).set({
        capabilitySnapshot: { ...snap, models: snap.models.map((model) => ({ ...model, spendingClass: "live_priced", connection })) },
        estimate: { ...estimate, planRoles: estimate.planRoles.map((role) => ({ ...role,
          resolvedModel: { adapterType: "claude_local", model: MODEL, spendingClass: "live_priced", connection: { connectionId: connection.connectionId, name: connection.name, provider: "anthropic" } } })) },
      }).where(eq(missions.id, ready.mission.id));
      if (options.revoke) await db.delete(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, account.connectionId));
      const mission = await ready.missionsModule.get(ready.companyId, ready.mission.id);
      return { ...ready, mission, account };
    }

    it("hires a role resolved to a connection with the connection bound and no copied key", async () => {
      const m = await approvedOnConnection();
      await m.missionsModule.launch(fixtures.launchInput(m.companyId, m.mission));
      await m.missionsModule.reconcile(m.mission.id);
      const [dev] = await db.select({ agentId: missionRoles.agentId, status: missionRoles.status }).from(missionRoles)
        .where(and(eq(missionRoles.missionId, m.mission.id), eq(missionRoles.roleKey, "dev")));
      expect(dev!.agentId).toBeTruthy();
      const [agent] = await db.select().from(agents).where(eq(agents.id, dev!.agentId!));
      expect(agent!.runtimeConfig).toMatchObject({ aiConnection: { provider: "anthropic", method: "api_key", mode: "shared",
        connectionId: m.account.connectionId, grantId: m.account.grantId } });
      expect((agent!.adapterConfig as Record<string, unknown>).env).toBeUndefined();
    });

    it("stops the mission when the connection is no longer open to every agent at hire time", async () => {
      const m = await approvedOnConnection({ revoke: true });
      await m.missionsModule.launch(fixtures.launchInput(m.companyId, m.mission));
      await m.missionsModule.reconcile(m.mission.id);
      await m.missionsModule.reconcile(m.mission.id);
      const view = await m.missionsModule.get(m.companyId, m.mission.id);
      expect(view).toMatchObject({ phase: "blocked", stop: { code: "role_model_unset" } });
    });

    it("names the connection as the role's model source in the plan view", async () => {
      const m = await approvedOnConnection();
      const role = m.mission.plan?.roles.find((entry) => entry.roleKey === "dev");
      expect(role?.resolvedModel).toMatchObject({ connection: { name: "Team Claude", provider: "anthropic" } });
    });
  });

  describe("deliverables (M5 slice 4)", () => {
    /** A launched mission at work: "build" produces the deliverable "site"; "plan" and "check" produce none. */
    async function launched() {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      for (const agent of await db.select({ id: agents.id }).from(agents).where(sql`${agents.metadata} ->> 'missionId' = ${ready.mission.id}`)) {
        await fixtures.makeReady(agent.id);
      }
      await ready.missionsModule.reconcile(ready.mission.id);
      await ready.missionsModule.reconcile(ready.mission.id);
      const nodes = await db.select({ nodeKey: missionNodes.nodeKey, issueId: missionNodes.issueId }).from(missionNodes).where(eq(missionNodes.missionId, ready.mission.id));
      return { ...ready, nodeIssue: (key: string) => nodes.find((row) => row.nodeKey === key)!.issueId! };
    }

    const document = (issueId: string, key: string, body = "# Site\n\nThe page.") => documentService(db).upsertIssueDocument({
      issueId, key, title: `Doc ${key}`, format: "markdown", body, createdByUserId: "local-board",
    } as never);

    async function attachment(companyId: string, issueId: string, name: string) {
      const [asset] = await db.insert(assets).values({ companyId, provider: "local_disk", objectKey: `missions/${randomUUID()}/${name}`,
        contentType: "image/png", byteSize: 4, sha256: "x", originalFilename: name }).returning();
      const [row] = await db.insert(issueAttachments).values({ companyId, issueId, assetId: asset!.id }).returning();
      return { attachmentId: row!.id, objectKey: asset!.objectKey };
    }

    it("lists each deliverable with the outputs its producing tasks linked, and not those of other tasks", async () => {
      const m = await launched();
      expect((await m.missionsModule.get(m.companyId, m.mission.id)).deliverables).toEqual([
        { key: "site", title: "Site", kind: "deployed_app", required: true, outputs: [] },
      ]);
      await document(m.nodeIssue("build"), "site");
      await workProductService(db).createForIssue(m.nodeIssue("build"), m.companyId, {
        type: "preview_url", provider: "custom", title: "Preview", status: "active", url: "https://preview.example.test", metadata: { deliverableKey: "site" },
      } as never);
      const file = await attachment(m.companyId, m.nodeIssue("build"), "hero.png");
      await workProductService(db).createForIssue(m.nodeIssue("build"), m.companyId, {
        type: "artifact", provider: "paperclip", title: "Hero image", status: "active", metadata: { deliverableKey: "site", attachmentId: file.attachmentId },
      } as never);
      // Not a producer of "site": ignored.
      await workProductService(db).createForIssue(m.nodeIssue("plan"), m.companyId, {
        type: "artifact", provider: "paperclip", title: "Stray", status: "active", metadata: { deliverableKey: "site" },
      } as never);
      const [site] = (await m.missionsModule.get(m.companyId, m.mission.id)).deliverables!;
      expect(site!.outputs).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "document", issueId: m.nodeIssue("build"), key: "site", title: "Doc site" }),
        expect.objectContaining({ type: "link", title: "Preview", url: "https://preview.example.test" }),
        expect.objectContaining({ type: "file", title: "Hero image", attachmentId: file.attachmentId, filename: "hero.png" }),
      ]));
      expect(site!.outputs).toHaveLength(3);
    });

    it("has no deliverables before launch", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      expect((await ready.missionsModule.get(ready.companyId, ready.mission.id)).deliverables).toBeNull();
    });

    it("refuses a deliverable key the task's node does not produce", async () => {
      const m = await launched();
      // The issue routes ask only for tasks with this origin.
      const [origin] = await db.execute<{ origin_kind: string }>(sql`select origin_kind from issues where id = ${m.nodeIssue("plan")}`);
      expect(origin!.origin_kind).toBe(MISSION_NODE_ORIGIN_KIND);
      expect(await m.missionsModule.deliverableKeyRefusal(m.companyId, m.nodeIssue("build"), "site")).toBeNull();
      expect(await m.missionsModule.deliverableKeyRefusal(m.companyId, m.nodeIssue("plan"), "site"))
        .toBe('This task does not produce the deliverable "site". Only the tasks the plan names for it can link outputs to it.');
      // A key that is no deliverable of the mission is an ordinary document key.
      expect(await m.missionsModule.deliverableKeyRefusal(m.companyId, m.nodeIssue("plan"), "notes")).toBeNull();
      const [other] = await db.execute<{ id: string }>(sql`insert into issues (company_id, title, status) values (${m.companyId}, 'Other', 'todo') returning id`);
      expect(await m.missionsModule.deliverableKeyRefusal(m.companyId, other!.id, "site")).toBeNull();
    });

    it("builds the download: each deliverable's documents and files, and a manifest", async () => {
      const m = await launched();
      await document(m.nodeIssue("build"), "site", "# Site\n\nHello");
      const file = await attachment(m.companyId, m.nodeIssue("build"), "hero.png");
      await workProductService(db).createForIssue(m.nodeIssue("build"), m.companyId, {
        type: "artifact", provider: "paperclip", title: "Hero image", status: "active", metadata: { deliverableKey: "site", attachmentId: file.attachmentId },
      } as never);
      const archive = await m.missionsModule.deliverablesArchive(m.companyId, m.mission.id);
      expect(archive.filename).toMatch(/\.zip$/);
      const paths = archive.entries.map((entry) => entry.path).sort();
      expect(paths).toEqual(["manifest.json", "site/files/hero.png", "site/site.md"]);
      expect(archive.entries.find((entry) => entry.path === "site/site.md")).toMatchObject({ text: "# Site\n\nHello" });
      expect(archive.entries.find((entry) => entry.path === "site/files/hero.png")).toMatchObject({ object: { companyId: m.companyId, objectKey: file.objectKey } });
      const manifest = JSON.parse((archive.entries.find((entry) => entry.path === "manifest.json") as { text: string }).text);
      expect(manifest).toMatchObject({ mission: { id: m.mission.id }, deliverables: [{ key: "site", required: true, outputs: expect.any(Array) }] });
    });
  });

  describe("publish steps (M5 slice 5)", () => {
    async function toolConnection(companyId: string, options: { enabled?: boolean } = {}) {
      const [application] = await db.insert(toolApplications).values({ companyId, applicationKey: `blog-${randomUUID()}`, name: `Blog ${randomUUID()}`, type: "mcp_http", status: "active" }).returning();
      const [connection] = await db.insert(toolConnections).values({
        companyId, applicationId: application!.id, name: options.enabled === false ? "Old blog" : "Company blog", uid: `test/${randomUUID()}`, transport: "mcp_remote",
        status: options.enabled === false ? "disabled" : "active", enabled: options.enabled !== false, healthStatus: "ok",
      }).returning();
      const entry = (toolName: string, write: boolean) => ({
        companyId, applicationId: application!.id, connectionId: connection!.id, name: toolName, toolName, title: `Tool ${toolName}`,
        riskLevel: write ? "write" : "read", isReadOnly: !write, isWrite: write, versionHash: randomUUID(),
      });
      await db.insert(toolCatalogEntries).values([entry("create_post", true), entry("list_posts", false)] as never);
      return connection!.id;
    }

    it("lists the write tools of enabled Apps connections as publish targets in the snapshot", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      const connectionId = await toolConnection(ready.companyId);
      await toolConnection(ready.companyId, { enabled: false });
      const { publishTools } = await createMissionUnitOfWork(db).root.capabilitySnapshot(ready.companyId, null, new Date());
      expect(publishTools).toEqual([{ connectionId, connectionName: "Company blog", toolName: "create_post", title: "Tool create_post" }]);
    });

    it("shows a pending confirmation on a mission task in the view and the list", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      const [build] = await db.select({ issueId: missionNodes.issueId }).from(missionNodes)
        .where(and(eq(missionNodes.missionId, ready.mission.id), eq(missionNodes.nodeKey, "build")));
      const [interaction] = await db.insert(issueThreadInteractions).values({
        companyId: ready.companyId, issueId: build!.issueId!, kind: "request_confirmation", status: "pending",
        payload: { version: 1, prompt: "Publish the launch post to the blog?" } as never,
      }).returning();
      const view = await ready.missionsModule.get(ready.companyId, ready.mission.id);
      expect(view.pendingConfirmations).toEqual([expect.objectContaining({
        interactionId: interaction!.id, issueId: build!.issueId, nodeKey: "build", prompt: "Publish the launch post to the blog?",
      })]);
      expect(view.digest.pendingConfirmations).toBe(1);
      const page = await ready.missionsModule.list(ready.companyId, {});
      expect(page.items.find((item) => item.id === ready.mission.id)?.digest.pendingConfirmations).toBe(1);
    });
  });

  describe("mission export and import (M5 slice 6)", () => {
    it("exports a running mission with its tasks and imports it as history in a new company", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      const before = await ready.missionsModule.get(ready.companyId, ready.mission.id);
      expect(before.nodes.filter((node) => node.issueId).length).toBeGreaterThan(0);

      const portability = companyPortabilityService(db);
      const exported = await portability.exportBundle(ready.companyId, {
        include: { company: true, agents: true, projects: true, issues: true, skills: false },
      });
      expect(exported.warnings.some((warning) => /mission tasks? from export/.test(warning))).toBe(false);
      expect(exported.manifest.issues.some((issue) => issue.title === before.title || issue.title.includes(before.title))).toBe(true);
      expect(exported.manifest.missions?.map((mission) => mission.title)).toEqual([before.title]);
      expect(exported.manifest.schemaVersion).toBe(8);

      const result = await portability.importBundle({
        source: { type: "inline", rootPath: exported.rootPath, files: exported.files },
        include: { company: true, agents: true, projects: true, issues: true, skills: false },
        target: { mode: "new_company", newCompanyName: `Imported ${randomUUID()}` },
        collisionStrategy: "rename",
      } as never, "board-user");
      const newCompanyId = result.company.id;
      const [imported] = await db.select().from(missions).where(eq(missions.companyId, newCompanyId));
      expect(imported).toMatchObject({ phase: "cancelled", stopCode: "imported", title: before.title, nextCheckAt: null });

      const view = await createMissions(db).get(newCompanyId, imported!.id);
      // The brief and plan arrive as accepted proposals with no run; the plan binds to the imported plan document.
      const proposals = await db.select({ step: missionProposals.step, runId: missionProposals.runId, documentRevisionId: missionProposals.documentRevisionId })
        .from(missionProposals).where(eq(missionProposals.missionId, imported!.id)).orderBy(missionProposals.stepSequence);
      expect(proposals).toEqual([
        { step: "brief", runId: null, documentRevisionId: null },
        { step: "plan", runId: null, documentRevisionId: imported!.planRevisionId },
      ]);
      expect(imported!.planRevisionId).not.toBeNull();
      expect(view.plan?.nodeCount).toBe(before.plan?.nodeCount);
      expect(view.nodes.map((node) => node.nodeKey)).toEqual(before.nodes.map((node) => node.nodeKey));
      const importedNodes = await db.select({ issueId: missionNodes.issueId }).from(missionNodes).where(eq(missionNodes.missionId, imported!.id));
      const issueIds = importedNodes.map((node) => node.issueId).filter((id): id is string => id !== null);
      expect(issueIds.length).toBe(before.nodes.filter((node) => node.issueId).length);
      const owners = await db.select({ companyId: issues.companyId }).from(issues).where(inArray(issues.id, issueIds));
      expect(owners.every((row) => row.companyId === newCompanyId)).toBe(true);
      // History only: reconciling it changes nothing.
      await createMissions(db).reconcile(imported!.id);
      const [after] = await db.select({ phase: missions.phase, phaseVersion: missions.phaseVersion }).from(missions).where(eq(missions.id, imported!.id));
      expect(after).toEqual({ phase: "cancelled", phaseVersion: imported!.phaseVersion });
      // Decision 17: a person continues the imported work with a follow-up round.
      const next = await createMissions(db).create({ companyId: newCompanyId, userId: "local-board", canProvisionAgents: true,
        body: { prompt: "Carry on with the launch page", idempotencyKey: `follow-${randomUUID()}`, parentMissionId: imported!.id, planningBudgetCents: 300 } as never });
      expect(next.mission).toMatchObject({ parentMissionId: imported!.id, round: 2 });
    });

    it("warns that a bundle older than version 8 carries no missions", async () => {
      const companyId = (await fixtures.approvedMission({ requireHireApproval: false })).companyId;
      const portability = companyPortabilityService(db);
      const exported = await portability.exportBundle(companyId, { include: { company: true, agents: false, projects: true, issues: true, skills: false } });
      const extension = exported.files[".paperclip.yaml"];
      const older = String(typeof extension === "string" ? extension : (extension as { content?: string }).content ?? "")
        .replace(/^schemaVersion: 8$/m, "schemaVersion: 7").replace(/^missions:[\s\S]*?(?=^\S)/m, "");
      const preview = await portability.previewImport({
        source: { type: "inline", rootPath: exported.rootPath, files: { ...exported.files, ".paperclip.yaml": older } },
        include: { company: true, agents: false, projects: true, issues: true, skills: false },
        target: { mode: "new_company", newCompanyName: `Older ${randomUUID()}` },
      } as never);
      expect(preview.warnings.some((warning) => /predates .*mission/.test(warning))).toBe(true);
    });
  });

  describe("planning and role skills (M5 slice 7)", () => {
    const TASK_PLANNING = "paperclipai:bundled:paperclip-operations:task-planning";
    const desiredSkills = async (agentId: string) => {
      const [agent] = await db.select({ adapterConfig: agents.adapterConfig }).from(agents).where(eq(agents.id, agentId));
      return readPaperclipSkillSyncPreference((agent!.adapterConfig ?? {}) as Record<string, unknown>).desiredSkills;
    };

    it("lists catalog skills a role may name in the snapshot, not the Strategist's own", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      const { catalogSkills } = await createMissionUnitOfWork(db).root.capabilitySnapshot(ready.companyId, null, new Date());
      expect(catalogSkills?.map((skill) => skill.id)).toContain(TASK_PLANNING);
      expect(catalogSkills?.map((skill) => skill.id)).not.toContain(MISSION_PLANNING_SKILL_ID);
    });

    it("gives the Strategist the mission-planning skill once", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      const strategist = await builtInAgentService(db).ensure(ready.companyId, "strategist");
      const ports = createMissionUnitOfWork(db).root;
      expect(await ports.ensureAgentSkills(ready.companyId, strategist.agent!.id, [MISSION_PLANNING_SKILL_ID])).toBe(true);
      expect(await desiredSkills(strategist.agent!.id)).toContain("paperclipai/bundled/paperclip-operations/mission-planning");
      expect(await ports.ensureAgentSkills(ready.companyId, strategist.agent!.id, [MISSION_PLANNING_SKILL_ID])).toBe(false);
    });

    it("attaches a role's catalog skills to its hire", async () => {
      const ready = await fixtures.approvedMission({ requireHireApproval: false });
      const [plan] = await db.select().from(missionProposals)
        .where(and(eq(missionProposals.missionId, ready.mission.id), eq(missionProposals.step, "plan")));
      const payload = plan!.payload as { workforce: { roles: Array<Record<string, unknown>> } };
      payload.workforce.roles = payload.workforce.roles.map((role) => (role.roleKey === "dev" ? { ...role, skills: [TASK_PLANNING] } : role));
      await db.update(missionProposals).set({ payload: payload as never }).where(eq(missionProposals.id, plan!.id));
      await ready.missionsModule.launch(fixtures.launchInput(ready.companyId, ready.mission));
      await ready.missionsModule.reconcile(ready.mission.id);
      const roles = await db.select({ roleKey: missionRoles.roleKey, agentId: missionRoles.agentId }).from(missionRoles).where(eq(missionRoles.missionId, ready.mission.id));
      const dev = roles.find((role) => role.roleKey === "dev")!;
      const qa = roles.find((role) => role.roleKey === "qa")!;
      expect(await desiredSkills(dev.agentId!)).toContain("paperclipai/bundled/paperclip-operations/task-planning");
      expect(await desiredSkills(qa.agentId!)).not.toContain("paperclipai/bundled/paperclip-operations/task-planning");
    });
  });
});

