-- paperclip:migration-compat online_compatible: missions is created by 0521 on the same unreleased branch and is only used behind the enableMissions experimental flag, so no running release relies on missions_next_check_idx for upserts; the table is empty or tiny, so rebuilding that partial index without CONCURRENTLY holds its lock only briefly. Every other statement creates mission_roles and mission_nodes or adds nullable columns.
CREATE TABLE "mission_nodes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"mission_id" uuid NOT NULL,
	"node_key" text NOT NULL,
	"kind" text NOT NULL,
	"role_key" text NOT NULL,
	"position" integer NOT NULL,
	"issue_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mission_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"mission_id" uuid NOT NULL,
	"role_key" text NOT NULL,
	"mode" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"agent_id" uuid,
	"hire_approval_id" uuid,
	"expected_spending_class" text,
	"failure_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "missions_next_check_idx";--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "execution_budget_cents" integer;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "launch_spend_baseline_cents" text;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "launched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "launched_by_user_id" text;--> statement-breakpoint
ALTER TABLE "missions" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "mission_nodes" ADD CONSTRAINT "mission_nodes_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_nodes" ADD CONSTRAINT "mission_nodes_mission_company_fk" FOREIGN KEY ("company_id","mission_id") REFERENCES "public"."missions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_nodes" ADD CONSTRAINT "mission_nodes_issue_company_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_roles" ADD CONSTRAINT "mission_roles_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_roles" ADD CONSTRAINT "mission_roles_mission_company_fk" FOREIGN KEY ("company_id","mission_id") REFERENCES "public"."missions"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mission_roles" ADD CONSTRAINT "mission_roles_agent_company_fk" FOREIGN KEY ("company_id","agent_id") REFERENCES "public"."agents"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "mission_nodes_mission_node_uq" ON "mission_nodes" USING btree ("mission_id","node_key");--> statement-breakpoint
CREATE UNIQUE INDEX "mission_nodes_issue_uq" ON "mission_nodes" USING btree ("issue_id") WHERE "mission_nodes"."issue_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "mission_roles_mission_role_uq" ON "mission_roles" USING btree ("mission_id","role_key");--> statement-breakpoint
CREATE INDEX "missions_next_check_idx" ON "missions" USING btree ("next_check_at") WHERE "missions"."next_check_at" is not null and "missions"."phase" not in ('completed', 'cancelled', 'failed');