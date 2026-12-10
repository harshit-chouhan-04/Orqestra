CREATE TABLE "credit_plan_charges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"plan_name" text NOT NULL,
	"provider" text NOT NULL,
	"provider_payment_id" text NOT NULL,
	"amount_minor" bigint NOT NULL,
	"credits" integer NOT NULL,
	"refunded_minor" bigint DEFAULT 0 NOT NULL,
	"charged_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "credit_plan_charges" ADD CONSTRAINT "credit_plan_charges_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_plan_charges" ADD CONSTRAINT "credit_plan_charges_subscription_id_credit_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."credit_subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_plan_charges_provider_payment_uq" ON "credit_plan_charges" USING btree ("provider","provider_payment_id");--> statement-breakpoint
CREATE INDEX "credit_plan_charges_subscription_idx" ON "credit_plan_charges" USING btree ("subscription_id");