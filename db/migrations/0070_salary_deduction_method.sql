-- Salary deduction (owner, December 4, 2026; lib/salary-deduction.ts): employees whose own programs are deducted from
-- their salary. Not cash and not bank: out of the Entry Clerk's cash on hand, no reference no., no Bank Deposits record;
-- Finance approves its slips. Added once; an existing method of that name is kept as it is.
INSERT INTO "remittance_methods" ("remittance_method_id", "method_name", "is_cash", "requires_reference", "status", "encoded_by_name", "encoded_at")
SELECT 'PMT-SALARY-DEDUCTION', 'Salary deduction', false, false, 'active', 'System (migration 0070)', now()
WHERE NOT EXISTS (SELECT 1 FROM "remittance_methods" WHERE lower(trim("method_name")) = 'salary deduction');
