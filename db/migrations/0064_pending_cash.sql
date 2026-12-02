CREATE TABLE "pending_cash" (
	"row_seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "pending_cash_row_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"pending_id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"employee_name" text,
	"branch" text NOT NULL,
	"mas_employee_id" text,
	"mas_name" text NOT NULL,
	"entry_kind" text DEFAULT 'Collections' NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"received_on" date NOT NULL,
	"note" text,
	"status" text DEFAULT 'Open' NOT NULL,
	"void_reason" text,
	"closed_amount" numeric(12, 2),
	"close_kind" text,
	"close_reason" text,
	"closed_on" date,
	"closed_by_name" text,
	"encoded_by_user_id" text,
	"encoded_by_employee_id" text,
	"encoded_by_name" text,
	"encoded_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "pending_cash" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "pending_cash_uses" (
	"row_seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "pending_cash_uses_row_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"use_id" text PRIMARY KEY NOT NULL,
	"pending_id" text NOT NULL,
	"entry_kind" text NOT NULL,
	"entry_ids" jsonb NOT NULL,
	"amount" numeric(12, 2) NOT NULL,
	"applied_on" date NOT NULL,
	"encoded_by_user_id" text,
	"encoded_by_employee_id" text,
	"encoded_by_name" text,
	"encoded_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "pending_cash_uses" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "pending_cash_clerk_idx" ON "pending_cash" USING btree ("employee_id","received_on");--> statement-breakpoint
CREATE INDEX "pending_cash_mas_idx" ON "pending_cash" USING btree ("mas_employee_id","status");--> statement-breakpoint
CREATE INDEX "pending_cash_uses_pending_idx" ON "pending_cash_uses" USING btree ("pending_id");--> statement-breakpoint
CREATE INDEX "pending_cash_uses_entries_idx" ON "pending_cash_uses" USING gin ("entry_ids");--> statement-breakpoint
SELECT attach_audit_triggers();--> statement-breakpoint
SELECT attach_change_triggers();
