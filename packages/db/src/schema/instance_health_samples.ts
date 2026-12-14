import { index, integer, pgTable, real, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Small health readings of the instance, at most one per server process per
 * five minutes of signed-in use (doc/plans/2026-12-13-orqestra-admin-console.md
 * §4.6). Numbers only: no company, user, path or SQL. Kept 30 days. Written by
 * server/src/services/instance-health-samples.ts; see
 * rules/company-scope-exceptions.mdc.
 */
export const instanceHealthSamples = pgTable(
  "instance_health_samples",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The boot id of the server process that took the sample. */
    processId: text("process_id").notNull(),
    sampledAt: timestamp("sampled_at", { withTimezone: true }).notNull(),
    /** How long `requests` and `server_errors` were counted for, up to `sampled_at`. */
    windowMs: integer("window_ms").notNull(),
    dbLatencyMs: real("db_latency_ms").notNull(),
    runsRunning: integer("runs_running").notNull(),
    runsQueued: integer("runs_queued").notNull(),
    serversLive: integer("servers_live").notNull(),
    /** Finished signed-in API requests this process served in the window, and those that ended in a 5xx. */
    requests: integer("requests").notNull(),
    serverErrors: integer("server_errors").notNull(),
  },
  (table) => ({
    sampledAtIdx: index("instance_health_samples_sampled_at_idx").on(table.sampledAt),
  }),
);
