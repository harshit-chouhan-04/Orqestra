import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys,
  agents,
  approvals,
  authUsers,
  boardApiKeys,
  budgetIncidents,
  budgetPolicies,
  companies,
  connectionEventDeliveries,
  controllerInstances,
  costEvents,
  createDb,
  goals,
  heartbeatRuns,
  instanceAuditEvents,
  instanceHealthSamples,
  instanceUserRoles,
  issues,
  missions,
  paymentEvents,
  paymentOrders,
  pluginJobRuns,
  pluginJobs,
  plugins,
  pluginWebhookDeliveries,
  projects,
  toolApplications,
  toolConnections,
  type Db,
} from "@paperclipai/db";
import {
  ADMIN_REPORTS,
  INSTANCE_HEALTH_SAMPLE_INTERVAL_MS,
  INSTANCE_HEALTH_SAMPLE_RETENTION_DAYS,
  type InstanceAdminRole,
} from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { instanceAdminOverviewRoutes } from "../routes/instance-admin-overview.js";
import { instanceAdminReportRoutes } from "../routes/instance-admin-reports.js";
import { databaseState, pluginJobState } from "../services/admin-health.js";
import {
  createInstanceHealthSampler,
  instanceHealthSamplerMiddleware,
  pruneInstanceHealthSamples,
} from "../services/instance-health-samples.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const SECRET = "SEEDED-SECRET-do-not-leak";
const ERROR_TOKEN = "sk-or-v1-0123456789abcdef0123456789abcdef";
const DAY_MS = 86_400_000;
const BASE = "/api/instance/admin";

type Actor = Express.Request["actor"];
type Item = { id: string } & Record<string, unknown>;

describeEmbeddedPostgres("Admin Console overview, health, integrations, safety and reports", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-instance-admin-overview-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await db.delete(instanceAuditEvents);
    await db.delete(instanceUserRoles);
    await db.delete(instanceHealthSamples);
  });

  async function newUser(roles: InstanceAdminRole[] = [], name = "Person", createdAt = new Date()) {
    const id = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id, name, email: `${id}@example.com`, emailVerified: true, createdAt, updatedAt: createdAt });
    if (roles.length) await db.insert(instanceUserRoles).values(roles.map((role) => ({ userId: id, role })));
    return id;
  }

  function sessionActor(userId: string, roles: InstanceAdminRole[]): Actor {
    return {
      type: "board", userId, source: "session", userName: "Admin", userEmail: null,
      isInstanceAdmin: roles.includes("instance_admin"), instanceRoles: [...roles], companyIds: [], memberships: [],
    };
  }
  const signedOutActor = { type: "none", source: "none" } as Actor;

  type AppOptions = { database?: Db; maxRows?: number; backups?: Parameters<typeof instanceAdminOverviewRoutes>[1] };
  function appAs(actor: Actor, opts: AppOptions = {}) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", instanceAdminOverviewRoutes(opts.database ?? db, opts.backups));
    app.use("/api", instanceAdminReportRoutes(opts.database ?? db, { maxRows: opts.maxRows }));
    app.use(errorHandler);
    return app;
  }

  async function adminApp(role: InstanceAdminRole = "instance_admin", opts: AppOptions = {}) {
    const userId = await newUser([role]);
    return { userId, app: appAs(sessionActor(userId, [role]), opts) };
  }

  const ids = (res: { body: { items: Item[] } }) => res.body.items.map((row) => row.id);

  async function newCompany(name = `W ${randomUUID().slice(0, 4)}`, values: Partial<typeof companies.$inferInsert> = {}) {
    const [company] = await db.insert(companies).values({
      name, issuePrefix: `O${randomUUID().slice(0, 6).toUpperCase().replace(/-/g, "X")}`, ...values,
    }).returning();
    return company!;
  }

  async function newAgent(companyId: string, name = "Writer") {
    const [agent] = await db.insert(agents).values({ companyId, name }).returning();
    return agent!;
  }

  async function newProject(companyId: string, name = "Launch") {
    const [project] = await db.insert(projects).values({ companyId, name, status: "in_progress" }).returning();
    return project!;
  }

  async function addMission(companyId: string, values: Partial<typeof missions.$inferInsert> = {}) {
    const [goal] = await db.insert(goals).values({ companyId, title: "Goal", level: "company", status: "active" }).returning();
    const project = await newProject(companyId);
    const rootIssueId = randomUUID();
    await db.insert(issues).values({ id: rootIssueId, companyId, projectId: project.id, goalId: goal!.id, title: "Root", status: "todo", scope: "agent", originKind: "mission_root" });
    const [mission] = await db.insert(missions).values({
      companyId, goalId: goal!.id, projectId: project.id, rootIssueId, title: "Launch site", prompt: SECRET, phase: "executing",
      planningBudgetCents: 500, settingsSnapshot: {}, idempotencyKey: randomUUID(), requestFingerprint: "f", ...values,
    }).returning();
    return mission!;
  }

  async function addRun(companyId: string, agentId: string, values: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, status: "succeeded", error: SECRET, stdoutExcerpt: SECRET, resultJson: { summary: SECRET }, contextSnapshot: { prompt: SECRET }, ...values,
    }).returning();
    return run!;
  }

  async function addCost(companyId: string, values: Partial<typeof costEvents.$inferInsert> = {}) {
    await db.insert(costEvents).values({
      companyId, provider: "openrouter", model: "vendor/model", costCents: 0, occurredAt: new Date(), usageKind: "chat", ...values,
    });
  }

  async function addOrder(companyId: string, buyer: string, values: Partial<typeof paymentOrders.$inferInsert> = {}) {
    const [order] = await db.insert(paymentOrders).values({
      companyId, createdByUserId: buyer, packId: "starter", packName: "Starter pack", credits: 100, amountMinor: 50_000,
      currency: "INR", provider: "razorpay", providerOrderId: `order_${SECRET}_${randomUUID()}`, ...values,
    }).returning();
    return order!;
  }

  async function addConnection(companyId: string, values: Partial<typeof toolConnections.$inferInsert> = {}) {
    const [application] = await db.insert(toolApplications).values({ companyId, name: `App ${randomUUID().slice(0, 8)}`, type: "mcp_http" }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId, applicationId: application!.id, name: "Connection", uid: randomUUID(), transport: "mcp_remote", status: "active", enabled: true,
      healthStatus: "healthy", config: { token: SECRET }, transportConfig: { headers: { authorization: SECRET } }, ...values,
    }).returning();
    return connection!;
  }

  async function newPlugin(values: Partial<typeof plugins.$inferInsert> = {}) {
    const [plugin] = await db.insert(plugins).values({
      pluginKey: `plugin-${randomUUID()}`, packageName: "pkg", version: "1.2.3", status: "ready", manifestJson: { secret: SECRET } as never, ...values,
    }).returning();
    return plugin!;
  }

  describe("permissions", () => {
    const reads: Array<[string, string]> = [
      ["overview", "admin.analytics.read"],
      ["health", "admin.settings.read"],
      ["health/history", "admin.settings.read"],
      ["integrations/summary", "admin.settings.read"],
      ["integrations/connections", "admin.settings.read"],
      ["integrations/deliveries", "admin.settings.read"],
      ["integrations/api-keys", "admin.settings.read"],
      ["safety/summary", "admin.runs.read"],
      ["safety/approvals", "admin.runs.read"],
      ["safety/budget-incidents", "admin.runs.read"],
    ];

    it("refuses signed-out callers with 401 and people with no admin role with 403 on every route", async () => {
      const signedOut = appAs(signedOutActor);
      const plain = appAs(sessionActor(await newUser(), []));
      for (const [route, permission] of reads) {
        expect((await request(signedOut).get(`${BASE}/${route}`)).status, route).toBe(401);
        const res = await request(plain).get(`${BASE}/${route}`);
        expect(res.status, route).toBe(403);
        expect(res.body).toMatchObject({ details: { code: "instance_permission_required", permission } });
      }
      const body = { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z", reason: "monthly review" };
      expect((await request(signedOut).post(`${BASE}/reports/runs/export`).send(body)).status).toBe(401);
      expect((await request(plain).post(`${BASE}/reports/runs/export`).send(body)).status).toBe(403);
      expect(await db.select().from(instanceAuditEvents)).toHaveLength(0);
    });

    it("serves every read with no-store and refuses bad cursors and queries with 400", async () => {
      const { app } = await adminApp("platform_admin");
      for (const [route] of reads) {
        const res = await request(app).get(`${BASE}/${route}`);
        expect(res.status, route).toBe(200);
        expect(res.headers["cache-control"], route).toBe("no-store");
      }
      for (const route of ["integrations/connections", "integrations/deliveries", "integrations/api-keys", "safety/approvals", "safety/budget-incidents"]) {
        expect((await request(app).get(`${BASE}/${route}`).query({ cursor: "nope" })).status, route).toBe(400);
        expect((await request(app).get(`${BASE}/${route}`).query({ bogus: "1" })).status, route).toBe(400);
      }
      expect((await request(app).get(`${BASE}/health/history`).query({ window: "1y" })).status).toBe(400);
      expect((await request(app).get(`${BASE}/overview`).query({ from: "2024-01-02T00:00:00Z", to: "2024-01-01T00:00:00Z" })).status).toBe(400);
      expect((await request(app).get(`${BASE}/overview`).query({ from: "2022-01-01T00:00:00Z", to: "2024-01-01T00:00:00Z" })).status).toBe(400);
    });

    it("gives money and flagged payment events only with admin.billing.read", async () => {
      await db.insert(paymentEvents).values({ provider: "razorpay", providerEventId: `evt_${randomUUID()}`, type: "payment.succeeded", outcome: "amount_mismatch", payload: {} });
      const operations = (await adminApp("operations_admin")).app;
      const overview = await request(operations).get(`${BASE}/overview`);
      expect(overview.body.money).toBeNull();
      expect(overview.body.attention.flaggedPaymentEvents).toBeNull();
      expect((await request(operations).get(`${BASE}/safety/summary`)).body.flaggedPaymentEvents).toBeNull();

      const analyst = (await adminApp("analyst")).app;
      const withMoney = await request(analyst).get(`${BASE}/overview`);
      expect(withMoney.body.money).toEqual({ totals: expect.any(Array), previousTotals: expect.any(Array) });
      expect(withMoney.body.attention.flaggedPaymentEvents).toBeGreaterThan(0);
      expect((await request(analyst).get(`${BASE}/safety/summary`)).body.flaggedPaymentEvents).toBe(withMoney.body.attention.flaggedPaymentEvents);
      expect((await request(analyst).get(`${BASE}/health`)).status).toBe(403);
    });
  });

  describe("overview", () => {
    it("counts the range and the one before it, and lists every UTC day", async () => {
      // A window of its own, far from other tests' rows.
      const at = (value: string) => new Date(value);
      const query = { from: "2021-03-04T00:00:00.000Z", to: "2021-03-07T00:00:00.000Z" };
      const company = await newCompany("Old", { createdAt: at("2021-03-04T00:00:00Z") });
      const agent = await newAgent(company.id);
      const buyer = await newUser([], "Buyer", at("2021-03-04T00:00:00Z"));
      await newUser([], "Edge", at("2021-03-06T23:59:59Z"));
      await newUser([], "Next", at("2021-03-07T00:00:00Z")); // `to` is exclusive
      await newUser([], "Before", at("2021-03-03T12:00:00Z"));
      await addMission(company.id, { createdAt: at("2021-03-04T05:00:00Z"), completedAt: at("2021-03-06T05:00:00Z"), phase: "completed" });
      await addMission(company.id, { createdAt: at("2021-03-02T05:00:00Z"), completedAt: at("2021-03-04T05:00:00Z"), phase: "completed" });
      for (const [status, finishedAt] of [
        ["succeeded", "2021-03-04T01:00:00Z"], ["failed", "2021-03-04T02:00:00Z"], ["timed_out", "2021-03-06T02:00:00Z"],
        ["cancelled", "2021-03-06T03:00:00Z"], ["interrupted", "2021-03-06T04:00:00Z"], ["failed", "2021-03-02T02:00:00Z"],
      ] as const) await addRun(company.id, agent.id, { status, finishedAt: at(finishedAt), createdAt: at("2021-03-01T00:00:00Z") });
      await addCost(company.id, { costCents: 1.5, occurredAt: at("2021-03-04T10:00:00Z") });
      await addCost(company.id, { costCents: 2.25, occurredAt: at("2021-03-06T10:00:00Z") });
      await addCost(company.id, { costCents: 4, occurredAt: at("2021-03-01T10:00:00Z") });
      await addOrder(company.id, buyer, { status: "paid", paidAt: at("2021-03-05T00:00:00Z"), createdAt: at("2021-03-05T00:00:00Z") });

      const { app } = await adminApp("analyst");
      const res = await request(app).get(`${BASE}/overview`).query(query);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject(query);
      expect(res.body.figures).toEqual({
        newUsers: 2, newWorkspaces: 1, requestsCreated: 1, requestsCompleted: 2, runsSucceeded: 1, runsFailed: 2, runsCancelled: 1, aiCostCents: 3.75,
      });
      expect(res.body.previousFigures).toEqual({
        newUsers: 1, newWorkspaces: 0, requestsCreated: 1, requestsCompleted: 0, runsSucceeded: 0, runsFailed: 1, runsCancelled: 0, aiCostCents: 4,
      });
      expect(res.body.days).toEqual([
        { date: "2021-03-04", newUsers: 1, requestsCreated: 1, runsSucceeded: 1, runsFailed: 1, aiCostCents: 1.5 },
        { date: "2021-03-05", newUsers: 0, requestsCreated: 0, runsSucceeded: 0, runsFailed: 0, aiCostCents: 0 },
        { date: "2021-03-06", newUsers: 1, requestsCreated: 0, runsSucceeded: 0, runsFailed: 1, aiCostCents: 2.25 },
      ]);
      expect(res.body.money).toEqual({
        totals: [{ currency: "INR", grossMinor: 50_000, refundedMinor: 0, netMinor: 50_000, paidOrders: 1, planCharges: 0 }], previousTotals: [],
      });

      // Live figures and attention move with new rows, whatever the range.
      await addRun(company.id, agent.id, { status: "running" });
      await addRun(company.id, agent.id, { status: "queued" });
      await db.update(authUsers).set({ lastActiveAt: new Date(Date.now() - 2 * DAY_MS) });
      await addConnection(company.id, { healthStatus: "error" });
      const later = (await request(app).get(`${BASE}/overview`).query(query)).body;
      expect(later.now.runsRunning - res.body.now.runsRunning).toBe(1);
      expect(later.now.runsQueued - res.body.now.runsQueued).toBe(1);
      expect(later.now).toMatchObject({ activeUsers1d: 0, activeUsers7d: later.now.users, activityTrackedSince: expect.any(String) });
      expect(later.attention.connectionsNeedingAttention - res.body.attention.connectionsNeedingAttention).toBe(1);
    });
  });

  describe("health samples", () => {
    const start = Date.parse("2026-06-01T00:00:00.000Z");

    /** The real database, counting statements; `fail` makes the latency probe reject and `hold` makes it wait. */
    function watched() {
      const state = { calls: 0, fail: false, hold: null as Promise<void> | null };
      const proxy = new Proxy(db, {
        get(target, key) {
          const value = Reflect.get(target, key) as unknown;
          if (typeof value !== "function") return value;
          if (!["select", "execute", "insert", "delete", "update", "transaction"].includes(String(key))) return value.bind(target);
          return (...args: unknown[]) => {
            state.calls += 1;
            if (key === "execute" && state.fail) return Promise.reject(new Error("database is down"));
            const result = value.apply(target, args) as unknown;
            return key === "execute" && state.hold ? state.hold.then(() => result) : result;
          };
        },
      });
      return { state, database: proxy as unknown as Db };
    }

    it("counts signed-in requests, samples once per interval and runs no SQL for anyone else", async () => {
      const { state, database } = watched();
      const clock = { now: start };
      const sampler = createInstanceHealthSampler(database, { now: () => clock.now, processId: "p1" });
      const pending: Array<Promise<void> | null> = [];
      const actor = { current: signedOutActor };
      const app = express();
      app.use((req, _res, next) => { req.actor = actor.current; next(); });
      app.use("/api", instanceHealthSamplerMiddleware({ record: (status) => { const run = sampler.record(status); pending.push(run); return run; } }));
      app.get(/.*/, (req, res) => { res.status(req.path.endsWith("broken") ? 503 : 200).json({}); });
      const counted = (count: number) => vi.waitFor(() => expect(pending).toHaveLength(count));

      // Long past due, but only signed-out requests and probes arrive.
      clock.now = start + 10 * INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      for (const route of ["health", "liveness", "ready", "companies"]) await request(app).get(`/api/${route}`);
      actor.current = sessionActor("someone", []);
      for (const route of ["health", "liveness", "ready", "instance/task-drain"]) await request(app).get(`/api/${route}`);
      actor.current = { type: "board", source: "cloud_control", userId: "cloud" } as Actor;
      await request(app).get("/api/companies");
      expect(pending).toHaveLength(0);
      expect(state.calls).toBe(0);

      // Not due yet: counted in memory only.
      clock.now = start + INSTANCE_HEALTH_SAMPLE_INTERVAL_MS - 1;
      actor.current = sessionActor("someone", []);
      await request(app).get("/api/companies");
      await request(app).get("/api/broken");
      await counted(2);
      expect(state.calls).toBe(0);

      clock.now = start + INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      actor.current = { type: "agent", source: "agent_key", agentId: "a", companyId: "c" } as Actor;
      await request(app).get("/api/companies");
      await counted(3);
      await Promise.all(pending);
      await request(app).get("/api/companies"); // the next window has only started
      await counted(4);
      const rows = await db.select().from(instanceHealthSamples);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ processId: "p1", windowMs: INSTANCE_HEALTH_SAMPLE_INTERVAL_MS, requests: 3, serverErrors: 1 });
      expect(rows[0]!.sampledAt.getTime()).toBe(clock.now);
      expect(rows[0]!.dbLatencyMs).toBeGreaterThan(0);
    });

    it("never runs two samples at once, and keeps what finished meanwhile for the next window", async () => {
      const { state, database } = watched();
      const clock = { now: start };
      const sampler = createInstanceHealthSampler(database, { now: () => clock.now, processId: "p2" });
      clock.now += INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      let release!: () => void;
      state.hold = new Promise((resolve) => { release = resolve; });
      const first = sampler.record(200);
      expect(first).not.toBeNull();
      clock.now += 3 * INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      expect(sampler.record(500)).toBeNull();
      release();
      await first;
      state.hold = null;
      await sampler.record(200);
      const rows = await db.select().from(instanceHealthSamples).orderBy(instanceHealthSamples.sampledAt);
      expect(rows.map((row) => [row.requests, row.serverErrors, row.windowMs])).toEqual([
        [1, 0, INSTANCE_HEALTH_SAMPLE_INTERVAL_MS], [2, 1, 3 * INSTANCE_HEALTH_SAMPLE_INTERVAL_MS],
      ]);
    });

    it("keeps its counters and backs off when a sample fails", async () => {
      const { state, database } = watched();
      const clock = { now: start };
      const sampler = createInstanceHealthSampler(database, { now: () => clock.now, processId: "p3" });
      state.fail = true;
      clock.now += INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      await expect(sampler.record(500)).resolves.toBeUndefined();
      const afterFailure = state.calls;
      // One more interval is not enough after a failure: no retry on every request.
      clock.now += INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      for (let index = 0; index < 5; index++) expect(sampler.record(200)).toBeNull();
      expect(state.calls).toBe(afterFailure);
      state.fail = false;
      clock.now += INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      await sampler.record(200);
      const rows = await db.select().from(instanceHealthSamples);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ requests: 7, serverErrors: 1, windowMs: 3 * INSTANCE_HEALTH_SAMPLE_INTERVAL_MS });
    });

    const sample = (sampledAt: Date, values: Partial<typeof instanceHealthSamples.$inferInsert> = {}) => ({
      processId: "a", sampledAt, windowMs: 300_000, dbLatencyMs: 10, runsRunning: 0, runsQueued: 0, serversLive: 1, requests: 0, serverErrors: 0, ...values,
    });

    it("prunes expired samples in batches, at most once a day", async () => {
      const clock = { now: start };
      const sampler = createInstanceHealthSampler(db, { now: () => clock.now, processId: "p4" });
      const old = (now: number) => sample(new Date(now - INSTANCE_HEALTH_SAMPLE_RETENTION_DAYS * DAY_MS - 1000));
      const kept = sample(new Date(start - DAY_MS));
      await db.insert(instanceHealthSamples).values([old(start), kept]);
      const size = async () => (await db.select().from(instanceHealthSamples)).length;
      clock.now += INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      await sampler.record(200);
      expect(await size()).toBe(2); // the kept one and the new one
      await db.insert(instanceHealthSamples).values(old(clock.now));
      clock.now += INSTANCE_HEALTH_SAMPLE_INTERVAL_MS;
      await sampler.record(200);
      expect(await size()).toBe(4); // pruned today already
      clock.now += DAY_MS;
      await sampler.record(200);
      expect(await size()).toBe(4); // the expired row made way for the new one

      await db.insert(instanceHealthSamples).values([old(start), old(start), old(start)]);
      expect(await pruneInstanceHealthSamples(db, new Date(start), 2)).toBe(3);
    });

    it("serves history with null gaps and merges server processes in a bucket", async () => {
      const bucket = Math.floor(Date.now() / 900_000) * 900_000 - 10 * 900_000;
      await db.insert(instanceHealthSamples).values([
        sample(new Date(bucket + 1000), { processId: "a", dbLatencyMs: 10, runsRunning: 2, runsQueued: 5, serversLive: 2, requests: 30, serverErrors: 1 }),
        sample(new Date(bucket + 2000), { processId: "b", dbLatencyMs: 20, runsRunning: 3, runsQueued: 1, serversLive: 2, requests: 12 }),
        sample(new Date(bucket - 26 * 3_600_000), { requests: 7 }),
      ]);
      const { app } = await adminApp("operations_admin");
      const day = (await request(app).get(`${BASE}/health/history`)).body;
      expect(day).toMatchObject({ window: "24h", bucketMinutes: 15, firstSampleAt: new Date(bucket - 26 * 3_600_000).toISOString() });
      expect(day.points).toHaveLength(96);
      expect(day.points[0].at).toBe(day.from);
      const filled = day.points.filter((point: { requests: number | null }) => point.requests !== null);
      expect(filled).toEqual([{
        at: new Date(bucket).toISOString(), databaseLatencyMs: 15, runsRunning: 3, runsQueued: 5, serversLive: 2, requests: 42, serverErrors: 1,
      }]);
      const gap = day.points.find((point: { at: string }) => point.at === new Date(bucket - 900_000).toISOString());
      expect(gap).toEqual({
        at: new Date(bucket - 900_000).toISOString(), databaseLatencyMs: null, runsRunning: null, runsQueued: null, serversLive: null, requests: null, serverErrors: null,
      });

      const week = (await request(app).get(`${BASE}/health/history`).query({ window: "7d" })).body;
      expect(week).toMatchObject({ bucketMinutes: 60 });
      expect(week.points).toHaveLength(168);
      expect(week.points.reduce((sum: number, point: { requests: number | null }) => sum + (point.requests ?? 0), 0)).toBe(49);
      const month = (await request(app).get(`${BASE}/health/history`).query({ window: "30d" })).body;
      expect(month).toMatchObject({ bucketMinutes: 360 });
      expect(month.points).toHaveLength(120);

      await db.delete(instanceHealthSamples);
      expect((await request(app).get(`${BASE}/health/history`)).body.firstSampleAt).toBeNull();
    });
  });

  describe("health now", () => {
    it("reports live servers, runs, plugin jobs and backup codes without paths", async () => {
      const lease = (bootId: string, expiresInMs: number, values: Partial<typeof controllerInstances.$inferInsert> = {}) => ({
        bootId: `${bootId}-${randomUUID()}`, processSpace: "s", pid: 1, leaseExpiresAt: new Date(Date.now() + expiresInMs), ...values,
      });
      await db.insert(controllerInstances).values([
        lease("live", 3_600_000), lease("expired", -1000),
        lease("stopped", 3_600_000, { stoppedAt: new Date() }), lease("fenced", 3_600_000, { fencedAt: new Date() }),
      ]);
      const company = await newCompany();
      const agent = await newAgent(company.id);
      const oldest = new Date("2020-01-01T00:00:00.000Z");
      await addRun(company.id, agent.id, { status: "queued", createdAt: oldest });
      await addRun(company.id, agent.id, { status: "timed_out", finishedAt: new Date() });
      const plugin = await newPlugin();
      const [job] = await db.insert(pluginJobs).values({ pluginId: plugin.id, jobKey: "sync", schedule: "0 * * * *" }).returning();
      const jobRun = (status: "succeeded" | "failed") => ({ jobId: job!.id, pluginId: plugin.id, trigger: "schedule" as const, status, error: SECRET, finishedAt: new Date() });
      await db.insert(pluginJobRuns).values([jobRun("failed"), jobRun("succeeded"), jobRun("succeeded")]);

      const backupDir = mkdtempSync(path.join(tmpdir(), "paperclip-admin-health-"));
      try {
        const { app } = await adminApp("operations_admin", { backups: { databaseBackupHealth: { enabled: true, backupDir, maxAgeHours: 24 } } });
        const res = await request(app).get(`${BASE}/health`);
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({
          version: expect.any(String), startedAt: expect.any(String),
          database: { latencyMs: expect.any(Number) },
          servers: { state: "ok", live: 1 },
          backups: { state: "warning", enabled: true, warningCodes: ["database_backup_missing"] },
          runs: { oldestQueuedAt: oldest.toISOString(), failed24h: expect.any(Number), finished24h: expect.any(Number) },
          pluginJobs: { state: "warning", failed24h: 1, finished24h: 3 },
        });
        expect(res.body.runs.failed24h).toBeGreaterThan(0);
        expect(res.text).not.toContain(backupDir);
        expect(res.text).not.toContain(SECRET);
      } finally {
        rmSync(backupDir, { recursive: true, force: true });
      }
      const { app } = await adminApp("operations_admin");
      expect((await request(app).get(`${BASE}/health`)).body.backups).toEqual({ state: "unknown", enabled: false, warningCodes: [] });

      // An idle server holds no lease, so no live lease is not a fault.
      await db.update(controllerInstances).set({ stoppedAt: new Date() });
      expect((await request(app).get(`${BASE}/health`)).body.servers).toEqual({ state: "ok", live: 0 });
    });

    it("reports a problem with nulls, not zeros or a 500, when the database does not answer", async () => {
      const broken = new Proxy(db, {
        get: (target, key) => key === "execute" ? () => Promise.reject(new Error(`cannot reach ${SECRET}`)) : Reflect.get(target, key),
      }) as unknown as Db;
      const { app } = await adminApp("instance_admin", { database: broken });
      const res = await request(app).get(`${BASE}/health`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        database: { state: "problem", latencyMs: null }, servers: { state: "unknown", live: null }, runs: null,
        pluginJobs: { state: "unknown", failed24h: null, finished24h: null },
      });
      expect(res.text).not.toContain(SECRET);
    });

    it("judges latency and plugin job failures by fixed thresholds", () => {
      expect([1, 249, 250, 999, 1000, null].map(databaseState)).toEqual(["ok", "ok", "warning", "warning", "problem", "problem"]);
      expect([null, { failed: 0, finished: 0 }, { failed: 0, finished: 3 }, { failed: 1, finished: 3 }, { failed: 2, finished: 4 }].map(pluginJobState))
        .toEqual(["unknown", "unknown", "ok", "warning", "problem"]);
    });
  });

  describe("integrations", () => {
    it("lists connections with attention, leaves archived ones out, and never returns config", async () => {
      const tag = randomUUID().slice(0, 8);
      const company = await newCompany(`Acme ${tag}`);
      const other = await newCompany(`Other ${tag}`);
      const { app } = await adminApp("platform_admin");
      const before = (await request(app).get(`${BASE}/integrations/summary`)).body.connections;
      const base = Date.now() - 60_000;
      const healthy = await addConnection(company.id, { name: `Mail_${tag}`, createdAt: new Date(base + 1) });
      const disabled = await addConnection(company.id, {
        status: "disabled", enabled: false, healthStatus: "missing_secret", healthMessage: `Refused api_key=${ERROR_TOKEN} ${"x".repeat(600)}`,
        healthCheckedAt: new Date(base), createdAt: new Date(base + 2),
      });
      const degraded = await addConnection(other.id, { healthStatus: "degraded", createdAt: new Date(base + 3) });
      await addConnection(company.id, { status: "archived", enabled: false, healthStatus: "error", createdAt: new Date(base + 4) });

      const all = await request(app).get(`${BASE}/integrations/connections`).query({ query: tag });
      expect(ids(all)).toEqual([degraded.id, disabled.id, healthy.id]);
      expect(all.body.items[1]).toMatchObject({
        companyName: `Acme ${tag}`, status: "disabled", enabled: false, healthStatus: "missing_secret", needsAttention: true, healthCheckedAt: new Date(base).toISOString(),
      });
      expect(all.body.items[1].healthMessage.length).toBeLessThanOrEqual(300);
      expect(all.body.items[2]).toMatchObject({ needsAttention: false, healthMessage: null });
      expect(all.text).not.toContain(ERROR_TOKEN);
      expect(all.text).not.toContain(SECRET);

      expect(ids(await request(app).get(`${BASE}/integrations/connections`).query({ query: tag, attention: "true" }))).toEqual([degraded.id, disabled.id]);
      expect(ids(await request(app).get(`${BASE}/integrations/connections`).query({ companyId: other.id }))).toEqual([degraded.id]);
      // `_` matches itself, not any character.
      expect(ids(await request(app).get(`${BASE}/integrations/connections`).query({ query: `Mail_${tag}` }))).toEqual([healthy.id]);
      const page1 = await request(app).get(`${BASE}/integrations/connections`).query({ query: tag, limit: 2 });
      const page2 = await request(app).get(`${BASE}/integrations/connections`).query({ query: tag, limit: 2, cursor: page1.body.nextCursor });
      expect([ids(page1), ids(page2), page2.body.nextCursor]).toEqual([[degraded.id, disabled.id], [healthy.id], null]);

      const after = (await request(app).get(`${BASE}/integrations/summary`)).body.connections;
      expect([after.total - before.total, after.enabled - before.enabled, after.needingAttention - before.needingAttention]).toEqual([3, 2, 2]);
    });

    it("merges failed app events and plugin webhooks into one newest-first list without payloads", async () => {
      const company = await newCompany("Deliveries");
      const { app } = await adminApp("platform_admin");
      const before = (await request(app).get(`${BASE}/integrations/summary`)).body.failedDeliveries7d;
      const plugin = await newPlugin({ status: "error", lastError: `boot failed: token=${ERROR_TOKEN}` });
      const removed = await newPlugin({ status: "uninstalled" });
      const base = Date.now() - 60_000;
      const event = (offset: number, status: "failed" | "processed") => ({
        companyId: company.id, provider: "github", providerDeliveryId: randomUUID(), event: "push", normalizedPayload: { body: SECRET }, status, attempts: 3,
        lastError: `Authorization: Bearer ${ERROR_TOKEN}`, createdAt: new Date(base + offset),
      });
      const [event1, , event2] = await db.insert(connectionEventDeliveries).values([event(1, "failed"), event(2, "processed"), event(3, "failed")]).returning();
      const hook = (offset: number, companyId: string | null, status: "failed" | "success" = "failed") => ({
        pluginId: plugin.id, companyId, webhookKey: "inbound", status, error: "handler threw", payload: { body: SECRET }, headers: { cookie: SECRET }, createdAt: new Date(base + offset),
      });
      const [hook1, hook2] = await db.insert(pluginWebhookDeliveries).values([hook(2, company.id), hook(4, null), hook(5, null, "success")]).returning();

      const list = (query: Record<string, unknown>) => request(app).get(`${BASE}/integrations/deliveries`).query(query);
      const all = await list({});
      expect(ids(all).slice(0, 4)).toEqual([hook2!.id, event2!.id, hook1!.id, event1!.id]);
      expect(all.body.items[0]).toEqual({
        id: hook2!.id, source: "plugin_webhook", provider: plugin.pluginKey, event: "inbound", companyId: null, companyName: null,
        attempts: null, error: "handler threw", createdAt: new Date(base + 4).toISOString(),
      });
      expect(all.body.items[1]).toMatchObject({ source: "app_event", provider: "github", event: "push", companyName: "Deliveries", attempts: 3 });
      for (const secret of [SECRET, ERROR_TOKEN]) expect(all.text).not.toContain(secret);
      expect(ids(await list({ source: "app_event", companyId: company.id }))).toEqual([event2!.id, event1!.id]);
      expect(ids(await list({ source: "plugin_webhook", companyId: company.id }))).toEqual([hook1!.id]);

      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await list({ companyId: company.id, limit: 1, ...(cursor ? { cursor } : {}) });
        seen.push(...ids(page));
        cursor = page.body.nextCursor ?? undefined;
      } while (cursor);
      expect(seen).toEqual([event2!.id, hook1!.id, event1!.id]);

      const summary = await request(app).get(`${BASE}/integrations/summary`);
      expect(summary.body.failedDeliveries7d - before).toBe(4);
      const listed = summary.body.plugins as Array<{ id: string; lastError: string | null }>;
      expect(listed.find((row) => row.id === plugin.id)).toMatchObject({ pluginKey: plugin.pluginKey, version: "1.2.3", status: "error", lastError: expect.stringContaining("boot failed") });
      expect(listed.some((row) => row.id === removed.id)).toBe(false);
      for (const secret of [SECRET, ERROR_TOKEN]) expect(summary.text).not.toContain(secret);
    });

    it("lists agent and personal keys as metadata, with revoked before expired", async () => {
      const company = await newCompany("Keys");
      const agent = await newAgent(company.id, "Key agent");
      const person = await newUser([], "Riya");
      const { app } = await adminApp("platform_admin");
      const before = (await request(app).get(`${BASE}/integrations/summary`)).body.apiKeys;
      const base = Date.now() - 60_000;
      const past = new Date(base - 1000);
      const hash = () => `${SECRET}-${randomUUID()}`;
      const [agentActive, agentRevoked] = await db.insert(agentApiKeys).values([
        { agentId: agent.id, companyId: company.id, name: "ci", keyHash: hash(), scopeConfig: { kind: SECRET } as never, lastUsedAt: past, expiresAt: new Date(Date.now() + DAY_MS), createdAt: new Date(base + 1) },
        { agentId: agent.id, companyId: company.id, name: "old", keyHash: hash(), revokedAt: past, expiresAt: past, createdAt: new Date(base + 3) },
      ]).returning();
      const [personExpired, personWide] = await db.insert(boardApiKeys).values([
        { userId: person, companyId: company.id, name: "laptop", keyHash: hash(), scopes: { note: SECRET } as never, expiresAt: past, createdAt: new Date(base + 2) },
        { userId: person, name: "cli", keyHash: hash(), createdAt: new Date(base + 4) },
      ]).returning();

      const list = (query: Record<string, unknown>) => request(app).get(`${BASE}/integrations/api-keys`).query(query);
      const all = await list({ limit: 4 });
      expect(all.body.items.map((row: Item) => [row.id, row.kind, row.state])).toEqual([
        [personWide!.id, "person", "active"], [agentRevoked!.id, "agent", "revoked"], [personExpired!.id, "person", "expired"], [agentActive!.id, "agent", "active"],
      ]);
      expect(all.body.items[0]).toEqual({
        id: personWide!.id, kind: "person", name: "cli", ownerId: person, ownerName: "Riya", companyId: null, companyName: null, state: "active",
        createdAt: new Date(base + 4).toISOString(), lastUsedAt: null, expiresAt: null,
      });
      expect(all.body.items[3]).toMatchObject({ ownerId: agent.id, ownerName: "Key agent", companyName: "Keys", lastUsedAt: past.toISOString() });
      expect(all.text).not.toContain(SECRET);

      expect(ids(await list({ companyId: company.id }))).toEqual([agentRevoked!.id, personExpired!.id, agentActive!.id]);
      expect(ids(await list({ companyId: company.id, kind: "agent" }))).toEqual([agentRevoked!.id, agentActive!.id]);
      expect(ids(await list({ companyId: company.id, kind: "person" }))).toEqual([personExpired!.id]);
      expect(ids(await list({ companyId: company.id, state: "expired" }))).toEqual([personExpired!.id]);
      expect(ids(await list({ companyId: company.id, state: "revoked" }))).toEqual([agentRevoked!.id]);
      const page1 = await list({ companyId: company.id, limit: 2 });
      expect(ids(await list({ companyId: company.id, limit: 2, cursor: page1.body.nextCursor }))).toEqual([agentActive!.id]);

      const after = (await request(app).get(`${BASE}/integrations/summary`)).body.apiKeys;
      expect([after.active - before.active, after.expired - before.expired, after.revoked - before.revoked]).toEqual([2, 1, 1]);
    });
  });

  describe("approvals and safety", () => {
    it("lists approvals as metadata, pending by default", async () => {
      const company = await newCompany("Approvals");
      const agent = await newAgent(company.id, "Recruiter");
      const person = await newUser([], "Asha");
      const base = Date.parse("2019-01-01T00:00:00.000Z");
      const [byAgent, byPerson, decided] = await db.insert(approvals).values([
        { companyId: company.id, type: "hire_agent", requestedByAgentId: agent.id, payload: { plan: SECRET }, createdAt: new Date(base) },
        { companyId: company.id, type: "approve_ceo_strategy", requestedByUserId: person, payload: { plan: SECRET }, createdAt: new Date(base + 1) },
        { companyId: company.id, type: "hire_agent", status: "rejected", payload: { plan: SECRET }, decisionNote: SECRET, decidedByUserId: person, decidedAt: new Date(base + 5), createdAt: new Date(base + 2) },
      ]).returning();
      const { app } = await adminApp("support_admin");
      const list = (query: Record<string, unknown>) => request(app).get(`${BASE}/safety/approvals`).query({ companyId: company.id, ...query });
      const pending = await list({});
      expect(pending.body.items).toEqual([
        { id: byPerson!.id, type: "approve_ceo_strategy", status: "pending", companyId: company.id, companyName: "Approvals", requestedBy: { kind: "person", id: person, name: "Asha" }, createdAt: new Date(base + 1).toISOString(), decidedAt: null },
        { id: byAgent!.id, type: "hire_agent", status: "pending", companyId: company.id, companyName: "Approvals", requestedBy: { kind: "agent", id: agent.id, name: "Recruiter" }, createdAt: new Date(base).toISOString(), decidedAt: null },
      ]);
      const all = await list({ status: "all" });
      expect(ids(all)).toEqual([decided!.id, byPerson!.id, byAgent!.id]);
      expect(all.body.items[0]).toMatchObject({ status: "rejected", requestedBy: null, decidedAt: new Date(base + 5).toISOString() });
      expect(all.text).not.toContain(SECRET);
      expect(ids(await list({ status: "rejected" }))).toEqual([decided!.id]);
      const page1 = await list({ status: "all", limit: 2 });
      expect(ids(await list({ status: "all", limit: 2, cursor: page1.body.nextCursor }))).toEqual([byAgent!.id]);
      expect((await list({ status: "bogus" })).status).toBe(400);

      const summary = (await request(app).get(`${BASE}/safety/summary`)).body;
      expect(summary.pendingApprovals).toBeGreaterThanOrEqual(2);
      expect(summary.oldestPendingApprovalAt).toBe(new Date(base).toISOString());
    });

    it("lists budget incidents with the name of their company, agent or project", async () => {
      const company = await newCompany("Budgets");
      const agent = await newAgent(company.id, "Spender");
      const project = await newProject(company.id, "Expensive");
      const { app } = await adminApp("support_admin");
      const before = (await request(app).get(`${BASE}/safety/summary`)).body;
      const base = Date.now() - 60_000;
      const incident = async (offset: number, scopeType: string, scopeId: string, values: Partial<typeof budgetIncidents.$inferInsert> = {}) => {
        const [policy] = await db.insert(budgetPolicies).values({ companyId: company.id, scopeType, scopeId, windowKind: "lifetime" }).returning();
        const [row] = await db.insert(budgetIncidents).values({
          companyId: company.id, policyId: policy!.id, scopeType, scopeId, metric: "billed_cents", windowKind: "lifetime", windowStart: new Date(base), windowEnd: new Date(base + 1),
          thresholdType: "hard", amountLimit: 100, amountObserved: 120.5, createdAt: new Date(base + offset), ...values,
        }).returning();
        return row!;
      };
      const onCompany = await incident(1, "company", company.id);
      const onAgent = await incident(2, "agent", agent.id, { thresholdType: "soft" });
      const onProject = await incident(3, "project", project.id, { status: "resolved", resolvedAt: new Date(base + 9) });
      const deleted = await incident(4, "agent", randomUUID());
      await db.update(authUsers).set({ suspendedAt: new Date() }).where(eq(authUsers.id, await newUser()));

      const list = (query: Record<string, unknown>) => request(app).get(`${BASE}/safety/budget-incidents`).query({ companyId: company.id, ...query });
      const open = await list({});
      expect(open.body.items.map((row: Item) => [row.id, row.scopeName])).toEqual([[deleted.id, null], [onAgent.id, "Spender"], [onCompany.id, "Budgets"]]);
      expect(open.body.items[2]).toEqual({
        id: onCompany.id, companyId: company.id, companyName: "Budgets", scopeType: "company", scopeId: company.id, scopeName: "Budgets", metric: "billed_cents",
        windowKind: "lifetime", thresholdType: "hard", amountLimit: 100, amountObserved: 120.5, status: "open", createdAt: new Date(base + 1).toISOString(), resolvedAt: null,
      });
      const all = await list({ status: "all", limit: 2 });
      expect(all.body.items[1]).toMatchObject({ id: onProject.id, scopeName: "Expensive", status: "resolved", resolvedAt: new Date(base + 9).toISOString() });
      expect(ids(await list({ status: "all", limit: 2, cursor: all.body.nextCursor }))).toEqual([onAgent.id, onCompany.id]);

      const after = (await request(app).get(`${BASE}/safety/summary`)).body;
      expect([after.openBudgetIncidents - before.openBudgetIncidents, after.openHardStops - before.openHardStops, after.suspendedUsers - before.suspendedUsers]).toEqual([3, 2, 1]);
    });
  });

  describe("reports", () => {
    // A window of its own, far from other tests' rows.
    const range = { from: "2018-05-01T00:00:00.000Z", to: "2018-05-04T00:00:00.000Z" };
    const inside = new Date("2018-05-02T10:00:00.000Z");
    const body = { ...range, reason: "quarterly review" };
    const exportReport = (app: express.Express, name: string, values: Record<string, unknown> = {}) =>
      request(app).post(`${BASE}/reports/${name}/export`).send({ ...body, ...values });
    const audits = () => db.select().from(instanceAuditEvents);
    let seeded!: { companyId: string; agentId: string; person: string; missionId: string; runId: string; orderId: string };

    beforeAll(async () => {
      const person = await newUser([], "=cmd|'/c calc'!A1", inside);
      const company = await newCompany('+Acme, "Inc"', { createdAt: inside });
      const agent = await newAgent(company.id, "@agent");
      const mission = await addMission(company.id, { title: "-1+2\nsecond line", createdAt: inside, phaseEnteredAt: inside, createdByUserId: person });
      const run = await addRun(company.id, agent.id, { status: "failed", errorCode: "boom", createdAt: inside, startedAt: inside, finishedAt: new Date(inside.getTime() + 1500) });
      await addCost(company.id, { costCents: 2.5, inputTokens: 10, cachedInputTokens: 4, outputTokens: 6, heartbeatRunId: run.id, agentId: agent.id, projectId: mission.projectId, occurredAt: inside });
      await addCost(company.id, { costCents: 1, inputTokens: 1, occurredAt: new Date(inside.getTime() + 1000) });
      const order = await addOrder(company.id, person, { status: "partly_refunded", refundedMinor: 500, paidAt: inside, createdAt: inside });
      seeded = { companyId: company.id, agentId: agent.id, person, missionId: mission.id, runId: run.id, orderId: order.id };
      // Just outside: `to` is exclusive.
      await newUser([], "Late", new Date(range.to));
    });

    it("exports each report with its own columns, neutral text cells and plain numbers", async () => {
      const { app, userId } = await adminApp("instance_admin");
      const at = inside.toISOString();
      const company = `"'+Acme, ""Inc"""`;
      const { companyId, agentId, person, missionId, runId, orderId } = seeded;
      const [prefix] = (await db.select().from(companies)).filter((row) => row.id === companyId).map((row) => row.issuePrefix);
      const expected: Record<(typeof ADMIN_REPORTS)[number], string[]> = {
        users: ["user_id,name,email,email_verified,status,signed_up_at,last_active_at,workspaces"],
        workspaces: [
          "workspace_id,name,issue_prefix,kind,status,created_at,members,requests,credit_balance",
          `${companyId},${company},${prefix},company,active,${at},0,1,0`,
        ],
        requests: [
          "request_id,title,phase,workspace_id,workspace,created_by_user_id,created_at,phase_entered_at,completed_at,planning_budget_cents,execution_budget_cap_cents,ai_cost_cents,stop_code",
          `${missionId},"'-1+2\nsecond line",executing,${companyId},${company},${person},${at},${at},,500,,2.5,`,
        ],
        runs: [
          "run_id,status,workspace_id,workspace,agent_id,agent,invocation_source,error_code,created_at,started_at,finished_at,duration_ms,ai_cost_cents,input_tokens,output_tokens",
          `${runId},failed,${companyId},${company},${agentId},'@agent,on_demand,boom,${at},${at},${new Date(inside.getTime() + 1500).toISOString()},1500,2.5,10,6`,
        ],
        orders: [
          "order_id,workspace_id,workspace,buyer_user_id,pack,credits,amount_minor,refunded_minor,currency,status,provider,created_at,paid_at",
          `${orderId},${companyId},${company},${person},Starter pack,100,50000,500,INR,partly_refunded,razorpay,${at},${at}`,
        ],
        usage: [
          "day,workspace_id,workspace,provider,model,ai_cost_cents,input_tokens,cached_input_tokens,output_tokens,events,runs",
          `2018-05-02,${companyId},${company},openrouter,vendor/model,3.5,11,4,6,2,1`,
        ],
      };
      for (const name of ADMIN_REPORTS) {
        const res = await exportReport(app, name);
        expect(res.status, name).toBe(200);
        expect(res.headers).toMatchObject({
          "content-type": "text/csv; charset=utf-8", "cache-control": "no-store", "x-report-rows": "1", "x-report-truncated": "false",
          "content-disposition": `attachment; filename="orqestra-${name}-2018-05-01-to-2018-05-03.csv"`,
        });
        expect(res.text).not.toContain(SECRET);
        const lines = res.text.split("\r\n");
        expect(lines.at(-1), name).toBe("");
        expect(lines[0], name).toBe(expected[name][0]);
        if (name === "users") {
          expect(lines[1]!.startsWith(`${person},'=cmd|'/c calc'!A1,${person}@example.com,true,active,${at},`)).toBe(true);
        } else expect(lines.slice(0, -1), name).toEqual(expected[name]);
      }
      const rows = await audits();
      expect(rows).toHaveLength(ADMIN_REPORTS.length);
      expect(new Set(rows.map((row) => row.targetId))).toEqual(new Set(ADMIN_REPORTS));
      for (const row of rows) {
        expect(row).toMatchObject({
          actorId: userId, action: "admin.report.export", targetType: "report", outcome: "succeeded",
          metadata: { reason: "quarterly review", ...range, rows: 1, truncated: false },
        });
      }
    });

    it("caps a file at the newest rows and says so", async () => {
      const day = { from: "2017-05-01T00:00:00.000Z", to: "2017-05-02T00:00:00.000Z" };
      const at = (hour: number) => new Date(Date.parse(day.from) + hour * 3_600_000);
      for (const hour of [1, 2, 3]) await newUser([], `User ${hour}`, at(hour));
      const { app } = await adminApp("instance_admin", { maxRows: 2 });
      const res = await exportReport(app, "users", day);
      expect(res.headers).toMatchObject({ "x-report-rows": "2", "x-report-truncated": "true" });
      expect(res.text.split("\r\n").slice(1, -1).map((line) => line.split(",")[1])).toEqual(["User 3", "User 2"]);
      expect((await audits())[0]!.metadata).toMatchObject({ rows: 2, truncated: true });
      const exact = await exportReport((await adminApp("instance_admin", { maxRows: 3 })).app, "users", day);
      expect(exact.headers).toMatchObject({ "x-report-rows": "3", "x-report-truncated": "false" });
    });

    it("refuses a report whose data the person may not read, and records it", async () => {
      const finance = (await adminApp("finance_admin")).app;
      for (const name of ["users", "workspaces", "orders", "usage"]) expect((await exportReport(finance, name)).status, name).toBe(200);
      await db.delete(instanceAuditEvents);
      const refused = await exportReport(finance, "runs");
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ details: { code: "instance_permission_required", permission: "admin.runs.read" } });
      const rows = await audits();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ targetId: "runs", outcome: "refused", metadata: { reason: "quarterly review", rows: null, truncated: null } });

      const analyst = (await adminApp("analyst")).app;
      for (const name of ADMIN_REPORTS) {
        const res = await exportReport(analyst, name);
        expect(res.status, name).toBe(403);
        expect(res.body).toMatchObject({ details: { permission: "admin.reports.export" } });
      }
      expect(await audits()).toHaveLength(1);
    });

    it("refuses an unknown report, a bad range or a missing reason without an audit row", async () => {
      const { app } = await adminApp();
      expect((await exportReport(app, "secrets")).status).toBe(404);
      expect((await exportReport(app, "runs", { reason: "  " })).status).toBe(400);
      expect((await exportReport(app, "runs", { from: range.to, to: range.from })).status).toBe(400);
      expect((await exportReport(app, "runs", { from: "2016-01-01T00:00:00Z" })).status).toBe(400);
      expect((await exportReport(app, "runs", { extra: 1 })).status).toBe(400);
      expect(await audits()).toHaveLength(0);
    });

    it("records a failed export, and sends nothing when the audit row cannot be written", async () => {
      const breaking = (broken: "select" | "insert") => new Proxy(db, {
        get: (target, key) => key === broken ? () => { throw new Error("database is down"); } : Reflect.get(target, key),
      }) as unknown as Db;
      const failed = await exportReport((await adminApp("instance_admin", { database: breaking("select") })).app, "orders");
      expect(failed.status).toBe(500);
      const rows = await audits();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ targetId: "orders", outcome: "failed", metadata: { rows: null } });

      const unrecorded = await exportReport((await adminApp("instance_admin", { database: breaking("insert") })).app, "orders");
      expect(unrecorded.status).toBe(500);
      expect(unrecorded.text).not.toContain(seeded.orderId);
      expect(await audits()).toHaveLength(1);
    });
  });
});
