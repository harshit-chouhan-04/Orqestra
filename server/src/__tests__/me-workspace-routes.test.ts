import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { meWorkspaceRoutes } from "../routes/me-workspace.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("POST /api/me/workspace/ensure", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-me-workspace-routes-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    await instanceSettingsService(db).updateGeneral({ signup: { workspace: "personal" } });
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

  it("refuses a signed-out request", async () => {
    const res = await request(appAs({ type: "none", source: "none" })).post("/api/me/workspace/ensure");
    expect(res.status).toBe(401);
  });

  it("refuses an agent", async () => {
    const res = await request(appAs({ type: "agent", agentId: "agent-1", companyId: "company-1", source: "agent_key" }))
      .post("/api/me/workspace/ensure");
    expect(res.status).toBe(403);
  });

  it("does nothing while personal workspaces are off", async () => {
    await instanceSettingsService(db).updateGeneral({ signup: { workspace: "none" } });
    const userId = `user-${randomUUID()}`;

    const res = await request(appAs(signedIn(userId))).post("/api/me/workspace/ensure");

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ details: { code: "personal_workspace_disabled" } });
    expect(await db.select().from(companies).where(eq(companies.personalOwnerUserId, userId))).toEqual([]);
  });

  it("creates the workspace once, then returns it", async () => {
    const userId = `user-${randomUUID()}`;
    const app = appAs(signedIn(userId));

    const first = await request(app).post("/api/me/workspace/ensure");
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ created: true, name: "Ada's workspace" });

    const second = await request(app).post("/api/me/workspace/ensure");
    expect(second.status).toBe(200);
    expect(second.body).toEqual({ ...first.body, created: false });
  });
});
