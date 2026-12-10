import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { paymentOrders } from "./payment_orders.js";
import { creditSubscriptions } from "./credit_subscriptions.js";

/**
 * Every verified provider webhook, stored once by the provider's event id, so a
 * replay changes nothing. `company_id` and `order_id` are filled when the event
 * matches an order; an event that matches none is kept for an admin to see
 * (see rules/company-scope-exceptions.mdc). `outcome` says what it did.
 */
export const paymentEvents = pgTable(
  "payment_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    provider: text("provider").notNull(),
    providerEventId: text("provider_event_id").notNull(),
    type: text("type").notNull(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "set null" }),
    orderId: uuid("order_id").references(() => paymentOrders.id, { onDelete: "set null" }),
    /** The monthly plan the event matched, if any. */
    subscriptionId: uuid("subscription_id").references(() => creditSubscriptions.id, { onDelete: "set null" }),
    /** `credited`, `refunded`, `failed`, `ignored`, `no_order` or `amount_mismatch`. */
    outcome: text("outcome").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    providerEventUq: uniqueIndex("payment_events_provider_event_uq").on(table.provider, table.providerEventId),
    orderIdx: index("payment_events_order_idx").on(table.orderId),
  }),
);
