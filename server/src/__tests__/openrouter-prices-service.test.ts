import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, companies, createDb, instanceSettings, modelPriceSnapshots, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { openRouterPriceService, openRouterRate, resetOpenRouterPricesForTests } from "../services/openrouter-prices.js";

const support = await getEmbeddedPostgresTestSupport();

const LIST = {
  data: [
    { id: "anthropic/claude-sonnet-5", pricing: { prompt: "0.000002", completion: "0.00001", input_cache_read: "0.0000002" } },
    { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
  ],
};

const okResponse = (body: unknown = LIST) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

(support.supported ? describe : describe.skip)("openRouterPriceService", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let home: string;
  const originalHome = process.env.PAPERCLIP_HOME;
  const originalInstance = process.env.PAPERCLIP_INSTANCE_ID;

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "openrouter-prices-home-"));
    process.env.PAPERCLIP_HOME = home;
    process.env.PAPERCLIP_INSTANCE_ID = "openrouter-prices";
    database = await startEmbeddedPostgresTestDatabase("openrouter-prices-");
    db = createDb(database.connectionString);
  }, 60_000);
  afterEach(async () => {
    resetOpenRouterPricesForTests();
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL client_min_messages = warning`);
      await tx.execute(sql`TRUNCATE companies, model_price_snapshots, instance_settings CASCADE`);
    });
  });
  afterAll(async () => {
    await database?.cleanup();
    await rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = originalHome;
    if (originalInstance === undefined) delete process.env.PAPERCLIP_INSTANCE_ID; else process.env.PAPERCLIP_INSTANCE_ID = originalInstance;
  });

  it("stores a read as a versioned snapshot and prices from it", async () => {
    const fetch = vi.fn().mockResolvedValue(okResponse());
    const onUpdated = vi.fn();
    const status = await openRouterPriceService(db, { fetch, onUpdated }).refresh();
    expect(fetch).toHaveBeenCalledWith("https://openrouter.ai/api/v1/models", expect.objectContaining({ headers: { accept: "application/json" } }));
    expect(status).toMatchObject({ state: "fresh", modelCount: 1, lastError: null, refreshing: false });
    expect(status.version).toMatch(/^openrouter-\d{4}-.+-[0-9a-f]{12}$/);
    const rows = await db.select().from(modelPriceSnapshots);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.prices).toEqual({ "anthropic/claude-sonnet-5": ["0.000002", "0.00001", "0.0000002", "0.000002"] });
    expect(openRouterRate("anthropic/claude-sonnet-5")?.version).toBe(status.version);
    expect(onUpdated).toHaveBeenCalledOnce();
  });

  it("keeps the last copy and reports the failure when a read fails", async () => {
    const service = openRouterPriceService(db, { fetch: vi.fn().mockResolvedValueOnce(okResponse()).mockResolvedValueOnce(new Response("busy", { status: 503 })) });
    const first = await service.refresh();
    const second = await service.refresh();
    expect(second.version).toBe(first.version);
    expect(second.state).toBe("fresh");
    expect(second.lastError).toBe("The price list answered with status 503");
    expect(await db.select().from(modelPriceSnapshots)).toHaveLength(1);
  });

  it("rejects a response that is not a model list", async () => {
    const status = await openRouterPriceService(db, { fetch: vi.fn().mockResolvedValue(okResponse({ error: "nope" })) }).refresh();
    expect(status).toMatchObject({ state: "missing", lastError: "The response is not an OpenRouter model list" });
  });

  it("runs one read at a time", async () => {
    let release!: (response: Response) => void;
    const fetch = vi.fn().mockImplementation(() => new Promise<Response>((resolve) => { release = resolve; }));
    const service = openRouterPriceService(db, { fetch });
    const both = Promise.all([service.refresh(), service.refresh()]);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    release(okResponse());
    await both;
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("keeps the 30 newest snapshots", async () => {
    let clock = Date.parse("2026-12-01T00:00:00.000Z");
    const service = openRouterPriceService(db, { fetch: vi.fn().mockImplementation(async () => okResponse()), now: () => new Date(clock) });
    for (let index = 0; index < 32; index += 1) {
      clock += 60_000;
      await service.refresh();
    }
    const rows = await db.select({ retrievedAt: modelPriceSnapshots.retrievedAt }).from(modelPriceSnapshots);
    expect(rows).toHaveLength(30);
    expect(Math.min(...rows.map((row) => row.retrievedAt.getTime()))).toBe(Date.parse("2026-12-01T00:03:00.000Z"));
  });

  it("reads nothing when pricing is off", async () => {
    await db.insert(instanceSettings).values({ general: { openRouterPricing: { enabled: false } }, experimental: {} });
    const fetch = vi.fn();
    const status = await openRouterPriceService(db, { fetch }).refresh();
    expect(fetch).not.toHaveBeenCalled();
    expect(status.state).toBe("disabled");
  });

  it("reads the list at startup only when an agent uses OpenRouter", async () => {
    const fetch = vi.fn().mockResolvedValue(okResponse());
    await openRouterPriceService(db, { fetch }).start();
    expect(fetch).not.toHaveBeenCalled();

    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "OpenRouter", issuePrefix: `O${companyId.slice(0, 4).toUpperCase()}` });
    await db.insert(agents).values({
      id: randomUUID(), companyId, name: "Writer", role: "engineer", status: "idle", adapterType: "opencode_local",
      adapterConfig: { model: "openrouter/anthropic/claude-sonnet-5", env: { OPENROUTER_API_KEY: { type: "secret_ref", secretId: randomUUID() } } },
    });
    await openRouterPriceService(db, { fetch }).start();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  });

  it("asks for a read when a price is needed and the list is missing", async () => {
    const fetch = vi.fn().mockResolvedValue(okResponse());
    await openRouterPriceService(db, { fetch }).start();
    expect(openRouterRate("anthropic/claude-sonnet-5")).toBeNull();
    await vi.waitFor(() => expect(openRouterRate("anthropic/claude-sonnet-5")).not.toBeNull());
    expect(fetch).toHaveBeenCalledOnce();
  });
});
