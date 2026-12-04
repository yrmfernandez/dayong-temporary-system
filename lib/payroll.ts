import { and, eq, inArray, ne, sql } from "drizzle-orm";

import { getAttendanceRecordsForRange } from "@/lib/attendance-data";
import { closeFinishedAttendanceDaysQuietly } from "@/lib/auto-absence";
import { currentDb, encodedBy, getDb, inTransaction, schema, type Queryable } from "@/lib/db";
import { getEncoder } from "@/lib/encoder-context";
import { getEmployees } from "@/lib/employees";
import { createCashTransaction } from "@/lib/finance-data";
import { getCashAccounts } from "@/lib/finance-operations";
import { getBranches, getPrograms } from "@/lib/google-sheets-data";
import {
  ADJUSTMENT_CATEGORIES, COMPANY_PROGRAM_CATEGORY, computePayrollLine, defaultPayrollSettings, runTotals,
  type Adjustment, type BaseType, type PayProfile, type PayrollLine, type PayrollSettings,
} from "@/lib/payroll-calc";
import { createReadableId } from "@/lib/readable-id";
import { getSetting, saveSetting } from "@/lib/system-settings";

/*
 * Tables, read and written directly (owner, October 24, 2026; upgrade #6 phase 1, replacing the Sheets-style row
 * writes): pay_profiles (one row per employee; each payroll line snapshots the rate it used), payroll_runs (one per pay
 * period), payroll_lines (one per employee per calculation; recalculation marks old lines "replaced"),
 * payroll_adjustments (additions/deductions with a required reason; removal keeps the row).
 *
 * Every action that changes a run is one transaction that first locks the run's row, so it all saves or none of it
 * does, and two people pressing Approve or Mark paid at once cannot both go through: the second waits, then sees the
 * new status. Creating and recalculating runs also take one payroll-wide lock, so two runs cannot claim the same
 * commission or overlap the same period. Rows are found by ID, never by row position.
 */
const text = (value: unknown) => String(value ?? "").trim();
const num = (value: unknown) => Number(value) || 0;
const centavos = (value: number) => Math.round(value * 100) / 100;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const { pay_profiles: profilesTable, payroll_runs: runsTable, payroll_lines: linesTable, payroll_adjustments: adjustmentsTable, commissions: commissionsTable } = schema;

/** One payroll-wide lock for the rest of the transaction: run creation and recalculation wait for each other. */
const lockPayroll = (tx: Queryable) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('payroll-runs'))`);

// ---------- Pay profiles ----------

export async function getPayProfiles(db: Queryable = currentDb()): Promise<PayProfile[]> {
  return (await db.select().from(profilesTable)).filter((row) => text(row.employee_id)).map((row) => ({
    employeeId: row.employee_id,
    baseType: (["daily", "monthly", "none"].includes(text(row.base_type)) ? text(row.base_type) : "none") as BaseType,
    baseRate: num(row.base_rate),
    commissionEligible: Boolean(row.commission_eligible),
    hoursPerDay: num(row.hours_per_day) || 8,
    overtimeMultiplier: num(row.overtime_multiplier) || 1.25,
    status: text(row.status).toLowerCase() === "inactive" ? "inactive" : "active",
    notes: text(row.notes),
  }));
}

export async function savePayProfile(input: Record<string, unknown>) {
  const employeeId = text(input.employeeId);
  const baseType = text(input.baseType) as BaseType;
  const baseRate = centavos(num(input.baseRate));
  const hoursPerDay = num(input.hoursPerDay) || 8;
  const overtimeMultiplier = num(input.overtimeMultiplier) || 1.25;
  if (!(await getEmployees()).some((employee) => employee.id === employeeId)) throw new Error("Select a registered employee.");
  if (!["daily", "monthly", "none"].includes(baseType)) throw new Error("Choose daily rate, monthly salary, or no base pay.");
  if (baseType !== "none" && !(baseRate > 0)) throw new Error("Enter a base rate greater than zero.");
  if (hoursPerDay < 1 || hoursPerDay > 24) throw new Error("Hours per day must be between 1 and 24.");
  if (overtimeMultiplier < 1 || overtimeMultiplier > 5) throw new Error("Overtime multiplier must be between 1 and 5.");
  const values = {
    base_type: baseType, base_rate: baseType === "none" ? 0 : baseRate, commission_eligible: Boolean(input.commissionEligible), hours_per_day: hoursPerDay, overtime_multiplier: overtimeMultiplier,
    status: text(input.status) === "inactive" ? "inactive" : "active", notes: text(input.notes) || null, updated_at: new Date().toISOString(),
  };
  // One row per employee: a second save at the same moment updates it instead of adding another.
  await currentDb().insert(profilesTable).values({ employee_id: employeeId, ...values, ...encodedBy() }).onConflictDoUpdate({ target: profilesTable.employee_id, set: values });
  return { employeeId };
}

// ---------- Runs, lines, adjustments ----------

export type PayrollRun = {
  id: string; periodFrom: string; periodTo: string; payDate: string; status: string; settings: PayrollSettings;
  employeeCount: number; grossTotal: number; deductionsTotal: number; netTotal: number;
  preparedByUserId: string; preparedByName: string; preparedAt: string; approvedByName: string; approvedAt: string;
  paidAt: string; cashAccount: string; paymentReference: string; cashTransactionId: string; branch: string; voidReason: string; remarks: string;
};

function readRun(row: typeof runsTable.$inferSelect): PayrollRun {
  let stored: unknown = row.settings_json;
  if (typeof stored === "string") { try { stored = JSON.parse(stored); } catch { stored = {}; } }
  return {
    id: row.payroll_id, periodFrom: text(row.period_from), periodTo: text(row.period_to), payDate: text(row.pay_date), status: text(row.status),
    // A run saved without this choice was made when approved leave was paid by default; it stays as it was made.
    settings: { ...defaultPayrollSettings, payApprovedLeave: true, ...((stored ?? {}) as Partial<PayrollSettings>) },
    employeeCount: num(row.employee_count), grossTotal: num(row.gross_total), deductionsTotal: num(row.deductions_total), netTotal: num(row.net_total),
    preparedByUserId: text(row.prepared_by_user_id), preparedByName: text(row.prepared_by_name), preparedAt: text(row.prepared_at), approvedByName: text(row.approved_by_name), approvedAt: text(row.approved_at),
    paidAt: text(row.paid_at), cashAccount: text(row.cash_account), paymentReference: text(row.payment_reference), cashTransactionId: text(row.cash_transaction_id), branch: text(row.branch), voidReason: text(row.void_reason), remarks: text(row.remarks),
  };
}

type StoredLine = PayrollLine & { id: string; runId: string; status: string };

function readLine(row: typeof linesTable.$inferSelect): StoredLine {
  return {
    id: row.payroll_line_id, runId: row.payroll_id, employeeId: row.employee_id, employeeName: text(row.employee_name), roles: text(row.roles),
    baseType: text(row.base_type) as BaseType, baseRate: num(row.base_rate), dailyRate: num(row.daily_rate), hourlyRate: num(row.hourly_rate),
    daysPaid: num(row.days_paid), leaveDays: num(row.leave_days), absentDays: num(row.absent_days), basePay: num(row.base_pay),
    overtimeHours: num(row.overtime_hours), overtimePay: num(row.overtime_pay), lateMinutes: num(row.late_minutes), lateDeduction: num(row.late_deduction),
    undertimeMinutes: num(row.undertime_minutes), undertimeDeduction: num(row.undertime_deduction), absenceDeduction: num(row.absence_deduction),
    commission: num(row.commission), commissionIds: text(row.commission_ids).split(",").map((id) => id.trim()).filter(Boolean), earnedIncentive: num(row.earned_incentive_reference), status: text(row.line_status) || "active",
  };
}

const lineRow = (runId: string, line: PayrollLine) => ({
  payroll_line_id: createReadableId("PYL") + Math.random().toString(36).slice(2, 5).toUpperCase(), payroll_id: runId, employee_id: line.employeeId, employee_name: line.employeeName, roles: line.roles,
  base_type: line.baseType, base_rate: line.baseRate, daily_rate: line.dailyRate, hourly_rate: line.hourlyRate, days_paid: line.daysPaid, leave_days: line.leaveDays, absent_days: line.absentDays,
  base_pay: line.basePay, overtime_hours: line.overtimeHours, overtime_pay: line.overtimePay, late_minutes: line.lateMinutes, late_deduction: line.lateDeduction, undertime_minutes: line.undertimeMinutes,
  undertime_deduction: line.undertimeDeduction, absence_deduction: line.absenceDeduction, commission: line.commission, commission_ids: line.commissionIds.join(", "),
  earned_incentive_reference: String(line.earnedIncentive), line_status: "active", ...encodedBy(),
});

function readAdjustment(row: typeof adjustmentsTable.$inferSelect) {
  return { id: row.adjustment_id, runId: row.payroll_id, employeeId: row.employee_id, kind: (text(row.kind) === "Deduction" ? "Deduction" : "Addition") as Adjustment["kind"], category: text(row.category), amount: num(row.amount), reason: text(row.reason), status: text(row.status) || "active" };
}

const POLICY_KEY = "payroll_policy";

/** The saved Payroll policy, or null until someone saves one: what a new payroll starts from (owner, November 5, 2026). */
export async function getPayrollPolicy(): Promise<PayrollSettings | null> {
  const saved = await getSetting(POLICY_KEY);
  if (!saved) return null;
  try { return { ...defaultPayrollSettings, ...(JSON.parse(saved) as Partial<PayrollSettings>) }; } catch { return null; }
}

export async function savePayrollPolicy(input: Record<string, unknown>, by: string) {
  const policy = readSettings(input);
  await saveSetting(POLICY_KEY, JSON.stringify(policy), by);
  return { policy };
}

/**
 * Whether approved leave is paid for these dates, for the Attendance sheet's days payable: the payroll covering them,
 * whose tick decides what is paid, else the saved policy. With neither, leave is not paid and the sheet says to save a
 * policy first.
 */
export async function leavePolicyFor(from: string, to: string) {
  const [row] = await currentDb().select().from(runsTable).where(and(ne(runsTable.status, "Void"), sql`${runsTable.period_from} <= ${from}::date and ${runsTable.period_to} >= ${to}::date`)).limit(1);
  if (row) { const run = readRun(row); return { paid: run.settings.payApprovedLeave, source: "payroll" as const, payrollId: run.id }; }
  const policy = await getPayrollPolicy();
  return { paid: policy?.payApprovedLeave ?? false, source: policy ? "policy" as const : "none" as const, payrollId: "" };
}

export async function getPayrollOverview() {
  const [policy, runRows, profiles, employees, accounts, branches, programs, programDeductions, salaryCollections] = await Promise.all([getPayrollPolicy(), currentDb().select().from(runsTable), getPayProfiles(), getEmployees(), getCashAccounts(), getBranches(), getPrograms(), getProgramDeductions(), unlinkedSalaryCollections()]);
  return {
    policy,
    programDeductions: withSuggestions(programDeductions, salaryCollections),
    /** Collections paid by Salary deduction that no deduction is linked to yet (owner, December 4, 2026). */
    salaryCollections,
    runs: runRows.map(readRun).sort((a, b) => b.periodFrom.localeCompare(a.periodFrom) || b.id.localeCompare(a.id)),
    profiles,
    employees: employees.filter((employee) => employee.status.toLowerCase() === "active").map((employee) => ({ id: employee.id, name: employee.name, branch: employee.branch, roles: employee.roles })),
    // Every employee's primary branch (inactive ones too, who may still be on an older payroll), for the branch filter.
    employeeBranches: Object.fromEntries(employees.map((employee) => [employee.id, employee.branch])),
    cashAccounts: accounts.filter((account) => account.status === "active").map((account) => account.name),
    branches: branches.filter((branch) => branch.status === "active").map((branch) => branch.name),
    adjustmentCategories: ADJUSTMENT_CATEGORIES,
    programs: programs.filter((program) => program.status === "active").map((program) => ({ id: program.id, code: program.code, name: program.name, basePay: program.basePay })),
  };
}

/** A run with its active lines, adjustments and totals; `lock` holds the run's row until the transaction ends. */
async function readRunDetail(runId: string, db: Queryable, lock = false) {
  const query = db.select().from(runsTable).where(eq(runsTable.payroll_id, text(runId)));
  const [row] = lock ? await query.for("update") : await query;
  if (!row) throw new Error("Payroll run not found.");
  const [lineRows, adjustmentRows] = await Promise.all([
    db.select().from(linesTable).where(and(eq(linesTable.payroll_id, row.payroll_id), eq(linesTable.line_status, "active"))),
    db.select().from(adjustmentsTable).where(and(eq(adjustmentsTable.payroll_id, row.payroll_id), eq(adjustmentsTable.status, "active"))),
  ]);
  const lines = lineRows.map(readLine).sort((a, b) => a.employeeName.localeCompare(b.employeeName));
  const adjustments = adjustmentRows.map(readAdjustment);
  return { run: readRun(row), lines, adjustments, totals: runTotals(lines, adjustments) };
}

export async function getPayrollRun(runId: string) {
  const detail = await readRunDetail(runId, currentDb());
  // Each Company program deduction's linked Collection, shown on the payroll (owner, December 4, 2026).
  const linked = await currentDb().select({ id: adjustmentsTable.adjustment_id, orNumber: schema.collections.or_number, linkedBy: adjustmentsTable.collection_linked_by, linkedAt: adjustmentsTable.collection_linked_at })
    .from(adjustmentsTable).innerJoin(schema.collections, eq(schema.collections.collection_id, adjustmentsTable.collection_id))
    .where(and(eq(adjustmentsTable.payroll_id, detail.run.id), eq(adjustmentsTable.category, COMPANY_PROGRAM_CATEGORY)));
  return { ...detail, deductionLinks: Object.fromEntries(linked.map((row) => [row.id, { orNumber: text(row.orNumber), linkedBy: text(row.linkedBy), linkedAt: text(row.linkedAt) }])) };
}

/** Earned incentive reference: gross less company remittance on remitted collections, by accountable employee. */
async function earnedIncentives(from: string, to: string) {
  // Summed by the database for the period only (reading all 60,000 collections took several seconds; October 10, 2026).
  // A blank company share (imported rows) means no incentive was recorded, not that the whole amount was incentive.
  const result = await getDb().execute(sql`select coalesce(accountable_employee_id, '') as employee_id,
      sum(greatest(0, coalesce(amount_collected, 0) - remittance_amount))::float8 as earned
    from collections
    where lower(coalesce(status, '')) = 'posted' and remittance_status = 'Remitted' and remittance_amount is not null
      and or_date between ${from}::date and ${to}::date
    group by 1`);
  const rowsOfResult = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ employee_id: string; earned: number }>;
  return new Map(rowsOfResult.map((row) => [text(row.employee_id), centavos(Number(row.earned) || 0)] as const));
}

/** Pending commissions, read in the caller's transaction so a claim made a moment ago is seen. */
async function pendingCommissions(db: Queryable) {
  return (await db.select().from(commissionsTable).where(eq(commissionsTable.status, "Pending"))).map((row) => ({
    id: row.commission_id, employeeId: text(row.employee_id), employeeName: text(row.employee_name), periodFrom: text(row.period_from), periodTo: text(row.period_to),
    grossIncentive: num(row.gross_incentive), fidelityDeduction: num(row.fidelity_deduction), netCommission: num(row.net_commission), status: text(row.status), paidAt: text(row.paid_at), referenceNumber: text(row.reference_number), remarks: text(row.remarks),
  }));
}

/** Attendance and incentives are read before the transaction; commissions and other runs' claims inside it (`db`). */
async function calculateLines(run: { id: string; periodFrom: string; periodTo: string; settings: PayrollSettings }, db: Queryable, prepared: Awaited<ReturnType<typeof prepareInputs>>) {
  const [commissions, claimedRows] = await Promise.all([
    pendingCommissions(db),
    // A commission may only be claimed by one live run; voided runs release theirs.
    db.select({ ids: linesTable.commission_ids }).from(linesTable).innerJoin(runsTable, eq(runsTable.payroll_id, linesTable.payroll_id))
      .where(and(eq(linesTable.line_status, "active"), ne(runsTable.status, "Void"), ne(runsTable.payroll_id, run.id))),
  ]);
  const claimed = new Set(claimedRows.flatMap((row) => text(row.ids).split(",").map((id) => id.trim()).filter(Boolean)));
  const { employees, profiles, attendance, incentives } = prepared;
  const active = new Map(profiles.filter((profile) => profile.status === "active").map((profile) => [profile.employeeId, profile]));
  const payable = employees.filter((employee) => employee.status.toLowerCase() === "active" && active.has(employee.id));
  const missingProfiles = employees.filter((employee) => employee.status.toLowerCase() === "active" && !active.has(employee.id)).map((employee) => employee.name);
  const computed = payable.map((employee) => computePayrollLine({
    employeeId: employee.id, employeeName: employee.name, roles: employee.roles.join(", "),
    profile: active.get(employee.id)!,
    attendance: attendance.filter((record) => record.employeeId === employee.id),
    commissions: commissions.filter((item) => item.employeeId === employee.id && item.periodTo <= run.periodTo && !claimed.has(item.id)),
    earnedIncentive: incentives.get(employee.id) ?? 0,
    settings: run.settings, from: run.periodFrom, to: run.periodTo,
  }));
  return { computed, missingProfiles };
}

/** What a calculation reads that no payroll action changes; read before the transaction so it stays short. */
async function prepareInputs(periodFrom: string, periodTo: string) {
  // Finished days with no clock-in become Absent first, so they are deducted like any recorded absence.
  await closeFinishedAttendanceDaysQuietly();
  const [employees, profiles, attendance, incentives] = await Promise.all([getEmployees(), getPayProfiles(), getAttendanceRecordsForRange(periodFrom, periodTo), earnedIncentives(periodFrom, periodTo)]);
  return { employees, profiles, attendance, incentives };
}

function readSettings(input: Record<string, unknown>): PayrollSettings {
  const source = (input.settings ?? {}) as Record<string, unknown>;
  const flag = (key: keyof PayrollSettings) => (key in source ? Boolean(source[key]) : defaultPayrollSettings[key]) as boolean;
  return {
    baseMethod: source.baseMethod === "scheduled" ? "scheduled" : "attendance",
    includeOvertime: flag("includeOvertime"), deductLate: flag("deductLate"), deductUndertime: flag("deductUndertime"),
    payApprovedLeave: flag("payApprovedLeave"), deductAbsences: flag("deductAbsences"), includeCommissions: flag("includeCommissions"),
  };
}

const stamp = () => new Date().toISOString();

/** Stores the run's employee count and totals from its active lines and adjustments, in the caller's transaction. */
async function storeRunTotals(runId: string, tx: Queryable) {
  const detail = await readRunDetail(runId, tx);
  await tx.update(runsTable).set({ employee_count: detail.lines.length, gross_total: detail.totals.gross, deductions_total: detail.totals.deductions, net_total: detail.totals.net, updated_at: stamp() })
    .where(eq(runsTable.payroll_id, runId));
  return detail;
}

/** Locks a run that must still be Draft, or throws. */
async function lockedDraft(runId: string, tx: Queryable) {
  const detail = await readRunDetail(runId, tx, true);
  if (detail.run.status !== "Draft") throw new Error("Only Draft payroll runs can be changed.");
  return detail;
}

export async function createPayrollRun(input: Record<string, unknown>) {
  const actor = getEncoder();
  const periodFrom = text(input.periodFrom), periodTo = text(input.periodTo), payDate = text(input.payDate);
  if (!datePattern.test(periodFrom) || !datePattern.test(periodTo) || periodFrom > periodTo) throw new Error("Choose a valid pay period.");
  if (payDate && !datePattern.test(payDate)) throw new Error("Enter a valid pay date.");
  const settings = readSettings(input);
  const prepared = await prepareInputs(periodFrom, periodTo);
  return inTransaction(async (tx) => {
    await lockPayroll(tx);
    const [overlap] = await tx.select().from(runsTable).where(and(ne(runsTable.status, "Void"), sql`${runsTable.period_from} <= ${periodTo}::date and ${periodFrom}::date <= ${runsTable.period_to}`)).limit(1);
    if (overlap) throw new Error(`Payroll ${overlap.payroll_id} (${text(overlap.period_from)} to ${text(overlap.period_to)}) already covers part of this period. Void it first or choose another period.`);
    const id = createReadableId("PAY");
    const { computed, missingProfiles } = await calculateLines({ id, periodFrom, periodTo, settings }, tx, prepared);
    if (!computed.length) throw new Error("No active employee has a pay setup yet. Add pay rates first.");
    const totals = runTotals(computed, []);
    await tx.insert(runsTable).values({
      payroll_id: id, period_from: periodFrom, period_to: periodTo, pay_date: payDate || null, status: "Draft", settings_json: settings, employee_count: computed.length,
      gross_total: totals.gross, deductions_total: totals.deductions, net_total: totals.net, prepared_by_user_id: actor.userId, prepared_by_name: actor.name, prepared_at: actor.encodedAt,
      remarks: text(input.remarks) || null, updated_at: actor.encodedAt, ...encodedBy(),
    });
    await tx.insert(linesTable).values(computed.map((line) => lineRow(id, line)));
    return { id, missingProfiles };
  });
}

export async function recalculatePayrollRun(runId: string, input: Record<string, unknown>) {
  const { run } = await getPayrollRun(runId);
  const prepared = await prepareInputs(run.periodFrom, run.periodTo);
  return inTransaction(async (tx) => {
    await lockPayroll(tx);
    const { run: current, lines } = await lockedDraft(runId, tx);
    const settings = input.settings ? readSettings(input) : current.settings;
    const { computed, missingProfiles } = await calculateLines({ ...current, settings }, tx, prepared);
    // Previous lines stay as "replaced" for the audit trail.
    if (lines.length) await tx.update(linesTable).set({ line_status: "replaced" }).where(inArray(linesTable.payroll_line_id, lines.map((line) => line.id)));
    if (computed.length) await tx.insert(linesTable).values(computed.map((line) => lineRow(runId, line)));
    await tx.update(runsTable).set({ settings_json: settings }).where(eq(runsTable.payroll_id, runId));
    await storeRunTotals(runId, tx);
    return { id: runId, missingProfiles };
  });
}

export async function addPayrollAdjustment(runId: string, input: Record<string, unknown>) {
  const employeeId = text(input.employeeId), kind = text(input.kind), category = text(input.category), amount = centavos(num(input.amount));
  let reason = text(input.reason), programId: string | null = null;
  if (kind !== "Addition" && kind !== "Deduction") throw new Error("Choose an addition or a deduction.");
  if (!(ADJUSTMENT_CATEGORIES[kind] as readonly string[]).includes(category)) throw new Error(`Choose a ${kind.toLowerCase()} category.`);
  if (!(amount > 0)) throw new Error("Enter an amount greater than zero.");
  if (reason.length < 3 || reason.length > 300) throw new Error("Explain the reason for this adjustment (3–300 characters).");
  if (category === COMPANY_PROGRAM_CATEGORY) {
    const program = (await getPrograms()).find((item) => item.id === text(input.programId));
    if (!program) throw new Error("Select the company program being deducted.");
    reason = `${program.code} - ${program.name}: ${reason}`;
    programId = program.id;
  }
  return inTransaction(async (tx) => {
    const { lines } = await lockedDraft(runId, tx);
    if (!lines.some((line) => line.employeeId === employeeId)) throw new Error("Select an employee in this payroll.");
    const id = createReadableId("PAJ");
    await tx.insert(adjustmentsTable).values({ adjustment_id: id, payroll_id: runId, employee_id: employeeId, kind, category, amount, reason, status: "active", program_id: programId, ...encodedBy() });
    await storeRunTotals(runId, tx);
    return { id };
  });
}

export async function removePayrollAdjustment(runId: string, adjustmentId: string) {
  return inTransaction(async (tx) => {
    await lockedDraft(runId, tx);
    const removed = await tx.update(adjustmentsTable).set({ status: "removed" })
      .where(and(eq(adjustmentsTable.adjustment_id, text(adjustmentId)), eq(adjustmentsTable.payroll_id, runId), eq(adjustmentsTable.status, "active"))).returning({ id: adjustmentsTable.adjustment_id });
    if (!removed.length) throw new Error("Adjustment not found.");
    await storeRunTotals(runId, tx);
    return { id: adjustmentId };
  });
}

export async function approvePayrollRun(runId: string, isAdministrator: boolean) {
  const actor = getEncoder();
  return inTransaction(async (tx) => {
    const detail = await lockedDraft(runId, tx);
    if (!detail.lines.length) throw new Error("This payroll has no employees.");
    // Maker-checker: a second person approves, except an Administrator (same rule as remittances).
    if (detail.run.preparedByUserId === actor.userId && !isAdministrator) throw new Error("Another Finance user or an Administrator must approve a payroll you prepared.");
    await storeRunTotals(runId, tx);
    await tx.update(runsTable).set({ status: "Approved", approved_by_user_id: actor.userId, approved_by_name: actor.name, approved_at: actor.encodedAt, updated_at: actor.encodedAt }).where(eq(runsTable.payroll_id, runId));
    return { id: runId };
  });
}

/**
 * Records the payment: the run's one cash outflow, its commissions marked Paid, and the run marked Paid, all in one
 * transaction on the locked run. A second Mark paid waits for the first and then finds the run already Paid, so the
 * cash ledger can never get the payroll twice.
 */
export async function payPayrollRun(runId: string, input: Record<string, unknown>) {
  const actor = getEncoder();
  const account = text(input.cashAccount), branch = text(input.branch), reference = text(input.paymentReference);
  if (!(await getCashAccounts()).some((item) => item.name === account && item.status === "active")) throw new Error("Choose the cash account the payroll was paid from.");
  if (!branch) throw new Error("Choose the branch the payroll is charged to.");
  return inTransaction(async (tx) => {
    const { run, lines, totals } = await readRunDetail(runId, tx, true);
    if (run.status === "Paid") throw new Error("This payroll is already paid.");
    if (run.status !== "Approved") throw new Error("Approve the payroll before recording payment.");
    const paidOn = text(input.payDate) || run.payDate;
    if (!datePattern.test(paidOn)) throw new Error("Enter the pay date.");
    // One outflow in the cash ledger for the whole run; payslips carry the per-employee detail.
    const cash = totals.net > 0
      ? await createCashTransaction({ date: paidOn, direction: "outflow", category: "Payroll", description: `Payroll ${run.periodFrom} to ${run.periodTo} (${lines.length} employees)`, amount: totals.net, branch, account, referenceType: "Payroll", referenceId: runId, remarks: reference })
      : { id: "" };
    const commissionIds = [...new Set(lines.flatMap((line) => line.commissionIds))];
    if (commissionIds.length) {
      await tx.update(commissionsTable).set({ status: "Paid", paid_at: actor.encodedAt, reference_number: `${runId}${reference ? ` · ${reference}` : ""}` })
        .where(and(inArray(commissionsTable.commission_id, commissionIds), ne(commissionsTable.status, "Paid")));
    }
    await tx.update(runsTable).set({ pay_date: paidOn, status: "Paid", paid_at: actor.encodedAt, cash_account: account, payment_reference: reference || null, cash_transaction_id: cash.id || null, branch, updated_at: actor.encodedAt })
      .where(eq(runsTable.payroll_id, runId));
    return { id: runId, cashTransactionId: cash.id };
  });
}

export async function voidPayrollRun(runId: string, reason: string) {
  const actor = getEncoder();
  if (text(reason).length < 3) throw new Error("Enter the reason for voiding this payroll.");
  return inTransaction(async (tx) => {
    const { run } = await readRunDetail(runId, tx, true);
    if (!["Draft", "Approved"].includes(run.status)) throw new Error("Paid payroll cannot be voided here; record a correcting cash transaction instead.");
    await tx.update(runsTable).set({ status: "Void", void_reason: `${text(reason)} (${actor.name})`, updated_at: actor.encodedAt }).where(eq(runsTable.payroll_id, runId));
    return { id: runId };
  });
}

/**
 * Removes a Draft payroll that was made by mistake: its run, every calculated line, and every adjustment are deleted
 * together (each deleted row is kept in the Audit Log). Approved payroll is voided instead; Paid payroll is corrected
 * with a cash transaction.
 */
export async function deletePayrollRun(runId: string) {
  return inTransaction(async (tx) => {
    const { run } = await readRunDetail(runId, tx, true);
    if (run.status !== "Draft") throw new Error("Only a Draft payroll can be deleted. Void an Approved payroll instead.");
    await tx.delete(adjustmentsTable).where(eq(adjustmentsTable.payroll_id, run.id));
    await tx.delete(linesTable).where(eq(linesTable.payroll_id, run.id));
    await tx.delete(runsTable).where(eq(runsTable.payroll_id, run.id));
    return { id: run.id };
  });
}

// ---------- Company program deductions waiting for a Collection ----------

/**
 * Company program deductions on paid payrolls (owner, October 24, 2026, upgrade #3): the deducted money is the employee's
 * payment for their own membership, but payroll does not record it on the member account. Each deduction stays on the
 * list until Finance links the Collection the Entry Clerk encoded for it (same program, same amount, posted). Older
 * deductions without a saved program are matched by the program code at the start of their reason.
 */
export type ProgramDeduction = {
  id: string; runId: string; periodFrom: string; periodTo: string; paidAt: string; employeeId: string; employeeName: string;
  programId: string; program: string; amount: number; reason: string; collectionId: string; orNumber: string; linkedAt: string; linkedBy: string;
  /** Unlinked Salary deduction Collections of the same program and amount whose member name is the employee's (withSuggestions). */
  suggestions?: SalaryCollection[];
};

/**
 * A Collection paid by Salary deduction (lib/salary-deduction.ts) that no Company program deduction is linked to yet
 * (owner, December 4, 2026): encoded but not matched to a payroll deduction, or deducted outside the payroll. Newest
 * first, at most 1,000.
 */
export type SalaryCollection = { collectionId: string; orNumber: string; orDate: string; encodedOn: string; amount: number; programId: string; program: string; memberName: string; branch: string; encodedBy: string; remittanceStatus: string };

export async function unlinkedSalaryCollections(db: Queryable = currentDb()): Promise<SalaryCollection[]> {
  const result = await db.execute(sql`select c.collection_id, c.or_number, c.or_date::text as or_date, to_char(c.encoded_at at time zone 'Asia/Manila', 'YYYY-MM-DD') as encoded_on,
      c.amount_collected::float8 as amount, c.program_id, coalesce(c.branch, '') as branch, coalesce(c.encoded_by_name, '') as encoded_by, coalesce(c.remittance_status, '') as remittance_status,
      trim(concat_ws(' ', concat(m.surname, ','), m.first_name, m.middle_name)) as member_name
    from collections c left join members m on m.member_id = c.member_id
    where lower(coalesce(c.status, '')) = 'posted' and lower(trim(coalesce(c.remittance_method, ''))) = 'salary deduction'
      and not exists (select 1 from payroll_adjustments a where a.collection_id = c.collection_id and a.status = 'active')
    order by c.encoded_at desc limit 1000`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<Record<string, unknown>>;
  if (!rows.length) return [];
  const programs = await getPrograms();
  return rows.map((row) => {
    const program = programs.find((item) => item.id === text(row.program_id));
    return {
      collectionId: text(row.collection_id), orNumber: text(row.or_number), orDate: text(row.or_date), encodedOn: text(row.encoded_on), amount: num(row.amount),
      programId: text(row.program_id), program: program ? `${program.code} - ${program.name}` : text(row.program_id), memberName: text(row.member_name).replace(/,$/, ""),
      branch: text(row.branch), encodedBy: text(row.encoded_by), remittanceStatus: text(row.remittance_status),
    };
  });
}

/** Words of a name, lowercase letters only: "FERNANDEZ, YMAN REY" and "Fernandez Yman Rey" give the same words. */
const nameWords = (value: string) => value.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").split(/[^a-z]+/).filter((word) => word.length > 1);
/** The same person when the surname and a first name agree (middle names and initials may differ). */
export function sameName(employee: string, member: string) {
  const [a, b] = [nameWords(employee), nameWords(member)];
  if (!a.length || !b.length || a[0] !== b[0]) return false;
  return a.slice(1).some((word) => b.slice(1).includes(word));
}

/** Suggests, for each waiting deduction, the unlinked Salary deduction Collections it can be linked to. */
export function withSuggestions(deductions: ProgramDeduction[], collections: SalaryCollection[]): ProgramDeduction[] {
  return deductions.map((item) => item.collectionId ? item : {
    ...item,
    suggestions: collections.filter((collection) => (!item.programId || collection.programId === item.programId) && Math.round(collection.amount * 100) === Math.round(item.amount * 100) && sameName(item.employeeName, collection.memberName)).slice(0, 3),
  });
}

export async function getProgramDeductions(db: Queryable = currentDb()): Promise<ProgramDeduction[]> {
  const rows = await db.select({ adjustment: adjustmentsTable, run: runsTable, orNumber: schema.collections.or_number })
    .from(adjustmentsTable).innerJoin(runsTable, eq(runsTable.payroll_id, adjustmentsTable.payroll_id))
    .leftJoin(schema.collections, eq(schema.collections.collection_id, adjustmentsTable.collection_id))
    .where(and(eq(adjustmentsTable.category, COMPANY_PROGRAM_CATEGORY), eq(adjustmentsTable.kind, "Deduction"), eq(adjustmentsTable.status, "active"), eq(runsTable.status, "Paid")));
  if (!rows.length) return [];
  const [programs, names] = await Promise.all([getPrograms(), db.select({ id: linesTable.employee_id, name: linesTable.employee_name }).from(linesTable).where(inArray(linesTable.payroll_id, [...new Set(rows.map((row) => row.run.payroll_id))]))]);
  const nameOf = new Map(names.map((row) => [row.id, text(row.name)]));
  const programOf = (adjustment: typeof adjustmentsTable.$inferSelect) => programs.find((program) => program.id === adjustment.program_id)
    ?? programs.find((program) => program.code && text(adjustment.reason).toLowerCase().startsWith(`${program.code} - ${program.name}:`.toLowerCase()));
  return rows.map(({ adjustment, run, orNumber }) => {
    const program = programOf(adjustment);
    return {
      id: adjustment.adjustment_id, runId: run.payroll_id, periodFrom: text(run.period_from), periodTo: text(run.period_to), paidAt: text(run.paid_at), employeeId: adjustment.employee_id,
      employeeName: nameOf.get(adjustment.employee_id) || adjustment.employee_id, programId: program?.id ?? "", program: program ? `${program.code} - ${program.name}` : "", amount: num(adjustment.amount), reason: text(adjustment.reason),
      collectionId: text(adjustment.collection_id), orNumber: text(orNumber), linkedAt: text(adjustment.collection_linked_at), linkedBy: text(adjustment.collection_linked_by),
    };
  }).sort((a, b) => Number(Boolean(a.collectionId)) - Number(Boolean(b.collectionId)) || b.paidAt.localeCompare(a.paidAt) || a.employeeName.localeCompare(b.employeeName));
}

/**
 * Links (or with a blank OR, unlinks) the Collection that settled a deduction. The receipt must be a posted collection in
 * the deduction's program for the same amount, not linked to another deduction (the database also allows one link per
 * collection). One transaction on the locked deduction.
 */
export async function linkDeductionCollection(adjustmentId: string, orNumberInput: unknown) {
  const actor = getEncoder();
  const orNumber = text(orNumberInput);
  return inTransaction(async (tx) => {
    const [adjustment] = await tx.select().from(adjustmentsTable).where(eq(adjustmentsTable.adjustment_id, text(adjustmentId))).for("update");
    if (!adjustment || adjustment.category !== COMPANY_PROGRAM_CATEGORY || adjustment.status !== "active") throw new Error("Company program deduction not found.");
    if (!orNumber) {
      await tx.update(adjustmentsTable).set({ collection_id: null, collection_linked_at: null, collection_linked_by: null }).where(eq(adjustmentsTable.adjustment_id, adjustment.adjustment_id));
      return { id: adjustment.adjustment_id, collectionId: "" };
    }
    const deduction = (await getProgramDeductions(tx)).find((item) => item.id === adjustment.adjustment_id);
    if (!deduction) throw new Error("Only a deduction on a paid payroll can be linked.");
    const key = orNumber.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const [collection] = await tx.select().from(schema.collections).where(and(eq(schema.collections.or_key, key), eq(schema.collections.status, "Posted"))).limit(1);
    if (!collection) throw new Error(`No posted collection has OR ${orNumber}. Have the Entry Clerk encode the member's payment first.`);
    if (deduction.programId && collection.program_id !== deduction.programId) throw new Error(`OR ${collection.or_number} is for another program; this deduction is for ${deduction.program}.`);
    if (Math.round(Number(collection.amount_collected) * 100) !== Math.round(deduction.amount * 100)) throw new Error(`OR ${collection.or_number} is ₱${Number(collection.amount_collected).toLocaleString("en-PH")}; the deduction is ₱${deduction.amount.toLocaleString("en-PH")}. They must be the same amount.`);
    const [taken] = await tx.select({ id: adjustmentsTable.adjustment_id }).from(adjustmentsTable).where(and(eq(adjustmentsTable.collection_id, collection.collection_id), ne(adjustmentsTable.adjustment_id, adjustment.adjustment_id))).limit(1);
    if (taken) throw new Error(`OR ${collection.or_number} is already linked to deduction ${taken.id}.`);
    await tx.update(adjustmentsTable).set({ collection_id: collection.collection_id, collection_linked_at: actor.encodedAt, collection_linked_by: actor.name, program_id: adjustment.program_id ?? collection.program_id })
      .where(eq(adjustmentsTable.adjustment_id, adjustment.adjustment_id));
    return { id: adjustment.adjustment_id, collectionId: collection.collection_id };
  });
}
