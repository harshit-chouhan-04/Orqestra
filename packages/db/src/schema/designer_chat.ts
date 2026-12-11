import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { companies } from "./companies.js";
import { costEvents } from "./cost_events.js";

/**
 * Chat with the Designer (doc/plans/2026-12-11-orqestra-saas-chat.md).
 * A conversation belongs to one person in one workspace, and only that person
 * reads or writes it. `deleted_at` hides a deleted conversation.
 */
export const designerConversations = pgTable(
  "designer_conversations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (table) => ({
    ownerRecentIdx: index("designer_conversations_owner_recent_idx")
      .on(table.companyId, table.userId, table.lastMessageAt)
      .where(sql`${table.deletedAt} is null`),
  }),
);

/**
 * One message. An assistant reply is written as `streaming` before the model
 * call and finished as `complete`, `failed` or `stopped`. `client_request_id`
 * stores a resent message once. `kind` is `text` for ordinary messages,
 * `draft` for an automation draft (its checked spec in `payload`) and
 * `run_result` for an automation run's result.
 */
export const designerMessages = pgTable(
  "designer_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").notNull().references(() => designerConversations.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    kind: text("kind").notNull().default("text"),
    content: text("content").notNull().default(""),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    status: text("status").notNull(),
    errorCode: text("error_code"),
    model: text("model"),
    costEventId: uuid("cost_event_id").references(() => costEvents.id, { onDelete: "set null" }),
    clientRequestId: text("client_request_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (table) => ({
    conversationCreatedIdx: index("designer_messages_conversation_created_idx").on(table.conversationId, table.createdAt),
    clientRequestUq: uniqueIndex("designer_messages_client_request_uq")
      .on(table.conversationId, table.clientRequestId)
      .where(sql`${table.clientRequestId} is not null`),
    roleCheck: check("designer_messages_role_check", sql`${table.role} in ('user', 'assistant')`),
    kindCheck: check("designer_messages_kind_check", sql`${table.kind} in ('text', 'draft', 'run_result')`),
    statusCheck: check("designer_messages_status_check", sql`${table.status} in ('complete', 'streaming', 'failed', 'stopped')`),
  }),
);
