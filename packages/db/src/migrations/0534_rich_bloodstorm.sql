-- paperclip:migration-compat online_compatible: adds two columns, one nullable and one with a constant default, and a NOT VALID check, so no table scan runs. The previous release never sets kind, so its rows take the default 'text', which the check allows.
ALTER TABLE "designer_messages" ADD COLUMN "kind" text DEFAULT 'text' NOT NULL;--> statement-breakpoint
ALTER TABLE "designer_messages" ADD COLUMN "payload" jsonb;--> statement-breakpoint
ALTER TABLE "designer_messages" ADD CONSTRAINT "designer_messages_kind_check" CHECK ("designer_messages"."kind" in ('text', 'draft', 'run_result')) NOT VALID;
