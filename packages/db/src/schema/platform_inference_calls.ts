import { sql } from "drizzle-orm";
import { check, index, integer, jsonb, numeric, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { costEvents } from "./cost_events.js";
import { heartbeatRuns } from "./heartbeat_runs.js";

/**
 * Model calls a run made on Orqestra's own key, as the platform inference proxy
 * saw them (doc/plans/2026-12-09-orqestra-saas-step2-credits.md, section 3).
 * The proxy is the meter for these runs: when the run is settled its cost comes
 * from these rows, not from what the agent process reported.
 *
 * `cost_event_id` is set only for a call that finished after its run was
 * already settled; that call is charged on its own.
 */
export const platformInferenceCalls = pgTable(
  "platform_inference_calls",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull().references(() => heartbeatRuns.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull().references(() => agents.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    providerRequestId: text("provider_request_id"),
    inputTokens: integer("input_tokens").notNull().default(0),
    cachedInputTokens: integer("cached_input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costCents: numeric("cost_cents", { precision: 24, scale: 7 }).notNull(),
    costStatus: text("cost_status").notNull(),
    pricingProvenance: jsonb("pricing_provenance").$type<Record<string, unknown>>(),
    costEventId: uuid("cost_event_id").references(() => costEvents.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyRunIdx: index("platform_inference_calls_company_run_idx").on(table.companyId, table.runId, table.createdAt),
    providerRequestUq: uniqueIndex("platform_inference_calls_provider_request_uq").on(table.runId, table.providerRequestId),
    costStatusCheck: check("platform_inference_calls_cost_status_check", sql`${table.costStatus} in ('reported', 'estimated', 'unpriced')`),
    nonnegative: check("platform_inference_calls_nonnegative", sql`${table.costCents} >= 0 and ${table.inputTokens} >= 0 and ${table.cachedInputTokens} >= 0 and ${table.outputTokens} >= 0`),
  }),
);
