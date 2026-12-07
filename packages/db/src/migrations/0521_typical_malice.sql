CREATE TABLE "company_mission_settings" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"version" integer DEFAULT 0 NOT NULL,
	"updated_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mission_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"mission_id" uuid NOT NULL,
	"step" text NOT NULL,
	"step_sequence" integer NOT NULL,
	"run_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"status" text NOT NULL,
	"payload_sha256" text NOT NULL,
	"payload" jsonb,
	"validation_issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"document_revision_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "missions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"goal_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"project_mode" text DEFAULT 'created' NOT NULL,
	"root_issue_id" uuid NOT NULL,
	"title" text NOT NULL,
	"prompt" text NOT NULL,
	"constraints" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"phase" text DEFAULT 'initializing' NOT NULL,
	"phase_version" integer DEFAULT 0 NOT NULL,
	"phase_entered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"stop_code" text,
	"resume_phase" text,
	"requirement_codes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"next_check_at" timestamp with time zone,
	"strategist_agent_id" uuid,
	"strategist_approval_id" uuid,
	"planning_budget_cents" integer NOT NULL,
	"execution_budget_cap_cents" integer,
	"project_budget_policy_id" uuid,
	"settings_snapshot" jsonb NOT NULL,
	"step_sequence" integer DEFAULT 0 NOT NULL,
	"current_step" text,
	"current_step_issue_id" uuid,
	"current_step_started_at" timestamp with time zone,
	"current_step_settled_at" timestamp with time zone,
	"step_attempts" integer DEFAULT 0 NOT NULL,
	"proposal_rejections" integer DEFAULT 0 NOT NULL,
	"plan_rejections" integer DEFAULT 0 NOT NULL,
	"clarification_rounds" integer DEFAULT 0 NOT NULL,
	"over_cap_replans" integer DEFAULT 0 NOT NULL,
	"brief_revision_id" uuid,
	"brief_sha256" text,
	"plan_revision_id" uuid,
	"plan_sha256" text,
	"capability_snapshot" jsonb,
	"estimate" jsonb,
	"clarification_interaction_id" uuid,
	"approval_interaction_id" uuid,
	"idempotency_key" text NOT NULL,
	"request_fingerprint" text NOT NULL,
	"created_by_user_id" text,
	"created_by_agent_id" uuid,
	"approved_at" timestamp with time zone,
	"approved_by_user_id" text,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "missions_company_id_uq" UNIQUE("company_id","id")
);
--> statement-breakpoint
ALTER TABLE "company_mission_settings" ADD CONSTRAINT "company_mission_settings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_proposals" ADD CONSTRAINT "mission_proposals_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_proposals" ADD CONSTRAINT "mission_proposals_mission_company_fk" FOREIGN KEY ("company_id","mission_id") REFERENCES "public"."missions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_goal_id_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "public"."goals"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_project_company_fk" FOREIGN KEY ("company_id","project_id") REFERENCES "public"."projects"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_root_issue_company_fk" FOREIGN KEY ("company_id","root_issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_step_issue_company_fk" FOREIGN KEY ("company_id","current_step_issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missions" ADD CONSTRAINT "missions_strategist_company_fk" FOREIGN KEY ("company_id","strategist_agent_id") REFERENCES "public"."agents"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mission_proposals_mission_created_idx" ON "mission_proposals" USING btree ("mission_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "mission_proposals_accepted_step_uq" ON "mission_proposals" USING btree ("mission_id","step_sequence") WHERE "mission_proposals"."status" = 'accepted';--> statement-breakpoint
CREATE UNIQUE INDEX "mission_proposals_run_payload_uq" ON "mission_proposals" USING btree ("mission_id","run_id","payload_sha256");--> statement-breakpoint
CREATE UNIQUE INDEX "missions_company_idempotency_uq" ON "missions" USING btree ("company_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "missions_root_issue_uq" ON "missions" USING btree ("root_issue_id");--> statement-breakpoint
CREATE INDEX "missions_company_phase_idx" ON "missions" USING btree ("company_id","phase","created_at");--> statement-breakpoint
CREATE INDEX "missions_next_check_idx" ON "missions" USING btree ("next_check_at") WHERE "missions"."next_check_at" is not null and "missions"."phase" not in ('approved', 'cancelled', 'failed');--> statement-breakpoint
CREATE INDEX "missions_current_step_issue_idx" ON "missions" USING btree ("current_step_issue_id") WHERE "missions"."current_step_issue_id" is not null;