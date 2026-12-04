/**
 * Salary deduction (owner, December 4, 2026: "she have dto but the supposed pay for that is deduction in our salary";
 * employees whose own programs are deducted from their salary). A remittance method that is neither cash nor bank: the
 * entries are paid from payroll, so they are not in the Entry Clerk's cash on hand, need no reference no., make no Bank
 * Deposits record, and their slips are approved by Finance (lib/remittance-workflow.ts). Payroll's Company program
 * deductions waiting for a Collection links each deduction to its Collection. On Collections only on a DTO batch.
 * Added to remittance_methods by migration 0070. Safe in the browser.
 */
export const SALARY_DEDUCTION = "Salary deduction";
export const isSalaryDeduction = (name: unknown) => String(name ?? "").trim().toLowerCase() === SALARY_DEDUCTION.toLowerCase();
/** A slip whose entries are all paid by salary deduction (Finance approves it). */
export const onlySalaryDeduction = (methods: string[]) => methods.length > 0 && methods.every(isSalaryDeduction);
