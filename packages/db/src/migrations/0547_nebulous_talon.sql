CREATE TABLE "instance_audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text NOT NULL,
	"target_id" text,
	"company_id" uuid,
	"outcome" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"request_id" text,
	"ip_hash" text,
	"user_agent_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instance_audit_events" ADD CONSTRAINT "instance_audit_events_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "instance_audit_events_created_at_idx" ON "instance_audit_events" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "instance_audit_events_actor_created_at_idx" ON "instance_audit_events" USING btree ("actor_id","created_at");--> statement-breakpoint
CREATE INDEX "instance_audit_events_action_created_at_idx" ON "instance_audit_events" USING btree ("action","created_at");--> statement-breakpoint
CREATE INDEX "instance_audit_events_target_idx" ON "instance_audit_events" USING btree ("target_type","target_id");