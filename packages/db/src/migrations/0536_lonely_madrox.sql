-- paperclip:migration-compat online_compatible: adds two columns to mission_nodes, one NOT NULL with a constant default and one nullable; the previous release never reads them and its inserts get the default.
ALTER TABLE "mission_nodes" ADD COLUMN "rework_round" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "mission_nodes" ADD COLUMN "rework_requested_at" timestamp with time zone;
