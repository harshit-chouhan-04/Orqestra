CREATE TABLE "mission_drafts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"prompt" text NOT NULL,
	"parent_mission_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mission_drafts" ADD CONSTRAINT "mission_drafts_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_drafts" ADD CONSTRAINT "mission_drafts_parent_company_fk" FOREIGN KEY ("company_id","parent_mission_id") REFERENCES "public"."missions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mission_drafts_author_idx" ON "mission_drafts" USING btree ("company_id","user_id","updated_at");