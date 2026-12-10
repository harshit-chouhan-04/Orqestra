CREATE TABLE "platform_inference_calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"model" text NOT NULL,
	"provider_request_id" text,
	"input_tokens" integer DEFAULT 0 NOT NULL,
	"cached_input_tokens" integer DEFAULT 0 NOT NULL,
	"output_tokens" integer DEFAULT 0 NOT NULL,
	"cost_cents" numeric(24, 7) NOT NULL,
	"cost_status" text NOT NULL,
	"pricing_provenance" jsonb,
	"cost_event_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_inference_calls_cost_status_check" CHECK ("platform_inference_calls"."cost_status" in ('reported', 'estimated', 'unpriced')),
	CONSTRAINT "platform_inference_calls_nonnegative" CHECK ("platform_inference_calls"."cost_cents" >= 0 and "platform_inference_calls"."input_tokens" >= 0 and "platform_inference_calls"."cached_input_tokens" >= 0 and "platform_inference_calls"."output_tokens" >= 0)
);
--> statement-breakpoint
ALTER TABLE "platform_inference_calls" ADD CONSTRAINT "platform_inference_calls_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_inference_calls" ADD CONSTRAINT "platform_inference_calls_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_inference_calls" ADD CONSTRAINT "platform_inference_calls_agent_id_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."agents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_inference_calls" ADD CONSTRAINT "platform_inference_calls_cost_event_id_cost_events_id_fk" FOREIGN KEY ("cost_event_id") REFERENCES "public"."cost_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_inference_calls_company_run_idx" ON "platform_inference_calls" USING btree ("company_id","run_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "platform_inference_calls_provider_request_uq" ON "platform_inference_calls" USING btree ("run_id","provider_request_id");