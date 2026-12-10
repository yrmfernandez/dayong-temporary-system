ALTER TABLE "turnover_variances" ADD COLUMN "settled_by_employee_id" text;--> statement-breakpoint
ALTER TABLE "turnover_variances" ADD COLUMN "settled_method" text;--> statement-breakpoint
ALTER TABLE "turnover_variances" ADD COLUMN "settled_reference" text;--> statement-breakpoint
ALTER TABLE "turnover_variances" ADD COLUMN "settled_clearing_id" text;--> statement-breakpoint
CREATE INDEX "turnover_variances_settled_clearing_idx" ON "turnover_variances" USING btree ("settled_clearing_id");