ALTER TABLE "deceased_claims" ADD COLUMN "deceased_is" text DEFAULT 'Member' NOT NULL;--> statement-breakpoint
ALTER TABLE "deceased_claims" ADD COLUMN "member_name" text;--> statement-breakpoint
ALTER TABLE "deceased_claims" ADD COLUMN "beneficiary_relationship" text;--> statement-breakpoint
ALTER TABLE "deceased_claims" ADD COLUMN "account_enrollment_id" text;--> statement-breakpoint
ALTER TABLE "deceased_claims" ADD COLUMN "account_status_before" text;--> statement-breakpoint
ALTER TABLE "deceased_claims" ADD COLUMN "account_deactivated_on_before" date;