import { bigint, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { creditSubscriptions } from "./credit_subscriptions.js";

/**
 * One monthly payment of a credit plan (doc/plans/2026-12-10-orqestra-saas-step4-payments.md).
 * Written with the `plan_refill` ledger entry when the charge webhook lands, so a
 * later refund of that payment knows its plan, amount and credits, and how much
 * of it was already refunded.
 */
export const creditPlanCharges = pgTable(
  "credit_plan_charges",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    subscriptionId: uuid("subscription_id").notNull().references(() => creditSubscriptions.id, { onDelete: "cascade" }),
    planName: text("plan_name").notNull(),
    provider: text("provider").notNull(),
    providerPaymentId: text("provider_payment_id").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    credits: integer("credits").notNull(),
    refundedMinor: bigint("refunded_minor", { mode: "number" }).notNull().default(0),
    chargedAt: timestamp("charged_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerPaymentUq: uniqueIndex("credit_plan_charges_provider_payment_uq").on(table.provider, table.providerPaymentId),
    subscriptionIdx: index("credit_plan_charges_subscription_idx").on(table.subscriptionId),
  }),
);
