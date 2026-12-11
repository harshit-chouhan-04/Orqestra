import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { companies } from "./companies.js";
import { costEvents } from "./cost_events.js";
import { routines } from "./routines.js";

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

/**
 * An automation made from a chat draft (doc/plans/2026-12-11-orqestra-saas-automations.md).
 * It runs as a routine; this row is how a finished run finds its conversation
 * and how the Automations page lists chat-made automations. `approved_at` is
 * null while it was only tried once; `paused_reason` is `credits_exhausted`
 * when it paused because the workspace ran out of credits.
 */
export const designerAutomations = pgTable(
  "designer_automations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    conversationId: uuid("conversation_id").references(() => designerConversations.id, { onDelete: "set null" }),
    draftMessageId: uuid("draft_message_id").references(() => designerMessages.id, { onDelete: "set null" }),
    routineId: uuid("routine_id").notNull().references(() => routines.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
    /** The draft it was made from, kept here so it outlives the chat. */
    spec: jsonb("spec").$type<Record<string, unknown>>().notNull(),
    pausedReason: text("paused_reason"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    routineUq: uniqueIndex("designer_automations_routine_uq").on(table.routineId),
    draftUq: uniqueIndex("designer_automations_draft_uq").on(table.draftMessageId).where(sql`${table.draftMessageId} is not null`),
    companyIdx: index("designer_automations_company_idx").on(table.companyId, table.createdAt).where(sql`${table.deletedAt} is null`),
    pausedReasonCheck: check("designer_automations_paused_reason_check", sql`${table.pausedReason} is null or ${table.pausedReason} in ('credits_exhausted')`),
  }),
);
