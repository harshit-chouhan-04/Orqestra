import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, createDb, toolCatalogEntries, toolConnectionInstalls, toolConnections } from "@paperclipai/db";
import { connectionIntentService } from "../services/connection-intents.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { toolAccessRoutes } from "../routes/tool-access.js";
import { errorHandler } from "../middleware/index.js";

const support = await getEmbeddedPostgresTestSupport();

const tool = (name: string) => ({ name, description: name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } });

/** Exa's public MCP (no sign-in) and Linear's MCP (OAuth with dynamic registration). */
function fakeApps() {
  const accessToken = `linear-${randomUUID()}`;
  const linear = "https://mcp.linear.app";
  return vi.fn(async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const body = String(init.body ?? "");
    const mcp = (tools: string[]) => {
      const rpc = JSON.parse(body);
      if (rpc.method === "initialize") return Response.json({ jsonrpc: "2.0", id: rpc.id,
        result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } } });
      if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { tools: tools.map(tool) } });
    };
    if (url === "https://mcp.exa.ai/mcp" && init.method === "POST") return mcp(["web_search_exa"]);
    if (url === `${linear}/mcp` && init.method === "POST") {
      if (headers.get("authorization") !== `Bearer ${accessToken}`) {
        return new Response(null, { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${linear}/.well-known/oauth-protected-resource/mcp"` } });
      }
      return mcp(["list_issues", "create_issue"]);
    }
    if (url.includes("oauth-protected-resource")) return Response.json({ resource: `${linear}/mcp`, authorization_servers: [linear] });
    if (url.startsWith(`${linear}/.well-known/oauth-authorization-server`) || url.startsWith(`${linear}/.well-known/openid-configuration`)) {
      return Response.json({
        issuer: linear, authorization_endpoint: `${linear}/authorize`, token_endpoint: `${linear}/token`,
        registration_endpoint: `${linear}/register`, code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token"], response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url === `${linear}/register`) return Response.json({ ...JSON.parse(body), client_id: "fixture-client", token_endpoint_auth_method: "none" }, { status: 201 });
    if (url === `${linear}/token`) return Response.json({ access_token: accessToken, token_type: "Bearer", expires_in: 3600, refresh_token: "refresh" });
    return new Response("not found", { status: 404 });
  });
}

(support.supported ? describe : describe.skip)("consumer app connections", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let keyDir: string;

  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), "consumer-apps-secrets-"));
    vi.stubEnv("PAPERCLIP_SECRETS_MASTER_KEY_FILE", join(keyDir, "key"));
    for (const name of ["PAPERCLIP_AUTH_PUBLIC_BASE_URL", "BETTER_AUTH_URL", "BETTER_AUTH_BASE_URL", "PAPERCLIP_PUBLIC_URL",
      "PAPERCLIP_MANAGED_RUNTIME_PUBLIC_URL", "PAPERCLIP_TOOL_OAUTH_CLIENT_ID", "PAPERCLIP_TOOL_OAUTH_SLACK_CLIENT_ID"]) vi.stubEnv(name, "");
    database = await startEmbeddedPostgresTestDatabase("paperclip-consumer-apps-");
    db = createDb(database.connectionString, { maxConnections: 4 });
  }, 30_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    vi.unstubAllEnvs();
    if (keyDir) await rm(keyDir, { recursive: true, force: true });
  }, 60_000);

  const roles = { owner: "owner", admin: "admin", operator: "operator", viewer: "viewer" } as const;

  async function seed() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: companyId, issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values(Object.entries(roles).map(([user, membershipRole]) => ({
      companyId, principalType: "user", principalId: `${companyId}-${user}`, status: "active", membershipRole,
    })));
    return companyId;
  }

  function app(companyId: string, user: keyof typeof roles, remoteHttpRequest = fakeApps()) {
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = {
        type: "board", userId: `${companyId}-${user}`, sessionId: `session-${user}`, userName: user, userEmail: null,
        isInstanceAdmin: false, source: "session", companyIds: [companyId],
        memberships: [{ companyId, membershipRole: roles[user], status: "active" }],
      };
      next();
    });
    server.use("/api", toolAccessRoutes(db, {
      paperclipCloudConnector: null,
      consumerHostnames: ["localhost"],
      remoteHttpEndpointLookup: async () => [{ address: "8.8.8.8", family: 4 }],
      remoteHttpRequest,
    }));
    server.use(errorHandler);
    return server;
  }

  it("lists every app with how it connects, and who can manage them", async () => {
    const companyId = await seed();
    const asAdmin = await request(app(companyId, "admin")).get(`/api/companies/${companyId}/apps`);
    expect(asAdmin.status).toBe(200);
    expect(asAdmin.body.canManage).toBe(true);
    const bySlug = new Map(asAdmin.body.apps.map((entry: { slug: string }) => [entry.slug, entry]));
    expect(bySlug.get("exa")).toMatchObject({ name: "Exa", method: { kind: "none", linkRequired: false }, connection: null });
    expect(bySlug.get("linear")).toMatchObject({ method: { methodKey: "mcp-oauth", kind: "oauth" } });
    expect(bySlug.get("zapier")).toMatchObject({ method: { kind: "none", linkRequired: true } });
    // Slack needs an OAuth app the operator has not configured.
    expect(bySlug.get("slack")).toMatchObject({ method: null });
    // Chat channels, model providers and sandboxes aren't apps to connect here.
    for (const slug of ["telegram", "openai", "daytona"]) expect(bySlug.has(slug)).toBe(false);

    const asOperator = await request(app(companyId, "operator")).get(`/api/companies/${companyId}/apps`);
    expect(asOperator.body.canManage).toBe(false);
  });

  it("lets only owners and admins connect, and only in their own workspace", async () => {
    const companyId = await seed();
    const other = await seed();
    for (const user of ["operator", "viewer"] as const) {
      const refused = await request(app(companyId, user)).post(`/api/companies/${companyId}/apps/exa/connect`).send({});
      expect(refused.status).toBe(403);
    }
    const otherCompany = await request(app(companyId, "admin")).post(`/api/companies/${other}/apps/exa/connect`).send({});
    expect(otherCompany.status).toBe(403);
    const unavailable = await request(app(companyId, "admin")).post(`/api/companies/${companyId}/apps/slack/connect`).send({});
    expect(unavailable.status).toBe(422);
    expect(unavailable.body.details?.code ?? unavailable.body.code).toBe("app_not_available");
  });

  it("connects an app with no sign-in as the shared account for every agent, then removes it", async () => {
    const companyId = await seed();
    const owner = app(companyId, "owner");
    const connected = await request(owner).post(`/api/companies/${companyId}/apps/exa/connect`).send({});
    expect(connected.status).toBe(201);
    expect(connected.body).toMatchObject({ status: "connected", app: { slug: "exa", connection: { needsAttention: false } } });
    const connectionId = connected.body.app.connection.id as string;

    const [row] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(row).toMatchObject({ status: "active", credentialPolicy: "shared" });
    const installs = await db.select().from(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connectionId));
    expect(installs).toEqual([expect.objectContaining({ targetType: "company", targetId: companyId })]);
    const catalog = await db.select().from(toolCatalogEntries).where(and(eq(toolCatalogEntries.connectionId, connectionId), eq(toolCatalogEntries.status, "active")));
    expect(catalog.length).toBeGreaterThan(0);
    expect(row!.config).toMatchObject({ agentAccessConfigured: true });

    const again = await request(owner).post(`/api/companies/${companyId}/apps/exa/connect`).send({});
    expect(again.status).toBe(409);

    // An automation's agent can use it, until it needs signing in again.
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Runner", role: "general", status: "idle", adapterType: "opencode_local" });
    const usable = () => connectionIntentService(db).usableConnectionForAgent({ companyId, agentId, responsibleUserId: "owner", serviceSlug: "exa" });
    expect((await usable())?.id).toBe(connectionId);
    await db.update(toolConnections).set({ healthStatus: "failed" }).where(eq(toolConnections.id, connectionId));
    expect(await usable()).toBeNull();
    const attention = await request(owner).get(`/api/companies/${companyId}/apps`);
    expect(attention.body.apps.find((entry: { slug: string }) => entry.slug === "exa").connection.needsAttention).toBe(true);
    await db.update(toolConnections).set({ healthStatus: "healthy" }).where(eq(toolConnections.id, connectionId));

    const listed = await request(app(companyId, "operator")).get(`/api/companies/${companyId}/apps`);
    expect(listed.body.apps.find((entry: { slug: string }) => entry.slug === "exa").connection.id).toBe(connectionId);

    expect((await request(app(companyId, "operator")).delete(`/api/companies/${companyId}/apps/exa`)).status).toBe(403);
    const removed = await request(owner).delete(`/api/companies/${companyId}/apps/exa`);
    expect(removed.status).toBe(200);
    expect(removed.body.connection).toBeNull();
    expect((await request(owner).delete(`/api/companies/${companyId}/apps/exa`)).status).toBe(404);
  });

  it("signs in to an OAuth app in a popup and answers the consumer app, with every agent offered the app", async () => {
    const companyId = await seed();
    const server = app(companyId, "admin");
    const started = await request(server).post(`/api/companies/${companyId}/apps/linear/connect`).set("host", "localhost:3200").send({});
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body.status).toBe("authorize");
    const authorizeUrl = new URL(started.body.authorizeUrl);
    expect(authorizeUrl.searchParams.get("redirect_uri")).toBe("http://localhost:3200/api/tools/oauth/callback");
    const connectionId = started.body.connectionId as string;
    expect(await db.select().from(toolConnectionInstalls).where(eq(toolConnectionInstalls.connectionId, connectionId)))
      .toEqual([expect.objectContaining({ targetType: "company", targetId: companyId })]);

    const callback = await request(server)
      .get(`/api/tools/oauth/callback?state=${encodeURIComponent(authorizeUrl.searchParams.get("state")!)}&code=fixture-code`)
      .set("host", "localhost:3200")
      .set("accept", "text/html");
    expect(callback.status).toBe(200);
    expect(callback.text).toContain('"type":"paperclip.connection-intent.oauth"');
    expect(callback.text).toContain('"outcome":"connected"');
    expect(callback.text).toContain('const targetOrigin="http://localhost:3200"');
    expect(callback.text).toContain('"/settings/apps"');

    const [row] = await db.select().from(toolConnections).where(eq(toolConnections.id, connectionId));
    expect(row).toMatchObject({ status: "active", credentialPolicy: "shared" });
    const catalog = await db.select().from(toolCatalogEntries).where(and(eq(toolCatalogEntries.connectionId, connectionId), eq(toolCatalogEntries.status, "active")));
    expect(catalog.length).toBeGreaterThan(0);
    expect(row!.config).toMatchObject({ agentAccessConfigured: true });
  });

  it("keeps the admin redirect for a sign-in started outside the consumer app", async () => {
    const companyId = await seed();
    const server = app(companyId, "admin");
    const started = await request(server).post(`/api/companies/${companyId}/apps/linear/connect`).set("host", "127.0.0.1:3200").send({});
    expect(started.body.status).toBe("authorize");
    const state = new URL(started.body.authorizeUrl).searchParams.get("state")!;
    const callback = await request(server)
      .get(`/api/tools/oauth/callback?state=${encodeURIComponent(state)}&error=access_denied`)
      .set("host", "127.0.0.1:3200")
      .set("accept", "text/html");
    expect(callback.status).toBe(303);
    expect(callback.headers.location).toContain("/apps/");
  });
});
