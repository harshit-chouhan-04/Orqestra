-- paperclip:migration-compat online_compatible: adds a nullable column with no default and builds its index concurrently; the previous release never reads either.
ALTER TABLE "companies" ADD COLUMN IF NOT EXISTS "team_creator_user_id" text;--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "companies_team_creator_user_id_idx" ON "companies" USING btree ("team_creator_user_id");
