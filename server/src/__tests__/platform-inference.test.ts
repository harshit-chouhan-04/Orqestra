import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { agents, companies, costEvents, createDb, creditLedgerEntries, heartbeatRuns, platformInferenceCalls } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { platformInferenceProxyRoutes } from "../routes/platform-inference.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { costService } from "../services/costs.js";
import { creditBalanceMicro } from "../services/credits.js";
import { accountRunCost } from "../services/run-cost-accounting.js";
import { pricePlatformCall } from "../services/platform-inference-meter.js";
import { resetOpenRouterPricesForTests, setOpenRouterPricesForTests } from "../services/openrouter-prices.js";
import {
  createPlatformInferenceProxy,
  createSseUsageReader,
  PLATFORM_RUN_CEILING_MESSAGE,
  usageFromCompletion,
} from "../services/platform-inference-proxy.js";

const PLATFORM_KEY = "sk-or-v1-platform-test-key";
const MODEL = "vendor/small-model";

const completion = (costUsd: number, id = `gen-${randomUUID()}`) => ({
  id, model: MODEL, choices: [{ message: { role: "assistant", content: "ok" } }],
  usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 }, cost: costUsd },
});

describe("reading usage from OpenRouter responses", () => {
  it("separates cached prompt tokens and keeps the reported cost", () => {
    expect(usageFromCompletion(completion(0.002, "gen-1"), MODEL)).toEqual({
      model: MODEL, providerRequestId: "gen-1", inputTokens: 100, cachedInputTokens: 20, outputTokens: 30, reportedCostUsd: 0.002,
    });
    expect(usageFromCompletion({ id: "x" }, MODEL)).toBeNull();
  });

  it("finds the usage in the last event of a stream split across chunks", () => {
    const reader = createSseUsageReader(MODEL);
    const events = `data: ${JSON.stringify({ id: "gen-2", choices: [{ delta: { content: "o" } }] })}\n\n`
      + `data: ${JSON.stringify({ id: "gen-2", choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, cost: 0.0001 } })}\n\ndata: [DONE]\n\n`;
    reader.push(events.slice(0, 37));
    reader.push(events.slice(37));
    expect(reader.finish()).toMatchObject({ providerRequestId: "gen-2", inputTokens: 10, outputTokens: 4, reportedCostUsd: 0.0001 });
  });

  it("uses OpenRouter's reported cost when the list price cannot price the call", () => {
    const priced = pricePlatformCall({ model: MODEL, providerRequestId: null, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reportedCostUsd: 0.25 });
    expect(priced).toMatchObject({ costCents: "25.0000000", costStatus: "reported" });
    expect(pricePlatformCall({ model: MODEL, providerRequestId: null, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reportedCostUsd: null }).costStatus)
      .toBe("unpriced");
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("platform inference proxy", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let upstreamCalls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> | null }> = [];
  let upstreamReply: () => Response = () => Response.json(completion(0.01));

  const fetchImpl: typeof fetch = async (url, init) => {
    upstreamCalls.push({
      url: String(url),
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
    });
    return upstreamReply();
  };
  const env = { PAPERCLIP_PLATFORM_OPENROUTER_API_KEY: PLATFORM_KEY, PAPERCLIP_PLATFORM_OPENROUTER_BASE_URL: "https://upstream.test/api/v1",
    PAPERCLIP_API_URL: "http://127.0.0.1:3100", BETTER_AUTH_SECRET: "test-secret" };
  const proxy = createPlatformInferenceProxy({ env, fetchImpl });

  function app() {
    const server = express();
    server.use(express.json());
    server.use("/api/internal/platform-inference", platformInferenceProxyRoutes(db, proxy));
    server.use(errorHandler);
    return server;
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-platform-inference-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    resetOpenRouterPricesForTests();
    await tempDb?.cleanup();
  });

  beforeEach(async () => {
    // Most cases price from OpenRouter's reported cost; one turns the list price on.
    setOpenRouterPricesForTests({ prices: {}, retrievedAt: new Date(), settings: { enabled: false } });
    upstreamCalls = [];
    upstreamReply = () => Response.json(completion(0.01));
    await instanceSettingsService(db).updateGeneral({ credits: {
      enabled: true, markup: 2, creditValueUsdCents: 1, runCeilingCredits: 2000, platformModels: [`openrouter/${MODEL}`],
    } });
  });

  async function newRun(status = "running") {
    const prefix = `P${randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase()}`;
    const [company] = await db.insert(companies).values({ name: "Platform test", issuePrefix: prefix }).returning({ id: companies.id });
    const companyId = company!.id;
    const agentId = randomUUID();
    const runId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: "Writer", adapterType: "opencode_local", runtimeConfig: { platformInference: true } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status, contextSnapshot: { paidBy: "platform" } });
    const prepared = await proxy.prepareRuntime(db, { companyId, agentId, runId, model: `openrouter/${MODEL}` });
    return { companyId, agentId, runId, token: prepared.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN!, prepared };
  }

  const chat = (token: string, body: Record<string, unknown> = { model: MODEL, messages: [{ role: "user", content: "hi" }] }) =>
    request(app()).post("/api/internal/platform-inference/v1/chat/completions").set("authorization", `Bearer ${token}`).send(body);

  const callsFor = (runId: string) => db.select().from(platformInferenceCalls).where(eq(platformInferenceCalls.runId, runId));

  it("gives a run a token and the proxy URL, never the key", async () => {
    const { prepared } = await newRun();
    expect(prepared.env.OPENROUTER_API_KEY).toBe("");
    expect(prepared.env.PAPERCLIP_OPENROUTER_PROXY_URL).toBe("http://127.0.0.1:3100/api/internal/platform-inference/v1");
    expect(JSON.stringify(prepared.env)).not.toContain(PLATFORM_KEY);
    expect(prepared.secretValues).toContain(PLATFORM_KEY);
    expect(prepared.model).toBe(`openrouter/${MODEL}`);
  });

  it("refuses to prepare a run when credits are off, the key is missing, or the model is not allowed", async () => {
    const { companyId, agentId, runId } = await newRun();
    const input = { companyId, agentId, runId, model: `openrouter/${MODEL}` };
    await expect(proxy.prepareRuntime(db, { ...input, model: "openrouter/vendor/other" })).rejects.toMatchObject({ details: { code: "platform_model_not_allowed" } });
    await expect(createPlatformInferenceProxy({ env: { ...env, PAPERCLIP_PLATFORM_OPENROUTER_API_KEY: "" }, fetchImpl }).prepareRuntime(db, input))
      .rejects.toMatchObject({ details: { code: "platform_key_missing" } });
    await instanceSettingsService(db).updateGeneral({ credits: { enabled: false } });
    await expect(proxy.prepareRuntime(db, input)).rejects.toMatchObject({ details: { code: "platform_inference_disabled" } });
  });

  it("forwards a call with our key, asks for usage, and records it", async () => {
    const run = await newRun();
    const res = await chat(run.token);
    expect(res.status).toBe(200);
    expect(res.body.choices[0].message.content).toBe("ok");
    expect(upstreamCalls).toHaveLength(1);
    expect(upstreamCalls[0]!.url).toBe("https://upstream.test/api/v1/chat/completions");
    expect(upstreamCalls[0]!.headers.authorization).toBe(`Bearer ${PLATFORM_KEY}`);
    expect(upstreamCalls[0]!.body).toMatchObject({ model: MODEL, usage: { include: true } });
    expect(await callsFor(run.runId)).toEqual([expect.objectContaining({
      model: MODEL, inputTokens: 100, cachedInputTokens: 20, outputTokens: 30, costCents: "1.0000000", costStatus: "reported",
    })]);
  });

  it("meters a streamed call from its last event", async () => {
    const run = await newRun();
    upstreamReply = () => new Response(
      `data: ${JSON.stringify({ id: "gen-s", choices: [{ delta: { content: "hi" } }] })}\n\n`
      + `data: ${JSON.stringify({ id: "gen-s", choices: [], usage: { prompt_tokens: 50, completion_tokens: 5, cost: 0.003 } })}\n\ndata: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
    const res = await chat(run.token, { model: MODEL, stream: true, messages: [] });
    expect(res.status).toBe(200);
    expect(res.text).toContain("[DONE]");
    expect(await callsFor(run.runId)).toEqual([expect.objectContaining({ providerRequestId: "gen-s", inputTokens: 50, costCents: "0.3000000" })]);
  });

  it("refuses a bad token, an ended run, and a model off the list", async () => {
    const run = await newRun();
    expect((await chat("pcplat_v1.forged.sig")).status).toBe(401);
    expect((await chat(run.token, { model: "vendor/other", messages: [] })).status).toBe(403);
    expect((await chat(run.token, { model: MODEL, models: [MODEL, "vendor/other"], messages: [] })).status).toBe(403);
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run.runId));
    expect((await chat(run.token)).body.error.code).toBe("run_not_active");
    expect(upstreamCalls).toHaveLength(0);
  });

  it("binds the token to its run", async () => {
    const first = await newRun();
    const second = await newRun();
    const forged = proxy.signToken({ companyId: second.companyId, agentId: first.agentId, runId: first.runId, expiresAt: Date.now() + 60_000 });
    expect((await chat(forged)).status).toBe(401);
    const expired = proxy.signToken({ companyId: first.companyId, agentId: first.agentId, runId: first.runId, expiresAt: Date.now() - 1 });
    expect((await chat(expired)).status).toBe(401);
  });

  it("prices from the list price when it is on, and refuses a model it cannot price", async () => {
    setOpenRouterPricesForTests({ prices: { [MODEL]: ["0.000001", "0.000002", "0", "0"] }, retrievedAt: new Date() });
    const run = await newRun();
    expect((await chat(run.token)).status).toBe(200);
    // 100 input × $0.000001 + 20 cached × $0 + 30 output × $0.000002 = $0.00016.
    expect(await callsFor(run.runId)).toEqual([expect.objectContaining({ costCents: "0.0160000", costStatus: "estimated" })]);

    setOpenRouterPricesForTests({ prices: {}, retrievedAt: new Date() });
    await expect(proxy.prepareRuntime(db, { companyId: run.companyId, agentId: run.agentId, runId: run.runId, model: `openrouter/${MODEL}` }))
      .rejects.toMatchObject({ details: { code: "platform_model_unpriced" } });
  });

  it("stops a run at its spending ceiling", async () => {
    await instanceSettingsService(db).updateGeneral({ credits: {
      enabled: true, markup: 2, creditValueUsdCents: 1, runCeilingCredits: 3, platformModels: [`openrouter/${MODEL}`],
    } });
    const run = await newRun();
    // Each call costs 1¢ = 2 credits; the second reaches the 3-credit ceiling.
    expect((await chat(run.token)).status).toBe(200);
    expect((await chat(run.token)).status).toBe(200);
    const stopped = await chat(run.token);
    expect(stopped.status).toBe(402);
    expect(stopped.body.error).toEqual({ code: "platform_run_ceiling", message: PLATFORM_RUN_CEILING_MESSAGE });
    expect(upstreamCalls).toHaveLength(2);
  });

  it("settles a platform run from the proxy's calls, not the agent's report, and charges credits", async () => {
    const run = await newRun();
    await chat(run.token);
    upstreamReply = () => Response.json(completion(0.02));
    await chat(run.token);
    await db.update(heartbeatRuns).set({
      status: "succeeded", finishedAt: new Date(), costAccountingPending: true,
      // The agent claims far less than the proxy saw.
      usageJson: { accountingReceiptReady: true, provider: "openrouter", model: MODEL, billingType: "metered_api", costUsd: 0.000001, inputTokens: 1 },
    }).where(eq(heartbeatRuns.id, run.runId));

    expect(await accountRunCost(db, run.runId)).toBe(true);
    const rows = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, run.runId));
    expect(rows).toEqual([expect.objectContaining({ paidBy: "platform", costCents: 3, inputTokens: 200, outputTokens: 60 })]);
    // 3¢ × 2 ÷ 1¢ = 6 credits.
    expect(await creditBalanceMicro(db, run.companyId)).toBe(-6_000_000n);
  });

  it("charges a call that finishes after its run was settled", async () => {
    const run = await newRun();
    await db.update(heartbeatRuns).set({ status: "succeeded", finishedAt: new Date(), costAccountingPending: true,
      usageJson: { accountingReceiptReady: true } }).where(eq(heartbeatRuns.id, run.runId));
    expect(await accountRunCost(db, run.runId)).toBe(true);
    expect(await creditBalanceMicro(db, run.companyId)).toBe(0n);

    // The proxy accepted this call while the run was live; it completes late.
    const { recordPlatformCall } = await import("../services/platform-inference-meter.js");
    await recordPlatformCall(db, { companyId: run.companyId, agentId: run.agentId, runId: run.runId,
      usage: { model: MODEL, providerRequestId: "late-1", inputTokens: 10, cachedInputTokens: 0, outputTokens: 1, reportedCostUsd: 0.01 } });
    expect(await creditBalanceMicro(db, run.companyId)).toBe(-2_000_000n);
    const [call] = await callsFor(run.runId);
    expect(call?.costEventId).toBeTruthy();
  });

  it("never charges usage an agent reports itself on a platform run", async () => {
    const run = await newRun();
    const event = await costService(db).createEvent(run.companyId, {
      idempotencyKey: "agent-report", agentId: run.agentId, heartbeatRunId: run.runId, provider: "openrouter", model: MODEL,
      billingType: "metered_api", costCents: "5", occurredAt: new Date(),
    });
    expect(event.paidBy).toBe("unknown");
    expect(await db.select().from(creditLedgerEntries).where(eq(creditLedgerEntries.companyId, run.companyId))).toEqual([]);
  });
});
