import { sql } from "drizzle-orm";
import { bigint, check, index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { costEvents } from "./cost_events.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issues } from "./issues.js";

/**
 * A workspace's credits (doc/plans/2026-12-09-orqestra-saas-step2-credits.md).
 * Append-only: a trigger rejects UPDATE and DELETE, so the balance is always
 * the sum of `amount_micro` for the company. `amount_micro` is signed, in
 * millionths of a credit: positive adds, negative spends.
 *
 * `idempotency_key` is unique per company, so writing the same grant, charge
 * or fee twice changes nothing. `rate` keeps the markup and credit value used
 * for a charge, so a later configuration change never rewrites history.
 */
export const creditLedgerEntries = pgTable(
  "credit_ledger_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    amountMicro: bigint("amount_micro", { mode: "bigint" }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    costEventId: uuid("cost_event_id").references(() => costEvents.id, { onDelete: "set null" }),
    heartbeatRunId: uuid("heartbeat_run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    issueId: uuid("issue_id").references(() => issues.id, { onDelete: "set null" }),
    rate: jsonb("rate").$type<Record<string, unknown>>(),
    createdByUserId: text("created_by_user_id"),
    note: text("note"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyKeyUq: uniqueIndex("credit_ledger_entries_company_key_uq").on(table.companyId, table.idempotencyKey),
    // One usage charge per cost row; corrections of that row point at it too.
    costEventUsageUq: uniqueIndex("credit_ledger_entries_cost_event_usage_uq").on(table.costEventId).where(sql`${table.kind} = 'usage'`),
    companyCreatedIdx: index("credit_ledger_entries_company_created_idx").on(table.companyId, table.createdAt, table.id),
    kindCheck: check(
      "credit_ledger_entries_kind_check",
      sql`${table.kind} in ('grant', 'usage', 'fee', 'adjustment', 'purchase', 'plan_refill', 'refund', 'transfer_out', 'transfer_in')`,
    ),
  }),
);
