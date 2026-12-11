-- paperclip:migration-compat online_compatible: creates two new tables the previous release does not use, and swaps the cost_events usage kind check for a wider one in one transaction. Dropping a check is a catalog change, and the new check is NOT VALID, so no table scan runs. The previous release writes only usage kinds that the new check still allows.
CREATE TABLE "designer_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"title" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_message_at" timestamp with time zone,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "designer_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"role" text NOT NULL,
	"content" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"error_code" text,
	"model" text,
	"cost_event_id" uuid,
	"client_request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "designer_messages_role_check" CHECK ("designer_messages"."role" in ('user', 'assistant')),
	CONSTRAINT "designer_messages_status_check" CHECK ("designer_messages"."status" in ('complete', 'streaming', 'failed', 'stopped'))
);
--> statement-breakpoint
ALTER TABLE "cost_events" DROP CONSTRAINT "cost_events_usage_kind_check";--> statement-breakpoint
ALTER TABLE "designer_conversations" ADD CONSTRAINT "designer_conversations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designer_conversations" ADD CONSTRAINT "designer_conversations_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designer_messages" ADD CONSTRAINT "designer_messages_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designer_messages" ADD CONSTRAINT "designer_messages_conversation_id_designer_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."designer_conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designer_messages" ADD CONSTRAINT "designer_messages_cost_event_id_cost_events_id_fk" FOREIGN KEY ("cost_event_id") REFERENCES "public"."cost_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "designer_conversations_owner_recent_idx" ON "designer_conversations" USING btree ("company_id","user_id","last_message_at") WHERE "designer_conversations"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "designer_messages_conversation_created_idx" ON "designer_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "designer_messages_client_request_uq" ON "designer_messages" USING btree ("conversation_id","client_request_id") WHERE "designer_messages"."client_request_id" is not null;--> statement-breakpoint
ALTER TABLE "cost_events" ADD CONSTRAINT "cost_events_usage_kind_check" CHECK ("cost_events"."usage_kind" in ('decision', 'fast_response', 'prompt_injection', 'responsibility_summary', 'chat') or ("cost_events"."usage_kind" = 'agent' and "cost_events"."agent_id" is not null)) NOT VALID;
