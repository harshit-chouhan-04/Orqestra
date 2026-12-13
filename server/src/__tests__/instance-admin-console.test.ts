import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { authUsers, companies, createDb, instanceAuditEvents, instanceUserRoles } from "@paperclipai/db";
import { INSTANCE_PERMISSIONS, type InstanceAdminRole } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { accessRoutes } from "../routes/access.js";
import { billingRoutes } from "../routes/billing.js";
import { creditRoutes } from "../routes/credits.js";
import { instanceAdminRoutes } from "../routes/instance-admin.js";
import { instanceSettingsRoutes } from "../routes/instance-settings.js";
import { instanceWorkspaceRoutes } from "../routes/instance-workspaces.js";
import { hashAuditValue, instanceAuditService, recordInstanceAuditEvent } from "../services/instance-audit.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("Admin Console roles and instance audit", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-instance-admin-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await db.delete(instanceAuditEvents);
    await db.delete(instanceUserRoles);
  });

  async function newUser(roles: InstanceAdminRole[] = [], name = "Person") {
    const id = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({ id, name, email: `${id}@example.com`, emailVerified: true, createdAt: now, updatedAt: now });
    if (roles.length) await db.insert(instanceUserRoles).values(roles.map((role) => ({ userId: id, role })));
    return id;
  }

  /** A session actor as the auth middleware builds it. */
  function sessionActor(userId: string, roles: InstanceAdminRole[]): Express.Request["actor"] {
    return {
      type: "board", userId, source: "session", userName: "Person", userEmail: null,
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
    app.use("/api", instanceWorkspaceRoutes(db));
    app.use("/api", billingRoutes(db, { provider: null }));
    app.use("/api", creditRoutes(db));
    app.use("/api", instanceSettingsRoutes(db));
    app.use("/api", accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    app.use(errorHandler);
    return app;
  }

  async function auditRows(action?: string) {
    const rows = await db.select().from(instanceAuditEvents);
    return action ? rows.filter((row) => row.action === action) : rows;
  }

  describe("permission matrix", () => {
    it("gives a Super Admin every permission, and local trusted counts as Super Admin", async () => {
      const superId = await newUser(["instance_admin"]);
      const me = await request(appAs(sessionActor(superId, ["instance_admin"]))).get("/api/instance/admin/me");
      expect(me.status).toBe(200);
      expect(me.body).toEqual({ userId: superId, roles: ["instance_admin"], permissions: [...INSTANCE_PERMISSIONS] });

      const local = await request(appAs({ type: "board", userId: "local-board", source: "local_implicit", isInstanceAdmin: true }))
        .get("/api/instance/admin/me");
      expect(local.body.roles).toEqual(["instance_admin"]);

      const app = appAs(sessionActor(superId, ["instance_admin"]));
      for (const path of ["/api/instance/admin/roles", "/api/instance/admin/audit", "/api/instance/workspaces", "/api/instance/billing", "/api/instance/credit-orders"]) {
        expect((await request(app).get(path)).status, path).toBe(200);
      }
    });

    it("lets a Finance Admin read billing but not manage roles or flags", async () => {
      const financeId = await newUser(["finance_admin"]);
      const app = appAs(sessionActor(financeId, ["finance_admin"]));
      const me = await request(app).get("/api/instance/admin/me");
      expect(me.status).toBe(200);
      expect(me.body.roles).toEqual(["finance_admin"]);
      expect(me.body.permissions).toContain("admin.billing.refund");
      expect(me.body.permissions).not.toContain("admin.roles.manage");

      expect((await request(app).get("/api/instance/billing")).status).toBe(200);
      expect((await request(app).get("/api/instance/credit-orders")).status).toBe(200);
      expect((await request(app).get("/api/instance/credit-subscriptions")).status).toBe(200);
      expect((await request(app).get("/api/instance/payment-events/flagged")).status).toBe(200);
      expect((await request(app).get("/api/instance/workspaces")).status).toBe(200);
      expect((await request(app).get("/api/instance/admin/audit")).status).toBe(200);

      const target = await newUser();
      const roles = await request(app).put(`/api/instance/admin/users/${target}/roles`).send({ roles: ["analyst"], reason: "try it" });
      expect(roles.status).toBe(403);
      expect(roles.body).toMatchObject({ details: { code: "instance_permission_required", permission: "admin.roles.manage" } });
      expect((await request(app).get("/api/instance/admin/roles")).status).toBe(403);
      expect((await request(app).patch("/api/instance/settings/experimental").send({})).status).toBe(403);
      expect((await request(app).patch("/api/instance/settings/general").send({})).status).toBe(403);
      // A finance role never becomes Super Admin.
      expect((await request(app).post(`/api/admin/users/${target}/promote-instance-admin`)).status).toBe(403);
    });

    it("keeps an Analyst read-only", async () => {
      const analystId = await newUser(["analyst"]);
      const app = appAs(sessionActor(analystId, ["analyst"]));
      expect((await request(app).get("/api/instance/workspaces")).status).toBe(200);
      expect((await request(app).get("/api/instance/billing")).status).toBe(200);
      expect((await request(app).get("/api/instance/admin/audit")).status).toBe(403);
      expect((await request(app).post(`/api/instance/credit-orders/${randomUUID()}/refund`).send({ note: "x" })).status).toBe(403);
      const [company] = await db.insert(companies).values({ name: "W", issuePrefix: `W${randomUUID().slice(0, 5).toUpperCase()}` }).returning();
      expect((await request(app).post(`/api/companies/${company!.id}/credits/adjustments`).send({ amountCredits: 5, note: "gift" })).status).toBe(403);
      expect((await request(app).patch("/api/instance/settings/general").send({})).status).toBe(403);
    });

    it("refuses /me to a person with no admin role and to agents", async () => {
      const plainId = await newUser();
      const me = await request(appAs(sessionActor(plainId, []))).get("/api/instance/admin/me");
      expect(me.status).toBe(403);
      expect(me.body).toMatchObject({ details: { code: "instance_admin_role_required" } });
      expect((await request(appAs(sessionActor(plainId, []))).get("/api/instance/workspaces")).status).toBe(403);
      const agent = await request(appAs({ type: "agent", agentId: randomUUID(), companyId: randomUUID(), source: "agent_key" }))
        .get("/api/instance/admin/me");
      expect(agent.status).toBe(403);
    });

    it("ignores admin roles on a restricted board key", async () => {
      const financeId = await newUser(["finance_admin"]);
      const actor = { ...sessionActor(financeId, ["finance_admin"]), source: "board_key" as const, ignoreInstanceAdmin: true };
      expect((await request(appAs(actor)).get("/api/instance/billing")).status).toBe(403);
    });
  });

  describe("role management", () => {
    it("replaces a role set, lists holders and audits the change with the reason", async () => {
      const superId = await newUser(["instance_admin"], "Root");
      const target = await newUser(["analyst"], "Grace");
      const app = appAs(sessionActor(superId, ["instance_admin"]));

      const put = await request(app).put(`/api/instance/admin/users/${target}/roles`)
        .send({ roles: ["support_admin", "finance_admin"], reason: "Joined the finance team" });
      expect(put.status).toBe(200);
      expect(put.body).toMatchObject({ userId: target, name: "Grace", email: `${target}@example.com`, roles: ["finance_admin", "support_admin"] });

      const holders = await request(app).get("/api/instance/admin/roles");
      expect(holders.body.map((holder: { userId: string }) => holder.userId).sort()).toEqual([superId, target].sort());

      const [event] = await auditRows("admin.roles.changed");
      expect(event).toMatchObject({
        actorType: "user", actorId: superId, targetType: "user", targetId: target, outcome: "succeeded",
        metadata: { before: ["analyst"], after: ["finance_admin", "support_admin"], reason: "Joined the finance team" },
      });

      const unknown = await request(app).put(`/api/instance/admin/users/nobody-${randomUUID()}/roles`).send({ roles: [], reason: "cleanup" });
      expect(unknown.status).toBe(404);
      const bad = await request(app).put(`/api/instance/admin/users/${target}/roles`).send({ roles: ["root"], reason: "nope" });
      expect(bad.status).toBe(400);
    });

    it("refuses removing the last Super Admin and self-demotion, and audits the refusal", async () => {
      const superId = await newUser(["instance_admin"]);
      const app = appAs(sessionActor(superId, ["instance_admin"]));

      const self = await request(app).put(`/api/instance/admin/users/${superId}/roles`).send({ roles: ["analyst"], reason: "step down" });
      expect(self.status).toBe(409);
      expect(self.body).toMatchObject({ details: { code: "self_demotion" } });

      // Another platform admin with roles.manage is not possible; a second Super Admin removing the only other one works,
      // but removing the last one does not.
      const other = await newUser(["instance_admin"]);
      const otherApp = appAs(sessionActor(other, ["instance_admin"]));
      const removeFirst = await request(otherApp).put(`/api/instance/admin/users/${superId}/roles`).send({ roles: [], reason: "rotation" });
      expect(removeFirst.status).toBe(200);
      expect(removeFirst.body.roles).toEqual([]);

      // `other` is now the last Super Admin. Simulate a stale session of the removed admin still trying to act.
      const last = await request(app).put(`/api/instance/admin/users/${other}/roles`).send({ roles: ["platform_admin"], reason: "oops" });
      expect(last.status).toBe(409);
      expect(last.body).toMatchObject({ details: { code: "last_super_admin" } });
      expect(await db.select().from(instanceUserRoles).where(eq(instanceUserRoles.userId, other))).toEqual([
        expect.objectContaining({ role: "instance_admin" }),
      ]);

      const refused = (await auditRows("admin.roles.changed")).filter((row) => row.outcome === "refused");
      expect(refused.map((row) => (row.metadata as { refusal: string }).refusal).sort()).toEqual(["last_super_admin", "self_demotion"]);
    });

    it("audits promote, demote and company-access changes", async () => {
      const superId = await newUser(["instance_admin"]);
      const target = await newUser();
      const app = appAs(sessionActor(superId, ["instance_admin"]));
      expect((await request(app).post(`/api/admin/users/${target}/promote-instance-admin`).set("user-agent", "test-agent")).status).toBe(201);
      expect((await request(app).post(`/api/admin/users/${target}/demote-instance-admin`)).status).toBe(200);
      expect((await request(app).put(`/api/admin/users/${target}/company-access`).send({ companyIds: [] })).status).toBe(200);

      const [promoted] = await auditRows("admin.instance_admin.promoted");
      expect(promoted).toMatchObject({ actorId: superId, targetId: target, outcome: "succeeded" });
      expect(promoted!.userAgentHash).toBe(hashAuditValue("user_agent", "test-agent"));
      expect(promoted!.userAgentHash).not.toContain("test-agent");
      expect(await auditRows("admin.instance_admin.demoted")).toHaveLength(1);
      expect(await auditRows("admin.company_access.updated")).toHaveLength(1);
    });

    it("writes one audit row for a settings PATCH with changed keys only", async () => {
      const superId = await newUser(["instance_admin"]);
      const app = appAs(sessionActor(superId, ["instance_admin"]));
      const patch = await request(app).patch("/api/instance/settings/experimental").send({ enableStreamlinedUi: true });
      expect(patch.status).toBe(200);
      const rows = await auditRows("instance.settings.experimental_updated");
      expect(rows).toHaveLength(1);
      expect(rows[0]!.metadata).toEqual({ changedKeys: ["enableStreamlinedUi"] });
    });
  });

  describe("audit log service", () => {
    it("filters and pages newest first with a keyset cursor, with the actor's name", async () => {
      const actorId = await newUser([], "Ada Admin");
      const base = Date.now() - 60_000;
      for (let i = 0; i < 5; i++) {
        await db.insert(instanceAuditEvents).values({
          actorType: "user", actorId, action: i % 2 ? "b.action" : "a.action", targetType: "user", targetId: `t${i}`,
          outcome: "succeeded", metadata: { i }, createdAt: new Date(base + i * 1000),
        });
      }
      const svc = instanceAuditService(db);
      const first = await svc.list({ limit: 2 });
      expect(first.items.map((item) => item.targetId)).toEqual(["t4", "t3"]);
      expect(first.items[0]!.actorName).toBe("Ada Admin");
      const second = await svc.list({ limit: 2, cursor: first.nextCursor! });
      expect(second.items.map((item) => item.targetId)).toEqual(["t2", "t1"]);
      const third = await svc.list({ limit: 2, cursor: second.nextCursor! });
      expect(third.items.map((item) => item.targetId)).toEqual(["t0"]);
      expect(third.nextCursor).toBeNull();

      expect((await svc.list({ limit: 50, action: "b.action" })).items.map((item) => item.targetId)).toEqual(["t3", "t1"]);
      expect((await svc.list({ limit: 50, targetId: "t2" })).items).toHaveLength(1);
      expect((await svc.list({ limit: 50, from: new Date(base + 2500).toISOString() })).items).toHaveLength(2);
      expect((await svc.list({ limit: 50, outcome: "refused" })).items).toHaveLength(0);

      const superId = await newUser(["instance_admin"]);
      const app = appAs(sessionActor(superId, ["instance_admin"]));
      const page = await request(app).get("/api/instance/admin/audit").query({ actorId, limit: 3 });
      expect(page.status).toBe(200);
      expect(page.body.items).toHaveLength(3);
      expect(typeof page.body.nextCursor).toBe("string");
      expect((await request(app).get("/api/instance/admin/audit").query({ cursor: "garbage" })).status).toBe(400);
      expect((await request(app).get("/api/instance/admin/audit").query({ unknown: "x" })).status).toBe(400);
    });

    it("redacts secret-looking metadata keys", async () => {
      await recordInstanceAuditEvent(db, {
        actorType: "system", actorId: "test", action: "test.redaction", targetType: "instance_settings",
        metadata: { apiKey: "sk-live-abcdef1234567890", password: "hunter2", changedKeys: ["openRouterPricing"] },
      });
      const [row] = await auditRows("test.redaction");
      const metadata = row!.metadata as Record<string, unknown>;
      expect(JSON.stringify(metadata)).not.toContain("sk-live-abcdef1234567890");
      expect(JSON.stringify(metadata)).not.toContain("hunter2");
      expect(metadata.changedKeys).toEqual(["openRouterPricing"]);
    });

    it("prunes events past retention and reports the next real deadline", async () => {
      const svc = instanceAuditService(db);
      expect(await svc.nextPruneAt()).toBeNull();
      const now = new Date();
      const old = new Date(now.getTime() - 401 * 86_400_000);
      const recent = new Date(now.getTime() - 10 * 86_400_000);
      await db.insert(instanceAuditEvents).values([
        { actorType: "system", actorId: "s", action: "old", targetType: "x", outcome: "succeeded", createdAt: old },
        { actorType: "system", actorId: "s", action: "recent", targetType: "x", outcome: "succeeded", createdAt: recent },
      ]);
      expect(await svc.prune(now)).toBe(1);
      expect((await auditRows()).map((row) => row.action)).toEqual(["recent"]);
      expect(await svc.nextPruneAt()).toBe(recent.getTime() + 400 * 86_400_000);
    });
  });
});
