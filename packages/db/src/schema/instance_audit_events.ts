import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Instance-wide admin actions (doc/plans/2026-12-13-orqestra-admin-console.md §4.1).
 * One row per action instead of one row per company; company activity keeps its
 * own log. `company_id` is set only when the action concerns one workspace.
 * Metadata is operational only: never secrets, credentials or content. IP and
 * user agent are stored as keyed hashes. See rules/company-scope-exceptions.mdc.
 */
export const instanceAuditEvents = pgTable(
  "instance_audit_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** `user`, `agent` or `system`. */
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    targetType: text("target_type").notNull(),
    targetId: text("target_id"),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    /** `succeeded`, `refused` or `failed`. */
    outcome: text("outcome").notNull(),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    requestId: text("request_id"),
    ipHash: text("ip_hash"),
    userAgentHash: text("user_agent_hash"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    createdAtIdx: index("instance_audit_events_created_at_idx").on(table.createdAt),
    actorCreatedAtIdx: index("instance_audit_events_actor_created_at_idx").on(table.actorId, table.createdAt),
    actionCreatedAtIdx: index("instance_audit_events_action_created_at_idx").on(table.action, table.createdAt),
    targetIdx: index("instance_audit_events_target_idx").on(table.targetType, table.targetId),
  }),
);
