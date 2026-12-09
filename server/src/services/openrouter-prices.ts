import { createHash } from "node:crypto";
import { and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { agents, instanceSettings, modelPriceSnapshots, type Db } from "@paperclipai/db";
import {
  openRouterPricingSettingsOverrideSchema,
  resolveOpenRouterPricingSettings,
  type ModelPriceListState,
  type ModelPriceListStatus,
  type OpenRouterPricingSettings,
} from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";

/**
 * OpenRouter's public price list, stored as versioned snapshots
 * (doc/plans/2026-12-08-openrouter-pricing.md).
 *
 * The rate cards are synchronous, so the newest usable snapshot and the
 * settings live in this module. A lookup that finds the snapshot due or
 * missing asks for a refresh; nothing polls.
 */

const SOURCE = "openrouter";
/** Snapshots kept; a cost keeps only its snapshot's version string. */
const KEEP_SNAPSHOTS = 30;
const FETCH_TIMEOUT_MS = 30_000;
const MAX_BODY_BYTES = 20 * 1024 * 1024;

/** `[prompt, completion, cacheRead, cacheWrite]`, decimal strings in USD per token. */
export type OpenRouterRate = readonly [string, string, string, string];

interface Snapshot {
  version: string;
  retrievedAt: Date;
  prices: ReadonlyMap<string, OpenRouterRate>;
}

const state: {
  snapshot: Snapshot | null;
  settings: OpenRouterPricingSettings;
  inflight: Promise<void> | null;
  lastError: { message: string; at: Date } | null;
  requestRefresh: (() => void) | null;
} = {
  snapshot: null,
  settings: resolveOpenRouterPricingSettings(null),
  inflight: null,
  lastError: null,
  requestRefresh: null,
};

const HOUR_MS = 60 * 60 * 1000;

function listState(now: Date): ModelPriceListState {
  const { settings, snapshot } = state;
  if (!settings.enabled) return "disabled";
  if (!snapshot) return "missing";
  const age = now.getTime() - snapshot.retrievedAt.getTime();
  if (age >= settings.stopPricingAfterHours * HOUR_MS) return "stale";
  if (age >= settings.refreshAfterHours * HOUR_MS) return "due";
  return "fresh";
}

/**
 * The OpenRouter rate for a model id (without the `openrouter/` prefix) and the
 * snapshot version it comes from, or null when OpenRouter usage cannot be
 * priced: pricing is off, the list is missing or stale, or the model is not in
 * it. Asks for a refresh when the list is due, stale or missing.
 */
export function openRouterRate(modelId: string, now = new Date()): { rate: OpenRouterRate; version: string } | null {
  const current = listState(now);
  if (current === "disabled") return null;
  if (current !== "fresh") state.requestRefresh?.();
  if (current === "missing" || current === "stale") return null;
  const rate = state.snapshot!.prices.get(modelId);
  return rate ? { rate, version: state.snapshot!.version } : null;
}

/** Whether a model can be priced now, without asking for a refresh. */
export function isOpenRouterModelPriced(modelId: string, now = new Date()): boolean {
  const current = listState(now);
  return (current === "fresh" || current === "due") && state.snapshot!.prices.has(modelId);
}

export function isOpenRouterPricingEnabled(): boolean {
  return state.settings.enabled;
}

/** Applies changed settings at once, so the rate cards never use old ones. */
export function applyOpenRouterPricingSettings(settings: OpenRouterPricingSettings): void {
  state.settings = settings;
}

// ---------------------------------------------------------------------------
// Reading the list
// ---------------------------------------------------------------------------

const DECIMAL = /^\d+(\.\d+)?$/;

function decimal(value: unknown): string | null {
  return typeof value === "string" && DECIMAL.test(value.trim()) ? value.trim() : null;
}

function higher(left: string, right: string | null): string {
  return right !== null && Number(right) > Number(left) ? right : left;
}

/**
 * The prices of each model in an OpenRouter `/api/v1/models` response.
 * - A model without a plain, non-negative prompt and completion price is left
 *   out: variable prices (`-1`) are never priced.
 * - A missing cache price uses the prompt price.
 * - A model with `overrides` (long context, time windows) keeps the highest
 *   price of each kind, because a run total cannot show which one applied.
 * Throws when the response is not a model list.
 */
export function normalizeOpenRouterPriceList(body: unknown): Map<string, OpenRouterRate> {
  const data = body && typeof body === "object" ? (body as { data?: unknown }).data : undefined;
  if (!Array.isArray(data)) throw new Error("The response is not an OpenRouter model list");
  const prices = new Map<string, OpenRouterRate>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object") continue;
    const { id, pricing } = entry as { id?: unknown; pricing?: unknown };
    if (typeof id !== "string" || !id.trim() || !pricing || typeof pricing !== "object") continue;
    const base = pricing as Record<string, unknown>;
    let prompt = decimal(base.prompt);
    let completion = decimal(base.completion);
    if (prompt === null || completion === null) continue;
    let cacheRead = decimal(base.input_cache_read) ?? prompt;
    let cacheWrite = decimal(base.input_cache_write) ?? prompt;
    const overrides = Array.isArray(base.overrides) ? base.overrides : [];
    let variable = false;
    for (const tier of overrides) {
      if (!tier || typeof tier !== "object") continue;
      const values = tier as Record<string, unknown>;
      for (const key of ["prompt", "completion", "input_cache_read", "input_cache_write"] as const) {
        if (values[key] !== undefined && decimal(values[key]) === null) variable = true;
      }
      prompt = higher(prompt, decimal(values.prompt));
      completion = higher(completion, decimal(values.completion));
      cacheRead = higher(cacheRead, decimal(values.input_cache_read));
      cacheWrite = higher(cacheWrite, decimal(values.input_cache_write));
    }
    if (variable) continue;
    prices.set(id.trim(), [prompt, completion, cacheRead, cacheWrite]);
  }
  return prices;
}

function versionOf(retrievedAt: Date, prices: ReadonlyMap<string, OpenRouterRate>): string {
  const canonical = JSON.stringify([...prices.entries()].sort(([left], [right]) => left.localeCompare(right)));
  const hash = createHash("sha256").update(canonical).digest("hex").slice(0, 12);
  return `${SOURCE}-${retrievedAt.toISOString()}-${hash}`;
}

async function readBody(response: Response): Promise<unknown> {
  const declared = Number(response.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) throw new Error("The price list is too large");
  const text = await response.text();
  if (text.length > MAX_BODY_BYTES) throw new Error("The price list is too large");
  return JSON.parse(text);
}

/** A short reason for a failed read, without the response body. */
function failureReason(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") return "The price list did not answer in time";
  if (error instanceof SyntaxError) return "The price list was not valid JSON";
  if (error instanceof Error && error.message.startsWith("The ")) return error.message;
  return "The price list could not be read";
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface OpenRouterPriceDeps {
  fetch?: typeof fetch;
  now?: () => Date;
  /** Called after a new snapshot is stored, for example to wake waiting missions. */
  onUpdated?: () => Promise<void> | void;
}

export function openRouterPriceService(db: Db, deps: OpenRouterPriceDeps = {}) {
  const fetcher = deps.fetch ?? fetch;
  const now = deps.now ?? (() => new Date());

  async function readSettings(): Promise<OpenRouterPricingSettings> {
    const [row] = await db.select({ general: instanceSettings.general }).from(instanceSettings).limit(1);
    const raw = row?.general && typeof row.general === "object" ? (row.general as Record<string, unknown>).openRouterPricing : undefined;
    const parsed = openRouterPricingSettingsOverrideSchema.safeParse(raw);
    const settings = resolveOpenRouterPricingSettings(parsed.success ? parsed.data : null);
    applyOpenRouterPricingSettings(settings);
    return settings;
  }

  async function loadNewest(): Promise<void> {
    const [row] = await db.select().from(modelPriceSnapshots)
      .where(eq(modelPriceSnapshots.source, SOURCE))
      .orderBy(desc(modelPriceSnapshots.retrievedAt)).limit(1);
    if (!row) return;
    if (state.snapshot && state.snapshot.retrievedAt >= row.retrievedAt) return;
    state.snapshot = { version: row.version, retrievedAt: row.retrievedAt, prices: new Map(Object.entries(row.prices)) };
  }

  async function fetchAndStore(settings: OpenRouterPricingSettings): Promise<void> {
    const retrievedAt = now();
    try {
      const response = await fetcher(settings.url, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`The price list answered with status ${response.status}`);
      const prices = normalizeOpenRouterPriceList(await readBody(response));
      if (!prices.size) throw new Error("The price list has no priced models");
      const version = versionOf(retrievedAt, prices);
      await db.transaction(async (tx) => {
        await tx.insert(modelPriceSnapshots).values({
          source: SOURCE, version, retrievedAt, modelCount: prices.size, prices: Object.fromEntries(prices),
        });
        const keep = tx.select({ id: modelPriceSnapshots.id }).from(modelPriceSnapshots)
          .where(eq(modelPriceSnapshots.source, SOURCE))
          .orderBy(desc(modelPriceSnapshots.retrievedAt)).limit(KEEP_SNAPSHOTS);
        await tx.delete(modelPriceSnapshots).where(and(
          eq(modelPriceSnapshots.source, SOURCE),
          sql`${modelPriceSnapshots.id} not in (${keep})`,
        ));
      });
      state.snapshot = { version, retrievedAt, prices };
      state.lastError = null;
      try {
        await deps.onUpdated?.();
      } catch (error) {
        logger.warn({ err: error }, "OpenRouter price list stored, but its update notice failed");
      }
    } catch (error) {
      state.lastError = { message: failureReason(error), at: now() };
      logger.warn({ err: error, url: settings.url }, "OpenRouter price list could not be read; the last copy stays in use");
    }
  }

  /** Reads the list now, unless a read is already running; then waits for that one. */
  async function refresh(): Promise<ModelPriceListStatus> {
    const settings = await readSettings();
    if (settings.enabled) {
      state.inflight ??= fetchAndStore(settings).finally(() => { state.inflight = null; });
      await state.inflight;
    }
    return status();
  }

  async function status(): Promise<ModelPriceListStatus> {
    const settings = await readSettings();
    await loadNewest();
    const at = now();
    const snapshot = state.snapshot;
    const error = state.lastError && (!snapshot || state.lastError.at > snapshot.retrievedAt) ? state.lastError : null;
    return {
      source: SOURCE,
      state: listState(at),
      settings,
      version: snapshot?.version ?? null,
      retrievedAt: snapshot?.retrievedAt.toISOString() ?? null,
      modelCount: snapshot?.prices.size ?? 0,
      refreshing: state.inflight !== null,
      lastError: error?.message ?? null,
      lastErrorAt: error?.at.toISOString() ?? null,
    };
  }

  /** Whether any active agent in the instance is set up for OpenRouter. */
  async function anyOpenRouterAgent(): Promise<boolean> {
    const [row] = await db.select({ id: agents.id }).from(agents).where(and(
      inArray(agents.adapterType, ["opencode_local", "codex_local"]),
      ne(agents.status, "terminated"),
      sql`(${agents.adapterConfig}->'env' ? 'OPENROUTER_API_KEY' or ${agents.adapterConfig}->>'model' like 'openrouter/%')`,
    )).limit(1);
    return Boolean(row);
  }

  /**
   * At startup: load the newest copy, then read the list once if it is due
   * and some agent uses OpenRouter. Later reads happen only when a price is
   * needed or an admin asks.
   */
  async function start(): Promise<void> {
    const settings = await readSettings();
    await loadNewest();
    state.requestRefresh = () => {
      if (state.inflight || !state.settings.enabled) return;
      // A failed read waits before the next automatic try.
      if (state.lastError && now().getTime() - state.lastError.at.getTime() < 5 * 60_000) return;
      void refresh();
    };
    // Not awaited: startup does not wait on the network.
    if (settings.enabled && listState(now()) !== "fresh" && await anyOpenRouterAgent()) void refresh();
  }

  return { start, refresh, status };
}

export type OpenRouterPriceService = ReturnType<typeof openRouterPriceService>;

/** Test helper: use this copy and these settings without a database. */
export function setOpenRouterPricesForTests(input: {
  prices: Record<string, OpenRouterRate>;
  retrievedAt: Date;
  version?: string;
  settings?: Partial<OpenRouterPricingSettings>;
}): void {
  state.snapshot = { version: input.version ?? "openrouter-test", retrievedAt: input.retrievedAt, prices: new Map(Object.entries(input.prices)) };
  state.settings = resolveOpenRouterPricingSettings(input.settings ?? null);
}

/** Test helper: forget the in-memory copy, settings and errors. */
export function resetOpenRouterPricesForTests(): void {
  state.snapshot = null;
  state.settings = resolveOpenRouterPricingSettings(null);
  state.inflight = null;
  state.lastError = null;
  state.requestRefresh = null;
}
