import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  authAccounts,
  authSessions,
  authUsers,
  boardApiKeys,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  creditLedgerEntries,
  goals,
  heartbeatRuns,
  instanceAuditEvents,
  instanceUserRoles,
  issues,
  missions,
  paymentOrders,
  projects,
} from "@paperclipai/db";
import type { InstanceAdminRole } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildAccountSessionHooks } from "../auth/better-auth.js";
import { errorHandler } from "../middleware/index.js";
import { actorMiddleware } from "../middleware/auth.js";
import { instanceAdminRoutes } from "../routes/instance-admin.js";
import { instanceAdminPeopleRoutes } from "../routes/instance-admin-people.js";
import { escapeLikePattern, summarizeUserAgent } from "../services/admin-people.js";
import { createLastActiveTracker } from "../services/user-accounts.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const MAC_CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

describe("admin people helpers", () => {
  it("summarizes a user agent into browser and OS only", () => {
    expect(summarizeUserAgent(MAC_CHROME)).toBe("Chrome on macOS");
    expect(summarizeUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"))
      .toBe("Safari on iOS");
    expect(summarizeUserAgent("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe("Firefox on Windows");
    expect(summarizeUserAgent("Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/131 Safari/537.36 Edg/131.0")).toBe("Edge on Windows");
    expect(summarizeUserAgent("curl/8.4.0")).toBe("curl");
    expect(summarizeUserAgent("something odd")).toBe("Unknown device");
    expect(summarizeUserAgent(null)).toBeNull();
  });

  it("escapes LIKE wildcards", () => {
    expect(escapeLikePattern("50%_off\\")).toBe("50\\%\\_off\\\\");
  });
});

describeEmbeddedPostgres("Admin Console people and workspaces", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-instance-admin-people-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await db.delete(instanceAuditEvents);
    await db.delete(instanceUserRoles);
  });

  let userSeq = 0;
  async function newUser(roles: InstanceAdminRole[] = [], opts: { name?: string; email?: string; createdAt?: Date } = {}) {
    const id = `user-${randomUUID()}`;
    const createdAt = opts.createdAt ?? new Date(Date.now() - 1000 + userSeq++);
    await db.insert(authUsers).values({
      id, name: opts.name ?? "Person", email: opts.email ?? `${id}@example.com`, emailVerified: true, createdAt, updatedAt: createdAt,
    });
    if (roles.length) await db.insert(instanceUserRoles).values(roles.map((role) => ({ userId: id, role })));
    return id;
  }

  function sessionActor(userId: string, roles: InstanceAdminRole[], sessionId?: string): Express.Request["actor"] {
    return {
      type: "board", userId, source: "session", userName: "Admin", userEmail: null, sessionId,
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
    app.use("/api", instanceAdminRoutes(db));
    app.use("/api", instanceAdminPeopleRoutes(db));
    app.use(errorHandler);
    return app;
  }

  /** The real auth middleware, with Better Auth's session lookup stubbed to a fixed session. */
  function appWithSession(userId: string, sessionId = `sess-${randomUUID()}`) {
    const app = express();
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async () => ({ session: { id: sessionId, userId }, user: { id: userId, name: "Person", email: null } }),
    }));
    app.get("/api/whoami", (req, res) => res.json({ type: req.actor.type, userId: req.actor.userId ?? null }));
    app.use(errorHandler);
    return app;
  }

  async function auditRows(action: string) {
    return (await db.select().from(instanceAuditEvents)).filter((row) => row.action === action);
  }

  async function newCompany(opts: { personalOwnerUserId?: string; teamCreatorUserId?: string; status?: string; pauseReason?: string | null } = {}) {
    const [company] = await db.insert(companies).values({
      name: `W ${randomUUID().slice(0, 4)}`,
      issuePrefix: `W${randomUUID().slice(0, 6).toUpperCase().replace(/-/g, "X")}`,
      personalOwnerUserId: opts.personalOwnerUserId ?? null,
      teamCreatorUserId: opts.teamCreatorUserId ?? null,
      status: opts.status ?? "active",
      pauseReason: opts.pauseReason ?? null,
      pausedAt: opts.status === "paused" ? new Date() : null,
    }).returning();
    return company!;
  }

  async function addMember(companyId: string, userId: string, membershipRole = "member") {
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole, status: "active" });
  }

  async function addMission(companyId: string, createdByUserId: string, phase = "executing") {
    const goalId = randomUUID();
    const projectId = randomUUID();
    const rootIssueId = randomUUID();
    await db.insert(goals).values({ id: goalId, companyId, title: "Goal" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Project", status: "in_progress" });
    await db.insert(issues).values({ id: rootIssueId, companyId, projectId, goalId, title: "Root", status: "todo", scope: "agent", originKind: "mission_root" });
    await db.insert(missions).values({
      companyId, goalId, projectId, rootIssueId, title: "M", prompt: "secret prompt text", phase, createdByUserId,
      planningBudgetCents: 100, settingsSnapshot: {}, idempotencyKey: randomUUID(), requestFingerprint: "f",
    });
  }

  describe("permission matrix", () => {
    it("lets a Support Admin read people but not suspend anyone", async () => {
      const supportId = await newUser(["support_admin"]);
      const target = await newUser();
      const company = await newCompany();
      const app = appAs(sessionActor(supportId, ["support_admin"]));
      expect((await request(app).get("/api/instance/admin/people/summary")).status).toBe(200);
      expect((await request(app).get("/api/instance/admin/users")).status).toBe(200);
      expect((await request(app).get(`/api/instance/admin/users/${target}`)).status).toBe(200);
      expect((await request(app).get(`/api/instance/admin/workspaces/${company.id}`)).status).toBe(200);
      const suspend = await request(app).post(`/api/instance/admin/users/${target}/suspend`).send({ reason: "abuse report" });
      expect(suspend.status).toBe(403);
      expect(suspend.body).toMatchObject({ details: { code: "instance_permission_required", permission: "admin.users.suspend" } });
      expect((await request(app).post(`/api/instance/admin/workspaces/${company.id}/suspend`).send({ reason: "abuse report" })).status).toBe(403);
    });

    it("lets an Operations Admin suspend workspaces but not people", async () => {
      const opsId = await newUser(["operations_admin"]);
      const target = await newUser();
      const company = await newCompany();
      const app = appAs(sessionActor(opsId, ["operations_admin"]));
      expect((await request(app).post(`/api/instance/admin/users/${target}/suspend`).send({ reason: "abuse report" })).status).toBe(403);
      const ws = await request(app).post(`/api/instance/admin/workspaces/${company.id}/suspend`).send({ reason: "abuse report" });
      expect(ws.status).toBe(200);
      expect(ws.body).toMatchObject({ status: "paused", pauseReason: "admin" });
    });

    it("keeps an Analyst out of the user directory", async () => {
      const analystId = await newUser(["analyst"]);
      const target = await newUser();
      const app = appAs(sessionActor(analystId, ["analyst"]));
      expect((await request(app).get("/api/instance/admin/people/summary")).status).toBe(403);
      expect((await request(app).get("/api/instance/admin/users")).status).toBe(403);
      expect((await request(app).get(`/api/instance/admin/users/${target}`)).status).toBe(403);
    });

    it("refuses a person with no admin role", async () => {
      const plainId = await newUser();
      expect((await request(appAs(sessionActor(plainId, []))).get("/api/instance/admin/users")).status).toBe(403);
    });
  });

  describe("user directory", () => {
    it("searches name and email case-insensitively, treats wildcards literally, filters by status and pages newest first", async () => {
      const adminId = await newUser(["instance_admin"]);
      const tag = randomUUID().slice(0, 8);
      const base = Date.now() - 60_000;
      const ada = await newUser([], { name: `Ada ${tag}`, email: `ada-${tag}@example.com`, createdAt: new Date(base + 1) });
      const bob = await newUser([], { name: "Bob", email: `bob-${tag}@EXAMPLE.com`, createdAt: new Date(base + 2) });
      const pct = await newUser([], { name: `100% ${tag}`, createdAt: new Date(base + 3) });
      await db.update(authUsers).set({ suspendedAt: new Date(), suspensionReason: "test" }).where(eq(authUsers.id, bob));
      await db.insert(authAccounts).values({
        id: randomUUID(), accountId: ada, providerId: "credential", userId: ada, createdAt: new Date(), updatedAt: new Date(),
      });
      const company = await newCompany();
      await addMember(company.id, ada);
      const app = appAs(sessionActor(adminId, ["instance_admin"]));

      const all = await request(app).get("/api/instance/admin/users").query({ query: tag.toUpperCase() });
      expect(all.status).toBe(200);
      expect(all.body.items.map((row: { id: string }) => row.id)).toEqual([pct, bob, ada]);
      const adaRow = all.body.items.find((row: { id: string }) => row.id === ada);
      expect(adaRow).toMatchObject({ status: "active", workspaceCount: 1, signInMethods: ["credential"], instanceRoles: [], lastActiveAt: null });

      const wildcard = await request(app).get("/api/instance/admin/users").query({ query: `0% ${tag}` });
      expect(wildcard.body.items.map((row: { id: string }) => row.id)).toEqual([pct]);
      const underscore = await request(app).get("/api/instance/admin/users").query({ query: "_" });
      expect(underscore.body.items).toEqual([]);

      const suspended = await request(app).get("/api/instance/admin/users").query({ query: tag, status: "suspended" });
      expect(suspended.body.items.map((row: { id: string }) => row.id)).toEqual([bob]);
      const active = await request(app).get("/api/instance/admin/users").query({ query: tag, status: "active" });
      expect(active.body.items.map((row: { id: string }) => row.id)).toEqual([pct, ada]);

      const page1 = await request(app).get("/api/instance/admin/users").query({ query: tag, limit: 2 });
      expect(page1.body.items.map((row: { id: string }) => row.id)).toEqual([pct, bob]);
      expect(page1.body.nextCursor).toEqual(expect.any(String));
      const page2 = await request(app).get("/api/instance/admin/users").query({ query: tag, limit: 2, cursor: page1.body.nextCursor });
      expect(page2.body.items.map((row: { id: string }) => row.id)).toEqual([ada]);
      expect(page2.body.nextCursor).toBeNull();

      expect((await request(app).get("/api/instance/admin/users").query({ cursor: "nope" })).status).toBe(400);
      expect((await request(app).get("/api/instance/admin/users").query({ bogus: "1" })).status).toBe(400);
    });

    it("summarizes people with activity tracking", async () => {
      const adminId = await newUser(["instance_admin"]);
      const active = await newUser();
      await db.update(authUsers).set({ lastActiveAt: new Date(Date.now() - 3_600_000) }).where(eq(authUsers.id, active));
      const res = await request(appAs(sessionActor(adminId, ["instance_admin"]))).get("/api/instance/admin/people/summary");
      expect(res.status).toBe(200);
      expect(res.body.totalUsers).toBeGreaterThanOrEqual(2);
      expect(res.body.activeUsers1d).toBeGreaterThanOrEqual(1);
      expect(res.body.activityTrackedSince).toEqual(expect.any(String));
    });

    it("returns a detail with workspaces, counts and sessions but no IP address or token", async () => {
      const adminId = await newUser(["instance_admin"]);
      const userId = await newUser([], { name: "Dana" });
      const personal = await newCompany({ personalOwnerUserId: userId });
      await addMember(personal.id, userId, "owner");
      const team = await newCompany({ teamCreatorUserId: adminId });
      await addMember(team.id, userId, "member");
      await addMission(personal.id, userId);
      await db.insert(costEvents).values({
        companyId: personal.id, usageKind: "chat", provider: "openrouter", model: "m", costCents: 123.4, occurredAt: new Date(), responsibleUserId: userId,
      });
      await db.insert(paymentOrders).values([
        { companyId: personal.id, createdByUserId: userId, packId: "p", packName: "P", credits: 100, amountMinor: 50000, currency: "INR",
          provider: "razorpay", providerOrderId: `o-${randomUUID()}`, status: "paid", paidAt: new Date() },
        { companyId: personal.id, createdByUserId: userId, packId: "p", packName: "P", credits: 100, amountMinor: 50000, currency: "INR",
          provider: "razorpay", providerOrderId: `o-${randomUUID()}`, status: "created" },
        // A purchase in a workspace they only belong to is the owner's, not theirs.
        { companyId: team.id, createdByUserId: userId, packId: "p", packName: "P", credits: 100, amountMinor: 70000, currency: "INR",
          provider: "razorpay", providerOrderId: `o-${randomUUID()}`, status: "paid", paidAt: new Date() },
      ]);
      const secretToken = `tok-${randomUUID()}`;
      await db.insert(authSessions).values([
        { id: "s-current", token: secretToken, userId, ipAddress: "203.0.113.77", userAgent: MAC_CHROME,
          expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date(), updatedAt: new Date() },
        { id: "s-expired", token: `${secretToken}-old`, userId, ipAddress: "203.0.113.78", userAgent: MAC_CHROME,
          expiresAt: new Date(Date.now() - 1000), createdAt: new Date(Date.now() - 2 * 86_400_000), updatedAt: new Date() },
      ]);

      const res = await request(appAs(sessionActor(adminId, ["instance_admin"], "s-current"))).get(`/api/instance/admin/users/${userId}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        id: userId, name: "Dana", status: "active", suspension: null, requestsCreated30d: 1, aiCostCents30d: 123,
        creditPurchases: { count: 1, amountMinor: 50000, currency: "INR" },
      });
      const kinds = Object.fromEntries(res.body.workspaces.map((w: { companyId: string; kind: string }) => [w.companyId, w.kind]));
      expect(kinds).toEqual({ [personal.id]: "personal", [team.id]: "team" });
      expect(res.body.sessions).toEqual([expect.objectContaining({ id: "s-current", device: "Chrome on macOS", current: true })]);
      expect(Object.keys(res.body.sessions[0]).sort()).toEqual(["createdAt", "current", "device", "expiresAt", "id", "updatedAt"]);
      const raw = JSON.stringify(res.body);
      expect(raw).not.toContain("203.0.113");
      expect(raw).not.toContain(secretToken);
      expect(raw).not.toContain("secret prompt text");
      expect(raw).not.toMatch(/ipAddress|token|userAgent/);

      expect((await request(appAs(sessionActor(adminId, ["instance_admin"]))).get("/api/instance/admin/users/nobody")).status).toBe(404);
    });
  });

  describe("account suspension", () => {
    it("suspends: revokes sessions and keys, the middleware returns 401 account_suspended, and sign-in is refused", async () => {
      const adminId = await newUser(["instance_admin"]);
      const userId = await newUser();
      await db.insert(authSessions).values({
        id: `s-${randomUUID()}`, token: `t-${randomUUID()}`, userId, expiresAt: new Date(Date.now() + 86_400_000), createdAt: new Date(), updatedAt: new Date(),
      });
      await db.insert(boardApiKeys).values({ userId, name: "cli", keyHash: `h-${randomUUID()}` });

      // Signed in and recognised before suspension.
      const before = await request(appWithSession(userId)).get("/api/whoami");
      expect(before.body).toMatchObject({ type: "board", userId });

      const app = appAs(sessionActor(adminId, ["instance_admin"]));
      const res = await request(app).post(`/api/instance/admin/users/${userId}/suspend`).send({ reason: "Fraudulent payments" });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: "suspended",
        suspension: { reason: "Fraudulent payments", suspendedBy: { id: adminId, name: "Person" } },
        sessions: [],
      });
      expect(await db.select().from(authSessions).where(eq(authSessions.userId, userId))).toEqual([]);
      const [key] = await db.select().from(boardApiKeys).where(eq(boardApiKeys.userId, userId));
      expect(key!.revokedAt).toBeInstanceOf(Date);
      const [audit] = await auditRows("admin.user.suspended");
      expect(audit).toMatchObject({ outcome: "succeeded", actorId: adminId, targetId: userId, metadata: { reason: "Fraudulent payments", sessionsRevoked: 1, keysRevoked: 1 } });

      // A session that survived revocation (or a cached one) is unauthenticated.
      const after = await request(appWithSession(userId)).get("/api/whoami");
      expect(after.status).toBe(401);
      expect(after.body).toMatchObject({ error: "This account is suspended. Contact support.", details: { code: "account_suspended" } });

      // Better Auth's session hook refuses a new sign-in.
      const hooks = buildAccountSessionHooks(db);
      await expect(hooks.beforeSessionCreate({ userId })).rejects.toMatchObject({
        body: expect.objectContaining({ code: "account_suspended", message: "This account is suspended. Contact support." }),
      });

      const again = await request(app).post(`/api/instance/admin/users/${userId}/suspend`).send({ reason: "again please" });
      expect(again.status).toBe(409);
      expect(again.body.details).toMatchObject({ code: "already_suspended" });

      // Unsuspend: sign-in allowed again.
      const lifted = await request(app).post(`/api/instance/admin/users/${userId}/unsuspend`).send({ reason: "Appeal accepted" });
      expect(lifted.status).toBe(200);
      expect(lifted.body).toMatchObject({ status: "active", suspension: null });
      await expect(hooks.beforeSessionCreate({ userId })).resolves.toBeUndefined();
      expect((await request(appWithSession(userId)).get("/api/whoami")).body).toMatchObject({ type: "board", userId });
      const [unsuspended] = await auditRows("admin.user.unsuspended");
      expect(unsuspended).toMatchObject({ outcome: "succeeded", metadata: { reason: "Appeal accepted", previousReason: "Fraudulent payments" } });
      const notSuspended = await request(app).post(`/api/instance/admin/users/${userId}/unsuspend`).send({ reason: "Appeal accepted" });
      expect(notSuspended.status).toBe(409);
      expect(notSuspended.body.details).toMatchObject({ code: "not_suspended" });
    });

    it("refuses self-suspension, a Super Admin target for a non-Super Admin, and the last active Super Admin, with audit rows", async () => {
      const superA = await newUser(["instance_admin"]);
      const platform = await newUser(["platform_admin"]);

      const self = await request(appAs(sessionActor(superA, ["instance_admin"])))
        .post(`/api/instance/admin/users/${superA}/suspend`).send({ reason: "testing self" });
      expect(self.status).toBe(409);
      expect(self.body.details).toMatchObject({ code: "self_suspension" });

      const bySub = await request(appAs(sessionActor(platform, ["platform_admin"])))
        .post(`/api/instance/admin/users/${superA}/suspend`).send({ reason: "testing target" });
      expect(bySub.status).toBe(409);
      expect(bySub.body.details).toMatchObject({ code: "super_admin_target" });

      // A local trusted board is a Super Admin with no user row; superA is the only active one.
      const local = await request(appAs({ type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true }))
        .post(`/api/instance/admin/users/${superA}/suspend`).send({ reason: "testing last" });
      expect(local.status).toBe(409);
      expect(local.body.details).toMatchObject({ code: "last_super_admin" });

      const refused = (await auditRows("admin.user.suspended")).filter((row) => row.outcome === "refused");
      expect(refused.map((row) => (row.metadata as { refusal: string }).refusal).sort())
        .toEqual(["last_super_admin", "self_suspension", "super_admin_target"]);
      expect((await db.select().from(authUsers).where(eq(authUsers.id, superA)))[0]!.suspendedAt).toBeNull();

      // With a second active Super Admin, a Super Admin may suspend another.
      const superB = await newUser(["instance_admin"]);
      const ok = await request(appAs(sessionActor(superB, ["instance_admin"])))
        .post(`/api/instance/admin/users/${superA}/suspend`).send({ reason: "account compromised" });
      expect(ok.status).toBe(200);
      // superB is now the last active Super Admin.
      const last = await request(appAs({ type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true }))
        .post(`/api/instance/admin/users/${superB}/suspend`).send({ reason: "testing last" });
      expect(last.body.details).toMatchObject({ code: "last_super_admin" });
    });

    it("returns 404 for an unknown user and 400 for a missing reason", async () => {
      const adminId = await newUser(["instance_admin"]);
      const app = appAs(sessionActor(adminId, ["instance_admin"]));
      expect((await request(app).post("/api/instance/admin/users/nobody/suspend").send({ reason: "no one here" })).status).toBe(404);
      expect((await request(app).post(`/api/instance/admin/users/${adminId}/suspend`).send({})).status).toBe(400);
    });
  });

  describe("last active", () => {
    it("writes at most once an hour per user from session requests", async () => {
      const userId = await newUser();
      const app = appWithSession(userId);
      const read = async () => (await db.select({ at: authUsers.lastActiveAt }).from(authUsers).where(eq(authUsers.id, userId)))[0]!.at;

      expect((await request(app).get("/api/whoami")).status).toBe(200);
      await vi.waitFor(async () => expect(await read()).toBeInstanceOf(Date));

      // Even with a stale stored value, the same process does not write again within the hour.
      const stale = new Date(Date.now() - 2 * 3_600_000);
      await db.update(authUsers).set({ lastActiveAt: stale }).where(eq(authUsers.id, userId));
      expect((await request(app).get("/api/whoami")).status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect((await read())!.getTime()).toBe(stale.getTime());

      // Another process (a fresh throttle) writes the stale value.
      expect((await request(appWithSession(userId)).get("/api/whoami")).status).toBe(200);
      await vi.waitFor(async () => expect((await read())!.getTime()).toBeGreaterThan(stale.getTime()));

      // The SQL guard: a fresh throttle that did not read the row still writes nothing within the hour.
      const recent = await read();
      await createLastActiveTracker(db).touch(userId);
      expect((await read())!.getTime()).toBe(recent!.getTime());
    });
  });

  describe("workspaces", () => {
    it("returns workspace detail without content", async () => {
      const adminId = await newUser(["instance_admin"]);
      const owner = await newUser([], { name: "Owner" });
      const member = await newUser([], { name: "Member" });
      await db.update(authUsers).set({ suspendedAt: new Date() }).where(eq(authUsers.id, member));
      const company = await newCompany();
      await addMember(company.id, owner, "owner");
      await addMember(company.id, member, "member");
      await addMission(company.id, owner, "executing");
      await addMission(company.id, owner, "completed");
      const [agent] = await db.insert(agents).values({ companyId: company.id, name: "Worker" }).returning();
      await db.insert(heartbeatRuns).values([
        { companyId: company.id, agentId: agent!.id, status: "succeeded" },
        { companyId: company.id, agentId: agent!.id, status: "failed" },
        { companyId: company.id, agentId: agent!.id, status: "succeeded" },
      ]);
      await db.insert(costEvents).values({ companyId: company.id, usageKind: "chat", provider: "openrouter", model: "m", costCents: 250, occurredAt: new Date() });
      await db.insert(creditLedgerEntries).values({ companyId: company.id, kind: "grant", amountMicro: 5_000_000n, idempotencyKey: randomUUID(), note: "Welcome" });
      await db.insert(paymentOrders).values({ companyId: company.id, createdByUserId: owner, packId: "p", packName: "P", credits: 100,
        amountMinor: 50000, currency: "INR", provider: "razorpay", providerOrderId: `o-${randomUUID()}`, status: "paid", paidAt: new Date() });

      const res = await request(appAs(sessionActor(adminId, ["instance_admin"]))).get(`/api/instance/admin/workspaces/${company.id}`);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        companyId: company.id, kind: "company", status: "active", pauseReason: null,
        owner: { userId: owner, name: "Owner" },
        balanceMicro: "5000000",
        requestsByPhase: { executing: 1, completed: 1 },
        agentCount: 1,
        runs30d: { succeeded: 2, failed: 1 },
        aiCostCents30d: 250,
        recentLedger: [expect.objectContaining({ kind: "grant", amountMicro: "5000000", note: "Welcome" })],
        orders: [expect.objectContaining({ status: "paid", credits: 100, amountMinor: 50000, currency: "INR" })],
      });
      expect(res.body.members).toEqual([
        expect.objectContaining({ userId: owner, membershipRole: "owner", userStatus: "active" }),
        expect.objectContaining({ userId: member, membershipRole: "member", userStatus: "suspended" }),
      ]);
      expect(JSON.stringify(res.body)).not.toContain("secret prompt text");
      expect((await request(appAs(sessionActor(adminId, ["instance_admin"]))).get(`/api/instance/admin/workspaces/${randomUUID()}`)).status).toBe(404);
      expect((await request(appAs(sessionActor(adminId, ["instance_admin"]))).get("/api/instance/admin/workspaces/not-a-uuid")).status).toBe(404);
    });

    it("suspends and resumes through the company pause path, and refuses a workspace paused for another reason", async () => {
      const adminId = await newUser(["instance_admin"]);
      const company = await newCompany();
      const app = appAs(sessionActor(adminId, ["instance_admin"]));

      const suspended = await request(app).post(`/api/instance/admin/workspaces/${company.id}/suspend`).send({ reason: "Spam campaign" });
      expect(suspended.status).toBe(200);
      expect(suspended.body).toMatchObject({ status: "paused", pauseReason: "admin", pausedAt: expect.any(String) });
      const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, company.id));
      expect(activity).toEqual([expect.objectContaining({ action: "company.updated", actorId: adminId,
        details: expect.objectContaining({ status: "paused", pauseReason: "admin" }) })]);
      expect(await auditRows("admin.workspace.suspended")).toEqual([
        expect.objectContaining({ outcome: "succeeded", companyId: company.id, metadata: { reason: "Spam campaign" } }),
      ]);

      const twice = await request(app).post(`/api/instance/admin/workspaces/${company.id}/suspend`).send({ reason: "Spam campaign" });
      expect(twice.status).toBe(409);
      expect(twice.body.details).toMatchObject({ code: "already_suspended" });

      const resumed = await request(app).post(`/api/instance/admin/workspaces/${company.id}/unsuspend`).send({ reason: "Cleaned up" });
      expect(resumed.status).toBe(200);
      expect(resumed.body).toMatchObject({ status: "active", pauseReason: null, pausedAt: null });
      expect(await auditRows("admin.workspace.unsuspended")).toEqual([expect.objectContaining({ outcome: "succeeded" })]);

      const budget = await newCompany({ status: "paused", pauseReason: "budget" });
      const refused = await request(app).post(`/api/instance/admin/workspaces/${budget.id}/suspend`).send({ reason: "Spam campaign" });
      expect(refused.status).toBe(409);
      expect(refused.body.details).toMatchObject({ code: "already_paused", pauseReason: "budget" });
      const notAdmin = await request(app).post(`/api/instance/admin/workspaces/${budget.id}/unsuspend`).send({ reason: "Cleaned up" });
      expect(notAdmin.status).toBe(409);
      expect(notAdmin.body.details).toMatchObject({ code: "not_admin_suspended" });
      expect((await db.select().from(companies).where(eq(companies.id, budget.id)))[0]).toMatchObject({ status: "paused", pauseReason: "budget" });

      const archived = await newCompany({ status: "archived" });
      const archivedRes = await request(app).post(`/api/instance/admin/workspaces/${archived.id}/suspend`).send({ reason: "Spam campaign" });
      expect(archivedRes.body.details).toMatchObject({ code: "workspace_archived" });

      const refusals = (await auditRows("admin.workspace.suspended")).filter((row) => row.outcome === "refused");
      expect(refusals.map((row) => (row.metadata as { refusal: string }).refusal).sort())
        .toEqual(["already_paused", "already_suspended", "workspace_archived"]);
    });
  });
});
