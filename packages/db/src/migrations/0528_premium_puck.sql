ALTER TABLE "companies" ADD COLUMN "team_creator_user_id" text;--> statement-breakpoint
CREATE INDEX "companies_team_creator_user_id_idx" ON "companies" USING btree ("team_creator_user_id");