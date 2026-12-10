import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agents, companies, companyMemberships, createDb, creditLedgerEntries, heartbeatRuns } from "@paperclipai/db";
import { resolveSignupSettings } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { creditRoutes } from "../routes/credits.js";
import { meWorkspaceRoutes } from "../routes/me-workspace.js";
import { isConsumerWorkspace } from "../services/consumer-workspace.js";
import { accessService } from "../services/access.js";
import { creditsService } from "../services/credits.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { personalWorkspaceService } from "../services/personal-workspace.js";

describe("team settings", () => {
  it("are off unless personal workspaces and teams are both on", () => {
    expect(resolveSignupSettings(undefined)).toEqual({ workspace: "none", teams: false, maxTeamsPerUser: 5 });
    expect(resolveSignupSettings({ teams: true }).teams).toBe(false);
    expect(resolveSignupSettings({ workspace: "personal", teams: true, maxTeamsPerUser: 2 }))
      .toEqual({ workspace: "personal", teams: true, maxTeamsPerUser: 2 });
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("team workspaces", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-team-workspaces-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await instanceSettingsService(db).updateGeneral({
      signup: { workspace: "personal", teams: true, maxTeamsPerUser: 2 },
      credits: { enabled: true, signupGrantCredits: 100 },
    });
  });

  function appAs(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", meWorkspaceRoutes(db));
    app.use("/api", creditRoutes(db));
    app.use(errorHandler);
    return app;
  }

  const signedIn = (userId: string, companyIds: string[] = []): Express.Request["actor"] => ({
    type: "board",
    userId,
    userName: "Ada Lovelace",
    userEmail: "ada@example.com",
    source: "session",
    isInstanceAdmin: false,
    companyIds,
    memberships: companyIds.map((companyId) => ({ companyId, membershipRole: "owner", status: "active" })),
  });

  it("refuses agents and signed-out requests", async () => {
    expect((await request(appAs({ type: "none", source: "none" })).get("/api/me/workspaces")).status).toBe(401);
    const agent = appAs({ type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" });
    expect((await request(agent).post("/api/me/workspaces/teams").send({ name: "Bakery" })).status).toBe(403);
  });

  it("refuses to create a team while teams are off", async () => {
    await instanceSettingsService(db).updateGeneral({ signup: { workspace: "personal" } });
    const userId = `user-${randomUUID()}`;
    const res = await request(appAs(signedIn(userId))).post("/api/me/workspaces/teams").send({ name: "Bakery" });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ details: { code: "teams_disabled" } });
    expect((await request(appAs(signedIn(userId))).get("/api/me/workspaces")).body.canCreateTeam).toBe(false);
  });

  it("creates a team the caller owns, with no credits, and lists it after the personal workspace", async () => {
    const userId = `user-${randomUUID()}`;
    const personal = await personalWorkspaceService(db).ensure({ userId, userName: "Ada Lovelace" });

    const created = await request(appAs(signedIn(userId))).post("/api/me/workspaces/teams").send({ name: "  Bakery team  " });

    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ name: "Bakery team", kind: "team", role: "owner" });
    const teamId = created.body.companyId as string;
    const [row] = await db.select().from(companies).where(eq(companies.id, teamId));
    expect(row).toMatchObject({ teamCreatorUserId: userId, personalOwnerUserId: null });
    const [membership] = await db.select().from(companyMemberships).where(eq(companyMemberships.companyId, teamId));
    expect(membership).toMatchObject({ principalId: userId, membershipRole: "owner", status: "active" });
    expect(await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, teamId))).toEqual([]);
    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, teamId));
    expect(activity.map((entry) => entry.action)).toContain("team.created");

    // A team is a consumer workspace: it runs on Orqestra's key, so with no credits it cannot start work.
    expect(await isConsumerWorkspace(db, teamId)).toBe(true);
    expect((await creditsService(db).summary(teamId)).canStart).toBe(false);

    const list = await request(appAs(signedIn(userId))).get("/api/me/workspaces");
    expect(list.status).toBe(200);
    expect(list.body).toMatchObject({ canCreateTeam: true, maxTeamsPerUser: 2 });
    expect(list.body.workspaces.map((workspace: { companyId: string; kind: string }) => [workspace.companyId, workspace.kind]))
      .toEqual([[personal.companyId, "personal"], [teamId, "team"]]);

    // Someone else sees neither.
    const other = await request(appAs(signedIn(`user-${randomUUID()}`))).get("/api/me/workspaces");
    expect(other.body.workspaces).toEqual([]);
  });

  it("stops at the team limit, even for requests sent at once", async () => {
    const userId = `user-${randomUUID()}`;
    const app = appAs(signedIn(userId));
    const results = await Promise.all([1, 2, 3].map((n) => request(app).post("/api/me/workspaces/teams").send({ name: `Team ${n}` })));

    expect(results.map((res) => res.status).sort()).toEqual([201, 201, 409]);
    expect(results.find((res) => res.status === 409)!.body).toMatchObject({ details: { code: "team_limit" } });
    expect(await db.select().from(companies).where(eq(companies.teamCreatorUserId, userId))).toHaveLength(2);
    expect((await request(app).get("/api/me/workspaces")).body.canCreateTeam).toBe(false);
  });

  it("rejects an empty team name", async () => {
    const res = await request(appAs(signedIn(`user-${randomUUID()}`))).post("/api/me/workspaces/teams").send({ name: "   " });
    expect(res.status).toBe(400);
  });

  describe("a team's credits", () => {
    it("come only from a top-up: a member cannot move credits in from their own workspace", async () => {
      const ownerId = `user-${randomUUID()}`;
      const personal = await personalWorkspaceService(db).ensure({ userId: ownerId });
      const team = await request(appAs(signedIn(ownerId))).post("/api/me/workspaces/teams").send({ name: "Bakery team" });
      const teamId = team.body.companyId as string;
      const app = appAs(signedIn(ownerId, [personal.companyId, teamId]));
      const moved = await request(app).post(`/api/companies/${personal.companyId}/credits/transfers`)
        .send({ toCompanyId: teamId, amountCredits: 5, requestId: randomUUID() });
      expect(moved.status).toBe(404);
      expect((await creditsService(db).summary(teamId)).balanceMicro).toBe("0");

      // An administrator's top-up lets the team start work.
      await creditsService(db).adjust(teamId, { amountCredits: 20, note: "Top-up", userId: null });
      expect((await creditsService(db).summary(teamId)).canStart).toBe(true);
    });
  });

  describe("people in a team", () => {
    async function teamWith(roles: Record<string, string>) {
      const ownerId = `user-${randomUUID()}`;
      const team = await request(appAs(signedIn(ownerId))).post("/api/me/workspaces/teams").send({ name: "Bakery team" });
      const teamId = team.body.companyId as string;
      const ids: Record<string, string> = { owner: ownerId };
      for (const [label, role] of Object.entries(roles)) {
        ids[label] = `user-${randomUUID()}`;
        await accessService(db).ensureMembership(teamId, "user", ids[label]!, role, "active");
      }
      const as = (label: string) => appAs(signedIn(ids[label]!, [teamId]));
      const memberIdOf = async (label: string) => {
        const list = await request(as("owner")).get(`/api/me/workspaces/${teamId}/members`);
        return (list.body.members as Array<{ userId: string; memberId: string }>).find((member) => member.userId === ids[label])!.memberId;
      };
      return { teamId, ids, as, memberIdOf };
    }

    it("shows the people to every member and to no one else", async () => {
      const { teamId, as, ids } = await teamWith({ bob: "operator" });
      const list = await request(as("bob")).get(`/api/me/workspaces/${teamId}/members`);
      expect(list.status).toBe(200);
      expect(list.body.yourRole).toBe("operator");
      expect(list.body.members.map((member: { userId: string; role: string; isYou: boolean }) => [member.userId, member.role, member.isYou]))
        .toEqual([[ids.owner, "owner", false], [ids.bob, "operator", true]]);
      expect((await request(appAs(signedIn(`user-${randomUUID()}`))).get(`/api/me/workspaces/${teamId}/members`)).status).toBe(404);

      // A personal workspace is not a team.
      const personal = await personalWorkspaceService(db).ensure({ userId: ids.owner! });
      expect((await request(as("owner")).get(`/api/me/workspaces/${personal.companyId}/members`)).status).toBe(404);
    });

    it("lets owners and admins change roles, and only an owner touch an owner", async () => {
      const { teamId, as, memberIdOf } = await teamWith({ ann: "admin", bob: "operator" });
      const bob = await memberIdOf("bob");
      const owner = await memberIdOf("owner");

      expect((await request(as("bob")).patch(`/api/me/workspaces/${teamId}/members/${bob}`).send({ role: "admin" })).status).toBe(403);
      const promoted = await request(as("ann")).patch(`/api/me/workspaces/${teamId}/members/${bob}`).send({ role: "admin" });
      expect(promoted.status).toBe(200);
      expect(promoted.body.members.find((member: { memberId: string }) => member.memberId === bob).role).toBe("admin");
      expect((await request(as("ann")).patch(`/api/me/workspaces/${teamId}/members/${bob}`).send({ role: "owner" })).status).toBe(403);
      expect((await request(as("ann")).patch(`/api/me/workspaces/${teamId}/members/${owner}`).send({ role: "admin" })).status).toBe(403);

      const lastOwner = await request(as("owner")).patch(`/api/me/workspaces/${teamId}/members/${owner}`).send({ role: "admin" });
      expect(lastOwner.status).toBe(409);
      expect(lastOwner.body).toMatchObject({ details: { code: "last_owner" } });

      // After handing ownership on, the first owner may step down.
      expect((await request(as("owner")).patch(`/api/me/workspaces/${teamId}/members/${bob}`).send({ role: "owner" })).status).toBe(200);
      expect((await request(as("owner")).patch(`/api/me/workspaces/${teamId}/members/${owner}`).send({ role: "operator" })).status).toBe(200);
      const actions = (await db.select().from(activityLog).where(eq(activityLog.companyId, teamId))).map((entry) => entry.action);
      expect(actions.filter((action) => action === "company_member.updated")).toHaveLength(3);
    });

    it("removes people, and lets the last owner leave only after handing ownership on", async () => {
      const { teamId, as, ids, memberIdOf } = await teamWith({ ann: "admin", bob: "operator" });
      const bob = await memberIdOf("bob");
      const owner = await memberIdOf("owner");

      expect((await request(as("ann")).post(`/api/me/workspaces/${teamId}/members/${owner}/remove`)).status).toBe(403);
      const removed = await request(as("ann")).post(`/api/me/workspaces/${teamId}/members/${bob}/remove`);
      expect(removed.status).toBe(200);
      expect(removed.body.members.map((member: { userId: string }) => member.userId)).not.toContain(ids.bob);
      expect((await request(as("bob")).get("/api/me/workspaces")).body.workspaces).toEqual([]);

      const blocked = await request(as("owner")).post(`/api/me/workspaces/${teamId}/leave`);
      expect(blocked.status).toBe(409);
      expect(blocked.body).toMatchObject({ details: { code: "transfer_ownership_first" } });
      expect((await request(as("ann")).post(`/api/me/workspaces/${teamId}/leave`)).status).toBe(204);
      expect((await request(as("ann")).get(`/api/me/workspaces/${teamId}/members`)).status).toBe(404);
    });
  });

  describe("deleting a team", () => {
    it("lets only an owner delete it, waits for running work, and moves no credits", async () => {
      const ownerId = `user-${randomUUID()}`;
      const personal = await personalWorkspaceService(db).ensure({ userId: ownerId });
      const team = await request(appAs(signedIn(ownerId))).post("/api/me/workspaces/teams").send({ name: "Bakery team" });
      const teamId = team.body.companyId as string;
      const adminId = `user-${randomUUID()}`;
      await accessService(db).ensureMembership(teamId, "user", adminId, "admin", "active");
      const owner = appAs(signedIn(ownerId, [personal.companyId, teamId]));
      const admin = appAs(signedIn(adminId, [teamId]));
      const credits = creditsService(db);
      await credits.adjust(teamId, { amountCredits: 20, note: "Top-up", userId: null });
      const personalBefore = (await credits.summary(personal.companyId)).balanceMicro;

      // An admin may not delete a team; a stranger learns nothing.
      expect((await request(admin).post(`/api/me/workspaces/${teamId}/delete`)).status).toBe(403);
      expect((await request(appAs(signedIn(`user-${randomUUID()}`))).post(`/api/me/workspaces/${teamId}/delete`)).status).toBe(404);

      // Not while work is running.
      const [agent] = await db.insert(agents).values({ companyId: teamId, name: "Worker", adapterType: "process", status: "active" }).returning();
      const [run] = await db.insert(heartbeatRuns).values({ companyId: teamId, agentId: agent!.id, status: "running" }).returning();
      const busy = await request(owner).post(`/api/me/workspaces/${teamId}/delete`);
      expect(busy.status).toBe(409);
      expect(busy.body).toMatchObject({ details: { code: "team_busy" } });
      await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run!.id));

      const deleted = await request(owner).post(`/api/me/workspaces/${teamId}/delete`);
      expect(deleted.status).toBe(204);
      // The team's credits stay with it; the owner's workspace gets nothing back.
      expect((await credits.summary(teamId)).balanceMicro).toBe("20000000");
      expect((await credits.summary(personal.companyId)).balanceMicro).toBe(personalBefore);
      const [row] = await db.select({ status: companies.status }).from(companies).where(eq(companies.id, teamId));
      expect(row!.status).toBe("archived");

      // Gone for everyone, and it no longer counts toward the limit.
      expect((await request(owner).get("/api/me/workspaces")).body.workspaces.map((w: { companyId: string }) => w.companyId)).not.toContain(teamId);
      expect((await request(admin).get(`/api/me/workspaces/${teamId}/members`)).status).toBe(404);
      expect((await request(owner).post(`/api/me/workspaces/${teamId}/delete`)).status).toBe(404);
      const logged = await db.select({ action: activityLog.action }).from(activityLog).where(eq(activityLog.companyId, teamId));
      expect(logged.map((entry) => entry.action)).toContain("team.deleted");
      const { teamsCreatedBy } = await import("../services/team-workspaces.js").then((m) => m.teamWorkspaceService(db));
      expect(await teamsCreatedBy(ownerId)).toBe(0);
    });
  });
});
