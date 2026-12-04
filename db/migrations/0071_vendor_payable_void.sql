ALTER TABLE "vendor_payables" ADD COLUMN "void_reason" text;--> statement-breakpoint
ALTER TABLE "vendor_payables" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "vendor_payables" ADD COLUMN "voided_by_name" text;