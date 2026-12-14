CREATE TABLE "problem_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"reporter_user_id" text NOT NULL,
	"mission_id" uuid,
	"kind" text NOT NULL,
	"message" text NOT NULL,
	"page" text,
	"app_version" text NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"answer" text,
	"answered_by_user_id" text,
	"answered_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "problem_reports" ADD CONSTRAINT "problem_reports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "problem_reports" ADD CONSTRAINT "problem_reports_reporter_user_id_user_id_fk" FOREIGN KEY ("reporter_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "problem_reports" ADD CONSTRAINT "problem_reports_mission_id_missions_id_fk" FOREIGN KEY ("mission_id") REFERENCES "public"."missions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "problem_reports" ADD CONSTRAINT "problem_reports_answered_by_user_id_user_id_fk" FOREIGN KEY ("answered_by_user_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "problem_reports_status_created_idx" ON "problem_reports" USING btree ("status","created_at","id");--> statement-breakpoint
CREATE INDEX "problem_reports_company_created_idx" ON "problem_reports" USING btree ("company_id","created_at");--> statement-breakpoint
CREATE INDEX "problem_reports_reporter_created_idx" ON "problem_reports" USING btree ("reporter_user_id","created_at");--> statement-breakpoint
CREATE INDEX "problem_reports_mission_idx" ON "problem_reports" USING btree ("mission_id") WHERE "problem_reports"."mission_id" is not null;--> statement-breakpoint
CREATE INDEX "problem_reports_closed_idx" ON "problem_reports" USING btree ("closed_at") WHERE "problem_reports"."closed_at" is not null;