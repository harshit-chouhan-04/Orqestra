CREATE TABLE "instance_health_samples" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"process_id" text NOT NULL,
	"sampled_at" timestamp with time zone NOT NULL,
	"window_ms" integer NOT NULL,
	"db_latency_ms" real NOT NULL,
	"runs_running" integer NOT NULL,
	"runs_queued" integer NOT NULL,
	"servers_live" integer NOT NULL,
	"requests" integer NOT NULL,
	"server_errors" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "instance_health_samples_sampled_at_idx" ON "instance_health_samples" USING btree ("sampled_at");