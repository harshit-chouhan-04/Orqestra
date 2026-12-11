CREATE TABLE "credit_subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"created_by_user_id" text NOT NULL,
	"plan_id" text NOT NULL,
	"plan_name" text NOT NULL,
	"credits" integer NOT NULL,
	"amount_minor" bigint NOT NULL,
	"currency" text NOT NULL,
	"provider" text NOT NULL,
	"provider_plan_id" text NOT NULL,
	"provider_subscription_id" text NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"current_period_end" timestamp with time zone,
	"cancel_at_period_end" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_subscriptions_status_check" CHECK ("credit_subscriptions"."status" in ('created', 'active', 'halted', 'cancelled', 'completed'))
);
--> statement-breakpoint
ALTER TABLE "payment_events" ADD COLUMN "subscription_id" uuid;--> statement-breakpoint
ALTER TABLE "credit_subscriptions" ADD CONSTRAINT "credit_subscriptions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_subscriptions_provider_subscription_uq" ON "credit_subscriptions" USING btree ("provider","provider_subscription_id");--> statement-breakpoint
CREATE INDEX "credit_subscriptions_company_created_idx" ON "credit_subscriptions" USING btree ("company_id","created_at");--> statement-breakpoint
ALTER TABLE "payment_events" ADD CONSTRAINT "payment_events_subscription_id_credit_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."credit_subscriptions"("id") ON DELETE set null ON UPDATE no action NOT VALID;
