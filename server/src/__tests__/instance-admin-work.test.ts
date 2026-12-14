import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  costEvents,
  createDb,
  goals,
  heartbeatRunEvents,
  heartbeatRuns,
  instanceAuditEvents,
  instanceUserRoles,
  issues,
  missionNodes,
  missionProposals,
  missions,
  projects,
} from "@paperclipai/db";
import type { InstanceAdminRole } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { instanceAdminWorkRoutes } from "../routes/instance-admin-work.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const PROMPT_SECRET = "PROMPT-SECRET-do-not-leak";
const STDOUT_SECRET = "STDOUT-SECRET-do-not-leak";
const PAYLOAD_SECRET = "PAYLOAD-SECRET-do-not-leak";
const MESSAGE_SECRET = "MESSAGE-SECRET-do-not-leak";
const ENV_SECRET = "sk-ENV-SECRET-do-not-leak";
const RESULT_SECRET = "RESULT-SECRET-do-not-leak";

describeEmbeddedPostgres("Admin Console work and runs", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-instance-admin-work-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  /**
   * The heartbeat service is replaced by a small fake: the real cancel and
   * wakeup start or stop adapters. The fake records each call and writes the
   * run row the way the real service would, so the routes' own reads,
   * activity rows and audit rows run against the real database.
   */
  const heartbeat = {
    cancelRun: vi.fn(async (runId: string, _reason?: string, options?: { resultJson?: Record<string, unknown> }) => {
      const [row] = await db.update(heartbeatRuns)
        .set({ status: "cancelled", finishedAt: new Date(), resultJson: options?.resultJson ?? null })
        .where(eq(heartbeatRuns.id, runId)).returning();
      return row ?? null;
    }),
    wakeup: vi.fn(async (agentId: string, _opts: Record<string, unknown>) => {
      const [agent] = await db.select().from(agents).where(eq(agents.id, agentId));
      const [row] = await db.insert(heartbeatRuns).values({ companyId: agent!.companyId, agentId, status: "queued" }).returning();
      return row!;
    }),
  };

  beforeEach(async () => {
    await db.delete(instanceAuditEvents);
    await db.delete(instanceUserRoles);
    heartbeat.cancelRun.mockClear();
    heartbeat.wakeup.mockClear();
  });

  async function newUser(roles: InstanceAdminRole[] = [], name = "Person") {
    const id = `user-${randomUUID()}`;
    await db.insert(authUsers).values({ id, name, email: `${id}@example.com`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() });
    if (roles.length) await db.insert(instanceUserRoles).values(roles.map((role) => ({ userId: id, role })));
    return id;
  }

  function sessionActor(userId: string, roles: InstanceAdminRole[]): Express.Request["actor"] {
    return {
      type: "board", userId, source: "session", userName: "Admin", userEmail: null,
      isInstanceAdmin: roles.includes("instance_admin"), instanceRoles: [...roles], companyIds: [], memberships: [],
    };
  }

  function appAs(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", instanceAdminWorkRoutes(db, { heartbeat: heartbeat as never }));
    app.use(errorHandler);
    return app;
  }

  async function adminApp(role: InstanceAdminRole = "instance_admin") {
    const userId = await newUser([role]);
    return { userId, app: appAs(sessionActor(userId, [role])) };
  }

  async function auditRows(action: string) {
    return (await db.select().from(instanceAuditEvents)).filter((row) => row.action === action);
  }

  /** A workspace with one agent, a project and a task assigned to the agent. */
  async function seedWorkspace(opts: { model?: string; agentName?: string } = {}) {
    const [company] = await db.insert(companies).values({
      name: `W ${randomUUID().slice(0, 4)}`,
      issuePrefix: `W${randomUUID().slice(0, 6).toUpperCase().replace(/-/g, "X")}`,
    }).returning();
    const [agent] = await db.insert(agents).values({
      companyId: company!.id, name: opts.agentName ?? "Worker",
      adapterConfig: { model: opts.model ?? "gpt-test", env: { OPENAI_API_KEY: ENV_SECRET } },
      runtimeConfig: { secret: ENV_SECRET },
    }).returning();
    const goalId = randomUUID();
    const projectId = randomUUID();
    await db.insert(goals).values({ id: goalId, companyId: company!.id, title: "Goal" });
    await db.insert(projects).values({ id: projectId, companyId: company!.id, name: "Project", status: "in_progress" });
    const [task] = await db.insert(issues).values({
      companyId: company!.id, projectId, goalId, title: "Task", status: "in_progress", assigneeAgentId: agent!.id,
    }).returning();
    return { company: company!, agent: agent!, goalId, projectId, task: task! };
  }

  async function addMission(ws: Awaited<ReturnType<typeof seedWorkspace>>, opts: { title?: string; phase?: string; createdByUserId?: string | null; createdAt?: Date } = {}) {
    const rootIssueId = randomUUID();
    await db.insert(issues).values({ id: rootIssueId, companyId: ws.company.id, projectId: ws.projectId, goalId: ws.goalId, title: "Root", status: "todo", scope: "agent", originKind: "mission_root" });
    const [mission] = await db.insert(missions).values({
      companyId: ws.company.id, goalId: ws.goalId, projectId: ws.projectId, rootIssueId, title: opts.title ?? "Launch site",
      prompt: PROMPT_SECRET, phase: opts.phase ?? "executing", createdByUserId: opts.createdByUserId ?? null,
      planningBudgetCents: 500, settingsSnapshot: {}, idempotencyKey: randomUUID(), requestFingerprint: "f",
      createdAt: opts.createdAt ?? new Date(),
    }).returning();
    return mission!;
  }

  async function addRun(ws: Awaited<ReturnType<typeof seedWorkspace>>, values: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: ws.company.id, agentId: ws.agent.id, status: "failed",
      contextSnapshot: { issueId: ws.task.id, prompt: PROMPT_SECRET },
      stdoutExcerpt: STDOUT_SECRET, stderrExcerpt: STDOUT_SECRET, resultJson: { summary: RESULT_SECRET },
      ...values,
    }).returning();
    return run!;
  }

  describe("permissions", () => {
    it("refuses a person with no admin role on every route", async () => {
      const ws = await seedWorkspace();
      const run = await addRun(ws, { status: "queued" });
      const plain = await newUser();
      const app = appAs(sessionActor(plain, []));
      for (const path of ["requests/summary", "requests", `requests/${randomUUID()}`, "agents/summary", "agents", "runs/summary", "runs", `runs/${run.id}`]) {
        const res = await request(app).get(`/api/instance/admin/${path}`);
        expect(res.status, path).toBe(403);
        expect(res.body).toMatchObject({ details: { code: "instance_permission_required", permission: "admin.runs.read" } });
      }
      for (const action of ["cancel", "retry"]) {
        const res = await request(app).post(`/api/instance/admin/runs/${run.id}/${action}`).send({ reason: "stuck run" });
        expect(res.status, action).toBe(403);
        expect(res.body).toMatchObject({ details: { permission: "admin.runs.control" } });
      }
      expect(heartbeat.cancelRun).not.toHaveBeenCalled();
    });

    it("lets an Analyst read work but not cancel or retry", async () => {
      const ws = await seedWorkspace();
      const queued = await addRun(ws, { status: "queued" });
      const failed = await addRun(ws, { status: "failed" });
      const mission = await addMission(ws);
      const { app } = await adminApp("analyst");
      for (const path of ["requests/summary", "requests", `requests/${mission.id}`, "agents/summary", "agents", "runs/summary", "runs", `runs/${queued.id}`]) {
        expect((await request(app).get(`/api/instance/admin/${path}`)).status, path).toBe(200);
      }
      expect((await request(app).post(`/api/instance/admin/runs/${queued.id}/cancel`).send({ reason: "stuck run" })).status).toBe(403);
      expect((await request(app).post(`/api/instance/admin/runs/${failed.id}/retry`).send({ reason: "try again" })).status).toBe(403);
      expect(heartbeat.cancelRun).not.toHaveBeenCalled();
      expect(heartbeat.wakeup).not.toHaveBeenCalled();
    });

    it("lets an Operations Admin cancel a run", async () => {
      const ws = await seedWorkspace();
      const run = await addRun(ws, { status: "running", startedAt: new Date() });
      const { app } = await adminApp("operations_admin");
      const res = await request(app).post(`/api/instance/admin/runs/${run.id}/cancel`).send({ reason: "stuck run" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id: run.id, status: "cancelled", canCancel: false });
    });

    it("needs a reason for control actions", async () => {
      const ws = await seedWorkspace();
      const run = await addRun(ws, { status: "queued" });
      const { app } = await adminApp();
      expect((await request(app).post(`/api/instance/admin/runs/${run.id}/cancel`).send({})).status).toBe(400);
      expect((await request(app).post(`/api/instance/admin/runs/${run.id}/cancel`).send({ reason: "x" })).status).toBe(400);
    });
  });

  describe("requests", () => {
    it("searches titles literally, filters, pages newest first and adds project cost", async () => {
      const ws = await seedWorkspace();
      const creator = await newUser([], "Riya");
      const tag = randomUUID().slice(0, 8);
      const base = Date.now() - 60_000;
      const a = await addMission(ws, { title: `Alpha ${tag}`, phase: "completed", createdByUserId: creator, createdAt: new Date(base + 1) });
      const b = await addMission(ws, { title: `Beta ${tag}`, phase: "executing", createdAt: new Date(base + 2) });
      const c = await addMission(ws, { title: `50% ${tag}`, phase: "executing", createdAt: new Date(base + 3) });
      await db.insert(costEvents).values({ companyId: ws.company.id, projectId: ws.projectId, agentId: ws.agent.id, provider: "openrouter", model: "m", costCents: 120.4, occurredAt: new Date() });
      const { app } = await adminApp();

      const all = await request(app).get("/api/instance/admin/requests").query({ query: tag.toUpperCase() });
      expect(all.status).toBe(200);
      expect(all.body.items.map((row: { id: string }) => row.id)).toEqual([c.id, b.id, a.id]);
      expect(all.body.items.find((row: { id: string }) => row.id === a.id)).toMatchObject({
        title: `Alpha ${tag}`, phase: "completed", companyId: ws.company.id, createdBy: { userId: creator, name: "Riya" },
        costCents: 120, planningBudgetCents: 500,
      });
      expect(JSON.stringify(all.body)).not.toContain(PROMPT_SECRET);

      const wildcard = await request(app).get("/api/instance/admin/requests").query({ query: `0% ${tag}` });
      expect(wildcard.body.items.map((row: { id: string }) => row.id)).toEqual([c.id]);
      const phase = await request(app).get("/api/instance/admin/requests").query({ query: tag, phase: "completed" });
      expect(phase.body.items.map((row: { id: string }) => row.id)).toEqual([a.id]);
      const byCompany = await request(app).get("/api/instance/admin/requests").query({ companyId: ws.company.id });
      expect(byCompany.body.items).toHaveLength(3);

      const page1 = await request(app).get("/api/instance/admin/requests").query({ query: tag, limit: 2 });
      expect(page1.body.items.map((row: { id: string }) => row.id)).toEqual([c.id, b.id]);
      const page2 = await request(app).get("/api/instance/admin/requests").query({ query: tag, limit: 2, cursor: page1.body.nextCursor });
      expect(page2.body.items.map((row: { id: string }) => row.id)).toEqual([a.id]);
      expect(page2.body.nextCursor).toBeNull();

      expect((await request(app).get("/api/instance/admin/requests").query({ cursor: "nope" })).status).toBe(400);
      expect((await request(app).get("/api/instance/admin/requests").query({ bogus: "1" })).status).toBe(400);

      const summary = await request(app).get("/api/instance/admin/requests/summary");
      expect(summary.status).toBe(200);
      expect(summary.body.byPhase.executing).toBeGreaterThanOrEqual(2);
      expect(summary.body.created30d).toBeGreaterThanOrEqual(3);
    });

    it("returns a detail with a label-only timeline and no prompt or proposal payload", async () => {
      const ws = await seedWorkspace();
      const mission = await addMission(ws, { phase: "executing" });
      await db.update(missions).set({ approvedAt: new Date(), launchedAt: new Date() }).where(eq(missions.id, mission.id));
      await db.insert(missionProposals).values({
        companyId: ws.company.id, missionId: mission.id, step: "brief", stepSequence: 1, status: "accepted",
        payloadSha256: "x", payload: { brief: PAYLOAD_SECRET },
      });
      await db.insert(missionNodes).values([
        { companyId: ws.company.id, missionId: mission.id, nodeKey: "n1", kind: "work", roleKey: "writer", position: 0, issueId: ws.task.id },
        { companyId: ws.company.id, missionId: mission.id, nodeKey: "n2", kind: "verification", roleKey: "qa", position: 1 },
      ]);
      await addRun(ws, { status: "succeeded" });
      const { app } = await adminApp();
      const res = await request(app).get(`/api/instance/admin/requests/${mission.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: mission.id, projectId: ws.projectId, nodesByStatus: { in_progress: 1, pending: 1 }, runsByStatus: { succeeded: 1 },
      });
      const labels = res.body.timeline.map((entry: { kind: string; label: string }) => `${entry.kind}/${entry.label}`);
      expect(labels).toEqual(expect.arrayContaining(["phase/created", "phase/approved", "phase/launched", "phase/executing", "proposal/brief:accepted", "node/work:added"]));
      const body = JSON.stringify(res.body);
      expect(body).not.toContain(PROMPT_SECRET);
      expect(body).not.toContain(PAYLOAD_SECRET);
      expect((await request(app).get(`/api/instance/admin/requests/${randomUUID()}`)).status).toBe(404);
      expect((await request(app).get("/api/instance/admin/requests/not-a-uuid")).status).toBe(404);
    });
  });

  describe("agents", () => {
    it("lists agents with the model only, never adapter or runtime config", async () => {
      const tag = randomUUID().slice(0, 8);
      const ws = await seedWorkspace({ model: "claude-test", agentName: `Writer ${tag}` });
      await addRun(ws, { status: "failed" });
      await addRun(ws, { status: "succeeded" });
      await db.insert(costEvents).values({ companyId: ws.company.id, agentId: ws.agent.id, provider: "openrouter", model: "m", costCents: 75, occurredAt: new Date() });
      const { app } = await adminApp();
      const res = await request(app).get("/api/instance/admin/agents").query({ query: tag });
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0]).toMatchObject({
        id: ws.agent.id, name: `Writer ${tag}`, model: "claude-test", companyId: ws.company.id, runs30d: 2, failedRuns30d: 1, costCents30d: 75,
      });
      expect(res.body.items[0]).not.toHaveProperty("adapterConfig");
      expect(JSON.stringify(res.body)).not.toContain(ENV_SECRET);

      const byCompany = await request(app).get("/api/instance/admin/agents").query({ companyId: ws.company.id, status: "idle" });
      expect(byCompany.body.items.map((row: { id: string }) => row.id)).toEqual([ws.agent.id]);
      const none = await request(app).get("/api/instance/admin/agents").query({ companyId: ws.company.id, status: "terminated" });
      expect(none.body.items).toEqual([]);

      const summary = await request(app).get("/api/instance/admin/agents/summary");
      expect(summary.status).toBe(200);
      expect(summary.body.byModel["claude-test"]).toBeGreaterThanOrEqual(1);
      expect(summary.body.byStatus.idle).toBeGreaterThanOrEqual(1);
      expect(JSON.stringify(summary.body)).not.toContain(ENV_SECRET);
    });
  });

  describe("runs", () => {
    it("filters and pages runs and sums their cost events", async () => {
      const ws = await seedWorkspace();
      const other = await seedWorkspace();
      const base = Date.now() - 60_000;
      const r1 = await addRun(ws, { status: "succeeded", createdAt: new Date(base + 1) });
      const r2 = await addRun(ws, { status: "failed", createdAt: new Date(base + 2) });
      const r3 = await addRun(ws, { status: "succeeded", createdAt: new Date(base + 3) });
      await addRun(other, { status: "succeeded" });
      await addRun(ws, { status: "succeeded", createdAt: new Date(Date.now() - 40 * 86_400_000) });
      await db.insert(costEvents).values([
        { companyId: ws.company.id, agentId: ws.agent.id, heartbeatRunId: r1.id, provider: "openrouter", model: "a", inputTokens: 100, outputTokens: 10, costCents: 3, occurredAt: new Date() },
        { companyId: ws.company.id, agentId: ws.agent.id, heartbeatRunId: r1.id, provider: "openrouter", model: "b", inputTokens: 50, outputTokens: 5, costCents: 2, occurredAt: new Date() },
      ]);
      const { app } = await adminApp();

      const all = await request(app).get("/api/instance/admin/runs").query({ companyId: ws.company.id });
      expect(all.status).toBe(200);
      // The 40-day-old run is outside the default 30-day range.
      expect(all.body.items.map((row: { id: string }) => row.id)).toEqual([r3.id, r2.id, r1.id]);
      expect(all.body.items.find((row: { id: string }) => row.id === r1.id)).toMatchObject({
        agentId: ws.agent.id, agentName: "Worker", issueId: ws.task.id, costCents: 5, inputTokens: 150, outputTokens: 15,
      });
      const body = JSON.stringify(all.body);
      expect(body).not.toContain(STDOUT_SECRET);
      expect(body).not.toContain(PROMPT_SECRET);
      expect(body).not.toContain(RESULT_SECRET);

      const failed = await request(app).get("/api/instance/admin/runs").query({ companyId: ws.company.id, status: "failed" });
      expect(failed.body.items.map((row: { id: string }) => row.id)).toEqual([r2.id]);
      const byAgent = await request(app).get("/api/instance/admin/runs").query({ agentId: other.agent.id });
      expect(byAgent.body.items).toHaveLength(1);
      const old = await request(app).get("/api/instance/admin/runs").query({ companyId: ws.company.id, from: new Date(Date.now() - 50 * 86_400_000).toISOString() });
      expect(old.body.items).toHaveLength(4);

      const page1 = await request(app).get("/api/instance/admin/runs").query({ companyId: ws.company.id, limit: 2 });
      expect(page1.body.items.map((row: { id: string }) => row.id)).toEqual([r3.id, r2.id]);
      const page2 = await request(app).get("/api/instance/admin/runs").query({ companyId: ws.company.id, limit: 2, cursor: page1.body.nextCursor });
      expect(page2.body.items.map((row: { id: string }) => row.id)).toEqual([r1.id]);
      expect(page2.body.nextCursor).toBeNull();
      expect((await request(app).get("/api/instance/admin/runs").query({ status: "x".repeat(41) })).status).toBe(400);
      const timedOut = await addRun(ws, { status: "timed_out", createdAt: new Date(base + 4) });
      const unsuccessful = await request(app).get("/api/instance/admin/runs").query({ companyId: ws.company.id, status: "failed_or_timed_out" });
      expect(unsuccessful.body.items.map((row: { id: string }) => row.id)).toEqual([timedOut.id, r2.id]);
    });

    it("summarizes runs now and over the last day", async () => {
      const ws = await seedWorkspace();
      const now = Date.now();
      await addRun(ws, { status: "queued" });
      await addRun(ws, { status: "succeeded", startedAt: new Date(now - 4000), finishedAt: new Date(now - 2000) });
      const { app } = await adminApp();
      const res = await request(app).get("/api/instance/admin/runs/summary");
      expect(res.status).toBe(200);
      expect(res.body.queued).toBeGreaterThanOrEqual(1);
      expect(res.body.succeeded24h).toBeGreaterThanOrEqual(1);
      expect(res.body.medianDurationMs24h).toEqual(expect.any(Number));
    });

    it("returns run detail with event types and tool names, a redacted error, and no payload, message or output", async () => {
      const ws = await seedWorkspace();
      const run = await addRun(ws, {
        status: "failed", startedAt: new Date(Date.now() - 5000), finishedAt: new Date(), errorCode: "adapter_failed",
        error: `Request failed: Authorization: Bearer sk-live-abcdefghijklmnopqrstuvwxyz0123456789 ${"x".repeat(800)}`,
      });
      await db.insert(heartbeatRunEvents).values([
        { companyId: ws.company.id, runId: run.id, agentId: ws.agent.id, seq: 1, eventType: "run.started", level: "info", message: MESSAGE_SECRET, payload: { text: PAYLOAD_SECRET } },
        { companyId: ws.company.id, runId: run.id, agentId: ws.agent.id, seq: 2, eventType: "tool.execution.started", stream: "system", payload: { prpEvent: { payload: { name: "bash", command: PAYLOAD_SECRET } } } },
      ]);
      await db.insert(costEvents).values({ companyId: ws.company.id, agentId: ws.agent.id, heartbeatRunId: run.id, provider: "openrouter", model: "a", inputTokens: 10, outputTokens: 2, costCents: 1.6, occurredAt: new Date() });
      const { app } = await adminApp();
      const res = await request(app).get(`/api/instance/admin/runs/${run.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: run.id, status: "failed", errorCode: "adapter_failed", canCancel: false, canRetry: true, retryBlockedReason: null,
        costs: [{ provider: "openrouter", model: "a", inputTokens: 10, outputTokens: 2, costCents: 2 }],
        events: [
          { seq: 1, eventType: "run.started", toolName: null, level: "info" },
          { seq: 2, eventType: "tool.execution.started", toolName: "bash", level: null },
        ],
      });
      expect(res.body.error.length).toBeLessThanOrEqual(500);
      expect(res.body.error).toContain("Request failed");
      expect(res.body.error).not.toContain("sk-live-abcdefghijklmnopqrstuvwxyz0123456789");
      const body = JSON.stringify(res.body);
      for (const secret of [STDOUT_SECRET, PAYLOAD_SECRET, MESSAGE_SECRET, PROMPT_SECRET, RESULT_SECRET, ENV_SECRET]) {
        expect(body).not.toContain(secret);
      }
      expect((await request(app).get(`/api/instance/admin/runs/${randomUUID()}`)).status).toBe(404);
    });
  });

  describe("cancel", () => {
    it("cancels a queued run through the heartbeat service, returns its task to todo, and audits it", async () => {
      const ws = await seedWorkspace();
      const run = await addRun(ws, { status: "queued" });
      const { app, userId } = await adminApp("operations_admin");
      const res = await request(app).post(`/api/instance/admin/runs/${run.id}/cancel`).send({ reason: "stuck in queue" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "cancelled", cancelledBy: { type: "user", userId } });
      expect(heartbeat.cancelRun).toHaveBeenCalledWith(run.id, expect.any(String), {
        resultJson: { cancelledByActorType: "user", cancelledByUserId: userId, cancelledByInstanceAdmin: true },
      });
      const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, run.id));
      expect(activity.map((row) => row.action)).toContain("heartbeat.cancelled");
      const [task] = await db.select().from(issues).where(eq(issues.id, ws.task.id));
      expect(task!.status).toBe("todo");
      const [audit] = await auditRows("admin.run.cancel");
      expect(audit).toMatchObject({
        outcome: "succeeded", targetType: "heartbeat_run", targetId: run.id, companyId: ws.company.id, actorId: userId,
        metadata: { reason: "stuck in queue", agentId: ws.agent.id, previousStatus: "queued" },
      });
    });

    it("refuses a run that has stopped, with an audit row", async () => {
      const ws = await seedWorkspace();
      const run = await addRun(ws, { status: "succeeded" });
      const { app } = await adminApp();
      const res = await request(app).post(`/api/instance/admin/runs/${run.id}/cancel`).send({ reason: "stuck run" });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ details: { code: "run_not_active" } });
      expect(heartbeat.cancelRun).not.toHaveBeenCalled();
      const [audit] = await auditRows("admin.run.cancel");
      expect(audit).toMatchObject({ outcome: "refused", metadata: { reason: "stuck run", previousStatus: "succeeded", refusal: "run_not_active" } });
      expect((await request(app).post(`/api/instance/admin/runs/${randomUUID()}/cancel`).send({ reason: "stuck run" })).status).toBe(404);
    });
  });

  describe("retry", () => {
    it("retries a failed run as the board does, keeping the failed run's responsible person", async () => {
      const ws = await seedWorkspace();
      const owner = await newUser([], "Owner");
      const run = await addRun(ws, {
        status: "failed", responsibleUserId: owner,
        contextSnapshot: { issueId: ws.task.id, taskKey: "T-1", prompt: PROMPT_SECRET },
      });
      const { app, userId } = await adminApp("operations_admin");
      const res = await request(app).post(`/api/instance/admin/runs/${run.id}/retry`).send({ reason: "transient provider error" });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ runId: expect.any(String) });
      expect(heartbeat.wakeup).toHaveBeenCalledTimes(1);
      const [agentId, opts] = heartbeat.wakeup.mock.calls[0]!;
      expect(agentId).toBe(ws.agent.id);
      expect(opts).toMatchObject({
        failedRunId: run.id, source: "on_demand", triggerDetail: "manual", reason: "retry_failed_run",
        payload: { issueId: ws.task.id, taskKey: "T-1" },
        requestedByActorType: "user", requestedByActorId: userId,
        contextSnapshot: { triggeredBy: "board", responsibleUserId: owner, actorId: userId, forceFreshSession: false },
      });
      expect(JSON.stringify(opts.payload)).not.toContain(PROMPT_SECRET);
      const activity = await db.select().from(activityLog).where(eq(activityLog.entityId, res.body.runId));
      expect(activity.map((row) => row.action)).toContain("heartbeat.invoked");
      const [audit] = await auditRows("admin.run.retry");
      expect(audit).toMatchObject({
        outcome: "succeeded", targetId: run.id, companyId: ws.company.id,
        metadata: { reason: "transient provider error", agentId: ws.agent.id, previousStatus: "failed", newRunId: res.body.runId },
      });
    });

    it("refuses cancelled, chat, active and reassigned runs, with audit rows", async () => {
      const ws = await seedWorkspace();
      const cancelled = await addRun(ws, { status: "cancelled", finishedAt: new Date() });
      const chat = await addRun(ws, { status: "failed", contextSnapshot: { source: "chat:telegram" } });
      const running = await addRun(ws, { status: "running" });
      const reassigned = await addRun(ws, { status: "failed", contextSnapshot: { issueId: ws.task.id } });
      await db.update(issues).set({ assigneeAgentId: null }).where(eq(issues.id, ws.task.id));
      const { app } = await adminApp();

      const expectRefusal = async (runId: string, code: string) => {
        const res = await request(app).post(`/api/instance/admin/runs/${runId}/retry`).send({ reason: "try again" });
        expect(res.status, code).toBe(409);
        expect(res.body).toMatchObject({ details: { code } });
        const detail = await request(app).get(`/api/instance/admin/runs/${runId}`);
        expect(detail.body.canRetry).toBe(false);
        if (code !== "run_active") expect(detail.body.retryBlockedReason).toBe(code);
      };
      await expectRefusal(cancelled.id, "run_not_retryable");
      await expectRefusal(chat.id, "chat_run");
      await expectRefusal(running.id, "run_active");
      await expectRefusal(reassigned.id, "task_reassigned");
      expect(heartbeat.wakeup).not.toHaveBeenCalled();
      const audits = await auditRows("admin.run.retry");
      expect(audits).toHaveLength(4);
      expect(audits.every((row) => row.outcome === "refused")).toBe(true);
    });

    it("refuses a run whose task is a chat conversation", async () => {
      const ws = await seedWorkspace();
      const chatUser = await newUser();
      const [chatTask] = await db.insert(issues).values({
        companyId: ws.company.id, title: "Chat", status: "in_progress", assigneeAgentId: ws.agent.id,
        conversationAgentId: ws.agent.id, conversationUserId: chatUser, conversationState: "active",
      }).returning();
      const run = await addRun(ws, { status: "failed", contextSnapshot: { issueId: chatTask!.id } });
      const { app } = await adminApp();
      const res = await request(app).post(`/api/instance/admin/runs/${run.id}/retry`).send({ reason: "try again" });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ details: { code: "chat_run" } });
    });

    it("refuses a run whose task is already closed", async () => {
      const ws = await seedWorkspace();
      const [closedTask] = await db.insert(issues).values({
        companyId: ws.company.id, title: "Closed", status: "cancelled", assigneeAgentId: ws.agent.id,
      }).returning();
      const run = await addRun(ws, { status: "failed", contextSnapshot: { issueId: closedTask!.id } });
      const { app } = await adminApp();
      const detail = await request(app).get(`/api/instance/admin/runs/${run.id}`);
      expect(detail.body).toMatchObject({ canRetry: false, retryBlockedReason: "task_closed" });
      const res = await request(app).post(`/api/instance/admin/runs/${run.id}/retry`).send({ reason: "try again" });
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ details: { code: "task_closed" } });
      expect(heartbeat.wakeup).not.toHaveBeenCalled();
    });

    it("reports a skipped wakeup", async () => {
      const ws = await seedWorkspace();
      const run = await addRun(ws, { status: "failed" });
      heartbeat.wakeup.mockImplementationOnce(async (_agentId: string, opts: Record<string, unknown>) => {
        (opts.onSkip as (reason: string) => void)("agent_paused");
        return null as never;
      });
      const { app } = await adminApp();
      const res = await request(app).post(`/api/instance/admin/runs/${run.id}/retry`).send({ reason: "try again" });
      expect(res.status).toBe(202);
      expect(res.body).toEqual({ runId: null, skipped: "agent_paused" });
      const [audit] = await auditRows("admin.run.retry");
      expect(audit).toMatchObject({ outcome: "succeeded", metadata: { newRunId: null, skipped: "agent_paused" } });
    });
  });
});
