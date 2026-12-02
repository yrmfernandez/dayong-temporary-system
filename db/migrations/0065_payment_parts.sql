ALTER TABLE "bank_deposits" ADD COLUMN "handover_clearing_id" text;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "fidelity_paid_by" text;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "fidelity_reference" text;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "penalty_paid_by" text;--> statement-breakpoint
ALTER TABLE "collections" ADD COLUMN "penalty_reference" text;--> statement-breakpoint
ALTER TABLE "remittances" ADD COLUMN "fidelity_paid_by" text;--> statement-breakpoint
ALTER TABLE "remittances" ADD COLUMN "fidelity_reference" text;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "fidelity_paid_by" text;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "fidelity_reference" text;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "penalty_paid_by" text;--> statement-breakpoint
ALTER TABLE "sales" ADD COLUMN "penalty_reference" text;--> statement-breakpoint
-- The GCash / bank lines of cash handovers from December 1, 2026 (lib/mas-handover.ts) were saved as cash deposits; they
-- are bank / e-wallet received with the batch (owner, December 2, 2026): non-cash, linked to their handover.
UPDATE "bank_deposits" SET "non_cash" = true, "handover_clearing_id" = substring("remarks" from 'Paid by MAS with handover (CLR-[A-Za-z0-9-]+)')
WHERE "deposit_date" >= '2026-12-01' AND "remarks" ~ 'Paid by MAS with handover CLR-' AND coalesce("non_cash", false) = false;
