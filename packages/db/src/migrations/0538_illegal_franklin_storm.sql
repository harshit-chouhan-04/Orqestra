-- paperclip:migration-compat online_compatible: adds nullable columns and one NOT NULL column with a constant default to missions, a NOT VALID company-scoped self foreign key (every existing row has a null parent, so no scan is needed; new rows are checked), and a partial index on the small missions table. The previous release never reads or writes these columns.
ALTER TABLE "missions" ADD COLUMN "parent_mission_id" uuid;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "round" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "planning_spend_baseline_cents" text;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_parent_company_fk" FOREIGN KEY ("company_id","parent_mission_id") REFERENCES "public"."missions"("company_id","id") ON DELETE no action ON UPDATE no action NOT VALID;--> statement-breakpoint
CREATE INDEX "missions_parent_mission_idx" ON "missions" USING btree ("company_id","parent_mission_id") WHERE "missions"."parent_mission_id" is not null;
