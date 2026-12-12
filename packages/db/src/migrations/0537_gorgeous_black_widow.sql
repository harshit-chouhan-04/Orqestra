-- paperclip:migration-compat online_compatible: adds nullable columns and one NOT NULL column with a constant default to missions and mission_nodes; the previous release never reads them and its inserts get the defaults.
ALTER TABLE "mission_nodes" ADD COLUMN "retired_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mission_nodes" ADD COLUMN "added_in_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "applied_plan_revision_id" uuid;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "change_request" text;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "replan_count" integer DEFAULT 0 NOT NULL;
