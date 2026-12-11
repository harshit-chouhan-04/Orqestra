CREATE TABLE "designer_automations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"conversation_id" uuid,
	"draft_message_id" uuid,
	"routine_id" uuid NOT NULL,
	"owner_user_id" text NOT NULL,
	"spec" jsonb NOT NULL,
	"paused_reason" text,
	"approved_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "designer_automations_paused_reason_check" CHECK ("designer_automations"."paused_reason" is null or "designer_automations"."paused_reason" in ('credits_exhausted'))
);
--> statement-breakpoint
ALTER TABLE "designer_automations" ADD CONSTRAINT "designer_automations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designer_automations" ADD CONSTRAINT "designer_automations_conversation_id_designer_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."designer_conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designer_automations" ADD CONSTRAINT "designer_automations_draft_message_id_designer_messages_id_fk" FOREIGN KEY ("draft_message_id") REFERENCES "public"."designer_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designer_automations" ADD CONSTRAINT "designer_automations_routine_id_routines_id_fk" FOREIGN KEY ("routine_id") REFERENCES "public"."routines"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "designer_automations" ADD CONSTRAINT "designer_automations_owner_user_id_user_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "designer_automations_routine_uq" ON "designer_automations" USING btree ("routine_id");--> statement-breakpoint
CREATE UNIQUE INDEX "designer_automations_draft_uq" ON "designer_automations" USING btree ("draft_message_id") WHERE "designer_automations"."draft_message_id" is not null;--> statement-breakpoint
CREATE INDEX "designer_automations_company_idx" ON "designer_automations" USING btree ("company_id","created_at") WHERE "designer_automations"."deleted_at" is null;