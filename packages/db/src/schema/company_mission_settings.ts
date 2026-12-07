import { integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/** A company's mission settings override (instance settings and code defaults fill the rest). */
export const companyMissionSettings = pgTable("company_mission_settings", {
  companyId: uuid("company_id").primaryKey().references(() => companies.id),
  settings: jsonb("settings").$type<Record<string, unknown>>().notNull().default({}),
  /** Optimistic concurrency for settings writes. */
  version: integer("version").notNull().default(0),
  updatedByUserId: text("updated_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
