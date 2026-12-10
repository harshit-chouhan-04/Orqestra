import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * A monthly credit plan (doc/plans/2026-12-10-orqestra-saas-step4-payments.md).
 * Created when a person starts checkout for a plan. Only the provider's signed
 * webhooks change it: each monthly charge writes one `plan_refill` ledger entry,
 * keyed by the charge's payment id. The plan's name, credits and price are
 * copied here, so a later settings change never rewrites a running plan.
 */
export const creditSubscriptions = pgTable(
  "credit_subscriptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    createdByUserId: text("created_by_user_id").notNull(),
    planId: text("plan_id").notNull(),
    planName: text("plan_name").notNull(),
    credits: integer("credits").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    provider: text("provider").notNull(),
    providerPlanId: text("provider_plan_id").notNull(),
    providerSubscriptionId: text("provider_subscription_id").notNull(),
    status: text("status").notNull().default("created"),
    currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
    cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerSubscriptionUq: uniqueIndex("credit_subscriptions_provider_subscription_uq").on(table.provider, table.providerSubscriptionId),
    companyCreatedIdx: index("credit_subscriptions_company_created_idx").on(table.companyId, table.createdAt),
    statusCheck: check(
      "credit_subscriptions_status_check",
      sql`${table.status} in ('created', 'active', 'halted', 'cancelled', 'completed')`,
    ),
  }),
);
