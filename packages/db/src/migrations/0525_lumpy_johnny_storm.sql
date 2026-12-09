-- paperclip:migration-compat online_compatible: credit_ledger_entries is a new table that the previous release never reads or writes; its foreign keys and indexes are created with it while it is empty, and the append-only trigger function is new and used only by this table.
CREATE TABLE "credit_ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_micro" bigint NOT NULL,
	"idempotency_key" text NOT NULL,
	"cost_event_id" uuid,
	"heartbeat_run_id" uuid,
	"issue_id" uuid,
	"rate" jsonb,
	"created_by_user_id" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "credit_ledger_entries_kind_check" CHECK ("credit_ledger_entries"."kind" in ('grant', 'usage', 'fee', 'adjustment', 'purchase', 'plan_refill', 'refund'))
);
--> statement-breakpoint
ALTER TABLE "credit_ledger_entries" ADD CONSTRAINT "credit_ledger_entries_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger_entries" ADD CONSTRAINT "credit_ledger_entries_cost_event_id_cost_events_id_fk" FOREIGN KEY ("cost_event_id") REFERENCES "public"."cost_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger_entries" ADD CONSTRAINT "credit_ledger_entries_heartbeat_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("heartbeat_run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "credit_ledger_entries" ADD CONSTRAINT "credit_ledger_entries_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "credit_ledger_entries_company_key_uq" ON "credit_ledger_entries" USING btree ("company_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "credit_ledger_entries_cost_event_uq" ON "credit_ledger_entries" USING btree ("cost_event_id");--> statement-breakpoint
CREATE INDEX "credit_ledger_entries_company_created_idx" ON "credit_ledger_entries" USING btree ("company_id","created_at","id");--> statement-breakpoint
CREATE OR REPLACE FUNCTION paperclip_credit_ledger_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Foreign key actions (a deleted company, cost event, run or issue) run as
  -- nested triggers and may delete or null out rows. A direct UPDATE or DELETE
  -- may not: the ledger is append-only.
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'credit_ledger_entries is append-only' USING ERRCODE = 'check_violation';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "credit_ledger_entries_append_only" BEFORE UPDATE OR DELETE ON "credit_ledger_entries"
FOR EACH ROW EXECUTE FUNCTION paperclip_credit_ledger_append_only();
