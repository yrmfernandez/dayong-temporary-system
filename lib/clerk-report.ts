import { isSalaryDeduction } from "@/lib/salary-deduction";
import { sql } from "drizzle-orm";

import { getCashBegEdits, getDeposits, getReportNotes, type BankDeposit } from "@/lib/clerk-cash";
import { pendingFlow, pendingLeft, pendingLines, type PendingLine } from "@/lib/pending-cash";
import { deceasedFullPayments } from "@/lib/deceased-members";
import { getDb } from "@/lib/db";
import { periodSpan, type AuditPeriod } from "@/lib/daily-audit";
import type { ReportSpan } from "@/lib/report-periods";
import { GOOGLE_SHEET_ID, sheets } from "@/lib/google-sheets";
import { expectedByMas, type Expected } from "@/lib/mas-expected";
import { expensePhotoIds } from "@/lib/receipt-photos";
import { manilaDateOf } from "@/lib/remittance-deadline";
import { getEntriesForRange, type DayEntry } from "@/lib/todays-entries";
import { formatDate as showDate } from "@/lib/date-format";
import { owedShorts } from "@/lib/owed-shorts";
import { clerkTurnover } from "@/lib/turnover-variance";
import { isFinanceTurnover } from "@/lib/cash-turnover";
import { CARRY_START, confirmedCountsOn, dayBefore, entryCashByDay, type CashCount } from "@/lib/cash-position";
import { cashMethodNames, isCashMethod } from "@/lib/entry-batches";
import { weekOfMonth } from "@/lib/report-week";

/**
 * An Entry Clerk's own report for a day, week (Monday to Sunday within one month), month or year, in the company's report layout:
 *
 * - New Sales and Collections sections (MAS or period rows: Accts, Gross, Inc, Net, Fid/bond) from what the clerk
 *   encoded in the period, by the date encoded.
 * - Expenses / Other Cash Out (expenses the clerk encoded) and Cash Flow Transactions (cash the clerk forwarded to the
 *   bank, and since November 24, 2026 cash turned over to Finance in person; lib/clerk-cash.ts, lib/cash-turnover.ts).
 * - The cash summary: Cash Beg/Pending COH (the cash received that the clerk typed for this report, else zero), Sales
 *   Net, Collection
 *   Net, Fidelity Bond, Penalty (since October 12, 2026), Pending cash to be encoded, Total Cash In; Expenses, Cash forwarded to bank, Total Cash Out;
 *   Remaining Cash on Hand = Total Cash In - Total Cash Out.
 * - The clerk's remarks, and the per-MAS summary sheet (New Member and Collection by Marketing Account Staff), whose
 *   CVE (%) columns compare each MAS's collections with what their accounts owed in the period (lib/mas-expected.ts).
 *
 * The clerk sees only their own; Report Review and Audits open any clerk's.
 */
export const COMPANY = { name: "D' SAN ROQUE DAYONG PROVIDERS, INC.", address: "Prk. 4 Eco City Heights, Nalum, Baliok Davao City", secRegNo: "CN201966149" };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ORDINALS = ["1ST", "2ND", "3RD", "4TH", "5TH", "6TH"];
const ENTRY_LIMIT = 1000;

const text = (value: unknown) => String(value ?? "").trim();
const round = (value: number) => Math.round(value * 100) / 100;
const parts = (date: string) => ({ year: Number(date.slice(0, 4)), month: Number(date.slice(5, 7)), day: Number(date.slice(8, 10)) });
const longDate = (date: string) => `${MONTHS[parts(date).month - 1]} ${parts(date).day}, ${parts(date).year}`;
const weekday = (date: string) => WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()];
// Shown dates follow the one format of the system (lib/date-format.ts, October 27, 2026).
const shortDate = (date: string) => showDate(date);

function headings(kind: AuditPeriod, start: string, end: string, monthLabel = "", ownDates = false, weekNumber = 0) {
  const month = MONTHS[parts(start).month - 1];
  // Submitted weeklies and monthlies (lib/report-periods.ts) run over the clerk's own dates, which may cross months.
  const span = parts(start).year !== parts(end).year ? `${longDate(start).toUpperCase()} - ${longDate(end).toUpperCase()}`
    : parts(start).month === parts(end).month ? `${month.toUpperCase()} ${parts(start).day}-${parts(end).day}, ${parts(end).year}`
    : `${MONTHS[parts(start).month - 1].toUpperCase()} ${parts(start).day} - ${MONTHS[parts(end).month - 1].toUpperCase()} ${parts(end).day}, ${parts(end).year}`;
  if (kind === "weekly" && ownDates) {
    // Week N of the month the weekly belongs to (lib/report-periods.ts numberWeeks, November 12, 2026).
    const named = weekNumber && monthLabel ? `WEEK ${weekNumber} OF ${MONTHS[Number(monthLabel.slice(5, 7)) - 1].toUpperCase()} ${monthLabel.slice(0, 4)}` : "";
    return { reportName: "WEEKLY REPORT", dateLine: named ? `${named} · ${span}` : span, weekLine: named ? `${ORDINALS[weekNumber - 1] ?? `${weekNumber}TH`} WEEK` : "", summaryLabel: named ? `${ORDINALS[weekNumber - 1] ?? `${weekNumber}TH`} WEEKLY REPORT` : "WEEKLY REPORT", summaryWeek: named || span };
  }
  if (kind === "monthly" && monthLabel) {
    const named = `${MONTHS[Number(monthLabel.slice(5, 7)) - 1].toUpperCase()} ${monthLabel.slice(0, 4)}`;
    return { reportName: "MONTHLY REPORT", dateLine: `${named} · ${span}`, weekLine: "WHOLE MONTH", summaryLabel: `WHOLE MONTH - ${named}`, summaryWeek: span };
  }
  if (kind === "daily") return { reportName: "DAILY REPORT", dateLine: `${weekday(start)}, ${longDate(start)}`, weekLine: `${ORDINALS[weekOfMonth(start) - 1]} WEEK`, summaryLabel: `${ORDINALS[weekOfMonth(start) - 1]} WEEK REPORT`, summaryWeek: longDate(start) };
  if (kind === "weekly") {
    const span = parts(start).month === parts(end).month ? `${month.toUpperCase()} ${parts(start).day}-${parts(end).day}, ${parts(end).year}` : `${longDate(start).toUpperCase()} - ${longDate(end).toUpperCase()}`;
    return { reportName: "WEEKLY REPORT", dateLine: `WEEK ${weekOfMonth(start)} ${span}`, weekLine: "", summaryLabel: `${ORDINALS[weekOfMonth(start) - 1]} WEEKLY REPORT`, summaryWeek: `${ORDINALS[weekOfMonth(start) - 1]} WEEK` };
  }
  if (kind === "monthly") return { reportName: "MONTHLY REPORT", dateLine: `${weekday(end)}, ${longDate(end)}`, weekLine: "WHOLE MONTH", summaryLabel: `WHOLE MONTH - ${month.toUpperCase()}`, summaryWeek: "WHOLE MONTH" };
  return { reportName: "YEARLY REPORT", dateLine: `January 1 - December 31, ${parts(start).year}`, weekLine: "WHOLE YEAR", summaryLabel: `WHOLE YEAR - ${parts(start).year}`, summaryWeek: "WHOLE YEAR" };
}

/**
 * The week of a monthly report a date falls in: the clerk's weekly report containing it (1, 2, … in order) when the
 * monthly is made of submitted weeklies, else the calendar week of the month.
 */
type Weeks = ReportSpan["weeks"];
const weekNumber = (date: string, weeks?: Weeks) => {
  const index = weeks?.findIndex((week) => week.start <= date && date <= week.end) ?? -1;
  return index >= 0 ? index + 1 : weekOfMonth(date);
};

/** The row label for a date in this kind of report: the date (day, week), Week N (month) or the month (year). */
function whenLabel(kind: AuditPeriod, date: string, weeks?: Weeks) {
  if (kind === "monthly") return `WEEK ${weekNumber(date, weeks)}`;
  if (kind === "yearly") return MONTHS[parts(date).month - 1].toUpperCase();
  return shortDate(date);
}

// penalty: charged to the MAS/Collector and collected with the batch, separate from the member's payment (October 12, 2026).
// nonCash: the net paid by each bank or e-wallet method (owner, November 27, 2026: the label on the row, e.g. GCash),
// from CARRY_START; it is in the row's figures but not in the cash summary.
export type ReportLine = { label: string; accounts: number; gross: number; incentives: number; net: number; fidelity: number; penalty: number; nonCash?: Record<string, number> };
const empty = (label: string): ReportLine => ({ label, accounts: 0, gross: 0, incentives: 0, net: 0, fidelity: 0, penalty: 0 });
/** Paid by a method that is not cash, on or after CARRY_START: shown in the sections, left out of the cash summary. */
const nonCashEntry = (entry: DayEntry) => !entry.cash && entry.encodedAt.slice(0, 10) >= CARRY_START;
const addTo = (line: ReportLine, entry: DayEntry) => {
  if (nonCashEntry(entry)) { const method = entry.paymentMethod || "Non-cash"; line.nonCash = { ...line.nonCash, [method]: round((line.nonCash?.[method] ?? 0) + entry.amount - entry.incentive) }; }
  line.accounts += 1; line.gross = round(line.gross + entry.amount); line.incentives = round(line.incentives + entry.incentive);
  line.net = round(line.gross - line.incentives); line.fidelity = round(line.fidelity + entry.fidelity); line.penalty = round(line.penalty + entry.penalty);
};
const inPeriodOf = (day: string, start: string, end: string) => day >= start && day <= end;
const sum = (entries: DayEntry[]) => { const line = empty("TOTAL"); for (const entry of entries) addTo(line, entry); return line; };

/** Section rows: by MAS for a day, by date for a week, by week for a month, by month for a year. */
function section(kind: AuditPeriod, entries: DayEntry[], weeks?: Weeks) {
  const groups = new Map<string, ReportLine>();
  for (const entry of entries) {
    const encoded = entry.encodedAt.slice(0, 10);
    const key = kind === "daily" ? entry.person || "(no MAS)" : kind === "weekly" ? encoded : kind === "monthly" ? String(weekNumber(encoded, weeks)).padStart(2, "0") : encoded.slice(5, 7);
    const line = groups.get(key) ?? empty(kind === "daily" ? key : whenLabel(kind, encoded, weeks));
    addTo(line, entry);
    groups.set(key, line);
  }
  return { rows: [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, line]) => line), total: sum(entries) };
}

export type ExpenseRow = { id: string; date: string; when: string; account: string; amount: number; receipt: string; purpose: string; remarks: string; approvedBy: string; payee: string; photoIds: string[] };

/**
 * Posted expenses the clerk recorded on or before `to` (Expenses B date, C account, D purpose, E amount, H branch, K receipt,
 * L status, M remarks, N created, S encoder, U encoded at, W approved by). `recordedOn` is the day it was entered (Manila): an expense
 * belongs to the report of the day it was recorded, whatever expense date was typed (owner, October 14, 2026). F payee is the member or deceased member of a Cash Burial Assistance.
 */
async function clerkExpenses(employeeId: string, to: string) {
  try {
    const [result, photoIds] = await Promise.all([sheets.spreadsheets.values.get({ spreadsheetId: GOOGLE_SHEET_ID, range: "'Expenses'!A:W", valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "FORMATTED_STRING" }), expensePhotoIds()]);
    const rows = result.data.values ?? [];
    return rows.slice(1)
      .map((row) => ({ row, recordedOn: manilaDateOf(text(row[20]) || text(row[13])) || text(row[1]).slice(0, 10) }))
      .filter(({ row, recordedOn }) => text(row[0]) && text(row[18]) === employeeId && (text(row[11]) || "Posted") === "Posted" && recordedOn <= to)
      .map(({ row, recordedOn }) => ({ id: text(row[0]), date: text(row[1]).slice(0, 10), recordedOn, account: text(row[2]), purpose: text(row[3]), amount: Number(row[4]) || 0, payee: text(row[5]), branch: text(row[7]), receipt: text(row[10]), remarks: text(row[12]), approvedBy: text(row[22]), photoIds: photoIds.get(text(row[0])) ?? [] }));
  } catch {
    return [];
  }
}

/**
 * `branch` (owner, October 13, 2026): the report of one branch, for a clerk who encodes for several; "" = every branch
 * (Audits). Entries, expenses and deposits are that branch's; notes and Cash Beg are kept per branch, and the ones saved
 * before reports were split belong to the clerk's primary branch.
 */
/** Fidelity slips the clerk recorded (Fidelity handed in after encoding; lib/remittance-workflow.ts createFidelitySlip), not voided or rejected. */
async function clerkFidelitySlips(employeeId: string, from: string, to: string) {
  const result = await getDb().execute(sql`select remittance_id as id, branch, mas as "masName", accountable_employee_id as "masEmployeeId", date_remitted::text as date, coalesce(fidelity_amount, 0)::float8 as amount, status, coalesce(remarks, '') as remarks, coalesce(fidelity_paid_by, '') as "paidBy", coalesce(fidelity_reference, '') as reference
    from remittances where remittance_type = 'Fidelity' and coalesce(received_by_employee_id, encoded_by_employee_id) = ${employeeId} and status not in ('Voided', 'Rejected')
      and date_remitted between ${from}::date and ${to}::date order by date_remitted, remittance_id`);
  return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ id: string; branch: string; masName: string; masEmployeeId: string; date: string; amount: number; status: string; remarks: string; paidBy: string; reference: string }>;
}

/**
 * The cash a clerk holds at the start of `start` for `branch` ("" = every branch), from CARRY_START (owner, November 24,
 * 2026; lib/cash-position.ts): each branch's latest cash count confirmed on or before `start`, plus the report's own cash
 * in and out from the count's day to the day before `start`. Without a confirmed count (owner, December 3, 2026: the
 * reports of clerks without a count opened at zero every day, so cash not remitted disappeared the next day) the branch
 * starts at CARRY_START with the Cash Beg typed on that day's daily report (zero when none) and carries from there, like a
 * count; Cash Beg typed on later days no longer replaces the carried cash. `counts` lists the confirmed counts used only.
 * `loaded` passes lists the report has already read.
 */
export async function cashHeldAtStart(employeeId: string, branch: string, start: string, loaded?: { expenses?: Awaited<ReturnType<typeof clerkExpenses>>; deposits?: BankDeposit[]; cashBegEdits?: Awaited<ReturnType<typeof getCashBegEdits>> }) {
  if (start < CARRY_START) return null;
  const confirmed = await confirmedCountsOn(employeeId, start);
  const key = (value: string) => text(value).toLowerCase();
  const real = (branch ? [confirmed.get(key(branch))] : [...confirmed.values()]).filter((count): count is CashCount => Boolean(count));
  const to0 = dayBefore(start);
  const [expenses0, deposits0, edits] = await Promise.all([loaded?.expenses ?? clerkExpenses(employeeId, to0), loaded?.deposits ?? getDeposits(employeeId, to0), loaded?.cashBegEdits ?? getCashBegEdits(employeeId)]);
  // Branches without a confirmed count start at CARRY_START from the Cash Beg typed that day (its latest; "" = before the split).
  const typedStart = (name: string) => {
    const ofDay = edits.filter((edit) => edit.kind === "daily" && edit.start === CARRY_START);
    return (ofDay.filter((edit) => key(edit.branch) === key(name)).at(-1) ?? (ofDay.every((edit) => !edit.branch) ? ofDay.at(-1) : undefined))?.amount ?? 0;
  };
  const counted = new Set(real.map((count) => key(count.branch)));
  let names: string[] = branch ? [branch] : [];
  if (!branch) {
    const seen = await entryCashByDay(employeeId, CARRY_START, to0 >= CARRY_START ? to0 : CARRY_START, await cashMethodNames());
    names = [...new Set([...seen.map((row) => row.branch), ...expenses0.filter((item) => item.recordedOn >= CARRY_START).map((item) => item.branch), ...deposits0.filter((item) => item.date >= CARRY_START).map((item) => item.branch)].map(text).filter(Boolean).map(key))];
  }
  const starts = names.filter((name) => !counted.has(key(name))).map((name) => ({ id: "", branch: name, date: CARRY_START, amount: Number(typedStart(name)) || 0 }) as unknown as CashCount);
  const used = [...real, ...starts];
  if (!used.length) return { amount: 0, counts: real };
  const to = to0, from = used.map((count) => count.date).sort()[0];
  const [cashNames, expenses, deposits] = await Promise.all([cashMethodNames(), expenses0, deposits0]);
  // Pending cash per MAS as cash flow (lib/pending-cash.ts pendingFlow): in when received, off when encoded or closed.
  const pendingSince = await pendingLines(employeeId, to);
  // Full payments for deceased members' services received in cash (owner, December 4, 2026).
  const fullPaid = (await deceasedFullPayments(employeeId, to)).filter((item) => item.cash);
  const [entries, slips, turnover] = from <= to
    ? await Promise.all([entryCashByDay(employeeId, from, to, cashNames), clerkFidelitySlips(employeeId, from, to), clerkTurnover(employeeId, from, to)])
    : [[], [], null];
  const total = used.reduce((sum, count) => {
    const mine = (value: string) => key(value) === key(count.branch), within = (day: string) => day >= count.date && day <= to;
    const cashIn = entries.filter((row) => mine(row.branch) && within(row.day)).reduce((acc, row) => acc + row.cashNet + row.fidelity + row.penalty, 0)
      + slips.filter((item) => mine(item.branch) && within(item.date) && isCashMethod(item.paidBy || "Cash", cashNames)).reduce((acc, item) => acc + (Number(item.amount) || 0), 0)
      // A short or over on a bank or e-wallet batch is not cash (as in the report's own Turnover short/over; owner,
      // December 10, 2026: CABALLERO, JENNY's MINTAL Dec 10 opened at −34 from DEGAMO's Dec 9 bank transfer short).
      + (turnover?.encoded ?? []).filter((item) => !item.nonCash && mine(item.branch) && within(manilaDateOf(item.encodedAt))).reduce((acc, item) => acc + item.cashEffect, 0)
      + (turnover?.settled ?? []).filter((item) => mine(item.branch) && within(item.settledOn)).reduce((acc, item) => acc + item.settledCash, 0)
      + deposits.filter((item) => !item.nonCash && mine(item.branch) && within(item.date)).reduce((acc, item) => acc + item.wholeAmountAdded, 0)
      + fullPaid.filter((item) => mine(item.branch) && within(item.date)).reduce((acc, item) => acc + item.amount, 0);
    // GCash / bank lines of a cash handover came with the batch, not as cash (owner, December 2, 2026).
    const handoverLines = deposits.filter((item) => item.handoverClearingId && mine(item.branch) && within(item.date)).reduce((acc, item) => acc + item.amount, 0);
    const cashOut = handoverLines + expenses.filter((item) => mine(item.branch) && within(item.recordedOn)).reduce((acc, item) => acc + item.amount, 0)
      + deposits.filter((item) => !item.nonCash && mine(item.branch) && within(item.date)).reduce((acc, item) => acc + item.amount, 0);
    return sum + count.amount + cashIn + pendingFlow(pendingSince, within, count.branch).net - cashOut;
  }, 0);
  return { amount: round(total), counts: real };
}

/**
 * `span` (owner, October 30, 2026): the dates of a weekly or monthly report the clerk submits (lib/report-periods.ts),
 * and a monthly's weeklies; without it a weekly or monthly runs over the calendar week or month of `date`.
 */
export async function buildClerkReport(kind: AuditPeriod, date: string, clerk: { employeeId: string; name: string; branch?: string }, branch = "", span?: ReportSpan) {
  const { start, end } = span ?? periodSpan(kind, date);
  const weeks = span?.weeks;
  const sameBranch = (value: string) => !branch || text(value).toLowerCase() === branch.trim().toLowerCase();
  const primary = Boolean(branch) && text(clerk.branch).toLowerCase() === branch.trim().toLowerCase();
  // What the clerk recorded in the period; nothing before it counts (Cash Beg is typed, not carried).
  const [{ entries: history }, expensesAll, depositsAll, notes, cashBegEdits, fidelityAll] = await Promise.all([
    getEntriesForRange(start, end, "encoded", { encodedBy: clerk.employeeId }), clerkExpenses(clerk.employeeId, end),
    getDeposits(clerk.employeeId, end), getReportNotes(clerk.employeeId, kind, start, branch, primary), getCashBegEdits(clerk.employeeId),
    clerkFidelitySlips(clerk.employeeId, start, end),
  ]);
  /*
   * Deceased Members (owner, December 4, 2026: "amount of full payment ... should go to entry clerks report"): the full
   * payment for services is money the clerk received, on the day it was recorded. Cash is cash in; bank or e-wallet is
   * with the bank or e-wallet receipts (its own non-cash Bank Deposits record holds the reference).
   */
  const fullPaymentsAll = (await deceasedFullPayments(clerk.employeeId, end)).filter((item) => inPeriodOf(item.date, start, end));
  // Turnover sheets short or over on the batches the clerk encoded, and cash that settled one (lib/turnover-variance.ts).
  const turnover = await clerkTurnover(clerk.employeeId, start, end, branch);
  const inPeriod = (day: string) => day >= start && day <= end;
  const encoded = history.filter((entry) => inPeriod(entry.encodedAt.slice(0, 10)));
  // Every branch the clerk encoded for in the period, for the branch choice.
  const encodedBranches = [...new Set(encoded.map((entry) => text(entry.branch)).filter(Boolean))].sort();
  const entries = encoded.filter((entry) => sameBranch(entry.branch));
  // By the day the expense was recorded, not the expense date typed (owner, October 14, 2026).
  const expenses = expensesAll.filter((item) => inPeriod(item.recordedOn) && sameBranch(item.branch));
  // A deposit belongs to the report it was entered on: its date is that report's day (owner, October 23, 2026).
  const deposits = depositsAll.filter((item) => inPeriod(item.date) && sameBranch(item.branch));
  // Fidelity handed in after encoding (its own slips): cash received, so it is in the Fidelity Bond line.
  // Paid by on a Fidelity entry handed in later (owner, December 2, 2026): cash unless a non-cash method was chosen.
  const cashNamesNow = await cashMethodNames();
  const fidelitySlips = fidelityAll.filter((item) => sameBranch(item.branch)).map((item) => ({ ...item, amount: Number(item.amount) || 0, paidBy: item.paidBy || "Cash", cash: isCashMethod(item.paidBy || "Cash", cashNamesNow) }));
  const fidelityLater = round(fidelitySlips.filter((item) => item.cash).reduce((total, item) => total + item.amount, 0));
  const fidelityLaterNonCash = round(fidelitySlips.filter((item) => !item.cash).reduce((total, item) => total + item.amount, 0));
  // Branches whose report for the period has anything (entries, expenses, deposits, Fidelity slips): Audits list only
  // these (owner, October 19, 2026: an empty branch report is not shown).
  const fullPayments = fullPaymentsAll.filter((item) => sameBranch(item.branch));
  const deceasedFullPayment = round(fullPayments.filter((item) => item.cash).reduce((total, item) => total + item.amount, 0));
  const deceasedFullPaymentNonCash = round(fullPayments.filter((item) => !item.cash).reduce((total, item) => total + item.amount, 0));
  const activeBranches = [...new Map([...encoded.map((entry) => entry.branch), ...fullPaymentsAll.map((item) => item.branch), ...expensesAll.filter((item) => inPeriod(item.recordedOn)).map((item) => item.branch), ...depositsAll.filter((item) => inPeriod(item.date)).map((item) => item.branch), ...fidelityAll.map((item) => item.branch)]
    .map(text).filter(Boolean).map((name) => [name.toLowerCase(), name])).values()].sort();

  const sales = entries.filter((entry) => entry.kind === "New Sale"), collections = entries.filter((entry) => entry.kind === "Collection");
  const newSales = section(kind, sales, weeks), collection = section(kind, collections, weeks);

  /*
   * Cash Beg is the cash received, case by case (owner, October 13, 2026): the clerk types it for a report, with a
   * reason, and it belongs to that report only (kind and period). Without one it is zero; it is no longer calculated
   * from earlier entries, expenses and deposits, nor carried from another report.
   */
  const forBranch = (edit: { branch: string }) => (edit.branch ? sameBranch(edit.branch) && Boolean(branch) : !branch || primary);
  const ofPeriod = cashBegEdits.filter((edit) => edit.start === start && edit.kind === kind);
  // All branches: each branch's typed Cash Beg (its latest) added together, so the cash summary matches the branches.
  const perBranch = [...new Map(ofPeriod.map((edit) => [edit.branch.toLowerCase(), edit])).values()];
  const typedCashBeg = branch ? ofPeriod.filter(forBranch).at(-1) ?? null
    : perBranch.length === 1 ? perBranch[0]
    : perBranch.length ? { amount: round(perBranch.reduce((total, edit) => total + edit.amount, 0)), reason: perBranch.map((edit) => `${edit.branch || "earlier"} ₱${edit.amount}: ${edit.reason}`).join("; "), updatedAt: perBranch.map((edit) => edit.updatedAt).sort().at(-1) ?? "", updatedBy: [...new Set(perBranch.map((edit) => edit.updatedBy))].join(", "), kind, start, branch: "" } : null;
  /*
   * From CARRY_START (owner, November 24, 2026; lib/cash-position.ts) a report starts with the cash held at the start of
   * its first day, from the clerk's cash counts confirmed by Finance, or without one from the Cash Beg typed on
   * CARRY_START's report, carried day by day (owner, December 3, 2026; cashHeldAtStart). openingMissing: no count confirmed yet.
   */
  const carries = start >= CARRY_START;
  const carried = carries ? await cashHeldAtStart(clerk.employeeId, branch, start, { expenses: expensesAll, deposits: depositsAll, cashBegEdits }) : null;
  /*
   * Pending cash per MAS (owner, December 2, 2026; lib/pending-cash.ts), from CARRY_START: what is still pending at the
   * end of the report's last day is cash held, so it is cash in; it is not carried (the entries bring it in when encoded).
   * Listed: lines received in the period, still pending at its end, or encoded or closed in it. A typed amount saved
   * before (Notes) still counts as well.
   */
  const pendingAll: PendingLine[] = carries ? await pendingLines(clerk.employeeId, end, branch) : [];
  const touchedInPeriod = (line: PendingLine) => inPeriod(line.receivedOn) || line.left > 0 || line.uses.some((use) => inPeriod(use.appliedOn)) || inPeriod(line.closedOn);
  const pendingList = pendingAll.filter(touchedInPeriod);
  // As cash flow: received in the period in, encoded or closed in the period off (pendingFlow). A typed amount still counts.
  const pendingMoves = pendingFlow(pendingAll, inPeriod);
  const pendingCash = round(notes.pendingCash + pendingMoves.net);
  const pendingStill = pendingLeft(pendingAll);
  // Bank or e-wallet pending (owner, December 3, 2026): with the bank receipts the day received, off when encoded; never cash.
  const pendingBank = pendingFlow(pendingAll, inPeriod, "", false), pendingBankStill = pendingLeft(pendingAll, "", false);
  const cashBeg = carried ? carried.amount : typedCashBeg ? round(typedCashBeg.amount) : 0;
  // From CARRY_START bank and e-wallet payments are money already in the bank, not cash: on their own line, out of Cash In.
  const netOf = (list: DayEntry[]) => round(list.reduce((total, entry) => total + entry.amount - entry.incentive, 0));
  const salesCashNet = netOf(sales.filter((entry) => !nonCashEntry(entry))), collectionCashNet = netOf(collections.filter((entry) => !nonCashEntry(entry)));
  /*
   * Fidelity and penalty with a bank or e-wallet batch come with the transfer, not as cash (owner, December 2, 2026): out
   * of the Fidelity Bond and Penalty lines, into Bank / e-wallet receipts. Fidelity handed in later (slips) is cash.
   */
  // Each part by its own Paid by (lib/payment-parts.ts, approved mockup): blank = the remittance method.
  const nonCashEntries = entries.filter(nonCashEntry);
  const afterCarry = (entry: DayEntry) => entry.encodedAt.slice(0, 10) >= CARRY_START;
  const partTotal = (field: "fidelity" | "penalty", cash: boolean) => round(entries.filter((entry) => (!afterCarry(entry) || entry[field === "fidelity" ? "fidelityCash" : "penaltyCash"]) === cash).reduce((total, entry) => total + entry[field], 0));
  const fidelityNonCash = round(partTotal("fidelity", false) + fidelityLaterNonCash), penaltyNonCash = partTotal("penalty", false);
  // GCash / bank lines of a cash handover (Mark remitted): received with the batches, not cash; out of the cash receipts.
  const handoverNonCash = round(deposits.filter((item) => item.handoverClearingId).reduce((total, item) => total + item.amount, 0));
  const nonCashEntriesNet = netOf(nonCashEntries);
  // Paid by salary deduction (owner, December 4, 2026; lib/salary-deduction.ts): staff programs paid from payroll, not
  // cash and not bank. In the non-cash receipts, shown on its own line.
  const salaryDeduction = netOf(nonCashEntries.filter((entry) => isSalaryDeduction(entry.paymentMethod)));
  // A short or over on a bank or e-wallet batch is money in the bank (owner, December 3, 2026), with the bank receipts.
  // So is a short the MAS paid later by GCash or bank (lib/owed-shorts.ts).
  const turnoverNonCash = round((turnover.nonCashShortOver ?? 0) + (turnover.settledNonCash ?? 0));
  const nonCashNet = round(nonCashEntriesNet + fidelityNonCash + penaltyNonCash + handoverNonCash + turnoverNonCash + pendingBank.net + deceasedFullPaymentNonCash);
  const fidelity = round(partTotal("fidelity", true) + fidelityLater);
  // Penalties paid in cash are cash the clerk receives with the batch, so they count in.
  const penalty = partTotal("penalty", true);
  /*
   * Turnover short/over (owner, October 29, 2026): Sales and Collection Net are what the entries need; the MAS handed over
   * the turnover sheet amount, so its difference (− short, + over) is added, and the cash that settled one in this period
   * (+ MAS paid the short, − overage returned). Remaining Cash on Hand is then the cash really held. Not carried as a balance.
   */
  const turnoverShortOver = round(turnover.shortOver), turnoverSettled = round(turnover.settledCash);
  // Remitted whole amount (owner, November 28, 2026): centavos the clerk added to remit whole pesos to Finance are cash in.
  const wholeAmountAdded = round(deposits.filter((item) => !item.nonCash).reduce((total, item) => total + item.wholeAmountAdded, 0));
  const totalCashIn = round(cashBeg + salesCashNet + collectionCashNet + fidelity + penalty + turnoverShortOver + turnoverSettled + wholeAmountAdded + pendingCash + deceasedFullPayment - handoverNonCash);
  const expenseTotal = round(expenses.reduce((total, item) => total + item.amount, 0));
  const depositTotal = round(deposits.reduce((total, item) => total + item.amount, 0));
  // Cash Flow records marked non-cash (a bank or e-wallet payment kept for its details) take no cash out.
  const cashOutDeposits = deposits.filter((item) => !item.nonCash);
  const nonCashRecorded = round(depositTotal - cashOutDeposits.reduce((total, item) => total + item.amount, 0));
  // Cash turned over to Finance in person (owner, November 24, 2026) leaves the cash on hand like a bank deposit; it is
  // shown on its own line, and Cash forwarded to bank is the rest.
  const turnedOverToFinance = round(cashOutDeposits.filter(isFinanceTurnover).reduce((total, item) => total + item.amount, 0));
  const forwardedToBank = round(cashOutDeposits.reduce((total, item) => total + item.amount, 0) - turnedOverToFinance);
  const totalCashOut = round(expenseTotal + forwardedToBank + turnedOverToFinance);

  // Summary sheet: New Member and Collection by Marketing Account Staff.
  const byMas = new Map<string, { name: string; sales: ReportLine; collections: ReportLine }>();
  for (const entry of entries) {
    const name = entry.person || "(no MAS)";
    const row = byMas.get(name) ?? { name, sales: empty(name), collections: empty(name) };
    addTo(entry.kind === "New Sale" ? row.sales : row.collections, entry);
    byMas.set(name, row);
  }
  const branches = [...new Set(entries.map((entry) => entry.branch).filter(Boolean))];
  // CVE (%): what each MAS was expected to collect in the period (lib/mas-expected.ts); CVE% = Collection GROSS ÷ CVE GROSS.
  const expected = await expectedByMas(start, end, branch ? [branch] : branches.length ? branches : [clerk.branch ?? ""]);
  const cveOf = (name: string, collected: number) => {
    const due: Expected = expected.get(name.trim().toLowerCase()) ?? { accounts: 0, gross: 0 };
    return { accounts: due.accounts, gross: due.gross, percent: due.gross > 0 ? round((collected / due.gross) * 100) : null };
  };
  const masRows = [...byMas.values()].sort((a, b) => a.name.localeCompare(b.name)).map((row) => ({ ...row, cve: cveOf(row.name, row.collections.gross) }));
  const cveTotal = masRows.reduce((total, row) => ({ accounts: total.accounts + row.cve.accounts, gross: round(total.gross + row.cve.gross) }), { accounts: 0, gross: 0 });

  return {
    company: COMPANY, kind, from: start, to: end, ...headings(kind, start, end, span?.monthLabel, Boolean(span), span?.week ?? 0), monthLabel: span?.monthLabel ?? "",
    weeks: weeks ?? [],
    branch: branch || branches.join(", ") || clerk.branch || "", encodedBranches, activeBranches, encoder: { employeeId: clerk.employeeId, name: clerk.name },
    groupLabel: kind === "daily" ? "MAS" : kind === "weekly" ? "DATE" : kind === "monthly" ? "WEEK" : "MONTH",
    whenLabel: kind === "monthly" ? "WEEK" : kind === "yearly" ? "MONTH" : "DATE",
    newSales, collection,
    expenses: expenses.map((item): ExpenseRow => ({ ...item, when: whenLabel(kind, item.date, weeks) })), expenseTotal,
    deposits: deposits.map((item: BankDeposit) => ({ ...item, when: whenLabel(kind, item.date, weeks) })), depositTotal,
    cashFlowTotals: kind === "monthly" || kind === "yearly" ? depositTotals(kind, deposits, weeks) : null,
    fidelitySlips: fidelitySlips.map((item) => ({ ...item, when: whenLabel(kind, item.date, weeks) })), fidelityLater,
    /*
     * Every Fidelity received in the period (owner, October 13, 2026: its total equals the Fidelity Bond line): Fidelity
     * entered with a batch (on the batch's first entry) and Fidelity handed in after encoding (Fidelity slips, which the
     * clerk can still edit or void until approved).
     */
    fidelityReceived: [
      ...entries.filter((entry) => entry.fidelity > 0).map((entry) => ({ id: entry.id, kind: "batch" as const, masName: entry.person, branch: entry.branch, date: entry.encodedAt.slice(0, 10), when: whenLabel(kind, entry.encodedAt.slice(0, 10), weeks), amount: entry.fidelity, status: afterCarry(entry) && !entry.fidelityCash ? `With the batch (${entry.fidelityPaidBy}, not cash)` : "With the batch", remarks: entry.kind === "New Sale" ? "New Sales batch" : "Collections batch" })),
      ...fidelitySlips.map((item) => ({ id: item.id, kind: "slip" as const, masName: item.masName, branch: item.branch, date: item.date, when: whenLabel(kind, item.date, weeks), amount: item.amount, status: item.cash ? item.status : `${item.status} (${item.paidBy}, not cash)`, remarks: item.remarks || "Handed in after encoding" })),
    ].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)),
    cash: {
      cashBeg, cashBegEdit: carried && (carried.counts.length || start !== CARRY_START) ? null : typedCashBeg, salesNet: salesCashNet, collectionNet: collectionCashNet, fidelity, penalty, turnoverShortOver, turnoverSettled, wholeAmountAdded, pendingCash, pendingTyped: notes.pendingCash, pendingReceived: pendingMoves.received, pendingEncoded: pendingMoves.encoded, pendingClosed: pendingMoves.closed, pendingStill, totalCashIn,
      /** Full payments for deceased members' services (Deceased Members), cash received; the bank or e-wallet ones are in nonCashNet. */
      deceasedFullPayment, deceasedFullPaymentNonCash,
      /** Entries paid by salary deduction (in nonCashNet): paid from payroll, not cash. */
      salaryDeduction,
      /** From CARRY_START: Cash Beg is the cash held at the start (carried from these confirmed counts); openingMissing: no count confirmed yet. */
      carries, carriedFrom: carried?.counts.map((count) => ({ id: count.id, branch: count.branch, date: count.date, amount: count.amount })) ?? [], openingMissing: carries && !carried?.counts.length,
      /** Bank and e-wallet payments (not cash), and Cash Flow records marked non-cash: shown, not counted. */
      nonCashNet, nonCashRecorded, fidelityNonCash, penaltyNonCash, handoverNonCash, turnoverNonCash, pendingBank: pendingBank.net, pendingBankStill,
      /**
       * Every inflow of the period, cash and bank / e-wallet together (owner, December 2, 2026: "any inflow should be added
       * to total net"): the total cash receipts (sales and collections net, Fidelity, penalty, short / over, whole amount
       * added, cash received not yet recorded less pending cash encoded or closed) plus the bank / e-wallet receipts. The
       * GCash / bank in cash handovers is taken off the cash and is in the bank / e-wallet, so it counts once. Shown, not
       * counted in cash.
       */
      totalNet: round(totalCashIn - cashBeg + nonCashNet),
      expenses: expenseTotal, forwardedToBank, turnedOverToFinance, totalCashOut, remainingCashOnHand: round(totalCashIn - totalCashOut), totals: totalCashIn,
    },
    notes,
    /** Each full payment for a deceased member's services in the period (Deceased Members, December 4, 2026). */
    fullPayments: fullPayments.map((item) => ({ ...item, when: whenLabel(kind, item.date, weeks) })),
    /** Pending cash per MAS (from CARRY_START), as of the end of the report's last day. */
    pending: pendingList.map((line) => ({ ...line, when: whenLabel(kind, line.receivedOn, weeks) })),
    /** Each turnover difference behind the two cash lines, and the ones still open (they stop the audit approval). */
    turnover: {
      encoded: turnover.encoded.map((item) => ({ id: item.id, kind: item.kind, mas: item.mas, branch: item.branch, dateRemitted: item.dateRemitted, controlTotal: item.controlTotal, systemTotal: item.systemTotal, difference: item.cashEffect, note: item.note, status: item.status, settlement: item.settlement, resolution: item.resolution, remittanceId: item.remittanceId })),
      settled: [...turnover.settled, ...turnover.settledNonCash ? turnover.settledNonCashItems : []].map((item) => ({ id: item.id, mas: item.mas, settledOn: item.settledOn, amount: item.settledCash, settlement: item.settledMethod ? `${item.settlement} (${item.settledMethod}${item.settledReference ? ` ref ${item.settledReference}` : ""})` : item.settlement, resolution: item.resolution })),
      // Shorts the MAS of this branch still owe (lib/owed-shorts.ts), to collect with MAS paid now or at Mark remitted.
      owed: await owedShorts({ branch, encodedBy: clerk.employeeId }),
      openCount: turnover.open.length,
    },
    masSummary: { title: span?.monthLabel ? `REPORT FOR ${MONTHS[Number(span.monthLabel.slice(5, 7)) - 1].toUpperCase()} ${span.monthLabel.slice(0, 4)}` : `REPORT FOR ${MONTHS[parts(start).month - 1].toUpperCase()} ${parts(start).year}`, rows: masRows, total: { sales: sum(sales), collections: sum(collections),
      cve: { ...cveTotal, percent: cveTotal.gross > 0 ? round((sum(collections).gross / cveTotal.gross) * 100) : null } } },
    // Kept for audits, which store these totals with their findings.
    totals: { accounts: entries.length, gross: round(newSales.total.gross + collection.total.gross), incentives: round(newSales.total.incentives + collection.total.incentives), net: round(newSales.total.net + collection.total.net), fidelity },
    checks: {
      penalties: round(entries.reduce((total, entry) => total + entry.penalty, 0)),
      forfeitedIncentives: round(entries.reduce((total, entry) => total + entry.forfeitedIncentive, 0)),
      remitted: round(entries.filter((entry) => entry.remittanceStatus === "Remitted").reduce((total, entry) => total + entry.remittanceAmount, 0)),
      notYetRemitted: round(entries.filter((entry) => entry.remittanceStatus !== "Remitted").reduce((total, entry) => total + entry.remittanceAmount, 0)),
      withPhoto: entries.filter((entry) => entry.photoId).length,
      withDateWarnings: entries.filter((entry) => entry.warnings.length).length,
      entryCount: entries.length,
    },
    byProgram: { sales: byProgram(sales), collections: byProgram(collections) },
    byBranch: byBranch(entries, fidelitySlips),
    entries: entries.slice(0, ENTRY_LIMIT), entriesTruncated: entries.length > ENTRY_LIMIT,
  };
}
export type ClerkReport = Awaited<ReturnType<typeof buildClerkReport>>;

/**
 * Per branch (owner, October 13, 2026: Audits show each branch, each line equal to that branch's own report): accounts,
 * gross, incentives, net (gross - incentives, the audit's expected remittance), Fidelity (with Fidelity slips) and penalties.
 */
export type BranchFigures = { branch: string; accounts: number; gross: number; incentives: number; net: number; fidelity: number; penalty: number };
function byBranch(entries: DayEntry[], fidelitySlips: Array<{ branch: string; amount: number }>) {
  const groups = new Map<string, BranchFigures>();
  const group = (name: string) => { const key = text(name).toLowerCase(); const found = groups.get(key) ?? { branch: text(name) || "(no branch)", accounts: 0, gross: 0, incentives: 0, net: 0, fidelity: 0, penalty: 0 }; groups.set(key, found); return found; };
  for (const entry of entries) {
    const line = group(entry.branch);
    line.accounts += 1; line.gross = round(line.gross + entry.amount); line.incentives = round(line.incentives + entry.incentive);
    line.net = round(line.gross - line.incentives); line.fidelity = round(line.fidelity + entry.fidelity); line.penalty = round(line.penalty + entry.penalty);
  }
  for (const slip of fidelitySlips) { const line = group(slip.branch); line.fidelity = round(line.fidelity + slip.amount); }
  return [...groups.values()].sort((a, b) => a.branch.localeCompare(b.branch));
}

/**
 * The Cash Flow section of a monthly or yearly report (owner, October 20, 2026): one row per week (monthly) or month
 * (yearly), its total, with the bank accounts, transfer types and MAS of its deposits.
 */
function depositTotals(kind: AuditPeriod, deposits: BankDeposit[], weeks?: Weeks) {
  const groups = new Map<string, { when: string; amount: number; count: number; bankAccounts: Set<string>; transferTypes: Set<string>; mas: Set<string> }>();
  for (const item of deposits) {
    const key = kind === "monthly" ? String(weekNumber(item.date, weeks)).padStart(2, "0") : item.date.slice(5, 7);
    const group = groups.get(key) ?? { when: whenLabel(kind, item.date, weeks), amount: 0, count: 0, bankAccounts: new Set(), transferTypes: new Set(), mas: new Set() };
    group.amount = round(group.amount + item.amount); group.count += 1;
    if (text(item.bankAccount)) group.bankAccounts.add(text(item.bankAccount));
    if (text(item.transferType)) group.transferTypes.add(text(item.transferType));
    if (text(item.mas)) group.mas.add(text(item.mas));
    groups.set(key, group);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, group]) => ({ when: group.when, amount: group.amount, count: group.count,
    bankAccount: [...group.bankAccounts].join(", "), transferType: [...group.transferTypes].join(", "), mas: [...group.mas].join(", ") }));
}

function byProgram(entries: DayEntry[]) {
  const groups = new Map<string, { program: string; branch: string; accounts: number; gross: number; expectedRemittance: number }>();
  for (const entry of entries) {
    const key = `${entry.program}\u0000${entry.branch}`;
    const group = groups.get(key) ?? { program: entry.program, branch: entry.branch, accounts: 0, gross: 0, expectedRemittance: 0 };
    group.accounts += 1; group.gross = round(group.gross + entry.amount); group.expectedRemittance = round(group.expectedRemittance + entry.remittanceAmount);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => a.program.localeCompare(b.program) || a.branch.localeCompare(b.branch));
}
