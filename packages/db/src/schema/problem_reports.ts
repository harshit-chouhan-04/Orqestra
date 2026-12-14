import { sql } from "drizzle-orm";
import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { authUsers } from "./auth.js";
import { companies } from "./companies.js";
import { missions } from "./missions.js";

/**
 * Problems people report to Orqestra's staff
 * (doc/plans/2026-12-14-orqestra-problem-reports.md). A report belongs to the
 * person who sent it in one workspace; other members never read it. `message`
 * is redacted before it is stored. Staff read reports across workspaces, see
 * rules/company-scope-exceptions.mdc.
 */
export const problemReports = pgTable(
  "problem_reports",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    reporterUserId: text("reporter_user_id").notNull().references(() => authUsers.id, { onDelete: "cascade" }),
    missionId: uuid("mission_id").references(() => missions.id, { onDelete: "set null" }),
    /** `broken`, `bad_result`, `billing`, `harmful` or `other`. */
    kind: text("kind").notNull(),
    message: text("message").notNull(),
    /** A route pattern such as `/work/:missionId`, never an address. */
    page: text("page"),
    appVersion: text("app_version").notNull(),
    /** `new`, `in_progress` or `closed`. */
    status: text("status").notNull().default("new"),
    answer: text("answer"),
    answeredByUserId: text("answered_by_user_id").references(() => authUsers.id, { onDelete: "set null" }),
    answeredAt: timestamp("answered_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    statusCreatedIdx: index("problem_reports_status_created_idx").on(table.status, table.createdAt, table.id),
    companyCreatedIdx: index("problem_reports_company_created_idx").on(table.companyId, table.createdAt),
    reporterCreatedIdx: index("problem_reports_reporter_created_idx").on(table.reporterUserId, table.createdAt),
    /** Deleting a request clears its reports' link without a full scan. */
    missionIdx: index("problem_reports_mission_idx").on(table.missionId).where(sql`${table.missionId} is not null`),
    closedIdx: index("problem_reports_closed_idx").on(table.closedAt).where(sql`${table.closedAt} is not null`),
  }),
);
