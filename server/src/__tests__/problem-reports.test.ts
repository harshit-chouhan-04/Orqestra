import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import express from "express";
import { eq } from "drizzle-orm";
import pino from "pino";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  activityLog, authUsers, companies, createDb, goals, instanceAuditEvents, instanceUserRoles, issues, missions, problemReports, projects,
} from "@paperclipai/db";
import {
  instancePermissionsFor, PROBLEM_REPORT_DAILY_LIMIT, PROBLEM_REPORT_RETENTION_DAYS, type InstanceAdminRole,
} from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { createHttpLogger } from "../middleware/logger.js";
import { instanceAdminOverviewRoutes } from "../routes/instance-admin-overview.js";
import { problemReportRoutes } from "../routes/problem-reports.js";
import { problemReportsService } from "../services/problem-reports.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

const ADMIN = "/api/instance/admin/problem-reports";
const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const MESSAGE = "CANARY the result never arrived";
const DAY_MS = 86_400_000;

type Actor = Express.Request["actor"];

describeEmbeddedPostgres("problem reports", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-problem-reports-");
    db = createDb(tempDb.connectionString);
  }, 60_000);
  afterAll(async () => { await tempDb?.cleanup(); });
  beforeEach(async () => {
    await db.delete(problemReports);
    await db.delete(instanceAuditEvents);
  });

  async function newUser(roles: InstanceAdminRole[] = []) {
    const id = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({ id, name: "Person", email: `${id}@example.com`, emailVerified: true, createdAt: now, updatedAt: now });
    if (roles.length) await db.insert(instanceUserRoles).values(roles.map((role) => ({ userId: id, role })));
    return id;
  }
  async function newCompany() {
    const [company] = await db.insert(companies).values({ name: "Acme", issuePrefix: `P${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    return company!.id;
  }
  async function newMission(companyId: string) {
    const [goal] = await db.insert(goals).values({ companyId, title: "Goal" }).returning();
    const [project] = await db.insert(projects).values({ companyId, name: "Project" }).returning();
    const [root] = await db.insert(issues).values({ companyId, title: "Root" }).returning();
    const [mission] = await db.insert(missions).values({
      companyId, goalId: goal!.id, projectId: project!.id, rootIssueId: root!.id, title: "A title", prompt: "A prompt",
      planningBudgetCents: 100, settingsSnapshot: {}, idempotencyKey: randomUUID(), requestFingerprint: "test",
    }).returning();
    return mission!.id;
  }

  const person = (userId: string, companyId: string): Actor => ({
    type: "board", userId, source: "session", userName: "Person", userEmail: null, isInstanceAdmin: false, instanceRoles: [],
    companyIds: [companyId], memberships: [{ companyId, membershipRole: "operator", status: "active" }],
  });
  const staff = (userId: string, role: InstanceAdminRole): Actor => ({
    type: "board", userId, source: "session", userName: "Staff", userEmail: null, isInstanceAdmin: role === "instance_admin",
    instanceRoles: [role], companyIds: [], memberships: [],
  });

  function appAs(actor: Actor, log?: string[]) {
    const app = express();
    app.use(express.json());
    if (log) {
      const stream = new Writable({ write(chunk, _encoding, done) { log.push(chunk.toString()); done(); } });
      app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    }
    app.use((req, _res, next) => { req.actor = actor; next(); });
    app.use("/api", problemReportRoutes(db));
    app.use("/api", instanceAdminOverviewRoutes(db));
    app.use(errorHandler);
    return app;
  }

  async function setup() {
    const [userId, companyId] = [await newUser(), await newCompany()];
    const app = appAs(person(userId, companyId));
    const url = `/api/companies/${companyId}/problem-reports`;
    const send = (body: Record<string, unknown> = {}) => request(app).post(url).send({ kind: "broken", message: MESSAGE, ...body });
    return { userId, companyId, app, url, send };
  }
  async function staffApp(role: InstanceAdminRole = "support_admin") {
    const userId = await newUser([role]);
    return { userId, app: appAs(staff(userId, role)) };
  }

  it("stores a report, logs only its ID, and shows it to its sender", async () => {
    const { userId, companyId, app, url, send } = await setup();
    const missionId = await newMission(companyId);
    const res = await send({ kind: "harmful", missionId, page: "/work/:missionId" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ kind: "harmful", status: "new", message: MESSAGE, missionId, answer: null });
    const [row] = await db.select().from(problemReports);
    expect(row).toMatchObject({ companyId, reporterUserId: userId, page: "/work/:missionId", appVersion: expect.any(String) });

    const [logged] = await db.select().from(activityLog).where(eq(activityLog.companyId, companyId));
    expect(logged).toMatchObject({ action: "problem_report.created", entityId: res.body.id, actorId: userId });
    expect(JSON.stringify(logged)).not.toMatch(/CANARY|harmful/);

    expect((await request(app).get(`${url}/mine`)).body.items).toEqual([res.body]);
  });

  it("removes a pasted key before storing", async () => {
    const { send } = await setup();
    expect((await send({ message: `It fails with my key ${KEY} every time` })).status).toBe(201);
    const [row] = await db.select().from(problemReports);
    expect(row!.message).not.toContain(KEY);
    expect(row!.message).toContain("It fails with my key");
  });

  it("refuses another workspace's request, an outsider, an agent and an invalid body", async () => {
    const { companyId, url, send } = await setup();
    const elsewhere = await newMission(await newCompany());
    expect((await send({ missionId: elsewhere })).status).toBe(404);
    expect((await send({ missionId: randomUUID() })).status).toBe(404);
    expect((await send({ message: "short" })).status).toBe(400);
    expect((await send({ page: "/work/0b6f7a2e" })).status).toBe(400);
    const body = { kind: "broken", message: MESSAGE };
    const outsider = appAs(person(await newUser(), await newCompany()));
    expect((await request(outsider).post(url).send(body)).status).toBe(403);
    expect((await request(outsider).get(`${url}/mine`)).status).toBe(403);
    const agent = appAs({ type: "agent", agentId: randomUUID(), companyId, source: "agent_key" } as Actor);
    expect((await request(agent).post(url).send(body)).status).toBe(403);
    expect((await request(agent).get(`${url}/mine`)).status).toBe(403);
    expect((await request(appAs({ type: "none", source: "none" } as Actor)).post(url).send(body)).status).toBe(401);
    expect(await db.select().from(problemReports)).toHaveLength(0);
  });

  it("hides a report from the other members of the workspace", async () => {
    const { companyId, url, send } = await setup();
    await send();
    const colleague = appAs(person(await newUser(), companyId));
    expect((await request(colleague).get(`${url}/mine`)).body).toEqual({ items: [] });
  });

  it("holds the daily limit when reports arrive together, and frees it after a day", async () => {
    const { userId, companyId, send } = await setup();
    const results = await Promise.all(Array.from({ length: PROBLEM_REPORT_DAILY_LIMIT + 3 }, () => send()));
    expect(results.filter((res) => res.status === 201)).toHaveLength(PROBLEM_REPORT_DAILY_LIMIT);
    const refused = results.filter((res) => res.status === 429);
    expect(refused).toHaveLength(3);
    expect(refused[0]!.body.error).toContain("Try again later");
    expect(refused[0]!.body.code ?? refused[0]!.body.details?.code).toBe("problem_report_limit");
    await db.update(problemReports).set({ createdAt: new Date(Date.now() - DAY_MS - 1000) }).where(eq(problemReports.reporterUserId, userId));
    expect((await send()).status).toBe(201);
    expect(await db.select().from(problemReports).where(eq(problemReports.companyId, companyId))).toHaveLength(PROBLEM_REPORT_DAILY_LIMIT + 1);
  });

  it("keeps the message out of the server log when sending or answering fails", async () => {
    const { userId, companyId, url } = await setup();
    const log: string[] = [];
    const refused = await request(appAs(person(userId, companyId), log)).post(url).send({ kind: "broken", message: MESSAGE, missionId: randomUUID() });
    expect(refused.status).toBe(404);
    const answer = await request(appAs(staff(await newUser(["support_admin"]), "support_admin"), log))
      .patch(`${ADMIN}/${randomUUID()}`).send({ expectedStatus: "new", status: "closed", answer: "CANARY answer" });
    expect(answer.status).toBe(404);
    expect(log.length).toBeGreaterThan(0);
    expect(log.join("")).not.toContain("CANARY");
  });

  it("lets only support roles read, and only support managers change", async () => {
    const { send } = await setup();
    const { id } = (await send()).body;
    const change = { expectedStatus: "new", status: "in_progress" };
    const expected: Record<InstanceAdminRole, [read: number, change: number]> = {
      instance_admin: [200, 200], platform_admin: [200, 200], support_admin: [200, 200],
      operations_admin: [200, 403], finance_admin: [403, 403], analyst: [403, 403],
    };
    for (const [role, [read, write]] of Object.entries(expected) as Array<[InstanceAdminRole, [number, number]]>) {
      await db.update(problemReports).set({ status: "new" });
      const { app } = await staffApp(role);
      for (const path of [`${ADMIN}/summary`, ADMIN, `${ADMIN}/${id}`]) {
        expect([role, path, (await request(app).get(path)).status]).toEqual([role, path, read]);
      }
      expect([role, (await request(app).patch(`${ADMIN}/${id}`).send(change)).status]).toEqual([role, write]);
      expect(instancePermissionsFor([role]).includes("admin.support.read")).toBe(read === 200);
    }
  });

  it("lists reports without message text, filters them and pages", async () => {
    const { companyId, send } = await setup();
    const first = (await send()).body.id;
    const second = (await send({ kind: "billing" })).body.id;
    const other = await setup();
    const third = (await other.send()).body.id;
    await db.update(problemReports).set({ status: "closed", closedAt: new Date(), answer: "CANARY answer" }).where(eq(problemReports.id, first));
    const { app } = await staffApp();
    const list = async (query: Record<string, string> = {}) => (await request(app).get(ADMIN).query(query)).body;
    const ids = (body: { items: Array<{ id: string }> }) => body.items.map((item) => item.id);

    const open = await list();
    expect(ids(open)).toEqual([third, second]);
    expect(open.items[1]).toMatchObject({ kind: "billing", status: "new", companyName: "Acme", reporter: { name: "Person" }, answered: false });
    const all = await list({ status: "all" });
    expect(ids(all)).toEqual([third, second, first]);
    expect(all.items[2].answered).toBe(true);
    expect(JSON.stringify(all)).not.toContain("CANARY");
    expect(ids(await list({ kind: "billing" }))).toEqual([second]);
    expect(ids(await list({ status: "closed" }))).toEqual([first]);
    expect(ids(await list({ companyId, status: "all" }))).toEqual([second, first]);
    expect(ids(await list({ to: new Date(Date.now() - DAY_MS).toISOString() }))).toEqual([]);
    const page = await list({ status: "all", limit: "2" });
    expect(ids(page)).toEqual([third, second]);
    expect(ids(await list({ status: "all", limit: "2", cursor: page.nextCursor }))).toEqual([first]);
    expect((await request(app).get(ADMIN).query({ cursor: "nope" })).status).toBe(400);

    expect((await request(app).get(`${ADMIN}/summary`)).body).toEqual({ new: 2, inProgress: 0, oldestOpenAt: open.items[1].createdAt });
    expect((await request(app).get(`${ADMIN}/not-an-id`)).status).toBe(404);
  });

  it("answers, reopens and audits a report without the text", async () => {
    const sender = await setup();
    const { id } = (await sender.send()).body;
    const { userId, app } = await staffApp();
    const patch = (body: Record<string, unknown>) => request(app).patch(`${ADMIN}/${id}`).send(body);

    expect((await request(app).get(`${ADMIN}/${id}`)).body).toMatchObject({ message: MESSAGE, answer: null });
    expect((await patch({ expectedStatus: "new", status: "in_progress", answer: "Too early" })).status).toBe(400);
    expect((await patch({ expectedStatus: "new", status: "new" })).status).toBe(400);
    expect((await patch({ expectedStatus: "new", status: "in_progress" })).body.status).toBe("in_progress");
    const closed = await patch({ expectedStatus: "in_progress", status: "closed", answer: "CANARY fixed now" });
    expect(closed.body).toMatchObject({ status: "closed", answer: "CANARY fixed now", closedAt: expect.any(String) });

    const mine = await request(sender.app).get(`${sender.url}/mine`);
    expect(mine.body.items[0]).toMatchObject({ status: "closed", answer: "CANARY fixed now" });
    expect(mine.text).not.toContain(userId);

    // Reopening keeps the answer, and closing without one does not remove it.
    expect((await patch({ expectedStatus: "closed", status: "in_progress" })).body).toMatchObject({ closedAt: null, answer: "CANARY fixed now" });
    expect((await patch({ expectedStatus: "in_progress", status: "closed" })).body.answer).toBe("CANARY fixed now");

    const audit = await db.select().from(instanceAuditEvents).orderBy(instanceAuditEvents.createdAt);
    expect(audit.map((row) => row.metadata)).toEqual([
      { from: "new", to: "in_progress", answered: false }, { from: "in_progress", to: "closed", answered: true },
      { from: "closed", to: "in_progress", answered: false }, { from: "in_progress", to: "closed", answered: false },
    ]);
    expect(audit[0]).toMatchObject({ action: "admin.problem_report.update", actorId: userId, targetId: id, companyId: sender.companyId });
    expect(JSON.stringify(audit)).not.toContain("CANARY");
  });

  it("gives one of two staff changes from the same status a 409", async () => {
    const { send } = await setup();
    const { id } = (await send()).body;
    const { app } = await staffApp();
    const close = (answer: string) => request(app).patch(`${ADMIN}/${id}`).send({ expectedStatus: "new", status: "closed", answer });
    const results = await Promise.all([close("One"), close("Two")]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(await db.select().from(instanceAuditEvents)).toHaveLength(1);
  });

  it("counts new reports for the overview and safety pages, or null without permission", async () => {
    const { send } = await setup();
    await send();
    const support = (await staffApp("support_admin")).app;
    const analyst = (await staffApp("analyst")).app;
    const counts = async (app: express.Express) => [
      (await request(app).get("/api/instance/admin/overview")).body.attention.newProblemReports,
      (await request(app).get("/api/instance/admin/safety/summary")).body.newProblemReports,
    ];
    expect(await counts(support)).toEqual([1, 1]);
    expect(await counts(analyst)).toEqual([null, null]);
  });

  it("deletes reports with the workspace, unlinks a deleted request, and prunes only old closed ones", async () => {
    const service = problemReportsService(db);
    const { companyId, send } = await setup();
    const missionId = await newMission(companyId);
    const linked = (await send({ missionId })).body.id;
    const expired = (await send()).body.id;
    const recent = (await send()).body.id;
    await db.delete(missions).where(eq(missions.id, missionId));
    expect((await db.select().from(problemReports).where(eq(problemReports.id, linked)))[0]!.missionId).toBeNull();

    expect(await service.nextPruneAt()).toBeNull();
    const now = Date.now();
    const closedAt = new Date(now - PROBLEM_REPORT_RETENTION_DAYS * DAY_MS - 1000);
    // An open report is kept whatever its age.
    await db.update(problemReports).set({ createdAt: new Date(0) }).where(eq(problemReports.id, linked));
    await db.update(problemReports).set({ status: "closed", closedAt }).where(eq(problemReports.id, expired));
    await db.update(problemReports).set({ status: "closed", closedAt: new Date(now) }).where(eq(problemReports.id, recent));
    expect(await service.nextPruneAt()).toBe(closedAt.getTime() + PROBLEM_REPORT_RETENTION_DAYS * DAY_MS);
    expect(await service.prune(new Date(now))).toBe(1);
    expect((await db.select().from(problemReports)).map((row) => row.id).sort()).toEqual([linked, recent].sort());

    const bare = await setup();
    await bare.send();
    await db.delete(activityLog).where(eq(activityLog.companyId, bare.companyId));
    await db.delete(companies).where(eq(companies.id, bare.companyId));
    expect(await db.select().from(problemReports).where(eq(problemReports.companyId, bare.companyId))).toHaveLength(0);
  });
});
