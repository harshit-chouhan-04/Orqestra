import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";

/**
 * Instance-wide: one row per read of a public model price list (today only
 * OpenRouter's). It is public catalog data with no company, user or account
 * data, and it grants no authority (see rules/company-scope-exceptions.mdc).
 *
 * `prices` maps a model id to `[prompt, completion, cacheRead, cacheWrite]`,
 * each a decimal string in USD per token. A cost priced from a snapshot keeps
 * its `version`, so a later snapshot never changes an earlier cost.
 */
export const modelPriceSnapshots = pgTable(
  "model_price_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    source: text("source").notNull(),
    version: text("version").notNull(),
    retrievedAt: timestamp("retrieved_at", { withTimezone: true }).notNull(),
    modelCount: integer("model_count").notNull(),
    prices: jsonb("prices").$type<Record<string, readonly [string, string, string, string]>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    sourceVersionUq: uniqueIndex("model_price_snapshots_source_version_uq").on(table.source, table.version),
    sourceRetrievedIdx: index("model_price_snapshots_source_retrieved_idx").on(table.source, table.retrievedAt),
  }),
);
