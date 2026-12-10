import { sql } from "drizzle-orm";
import { bigint, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * A credit purchase (doc/plans/2026-12-10-orqestra-saas-step4-payments.md).
 * Created when a person starts checkout; only a verified provider webhook marks
 * it paid and writes the `purchase` ledger entry. The pack's name, credits and
 * price are copied here, so a later settings change never rewrites an order.
 */
export const paymentOrders = pgTable(
  "payment_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").notNull(),
    packId: text("pack_id").notNull(),
    packName: text("pack_name").notNull(),
    credits: integer("credits").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    provider: text("provider").notNull(),
    providerOrderId: text("provider_order_id").notNull(),
    /** Set from the provider's payment event; refunds need it. */
    providerPaymentId: text("provider_payment_id"),
    status: text("status").notNull().default("created"),
    refundedMinor: bigint("refunded_minor", { mode: "number" }).notNull().default(0),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerOrderUq: uniqueIndex("payment_orders_provider_order_uq").on(table.provider, table.providerOrderId),
    companyCreatedIdx: index("payment_orders_company_created_idx").on(table.companyId, table.createdAt),
    statusCheck: check(
      "payment_orders_status_check",
      sql`${table.status} in ('created', 'paid', 'failed', 'refund_pending', 'refunded', 'partly_refunded')`,
    ),
  }),
);
