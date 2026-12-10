/**
 * The real Better Auth mount, real schema and migrated Postgres, for what step 1
 * of the Orqestra SaaS plan adds to sign-up
 * (doc/plans/2026-12-08-orqestra-saas-step1-accounts.md, sections 3 and 4):
 * the Google provider when it is configured, and the personal workspace that the
 * user-create hook makes for a new account.
 */

import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authUsers, companies, createDb } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { createBetterAuthHandler, createBetterAuthInstance } from "../auth/better-auth.js";
import type { Config } from "../config.js";
import { instanceSettingsService } from "../services/instance-settings.js";

const ORIGIN = "http://127.0.0.1:41998";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function testConfig(google: Config["authGoogle"]): Config {
  // Only the auth-relevant fields are read by `createBetterAuthInstance`.
  return {
    deploymentMode: "authenticated",
    deploymentExposure: "private",
    authBaseUrlMode: "explicit",
    authPublicBaseUrl: ORIGIN,
    authDisableSignUp: false,
    authGoogle: google,
    allowedHostnames: ["127.0.0.1"],
    port: 41998,
  } as unknown as Config;
}

describeEmbeddedPostgres("Better Auth sign-up additions against the real schema", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  const originalEnv = {
    secret: process.env.BETTER_AUTH_SECRET,
    rateLimit: process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED,
  };

  function appWith(google: Config["authGoogle"]) {
    const auth = createBetterAuthInstance(db, testConfig(google), [ORIGIN]);
    const app = express();
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
    return app;
  }

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = "better-auth-secret-for-signup-hook-tests";
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";
    database = await startEmbeddedPostgresTestDatabase("paperclip-better-auth-signup-hooks-");
    db = createDb(database.connectionString);
  }, 60_000);

  afterAll(async () => {
    if (originalEnv.secret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = originalEnv.secret;
    if (originalEnv.rateLimit === undefined) delete process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED;
    else process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = originalEnv.rateLimit;
    await database?.cleanup();
  });

  it("sends a Google sign-in to Google with this instance's client and callback", async () => {
    const res = await request(appWith({ clientId: "test-google-client", clientSecret: "test-google-secret" }))
      .post("/api/auth/sign-in/social")
      .set("Origin", ORIGIN)
      .send({ provider: "google", callbackURL: "/" });

    expect(res.status).toBe(200);
    const url = new URL(res.body.url);
    expect(url.host).toBe("accounts.google.com");
    expect(url.searchParams.get("client_id")).toBe("test-google-client");
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/api/auth/callback/google`);
  });

  it("offers no Google sign-in when Google is not configured", async () => {
    const res = await request(appWith(null))
      .post("/api/auth/sign-in/social")
      .set("Origin", ORIGIN)
      .send({ provider: "google", callbackURL: "/" });

    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.body?.url).toBeUndefined();
  });

  it("gives a new account its personal workspace when that setting is on", async () => {
    await instanceSettingsService(db).updateGeneral({ signup: { workspace: "personal" } });
    const res = await request(appWith(null))
      .post("/api/auth/sign-up/email")
      .set("Origin", ORIGIN)
      .send({ email: "ada@example.com", password: "correct-horse-battery-staple", name: "Ada Lovelace" });
    expect(res.status).toBe(200);

    const [user] = await db.select().from(authUsers).where(eq(authUsers.email, "ada@example.com"));
    const owned = await db.select().from(companies).where(eq(companies.personalOwnerUserId, user!.id));
    expect(owned).toEqual([expect.objectContaining({ name: "Ada's workspace" })]);
  });

  it("creates no workspace while the setting is off", async () => {
    await instanceSettingsService(db).updateGeneral({ signup: { workspace: "none" } });
    const res = await request(appWith(null))
      .post("/api/auth/sign-up/email")
      .set("Origin", ORIGIN)
      .send({ email: "grace@example.com", password: "correct-horse-battery-staple", name: "Grace Hopper" });
    expect(res.status).toBe(200);

    const [user] = await db.select().from(authUsers).where(eq(authUsers.email, "grace@example.com"));
    expect(await db.select().from(companies).where(eq(companies.personalOwnerUserId, user!.id))).toEqual([]);
  });
});
