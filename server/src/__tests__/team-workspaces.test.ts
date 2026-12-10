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
import { meWorkspaceRoutes } from "../routes/me-workspace.js";
import { isConsumerWorkspace } from "../services/consumer-workspace.js";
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
    app.use(errorHandler);
    return app;
  }

  const signedIn = (userId: string): Express.Request["actor"] => ({
    type: "board",
    userId,
    userName: "Ada Lovelace",
    userEmail: "ada@example.com",
    source: "session",
    isInstanceAdmin: false,
    companyIds: [],
    memberships: [],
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
});
