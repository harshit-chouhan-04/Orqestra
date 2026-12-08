CREATE TABLE "model_price_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source" text NOT NULL,
	"version" text NOT NULL,
	"retrieved_at" timestamp with time zone NOT NULL,
	"model_count" integer NOT NULL,
	"prices" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "model_price_snapshots_source_version_uq" ON "model_price_snapshots" USING btree ("source","version");--> statement-breakpoint
CREATE INDEX "model_price_snapshots_source_retrieved_idx" ON "model_price_snapshots" USING btree ("source","retrieved_at");