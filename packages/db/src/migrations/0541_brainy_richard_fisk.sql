CREATE TABLE "mission_run_checks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"mission_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"expected_class" text,
	"observed" jsonb NOT NULL,
	"contradicts" boolean NOT NULL,
	"accepted_at" timestamp with time zone,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "mission_run_checks" ADD CONSTRAINT "mission_run_checks_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_run_checks" ADD CONSTRAINT "mission_run_checks_mission_company_fk" FOREIGN KEY ("company_id","mission_id") REFERENCES "public"."missions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mission_run_checks_run_uq" ON "mission_run_checks" USING btree ("mission_id","run_id");--> statement-breakpoint
CREATE INDEX "mission_run_checks_mission_idx" ON "mission_run_checks" USING btree ("company_id","mission_id","checked_at");