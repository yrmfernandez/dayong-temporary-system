CREATE TABLE "incident_report_files" (
	"row_seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "incident_report_files_row_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"file_id" text PRIMARY KEY NOT NULL,
	"report_id" text NOT NULL,
	"file_name" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"storage_path" text NOT NULL,
	"removed_at" timestamp with time zone,
	"encoded_by_user_id" text,
	"encoded_by_employee_id" text,
	"encoded_by_name" text,
	"encoded_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "incident_report_files" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "incident_report_notes" (
	"row_seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "incident_report_notes_row_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"note_id" text PRIMARY KEY NOT NULL,
	"report_id" text NOT NULL,
	"body" text NOT NULL,
	"progress_to" text,
	"by_handler" boolean DEFAULT false NOT NULL,
	"encoded_by_user_id" text,
	"encoded_by_employee_id" text,
	"encoded_by_name" text,
	"encoded_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "incident_report_notes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "incident_reports" (
	"row_seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "incident_reports_row_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"report_id" text PRIMARY KEY NOT NULL,
	"employee_id" text NOT NULL,
	"employee_name" text,
	"branch" text NOT NULL,
	"category" text NOT NULL,
	"category_other" text,
	"severity" text DEFAULT 'Minor' NOT NULL,
	"title" text NOT NULL,
	"occurred_on" date NOT NULL,
	"occurred_time" text,
	"location" text,
	"description" text NOT NULL,
	"people_involved" text,
	"action_taken" text,
	"estimated_cost" numeric(12, 2),
	"progress" text DEFAULT 'Open' NOT NULL,
	"resolution" text,
	"handled_by_employee_id" text,
	"handled_by_name" text,
	"handled_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"handler_updated_at" timestamp with time zone,
	"clerk_seen_at" timestamp with time zone,
	"status" text DEFAULT 'Active' NOT NULL,
	"removed_reason" text,
	"removed_at" timestamp with time zone,
	"updated_at" timestamp with time zone,
	"encoded_by_user_id" text,
	"encoded_by_employee_id" text,
	"encoded_by_name" text,
	"encoded_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "incident_reports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE INDEX "incident_report_files_report_idx" ON "incident_report_files" USING btree ("report_id");--> statement-breakpoint
CREATE INDEX "incident_report_notes_report_idx" ON "incident_report_notes" USING btree ("report_id");--> statement-breakpoint
CREATE INDEX "incident_reports_clerk_idx" ON "incident_reports" USING btree ("employee_id","status");--> statement-breakpoint
CREATE INDEX "incident_reports_progress_idx" ON "incident_reports" USING btree ("progress","status");--> statement-breakpoint
CREATE INDEX "incident_reports_branch_idx" ON "incident_reports" USING btree ("branch","occurred_on");--> statement-breakpoint
SELECT attach_audit_triggers();--> statement-breakpoint
SELECT attach_change_triggers();