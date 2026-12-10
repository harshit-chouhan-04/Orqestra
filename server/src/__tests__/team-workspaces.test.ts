import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, companies, companyMemberships, createDb, creditLedgerEntries } from "@paperclipai/db";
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

  describe("moving credits into a team", () => {
    /** A person with a personal workspace (100 starting credits) and one team they own. */
    async function personWithTeam() {
      const userId = `user-${randomUUID()}`;
      const personal = await personalWorkspaceService(db).ensure({ userId, userName: "Ada Lovelace" });
      const team = await request(appAs(signedIn(userId))).post("/api/me/workspaces/teams").send({ name: "Bakery team" });
      const teamId = team.body.companyId as string;
      const app = appAs(signedIn(userId, [personal.companyId, teamId]));
      const move = (amountCredits: number, requestId: string = randomUUID(), from = personal.companyId, to = teamId) =>
        request(app).post(`/api/companies/${from}/credits/transfers`).send({ toCompanyId: to, amountCredits, requestId });
      return { userId, personalId: personal.companyId, teamId, app, move };
    }

    it("moves credits once per request id, writes both entries and logs both workspaces", async () => {
      const { personalId, teamId, move } = await personWithTeam();
      const requestId = randomUUID();

      const first = await move(30, requestId);
      expect(first.status).toBe(201);
      expect(first.body).toEqual({ fromBalanceMicro: "70000000", toBalanceMicro: "30000000", moved: true });

      const again = await move(30, requestId);
      expect(again.status).toBe(200);
      expect(again.body).toEqual({ fromBalanceMicro: "70000000", toBalanceMicro: "30000000", moved: false });

      const out = await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.idempotencyKey, `transfer:${requestId}`));
      expect(out.map((entry) => [entry.companyId, entry.kind, entry.amountMicro, entry.note]).sort()).toEqual([
        [personalId, "transfer_out", -30_000_000n, "Moved to Bakery team"],
        [teamId, "transfer_in", 30_000_000n, "Moved from Ada's workspace"],
      ].sort());
      for (const companyId of [personalId, teamId]) {
        const actions = (await db.select().from(activityLog).where(eq(activityLog.companyId, companyId))).map((entry) => entry.action);
        expect(actions.filter((action) => action === "company.credits.transferred")).toHaveLength(1);
      }
      expect((await creditsService(db).summary(teamId)).canStart).toBe(true);
    });

    it("refuses a move that is not from the caller's own workspace into their own team", async () => {
      const ada = await personWithTeam();
      const bob = await personWithTeam();

      const fromTeam = await ada.move(5, randomUUID(), ada.teamId, ada.personalId);
      expect(fromTeam.status).toBe(403);
      expect(fromTeam.body).toMatchObject({ details: { code: "not_your_workspace" } });
      // Bob's team: Ada is not a member. Bob's personal workspace: not a team.
      expect((await ada.move(5, randomUUID(), ada.personalId, bob.teamId)).status).toBe(404);
      expect((await ada.move(5, randomUUID(), ada.personalId, bob.personalId)).status).toBe(404);
      const tooMuch = await ada.move(500);
      expect(tooMuch.status).toBe(422);
      expect(tooMuch.body).toMatchObject({ details: { code: "insufficient_credits" } });
      expect((await ada.move(0)).status).toBe(400);

      await instanceSettingsService(db).updateGeneral({ credits: { enabled: false } });
      expect((await ada.move(5)).status).toBe(400);
      expect(await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, ada.teamId))).toEqual([]);
    });

    it("never moves more than the balance when moves arrive at once", async () => {
      const { personalId, teamId, move } = await personWithTeam();

      const results = await Promise.all([move(60), move(60), move(60)]);

      expect(results.map((res) => res.status).sort()).toEqual([201, 422, 422]);
      const balances = await creditsService(db);
      expect((await balances.summary(personalId)).balanceMicro).toBe("40000000");
      expect((await balances.summary(teamId)).balanceMicro).toBe("60000000");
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
});
