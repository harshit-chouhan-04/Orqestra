import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { and, eq, inArray } from "drizzle-orm";
import { companies, heartbeatRuns, type Db } from "@paperclipai/db";
import {
  costCentsToCreditMicro,
  creditsToMicro,
  PLATFORM_INFERENCE_PROXY_PATH,
  type CreditsSettings,
} from "@paperclipai/shared";
import { OPENROUTER_ATTRIBUTION_HEADERS } from "@paperclipai/shared/openrouter-attribution";
import { unprocessable } from "../errors.js";
import { loadCreditsSettings } from "./credits.js";
import { isOpenRouterPricingEnabled, openRouterRate } from "./openrouter-prices.js";
import { openRouterModelId } from "./openrouter-pricing.js";
import { platformRunSpentCents, recordPlatformCall, type PlatformCallUsage } from "./platform-inference-meter.js";

/**
 * Orqestra's own OpenRouter key, kept on the server
 * (doc/plans/2026-12-09-orqestra-saas-step2-credits.md, section 3).
 *
 * A run on the platform key gets an empty `OPENROUTER_API_KEY`, the proxy URL
 * and a signed token naming its company, agent and run. The proxy accepts the
 * token only while that run is queued or running, forwards only the models the
 * `credits` setting allows, stops a run at its spending ceiling, and records
 * every call it forwards: that record is the run's cost.
 *
 * The key comes from `PAPERCLIP_PLATFORM_OPENROUTER_API_KEY` or the file named
 * by `PAPERCLIP_PLATFORM_OPENROUTER_API_KEY_FILE`, never from instance settings.
 */

const TOKEN_PREFIX = "pcplat_v1.";
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const PROXY_REQUEST_TIMEOUT_MS = 180_000;
const MAX_PROXY_REQUEST_BYTES = 16 * 1024 * 1024;
const DEFAULT_UPSTREAM = "https://openrouter.ai/api/v1";
const LIVE_RUN_STATUSES = ["queued", "running"];

export const PLATFORM_RUN_CEILING_MESSAGE = "This request reached the most one run may spend.";

type Env = Record<string, string | undefined>;

export interface PlatformTokenClaims {
  companyId: string;
  agentId: string;
  runId: string;
  expiresAt: number;
}

export interface PreparedPlatformRuntime {
  env: Record<string, string>;
  secretValues: string[];
  model: string;
}

export function readPlatformOpenRouterKey(env: Env): string | null {
  const direct = env.PAPERCLIP_PLATFORM_OPENROUTER_API_KEY?.trim();
  if (direct) return direct;
  const file = env.PAPERCLIP_PLATFORM_OPENROUTER_API_KEY_FILE?.trim();
  if (!file) return null;
  try {
    return readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

function signingKeyFor(env: Env): Buffer {
  const seed = env.PAPERCLIP_AGENT_JWT_SECRET?.trim() || env.BETTER_AUTH_SECRET?.trim();
  return seed
    ? createHash("sha256").update("orqestra-platform-inference-token-v1:").update(seed).digest()
    : randomBytes(32);
}

/** Models the setting allows, as OpenRouter ids (`vendor/model`). */
/** Marks a fast response that ran on Orqestra's key, as Cloud-sponsored ones mark theirs. */
export const PLATFORM_FAST_RESPONSE_PROVIDER = "openrouter_platform" as const;

/**
 * The model quick replies use on Orqestra's key for a company, or null when
 * they do not run there: only a personal workspace, only while credits are on
 * and the key is configured, on the first allowed model that has a price.
 */
export async function platformFastResponseModel(db: Db, companyId: string, env: Env = process.env): Promise<string | null> {
  if (!readPlatformOpenRouterKey(env)) return null;
  const [company] = await db.select({ personalOwnerUserId: companies.personalOwnerUserId }).from(companies)
    .where(eq(companies.id, companyId));
  if (!company?.personalOwnerUserId) return null;
  const settings = await loadCreditsSettings(db);
  if (!settings.enabled) return null;
  for (const model of settings.platformModels) {
    const id = openRouterModelId(model);
    if (id && (!isOpenRouterPricingEnabled() || openRouterRate(id))) return id;
  }
  return null;
}

/** For a call the server makes itself on Orqestra's key: the key, and a fetch that honours the upstream override. */
export function platformOpenRouterAccess(env: Env = process.env, fetchImpl: typeof fetch = fetch): { credential: string; fetch: typeof fetch } | null {
  const credential = readPlatformOpenRouterKey(env);
  if (!credential) return null;
  const upstreamBase = (env.PAPERCLIP_PLATFORM_OPENROUTER_BASE_URL?.trim() || DEFAULT_UPSTREAM).replace(/\/+$/, "");
  const platformFetch: typeof fetch = (url, init) => {
    const raw = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
    return fetchImpl(raw.startsWith(DEFAULT_UPSTREAM) ? `${upstreamBase}${raw.slice(DEFAULT_UPSTREAM.length)}` : url, init);
  };
  return { credential, fetch: platformFetch };
}

export function allowedPlatformModels(settings: CreditsSettings): Set<string> {
  return new Set(settings.platformModels.map((model) => openRouterModelId(model)).filter((id): id is string => Boolean(id)));
}

function sendError(res: ServerResponse, status: number, code: string, message: string) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify({ error: { code, message } }));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Usage from an OpenRouter chat completion (or its last stream chunk). */
export function usageFromCompletion(body: Record<string, unknown>, fallbackModel: string): PlatformCallUsage | null {
  const usage = record(body.usage);
  if (Object.keys(usage).length === 0) return null;
  const prompt = count(usage.prompt_tokens);
  const cached = Math.min(prompt, count(record(usage.prompt_tokens_details).cached_tokens));
  const cost = typeof usage.cost === "number" && Number.isFinite(usage.cost) && usage.cost >= 0 ? usage.cost : null;
  return {
    model: typeof body.model === "string" && body.model.trim() ? body.model.trim() : fallbackModel,
    providerRequestId: typeof body.id === "string" && body.id ? body.id : null,
    inputTokens: prompt - cached,
    cachedInputTokens: cached,
    outputTokens: count(usage.completion_tokens),
    reportedCostUsd: cost,
  };
}

/** Reads `data:` events from a server-sent event stream and keeps the last usage. */
export function createSseUsageReader(fallbackModel: string) {
  let buffer = "";
  let last: PlatformCallUsage | null = null;
  let id: string | null = null;
  const take = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    try {
      const parsed = record(JSON.parse(data));
      if (typeof parsed.id === "string" && parsed.id) id = parsed.id;
      const usage = usageFromCompletion(parsed, fallbackModel);
      if (usage) last = usage;
    } catch { /* A partial or foreign event carries no usage. */ }
  };
  return {
    push(text: string) {
      buffer += text;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) take(line);
    },
    finish(): PlatformCallUsage | null {
      if (buffer) take(buffer);
      buffer = "";
      return last ? { ...(last as PlatformCallUsage), providerRequestId: (last as PlatformCallUsage).providerRequestId ?? id } : null;
    },
  };
}

export function createPlatformInferenceProxy(options: { env?: Env; fetchImpl?: typeof fetch; now?: () => number } = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const signingKey = signingKeyFor(env);
  const upstreamBase = (env.PAPERCLIP_PLATFORM_OPENROUTER_BASE_URL?.trim() || DEFAULT_UPSTREAM).replace(/\/+$/, "");

  function signToken(claims: PlatformTokenClaims): string {
    const payload = Buffer.from(JSON.stringify({ c: claims.companyId, a: claims.agentId, r: claims.runId, e: claims.expiresAt }), "utf8")
      .toString("base64url");
    return `${TOKEN_PREFIX}${payload}.${createHmac("sha256", signingKey).update(payload).digest("base64url")}`;
  }

  function verifyToken(presented: string): PlatformTokenClaims | null {
    if (!presented.startsWith(TOKEN_PREFIX)) return null;
    const [payload, signature, extra] = presented.slice(TOKEN_PREFIX.length).split(".");
    if (!payload || !signature || extra !== undefined) return null;
    const expected = Buffer.from(createHmac("sha256", signingKey).update(payload).digest("base64url"), "utf8");
    const actual = Buffer.from(signature, "utf8");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
    try {
      const parsed = record(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
      const claims = { companyId: parsed.c, agentId: parsed.a, runId: parsed.r, expiresAt: parsed.e };
      if (typeof claims.companyId !== "string" || typeof claims.agentId !== "string" || typeof claims.runId !== "string"
        || typeof claims.expiresAt !== "number" || claims.expiresAt <= now()) return null;
      return claims as PlatformTokenClaims;
    } catch {
      return null;
    }
  }

  /** Checks that a run may use the platform key, and returns what its process gets. */
  async function prepareRuntime(db: Db, input: { companyId: string; agentId: string; runId: string; model: unknown }): Promise<PreparedPlatformRuntime> {
    const settings = await loadCreditsSettings(db);
    if (!settings.enabled) {
      throw unprocessable("Credits are turned off, so this agent cannot run on Orqestra's model key.", { code: "platform_inference_disabled" });
    }
    const apiKey = readPlatformOpenRouterKey(env);
    if (!apiKey) {
      throw unprocessable("Orqestra's model key is not configured on this server.", { code: "platform_key_missing" });
    }
    const modelId = typeof input.model === "string" ? openRouterModelId(input.model) : null;
    if (!modelId || !allowedPlatformModels(settings).has(modelId)) {
      throw unprocessable(`The model ${modelId ?? "(none)"} is not available on Orqestra's model key.`, {
        code: "platform_model_not_allowed", model: modelId,
      });
    }
    if (isOpenRouterPricingEnabled() && !openRouterRate(modelId)) {
      throw unprocessable(`The model ${modelId} has no current price, so it cannot run on Orqestra's model key.`, {
        code: "platform_model_unpriced", model: modelId,
      });
    }
    const origin = (env.PAPERCLIP_API_URL?.trim() || "http://127.0.0.1:3100").replace(/\/+$/, "");
    const token = signToken({ companyId: input.companyId, agentId: input.agentId, runId: input.runId, expiresAt: now() + TOKEN_TTL_MS });
    return {
      env: {
        OPENROUTER_API_KEY: "",
        PAPERCLIP_OPENROUTER_PROXY_URL: `${origin}${PLATFORM_INFERENCE_PROXY_PATH}`,
        PAPERCLIP_OPENROUTER_PROXY_TOKEN: token,
      },
      secretValues: [token, apiKey],
      model: `openrouter/${modelId}`,
    };
  }

  async function readBody(req: IncomingMessage & { body?: unknown }): Promise<Buffer | null> {
    // The server's JSON parser usually ran already; an unparsed body is read here.
    if (typeof req.body === "string" || (req.body && typeof req.body === "object" && Object.keys(req.body).length > 0)) {
      return Buffer.from(typeof req.body === "string" ? req.body : JSON.stringify(req.body), "utf8");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_PROXY_REQUEST_BYTES) return null;
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }

  async function handle(db: Db, req: IncomingMessage & { body?: unknown }, res: ServerResponse, subpath: string): Promise<void> {
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const claims = auth.startsWith("Bearer ") ? verifyToken(auth.slice(7).trim()) : null;
    if (!claims) return sendError(res, 401, "unauthorized", "Invalid or expired platform inference token");
    const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, claims.runId), eq(heartbeatRuns.companyId, claims.companyId),
      eq(heartbeatRuns.agentId, claims.agentId), inArray(heartbeatRuns.status, LIVE_RUN_STATUSES),
    ));
    if (!run) return sendError(res, 401, "run_not_active", "This run has ended; its platform inference token no longer works");

    const settings = await loadCreditsSettings(db);
    const apiKey = readPlatformOpenRouterKey(env);
    if (!settings.enabled || !apiKey) return sendError(res, 503, "platform_inference_unavailable", "Orqestra's model key is not available");

    const path = subpath.replace(/^\/+/, "");
    const method = (req.method ?? "GET").toUpperCase();
    if (path === "models" && method === "GET") {
      const upstream = await fetchImpl(`${upstreamBase}/models`, {
        headers: { ...OPENROUTER_ATTRIBUTION_HEADERS, authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(PROXY_REQUEST_TIMEOUT_MS),
      }).catch(() => null);
      if (!upstream) return sendError(res, 502, "upstream_unavailable", "Could not reach the model provider");
      res.statusCode = upstream.status;
      res.setHeader("content-type", upstream.headers.get("content-type") ?? "application/json");
      res.end(await upstream.text());
      return;
    }
    if (path !== "chat/completions" || method !== "POST") {
      return sendError(res, 404, "unsupported_endpoint", "Only chat completions are available on Orqestra's model key");
    }

    const raw = await readBody(req);
    if (!raw) return sendError(res, 413, "payload_too_large", "Request body too large");
    let body: Record<string, unknown>;
    try {
      body = record(JSON.parse(raw.toString("utf8")));
    } catch {
      return sendError(res, 400, "invalid_json", "Invalid JSON payload");
    }
    const allowed = allowedPlatformModels(settings);
    const modelId = typeof body.model === "string" ? openRouterModelId(body.model) : null;
    const extraModels = Array.isArray(body.models) ? body.models : body.models === undefined ? [] : [null];
    if (!modelId || !allowed.has(modelId) || body.route !== undefined
      || extraModels.some((entry) => typeof entry !== "string" || !allowed.has(openRouterModelId(entry) ?? ""))) {
      return sendError(res, 403, "model_not_allowed", `The model ${modelId ?? "(none)"} is not available on Orqestra's model key`);
    }

    // The ceiling guards against a runaway loop; it is not a budget.
    const spent = await platformRunSpentCents(db, claims.companyId, claims.runId);
    const rate = { markup: settings.markup, creditValueUsdCents: settings.creditValueUsdCents };
    if (settings.runCeilingCredits > 0 && costCentsToCreditMicro(spent, rate) >= creditsToMicro(settings.runCeilingCredits)) {
      return sendError(res, 402, "platform_run_ceiling", PLATFORM_RUN_CEILING_MESSAGE);
    }

    // Ask OpenRouter to report usage and cost on every response.
    const forward = { ...body, model: modelId, usage: { ...record(body.usage), include: true } };
    const abort = new AbortController();
    const onClose = () => { if (!res.writableEnded) abort.abort(); };
    res.on("close", onClose);
    try {
      const upstream = await fetchImpl(`${upstreamBase}/chat/completions`, {
        method: "POST",
        headers: {
          ...OPENROUTER_ATTRIBUTION_HEADERS,
          accept: typeof req.headers.accept === "string" ? req.headers.accept : "application/json",
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(forward),
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(PROXY_REQUEST_TIMEOUT_MS)]),
      }).catch((error: unknown) => (abort.signal.aborted ? null : error instanceof Error ? error : new Error(String(error))));
      if (upstream === null) return;
      if (upstream instanceof Error) return sendError(res, 502, "upstream_unavailable", "Could not reach the model provider");

      res.statusCode = upstream.status;
      const contentType = upstream.headers.get("content-type") ?? "application/json";
      res.setHeader("content-type", contentType);
      res.setHeader("cache-control", "no-store");
      // The call is recorded before the response finishes, so a run can never
      // end while its last call is still unrecorded.
      const meter = (usage: PlatformCallUsage | null) => recordPlatformCall(db, {
        companyId: claims.companyId, agentId: claims.agentId, runId: claims.runId,
        // A completed call that reported no usage is recorded unpriced, never dropped.
        usage: usage ?? { model: modelId, providerRequestId: null, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reportedCostUsd: null },
      });
      if (upstream.body && contentType.includes("text/event-stream")) {
        const reader = createSseUsageReader(modelId);
        const decoder = new TextDecoder();
        const stream = upstream.body.getReader();
        try {
          for (;;) {
            const { done, value } = await stream.read();
            if (done) break;
            reader.push(decoder.decode(value, { stream: true }));
            if (!res.writableEnded) res.write(value);
          }
          reader.push(decoder.decode());
        } catch {
          // The client went away or the stream broke; usage seen so far still counts.
        }
        const usage = reader.finish();
        try {
          if (upstream.ok || usage) await meter(usage);
        } finally {
          if (!res.writableEnded) res.end();
        }
      } else {
        const text = await upstream.text();
        let usage: PlatformCallUsage | null = null;
        if (upstream.ok) {
          try { usage = usageFromCompletion(record(JSON.parse(text)), modelId); } catch { usage = null; }
        }
        try {
          if (upstream.ok || usage) await meter(usage);
        } finally {
          res.end(text);
        }
      }
    } finally {
      res.off("close", onClose);
    }
  }

  return { prepareRuntime, handle, signToken, verifyToken };
}

export type PlatformInferenceProxy = ReturnType<typeof createPlatformInferenceProxy>;

let defaultProxy: PlatformInferenceProxy | null = null;
export function getDefaultPlatformInferenceProxy(): PlatformInferenceProxy {
  defaultProxy ??= createPlatformInferenceProxy();
  return defaultProxy;
}
