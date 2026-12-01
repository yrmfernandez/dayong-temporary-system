import { and, eq, inArray, sql } from "drizzle-orm";

import { accountState, COLLECTION_CHANNELS, firstCollectionNop, monthIndex, saleNops, type AccountPayment } from "@/lib/account-rules";
import { loadAccountData } from "@/lib/account-data";
import { currentDb, inTransaction, schema, type Transaction } from "@/lib/db";
import { mergeAccountInto, numberingStart, receiptMonthsAt, receiptMonthsIn, renumber, repriceCollections, repriceSales, type NumberingStart } from "@/lib/entry-edit";
import { entryKey, recordedApplicationNumbers, recordedOrNumbers } from "@/lib/duplicate-entries";
import { DOI_TIME_MESSAGE, INCOMPLETE_APPLICATION_MESSAGE, isDoiTime, isIncompleteApplicationNumber } from "@/lib/entry-controls";
import { getEmployees } from "@/lib/employees";
import { getBranches, getPrograms } from "@/lib/google-sheets-data";
import { ageOn, ageRestrictionError } from "@/lib/program-age";
import { fixedNewSaleAmount } from "@/lib/program-amount-lock";
import { normalizeOrNumber, orNumberProblem } from "@/lib/or-number";
import { NO_LETTER_NOTE } from "@/lib/or-no-letter";
import { recordCorrection } from "@/lib/record-corrections";
import { manilaNow } from "@/lib/remittance-deadline";
import { formatDate as showDate } from "@/lib/date-format";
import { validDate } from "@/lib/manila-date";
import { formatPesoShort } from "@/lib/money";

/**
 * Member Corrections (owner, October 24, 2026; upgrade #4): the four repairs that used to need a script for each case,
 * now on one page for IT and Administrators (app/member-corrections):
 *
 *   coverage  Fix an account's coverage: where its numbering starts (NOP and Month of) and how many months each receipt
 *             covers; the receipts are numbered again in OR-date order from there (renumber, the October 4 rule).
 *   move      Move several receipts of one member to another of the member's accounts; both sides are numbered again,
 *             and a receipt moving to a program of a different monthly pay is counted at the new pay (receiptMonthsAt).
 *   merge     Merge two members who are one person: accounts, receipts, transfers, beneficiaries and New Sales go to the
 *             kept member; two accounts in the same program are joined first (mergeAccountInto); blank details are
 *             filled from the other; the other member is deleted. Two different birthdates are refused.
 *   split     Split a member who is really two people: a new member with an account in the same program, branch and MAS
 *             takes the chosen receipts; both accounts are numbered again. Or (owner, October 31, 2026: a member with two
 *             programs, one of them another person's, possibly still NS with no receipts) the whole account goes to a new
 *             member or to an existing one, with its receipts, New Sale and transfers, numbers unchanged.
 *   insert    Insert a missing receipt (owner, October 24, 2026: "also inserting of record"), for example one on the paper
 *             or old-system record that was never encoded: saved as a posted, already remitted collection with no
 *             remittance slip (a history repair, not new cash), placed among the account's receipts by OR date, which
 *             are numbered again (optionally from a chosen first NOP and Month of).
 *   remove    Remove receipts that should not be on record (owner, November 23, 2026), as the Administrator delete takes
 *             a collection; not one on a remittance. The receipts left are numbered again from the account's start.
 *
 * Every repair is worked out in one transaction. A preview runs it completely and then rolls it back, so what it shows is
 * exactly what saving does. Saving needs a reason; incentives and company shares follow the new NOPs
 * (repriceCollections, slips included), each account's status is stored again, every row change is in the Audit Log and
 * a summary with the reason in Record Corrections. Any account whose history no longer passes the account rules stops
 * the whole repair.
 */

const text = (value: unknown) => String(value ?? "").trim();
const day = (value: unknown) => text(value).slice(0, 10);
const validMonth = (value: string) => /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
const { collections, member_programs: memberPrograms, members, programs, sales } = schema;

export type ReceiptLine = { id: string; orNumber: string; orDate: string; amount: number; account: string; program: string; before: string; after: string };
export type StatusLine = { account: string; program: string; before: string; after: string };
/** memberId: the member the page opens after saving (Add member: the new member). */
export type CorrectionResult = { applied: boolean; summary: string; receipts: ReceiptLine[]; statuses: StatusLine[]; notes: string[]; memberId?: string };
type Work = { summary: string; receipts: ReceiptLine[]; statuses: StatusLine[]; notes: string[]; recordId: string; before: unknown; after: unknown; memberId?: string };

class PreviewRollback extends Error { constructor(readonly work: Work) { super("preview"); } }

const coverage = (payment: Pick<AccountPayment, "nopFrom" | "nopTo" | "monthFrom" | "monthTo">) =>
  `NOP ${payment.nopFrom}${payment.nopTo > payment.nopFrom ? `-${payment.nopTo}` : ""} (${payment.monthFrom}${payment.monthTo !== payment.monthFrom ? ` to ${payment.monthTo}` : ""})`;

/** Runs a repair: a preview rolls everything back; saving keeps it and logs the reason. */
async function run(module: string, reason: string, apply: boolean, work: (tx: Transaction) => Promise<Work>): Promise<CorrectionResult> {
  const why = text(reason);
  if (apply && (why.length < 5 || why.length > 300)) throw new Error("Give the reason for the correction (5 to 300 characters).");
  let done: Work;
  try {
    done = await inTransaction(async (tx) => {
      await tx.execute(sql`select set_config('app.user_name', ${`Member correction: ${module}`}, true)`).catch(() => undefined);
      const result = await work(tx);
      if (!apply) throw new PreviewRollback(result);
      return result;
    });
  } catch (error) {
    if (error instanceof PreviewRollback) return { applied: false, summary: error.work.summary, receipts: error.work.receipts, statuses: error.work.statuses, notes: error.work.notes, memberId: error.work.memberId };
    throw error;
  }
  // The saved repair stands even if the correction log cannot be written; the Audit Log has every change as well.
  await recordCorrection(`Member correction: ${module}`, done.recordId, why, done.before, done.after).catch(() => {});
  return { applied: true, summary: done.summary, receipts: done.receipts, statuses: done.statuses, notes: done.notes, memberId: done.memberId };
}

type Loaded = Awaited<ReturnType<typeof loadAccountData>>;
type LoadedAccount = Loaded["accounts"][number];

/** Stores the new numbers of changed receipts and works out their incentives again; returns the changed lines. */
async function saveNumbers(tx: Transaction, plan: AccountPayment[], old: Map<string, AccountPayment>, account: LoadedAccount, moved = new Set<string>()) {
  const lines: ReceiptLine[] = [];
  for (const payment of plan) {
    const was = old.get(payment.id);
    if (!was) continue;
    const renumbered = was.nopFrom !== payment.nopFrom || was.nopTo !== payment.nopTo || was.monthFrom !== payment.monthFrom || was.monthTo !== payment.monthTo;
    if (!renumbered && !moved.has(payment.id)) continue;
    await tx.update(collections).set({ enrollment_id: account.id, program_id: account.programId, nop_from: payment.nopFrom, nop_to: payment.nopTo, month_from: payment.monthFrom, month_to: payment.monthTo })
      .where(eq(collections.collection_id, payment.id));
    lines.push({ id: payment.id, orNumber: payment.orNumber, orDate: payment.orDate, amount: payment.amount, account: account.id, program: account.programName, before: coverage(was), after: coverage(payment) });
  }
  return lines;
}

/** The status the account's new history gives, stored on the account; throws naming the account when it does not fit. */
async function storeStatus(tx: Transaction, account: LoadedAccount, plan: AccountPayment[], today: string, doi = account.doi) {
  let status: string;
  // A deliberate history fix decides from the receipts: a Forfeited carried from the old system no longer holds
  // (October 26, 2026); the preview shows the status before and after.
  try { status = accountState({ ...account, doi, forfeitHeld: false }, plan, today).status; }
  catch (error) { throw new Error(`${account.programName} account ${account.id}: ${error instanceof Error ? error.message : "the receipts do not fit"} Nothing was saved.`); }
  await tx.update(memberPrograms).set({ account_status: status, forfeit_held: false, ...(doi !== account.doi ? { doi } : {}) }).where(eq(memberPrograms.enrollment_id, account.id));
  return { account: account.id, program: account.programName, before: account.storedStatus || "—", after: status };
}

const span = (payment: AccountPayment) => Math.max(1, payment.nopTo - payment.nopFrom + 1);

// ---------------------------------------------------------------- reading

/** Members found by PH number or name, for the pickers. */
export async function searchMembers(query: string) {
  const term = text(query);
  if (term.length < 2) return [];
  const like = `%${term.toLowerCase()}%`;
  const rows = await currentDb().select({ id: members.member_id, number: members.member_number, surname: members.surname, firstName: members.first_name, middleName: members.middle_name, birthdate: members.birthdate })
    .from(members).where(sql`lower(${members.member_number}) like ${like} or lower(${members.surname} || ', ' || ${members.first_name}) like ${like} or lower(${members.first_name} || ' ' || ${members.surname}) like ${like}`)
    .orderBy(members.surname, members.first_name).limit(20);
  return rows.map((row) => ({ id: row.id, number: row.number, name: `${text(row.surname)}, ${[row.firstName, row.middleName].map(text).filter(Boolean).join(" ")}`, birthdate: day(row.birthdate) }));
}

/** One member with every account and its receipts in OR-date order, as the page shows them. */
export async function getMemberForCorrection(memberId: string) {
  const db = currentDb();
  const [member] = await db.select().from(members).where(eq(members.member_id, text(memberId)));
  if (!member) throw new Error("Member not found.");
  const data = await loadAccountData({ memberId: member.member_id, includeDeactivated: true });
  const statusRows = await db.select({ id: collections.collection_id, status: collections.remittance_status }).from(collections).where(eq(collections.member_id, member.member_id));
  const remitted = new Map(statusRows.map((row) => [row.id, text(row.status) || "Outstanding"]));
  // Each account's New Sale (by member number and program, as accounts find it) and the amount stored on the account,
  // for Insert New Sale.
  const numbers = [...new Set(data.accounts.map((account) => account.memberNumber).filter(Boolean))];
  const saleRows = numbers.length ? await db.select({ id: sales.sale_id, memberNumber: sales.member_number, programId: sales.program_id, applicationNo: sales.application_no }).from(sales).where(inArray(sales.member_number, numbers)) : [];
  const saleOf = (account: LoadedAccount) => saleRows.find((row) => text(row.memberNumber) === account.memberNumber && row.programId === account.programId);
  const paidRows = data.accounts.length ? await db.select({ id: memberPrograms.enrollment_id, amountPaid: memberPrograms.amount_paid }).from(memberPrograms).where(inArray(memberPrograms.enrollment_id, data.accounts.map((account) => account.id))) : [];
  const paid = new Map(paidRows.map((row) => [row.id, row.amountPaid === null ? null : Number(row.amountPaid)]));
  return {
    member: { id: member.member_id, number: member.member_number, surname: member.surname, firstName: member.first_name, middleName: text(member.middle_name), nameExtension: text(member.name_extension), birthdate: day(member.birthdate) },
    // Every detail a merge can take from either member (Merge members: the owner picks which value stays).
    details: Object.fromEntries(MERGE_FIELDS.map(([column]) => [column, column === "birthdate" ? day(member.birthdate) : text(member[column])])) as Record<MergeField, string>,
    accounts: data.accounts.map((account) => {
      const start = numberingStart(data.payments.filter((payment) => payment.enrollmentId === account.id).map((payment) => ({ nop: payment.nopFrom, month: payment.monthFrom })), account);
      return {
        id: account.id, programId: account.programId, program: account.programName, branch: account.branch, mas: account.mas, doi: account.doi, rate: account.basePay, flexible: Boolean(account.flexible), status: account.storedStatus,
        firstNop: firstCollectionNop(account), start,
        newSale: (() => { const sale = saleOf(account); return sale ? { id: sale.id, applicationNo: text(sale.applicationNo) } : null; })(),
        saleAmount: paid.get(account.id) ?? null,
        receipts: data.payments.filter((payment) => payment.enrollmentId === account.id).sort((a, b) => a.orDate.localeCompare(b.orDate) || a.nopFrom - b.nopFrom)
          .map((payment) => ({ id: payment.id, orNumber: payment.orNumber, orDate: payment.orDate, amount: payment.amount, months: span(payment), nopFrom: payment.nopFrom, nopTo: payment.nopTo, monthFrom: payment.monthFrom, monthTo: payment.monthTo, remittance: remitted.get(payment.id) ?? "" })),
      };
    }),
  };
}

// ---------------------------------------------------------------- 1. coverage

export type CoverageInput = { enrollmentId: string; startNop?: number; startMonth?: string; months?: Record<string, number>; doi?: string };

/** Numbers one account's receipts again from a chosen start (NOP and Month of), with each receipt's months. */
export function fixCoverage(input: CoverageInput, reason: string, apply: boolean) {
  return run("Fix coverage", reason, apply, async (tx) => {
    const today = manilaNow().date;
    const data = await loadAccountData({ enrollmentIds: [text(input.enrollmentId)], includeDeactivated: true }, tx, { lock: true });
    const account = data.accounts[0];
    if (!account) throw new Error("Account not found.");
    const payments = data.payments.filter((payment) => payment.enrollmentId === account.id);
    if (!payments.length) throw new Error("This account has no posted receipts to number.");
    const current = numberingStart(payments.map((payment) => ({ nop: payment.nopFrom, month: payment.monthFrom })), account);
    const start: NumberingStart = { nop: input.startNop === undefined ? current.nop : Number(input.startNop), month: text(input.startMonth) || current.month };
    if (!Number.isInteger(start.nop) || start.nop < 1 || start.nop > 1200) throw new Error("The first NOP must be a whole number from 1.");
    if (!validMonth(start.month)) throw new Error("Choose the Month of the first NOP (YYYY-MM).");
    const doi = text(input.doi) || account.doi;
    if (!validDate(doi) || doi > today) throw new Error("Enter a valid DOI, today or earlier.");
    for (const [id, months] of Object.entries(input.months ?? {})) {
      if (!payments.some((payment) => payment.id === id)) throw new Error(`Receipt ${id} is not on this account.`);
      if (!Number.isInteger(months) || months < 1 || months > 120) throw new Error("Each receipt covers 1 to 120 months.");
    }
    const plan = renumber(start, payments, (payment) => input.months?.[payment.id] ?? span(payment));
    if (monthIndex(plan[0].monthFrom) < monthIndex(doi.slice(0, 7))) throw new Error(`The first receipt would cover ${plan[0].monthFrom}, before the DOI (${doi}). Choose a later Month of or an earlier DOI.`);
    const old = new Map(payments.map((payment) => [payment.id, payment]));
    const status = await storeStatus(tx, account, plan, today, doi);
    const lines = await saveNumbers(tx, plan, old, account);
    const priced = await repriceCollections(tx, lines.map((line) => line.id));
    const notes = [
      doi !== account.doi ? `DOI ${showDate(account.doi)} → ${showDate(doi)}.` : "",
      priced.repriced ? `${priced.repriced} receipt(s) get new incentive figures${priced.slips.length ? `; remittance slips ${priced.slips.join(", ")} follow` : ""}.` : "",
    ].filter(Boolean);
    return {
      summary: lines.length || doi !== account.doi ? `${account.programName} account ${account.id}: ${lines.length} receipt(s) renumbered from NOP ${start.nop} (${start.month}); status ${status.before} → ${status.after}.` : "Nothing changes: the receipts already have these numbers.",
      receipts: lines, statuses: [status], notes, recordId: account.id,
      before: { account: account.id, start: current, doi: account.doi, status: account.storedStatus }, after: { start, doi, status: status.after, receipts: lines.map(({ id, before, after }) => ({ id, before, after })), repriced: priced.repriced, slips: priced.slips },
    };
  });
}

// ---------------------------------------------------------------- 2. move receipts

/**
 * Where the receipts go (owner, October 27, 2026: a member with one program could not move receipts): another account
 * of this member (targetEnrollmentId), a new account of this member in another program (newProgramId and newDoi), or
 * an existing account of another member (targetEnrollmentId of that member; the receipts become that member's).
 */
/**
 * `amounts`: a moved receipt's corrected amount, by collection ID (owner, October 28, 2026: PH-24581942's ₱190 OR 1654 S
 * belongs to its ₱180 D-180 account). The receipt is then counted from that amount at the target's pay.
 */
export type MoveInput = { collectionIds: string[]; targetEnrollmentId?: string; newProgramId?: string; newDoi?: string; amounts?: Record<string, number> };

/** Moves several receipts to another account (this member's, a new one in another program, or another member's); both sides are numbered again. */
export function moveReceipts(input: MoveInput, reason: string, apply: boolean) {
  return run("Move receipts", reason, apply, async (tx) => {
    const today = manilaNow().date;
    const ids = [...new Set((input.collectionIds ?? []).map(text).filter(Boolean))];
    if (!ids.length) throw new Error("Tick the receipts to move.");
    const rows = await tx.select({ id: collections.collection_id, memberId: collections.member_id, enrollmentId: collections.enrollment_id, status: collections.status, orNumber: collections.or_number,
      slip: collections.linked_remittance_id, slipStatus: collections.remittance_status })
      .from(collections).where(inArray(collections.collection_id, ids)).for("update");
    if (rows.length !== ids.length) throw new Error("Some receipts were not found. Reload the member.");
    // Corrected amounts: only for receipts being moved, and not for one on a remittance slip in progress (its cash is counted there).
    const newAmounts = new Map<string, number>();
    for (const [id, value] of Object.entries(input.amounts ?? {})) {
      const row = rows.find((item) => item.id === id);
      if (!row) throw new Error("A corrected amount is for a receipt that is not ticked.");
      const amount = Math.round(Number(value) * 100) / 100;
      if (!Number.isFinite(amount) || amount <= 0) throw new Error(`Enter a valid amount for OR ${text(row.orNumber) || id}.`);
      if (text(row.slip) && !["", "Outstanding", "Returned"].includes(text(row.slipStatus))) throw new Error(`OR ${text(row.orNumber) || id} is on remittance slip ${text(row.slip)}, so its amount cannot be changed here.`);
      newAmounts.set(id, amount);
    }
    if (rows.some((row) => text(row.status) !== "Posted")) throw new Error("Only posted receipts can be moved.");
    const memberIds = new Set(rows.map((row) => row.memberId));
    if (memberIds.size !== 1) throw new Error("The receipts must belong to one member.");
    let targetId = text(input.targetEnrollmentId);
    const sourceIds = [...new Set(rows.map((row) => row.enrollmentId))];
    let created = "";
    if (text(input.newProgramId)) {
      // A new account of this member in another program, like the account the receipts come from (branch, MAS).
      const memberId = [...memberIds][0];
      const [program] = await tx.select().from(programs).where(eq(programs.program_id, text(input.newProgramId)));
      if (!program) throw new Error("Choose the program of the new account.");
      const [existing] = await tx.select({ id: memberPrograms.enrollment_id }).from(memberPrograms).where(and(eq(memberPrograms.member_id, memberId), eq(memberPrograms.program_id, program.program_id)));
      if (existing) throw new Error(`This member already has a ${program.program_name} account (${existing.id}): choose it as the account to move to.`);
      const doi = text(input.newDoi);
      if (!validDate(doi) || doi > today) throw new Error("Enter the new account's DOI (today or earlier).");
      const [source] = await tx.select().from(memberPrograms).where(eq(memberPrograms.enrollment_id, sourceIds[0]));
      const stamp = Date.now().toString(36).toUpperCase();
      created = `ENR-${Date.now()}-MOVE${stamp.slice(-3)}`;
      await tx.insert(memberPrograms).values({ enrollment_id: created, member_id: memberId, member_number: source.member_number, program_id: program.program_id, doi, branch: source.branch, mas: source.mas,
        remittance_method: source.remittance_method, registration_fee: program.registration_fee_required, status: source.status, branch_id: source.branch_id, mas_employee_id: source.mas_employee_id, collector_employee_id: source.collector_employee_id, date_created: new Date().toISOString() });
      targetId = created;
    }
    if (sourceIds.includes(targetId)) throw new Error("Some receipts are already on the chosen account. Untick them.");
    const data = await loadAccountData({ enrollmentIds: [...sourceIds, targetId], includeDeactivated: true }, tx, { lock: true });
    const target = data.accounts.find((account) => account.id === targetId);
    if (!target) throw new Error("Choose the account to move them to.");
    // Another member's account: the receipts become that member's (they were encoded under the wrong person).
    const otherMember = !memberIds.has(target.memberId);

    const movedIds = new Set(ids);
    const oldAmounts = new Map(data.payments.filter((payment) => newAmounts.has(payment.id)).map((payment) => [payment.id, payment.amount]));
    for (const payment of data.payments) if (newAmounts.has(payment.id)) payment.amount = newAmounts.get(payment.id)!;
    const changedAmounts = [...newAmounts].filter(([id, amount]) => Math.round(amount * 100) !== Math.round((oldAmounts.get(id) ?? 0) * 100));
    const accountOf = (id: string) => data.accounts.find((account) => account.id === id)!;
    const sourceOf = new Map(data.payments.filter((payment) => movedIds.has(payment.id)).map((payment) => [payment.id, accountOf(payment.enrollmentId)]));
    // Counted again at the target's monthly pay when it differs; NOPs move onto the target's numbering (registration fee).
    const recount = new Map(sourceIds.map((id) => { const source = accountOf(id); return [id, receiptMonthsAt({ name: source.programName, rate: source.basePay, flexible: Boolean(source.flexible), max: source.maxMonthlyPayment ?? null }, { name: target.programName, rate: target.basePay, flexible: Boolean(target.flexible), max: target.maxMonthlyPayment ?? null })]; }));
    // The moved receipts are the target's from now on: the history check counts only the account's own receipts, so a
    // receipt still carrying its old account was left out and a move into the middle of a history showed a gap.
    const targetPayments = data.payments.filter((payment) => payment.enrollmentId === target.id || movedIds.has(payment.id)).map((payment) => ({ ...payment, enrollmentId: target.id }));
    const shift = (payment: AccountPayment) => movedIds.has(payment.id) ? saleNops(target) - saleNops(sourceOf.get(payment.id)!) : 0;
    // A new account numbers from its own start (the first collection's NOP, the month after its DOI). An account with
    // receipts keeps its own start: a moved receipt's NOP and month are the other account's numbering (owner, October
    // 28, 2026: PH-10130825's 190 receipt into its D-210 HG account started that account at the 190 numbering, a gap).
    const own = targetPayments.filter((payment) => !movedIds.has(payment.id));
    // A receipt with a corrected amount is counted from that amount at the target's pay, even when the pay is the same.
    const countAtTarget = receiptMonthsIn({ name: target.programName, rate: target.basePay, flexible: Boolean(target.flexible), max: target.maxMonthlyPayment ?? null });
    const targetPlan = renumber(numberingStart(created ? [] : (own.length ? own : targetPayments).map((payment) => ({ nop: payment.nopFrom + shift(payment), month: payment.monthFrom })), target), targetPayments,
      (payment) => newAmounts.has(payment.id) ? countAtTarget(payment) : movedIds.has(payment.id) ? recount.get(sourceOf.get(payment.id)!.id)?.(payment) ?? span(payment) : span(payment));
    const old = new Map(data.payments.map((payment) => [payment.id, payment]));
    const statuses = [await storeStatus(tx, target, targetPlan, today)];
    const lines = await saveNumbers(tx, targetPlan, old, target, movedIds);
    const notes: string[] = [];
    for (const [id, amount] of changedAmounts) {
      await tx.update(collections).set({ amount_collected: amount }).where(eq(collections.collection_id, id));
      notes.push(`OR ${old.get(id)?.orNumber || id}: amount ${formatPesoShort(oldAmounts.get(id) ?? 0)} → ${formatPesoShort(amount)}.`);
    }
    for (const id of sourceIds) {
      const source = accountOf(id);
      const left = data.payments.filter((payment) => payment.enrollmentId === id && !movedIds.has(payment.id));
      const plan = left.length ? renumber(numberingStart(left.map((payment) => ({ nop: payment.nopFrom, month: payment.monthFrom })), source), left, span) : [];
      statuses.push(await storeStatus(tx, source, plan, today));
      lines.push(...await saveNumbers(tx, plan, old, source));
      if (!left.length) notes.push(`${source.programName} account ${source.id} has no receipts left. Delete it from Members if it should not exist.`);
    }
    if (otherMember) {
      await tx.update(collections).set({ member_id: target.memberId, member_number: target.memberNumber }).where(inArray(collections.collection_id, ids));
      notes.push(`The receipts now belong to member ${target.memberNumber}.`);
    }
    if (created) notes.push(`New ${target.programName} account ${created} (DOI ${target.doi}, same branch and MAS). It has no New Sale.`);
    const priced = await repriceCollections(tx, lines.map((line) => line.id));
    if (priced.repriced) notes.push(`${priced.repriced} receipt(s) get new incentive figures${priced.slips.length ? `; remittance slips ${priced.slips.join(", ")} follow` : ""}.`);
    return {
      summary: `${ids.length} receipt(s) moved to ${created ? "the new " : ""}${target.programName} account ${target.id}${otherMember ? ` of ${target.memberNumber}` : ""}; ${lines.length - ids.length} other receipt(s) renumbered.`,
      receipts: lines, statuses, notes, recordId: target.id,
      before: { receipts: ids.map((id) => ({ id, account: old.get(id)?.enrollmentId, coverage: coverage(old.get(id)!), ...(oldAmounts.has(id) ? { amount: oldAmounts.get(id) } : {}) })) },
      after: { target: target.id, receipts: lines.map(({ id, account, before, after }) => ({ id, account, before, after })), statuses, repriced: priced.repriced, slips: priced.slips,
        ...(changedAmounts.length ? { amounts: Object.fromEntries(changedAmounts) } : {}) },
    };
  });
}

// ---------------------------------------------------------------- 3. merge members

/**
 * keepMemberId stays (its member number and accounts); `fields` says, per detail, whose value stays ("keep" or "other";
 * owner, October 27, 2026: choose what to keep). A detail not chosen keeps the kept member's value, or takes the
 * other's when the kept one is blank. useOtherName = every name field from the other (older pages).
 */
export const MERGE_FIELDS = [["surname", "Surname"], ["first_name", "First name"], ["middle_name", "Middle name"], ["name_extension", "Extension"], ["birthdate", "Birthdate"], ["birthplace", "Birthplace"],
  ["gender", "Sex"], ["civil_status", "Civil status"], ["member_contact", "Contact"], ["address", "Address"], ["claimant_name", "Claimant"], ["claimant_contact", "Claimant contact"], ["claimant_address", "Claimant address"]] as const;
export type MergeField = (typeof MERGE_FIELDS)[number][0];
export type MergeInput = { keepMemberId: string; otherMemberId: string; useOtherName?: boolean; fields?: Partial<Record<MergeField, "keep" | "other">> };
const NAME_FIELDS: MergeField[] = ["surname", "first_name", "middle_name", "name_extension"];
const fullName = (member: { first_name: string; middle_name: string | null; surname: string; name_extension: string | null }) => [member.first_name, member.middle_name, member.surname, member.name_extension].map(text).filter(Boolean).join(" ");

/** Merges two members who are the same person into the kept one. */
export function mergeMembers(input: MergeInput, reason: string, apply: boolean) {
  return run("Merge members", reason, apply, async (tx) => {
    const today = manilaNow().date;
    if (!text(input.keepMemberId) || text(input.keepMemberId) === text(input.otherMemberId)) throw new Error("Choose two different members.");
    const [keep] = await tx.select().from(members).where(eq(members.member_id, text(input.keepMemberId))).for("update");
    const [other] = await tx.select().from(members).where(eq(members.member_id, text(input.otherMemberId))).for("update");
    if (!keep || !other) throw new Error("Member not found. Reload the page.");
    const choice = (field: MergeField) => input.fields?.[field] ?? (input.useOtherName && NAME_FIELDS.includes(field) ? "other" : undefined);
    if (!choice("birthdate") && day(keep.birthdate) && day(other.birthdate) && day(keep.birthdate) !== day(other.birthdate)) throw new Error(`Their birthdates differ (${showDate(day(keep.birthdate))} and ${showDate(day(other.birthdate))}), so they are not merged. Correct the wrong birthdate first if they are the same person.`);
    const notes: string[] = [];
    const statuses: StatusLine[] = [];
    let receipts: ReceiptLine[] = [];
    // Two accounts in the same program become one first (the other's receipts join the kept account, renumbered).
    const keepAccounts = await tx.select({ id: memberPrograms.enrollment_id, programId: memberPrograms.program_id, status: memberPrograms.account_status, program: programs.program_name })
      .from(memberPrograms).innerJoin(programs, eq(programs.program_id, memberPrograms.program_id)).where(eq(memberPrograms.member_id, keep.member_id));
    const otherAccounts = await tx.select({ id: memberPrograms.enrollment_id, programId: memberPrograms.program_id }).from(memberPrograms).where(eq(memberPrograms.member_id, other.member_id));
    const before = new Map((await tx.select().from(collections).where(eq(collections.member_id, other.member_id))).map((row) => [row.collection_id, row]));
    const repriceIds: string[] = [];
    for (const clash of otherAccounts) {
      const kept = keepAccounts.find((account) => account.programId === clash.programId);
      if (!kept) continue;
      const merged = await mergeAccountInto(tx, clash.id, kept.id, today, undefined, { anyMember: true });
      repriceIds.push(...merged.collectionIds);
      statuses.push({ account: kept.id, program: text(kept.program), before: text(kept.status) || "—", after: merged.status });
      notes.push(`Both had ${text(kept.program)}: account ${clash.id} joined ${kept.id} (${merged.moved} receipt(s) moved, ${merged.renumbered} renumbered). Check for a second New Sale in that program.`);
    }
    const moved = {
      accounts: (await tx.update(memberPrograms).set({ member_id: keep.member_id, member_number: keep.member_number }).where(eq(memberPrograms.member_id, other.member_id)).returning({ id: memberPrograms.enrollment_id })).length,
      collections: (await tx.update(collections).set({ member_id: keep.member_id, member_number: keep.member_number }).where(eq(collections.member_id, other.member_id)).returning({ id: collections.collection_id })).length,
      transfers: (await tx.update(schema.member_transfers).set({ member_id: keep.member_id, member_number: keep.member_number }).where(eq(schema.member_transfers.member_id, other.member_id)).returning({ id: schema.member_transfers.transfer_id })).length,
      beneficiaries: (await tx.update(schema.beneficiaries).set({ member_id: keep.member_id }).where(eq(schema.beneficiaries.member_id, other.member_id)).returning({ id: schema.beneficiaries.member_id })).length,
      sales: (await tx.update(schema.sales).set({ member_number: keep.member_number }).where(eq(schema.sales.member_number, other.member_number)).returning({ id: schema.sales.sale_id })).length,
    };
    // Each detail: the chosen member's value; unchosen, the kept value, or the other's when the kept one is blank.
    const valueOf = (row: typeof keep, field: MergeField) => field === "birthdate" ? day(row.birthdate) : text(row[field]);
    const taken = MERGE_FIELDS.map(([field]) => field).filter((field) => {
      const pick = choice(field);
      return pick === "other" ? valueOf(other, field) !== valueOf(keep, field) : !pick && !valueOf(keep, field) && Boolean(valueOf(other, field));
    });
    const filled = taken.filter((field) => !NAME_FIELDS.includes(field));
    const renamed = taken.some((field) => NAME_FIELDS.includes(field));
    if (taken.length) await tx.update(members).set(Object.fromEntries(taken.map((field) => [field, other[field] ?? null]))).where(eq(members.member_id, keep.member_id));
    await tx.delete(members).where(eq(members.member_id, other.member_id));
    const priced = await repriceCollections(tx, repriceIds);
    if (priced.repriced) notes.push(`${priced.repriced} receipt(s) get new incentive figures${priced.slips.length ? `; remittance slips ${priced.slips.join(", ")} follow` : ""}.`);
    if (taken.length) notes.push(`Taken from ${other.member_number}: ${taken.map((field) => MERGE_FIELDS.find(([column]) => column === field)?.[1] ?? field).join(", ")}.`);
    const after = await tx.select().from(collections).where(inArray(collections.collection_id, [...before.keys()].length ? [...before.keys()] : ["-"]));
    receipts = after.filter((row) => { const was = before.get(row.collection_id); return was && (was.nop_from !== row.nop_from || was.enrollment_id !== row.enrollment_id); })
      .map((row) => { const was = before.get(row.collection_id)!; return { id: row.collection_id, orNumber: text(row.or_number), orDate: day(row.or_date), amount: Number(row.amount_collected), account: row.enrollment_id, program: "",
        before: `${was.enrollment_id} ${coverage({ nopFrom: was.nop_from ?? 0, nopTo: was.nop_to ?? 0, monthFrom: text(was.month_from).slice(0, 7), monthTo: text(was.month_to).slice(0, 7) })}`,
        after: `${row.enrollment_id} ${coverage({ nopFrom: row.nop_from ?? 0, nopTo: row.nop_to ?? 0, monthFrom: text(row.month_from).slice(0, 7), monthTo: text(row.month_to).slice(0, 7) })}` }; });
    return {
      summary: `${other.member_number} ${fullName(other)} merged into ${keep.member_number} ${renamed ? fullName({ ...keep, ...Object.fromEntries(taken.filter((field) => NAME_FIELDS.includes(field)).map((field) => [field, other[field]])) }) : fullName(keep)}: ${moved.accounts} account(s), ${moved.collections} receipt(s), ${moved.sales} New Sale(s), ${moved.transfers} transfer(s), ${moved.beneficiaries} beneficiar(ies) moved; ${other.member_number} removed.`,
      receipts, statuses, notes, recordId: other.member_id,
      before: { kept: { id: keep.member_id, number: keep.member_number, name: fullName(keep) }, removed: { id: other.member_id, number: other.member_number, name: fullName(other) } },
      after: { kept: keep.member_id, renamed, filled, ...moved, statuses, repriced: priced.repriced },
    };
  });
}

// ---------------------------------------------------------------- 4. split a member

export type SplitInput = {
  enrollmentId: string; collectionIds: string[];
  newMember: { surname: string; firstName: string; middleName?: string; nameExtension?: string; birthdate?: string };
  newDoi: string; newStartNop?: number; newStartMonth?: string;
  /** The kept member's corrected first name, when the import joined two names (e.g. "Fe" and "Fe Dhivenil"). */
  keepFirstName?: string;
  /** The whole account goes to the other person (its receipts, New Sale and transfers too); no receipts need ticking. */
  wholeAccount?: boolean;
  /** With wholeAccount: an existing member who takes the account; blank creates the new member from newMember. */
  targetMemberId?: string;
};

async function freeMemberNumber(tx: Transaction) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const number = `PH-${String((Number(Date.now().toString().slice(-8)) + attempt * 7919) % 100_000_000).padStart(8, "0")}`;
    const [used] = await tx.select({ id: members.member_id }).from(members).where(eq(members.member_number, number));
    if (!used) return number;
  }
  throw new Error("Could not find a free PH number. Try again.");
}

/** Splits one member who is really two people: a new member with an account in the same program takes the chosen receipts. */
export function splitMember(input: SplitInput, reason: string, apply: boolean) {
  if (input.wholeAccount) return moveWholeAccount(input, reason, apply);
  return run("Split member", reason, apply, async (tx) => {
    const today = manilaNow().date;
    const ids = [...new Set((input.collectionIds ?? []).map(text).filter(Boolean))];
    const person = input.newMember ?? { surname: "", firstName: "" };
    if (!text(person.surname) || !text(person.firstName)) throw new Error("Enter the new member's surname and first name.");
    if (text(person.birthdate) && (!validDate(text(person.birthdate)) || text(person.birthdate) > today)) throw new Error("Enter a valid birthdate for the new member.");
    if (!validDate(text(input.newDoi)) || text(input.newDoi) > today) throw new Error("Enter the new member's DOI (today or earlier).");
    if (!ids.length) throw new Error("Tick the receipts that belong to the new member.");
    const data = await loadAccountData({ enrollmentIds: [text(input.enrollmentId)], includeDeactivated: true }, tx, { lock: true });
    const account = data.accounts[0];
    if (!account) throw new Error("Account not found.");
    const payments = data.payments.filter((payment) => payment.enrollmentId === account.id);
    const movedIds = new Set(ids);
    if (ids.some((id) => !payments.some((payment) => payment.id === id))) throw new Error("Every ticked receipt must be a posted receipt of this account.");
    const [row] = await tx.select().from(memberPrograms).where(eq(memberPrograms.enrollment_id, account.id));
    const [member] = await tx.select().from(members).where(eq(members.member_id, account.memberId)).for("update");

    const stamp = Date.now().toString(36).toUpperCase();
    const newMemberId = `MEM-${Date.now()}-SPLIT${stamp.slice(-3)}`, newEnrollment = `ENR-${Date.now()}-SPLIT${stamp.slice(-3)}`;
    const newNumber = await freeMemberNumber(tx);
    const doi = text(input.newDoi);
    await tx.insert(members).values({ member_id: newMemberId, member_number: newNumber, surname: text(person.surname).toUpperCase(), first_name: text(person.firstName).toUpperCase(),
      middle_name: text(person.middleName).toUpperCase() || null, name_extension: text(person.nameExtension).toUpperCase() || null, birthdate: text(person.birthdate) || null, claimant_same_address: false, status: member.status });
    await tx.insert(memberPrograms).values({ enrollment_id: newEnrollment, member_id: newMemberId, member_number: newNumber, program_id: account.programId, doi, branch: row.branch, mas: row.mas,
      remittance_method: row.remittance_method, registration_fee: row.registration_fee, status: row.status, branch_id: row.branch_id, mas_employee_id: row.mas_employee_id, collector_employee_id: row.collector_employee_id, date_created: new Date().toISOString() });
    if (text(input.keepFirstName) && text(input.keepFirstName) !== member.first_name) await tx.update(members).set({ first_name: text(input.keepFirstName).toUpperCase() }).where(eq(members.member_id, member.member_id));

    const fresh = { ...account, id: newEnrollment, memberId: newMemberId, memberNumber: newNumber, doi, storedStatus: "NS" };
    const movedPayments = payments.filter((payment) => movedIds.has(payment.id));
    const defaultStart = { nop: firstCollectionNop(fresh), month: `${doi.slice(0, 7)}` };
    defaultStart.month = new Date(Date.UTC(Number(doi.slice(0, 4)), Number(doi.slice(5, 7)), 1)).toISOString().slice(0, 7);
    const start: NumberingStart = { nop: input.newStartNop === undefined ? defaultStart.nop : Number(input.newStartNop), month: text(input.newStartMonth) || defaultStart.month };
    if (!Number.isInteger(start.nop) || start.nop < 1) throw new Error("The new account's first NOP must be a whole number from 1.");
    if (!validMonth(start.month)) throw new Error("Choose the Month of the new account's first NOP.");
    const newPlan = renumber(start, movedPayments, span);
    const left = payments.filter((payment) => !movedIds.has(payment.id));
    const keptPlan = left.length ? renumber(numberingStart(left.map((payment) => ({ nop: payment.nopFrom, month: payment.monthFrom })), account), left, span) : [];
    const old = new Map(payments.map((payment) => [payment.id, payment]));
    const statuses = [await storeStatus(tx, account, keptPlan, today), await storeStatus(tx, { ...fresh, programName: account.programName }, newPlan, today)];
    const lines = [...await saveNumbers(tx, keptPlan, old, account), ...await saveNumbers(tx, newPlan, old, { ...fresh, programName: account.programName }, movedIds)];
    await tx.update(collections).set({ member_id: newMemberId, member_number: newNumber }).where(inArray(collections.collection_id, ids));
    const priced = await repriceCollections(tx, lines.map((line) => line.id));
    const notes = [
      `New member ${newNumber} ${text(person.surname).toUpperCase()}, ${text(person.firstName).toUpperCase()} with ${account.programName} account ${newEnrollment} (DOI ${doi}, same branch and MAS). It has no New Sale; add details and beneficiaries in Members.`,
      priced.repriced ? `${priced.repriced} receipt(s) get new incentive figures${priced.slips.length ? `; remittance slips ${priced.slips.join(", ")} follow` : ""}.` : "",
      text(input.keepFirstName) && text(input.keepFirstName) !== member.first_name ? `${member.member_number} first name ${member.first_name} → ${text(input.keepFirstName).toUpperCase()}.` : "",
    ].filter(Boolean);
    return {
      summary: `${ids.length} receipt(s) of ${member.member_number} moved to the new member ${newNumber}; ${keptPlan.length} stay.`,
      receipts: lines, statuses, notes, recordId: member.member_id,
      before: { member: member.member_id, number: member.member_number, firstName: member.first_name, account: account.id, receipts: ids },
      after: { newMember: newMemberId, newNumber, newAccount: newEnrollment, doi, receipts: lines.map(({ id, account: at, before: was, after: now }) => ({ id, account: at, before: was, after: now })), statuses, repriced: priced.repriced },
    };
  });
}

/**
 * Split, whole account: the account belongs to another person (a new member, or an existing one who has no account in
 * that program). The account keeps its ID, DOI, status and receipt numbers; its receipts, its New Sale (sales are found
 * by PH number and program) and its transfers follow it.
 */
function moveWholeAccount(input: SplitInput, reason: string, apply: boolean) {
  return run("Split member", reason, apply, async (tx) => {
    const today = manilaNow().date;
    const [row] = await tx.select().from(memberPrograms).where(eq(memberPrograms.enrollment_id, text(input.enrollmentId))).for("update");
    if (!row) throw new Error("Account not found.");
    const [program] = await tx.select({ name: programs.program_name }).from(programs).where(eq(programs.program_id, row.program_id));
    const programName = text(program?.name) || row.program_id;
    const [member] = await tx.select().from(members).where(eq(members.member_id, row.member_id)).for("update");
    const targetId = text(input.targetMemberId);
    let target: { id: string; number: string; name: string };
    if (targetId) {
      if (targetId === member.member_id) throw new Error("Choose a different member to take the account.");
      const [found] = await tx.select().from(members).where(eq(members.member_id, targetId)).for("update");
      if (!found) throw new Error("The member to take the account was not found.");
      const [clash] = await tx.select({ id: memberPrograms.enrollment_id }).from(memberPrograms).where(and(eq(memberPrograms.member_id, targetId), eq(memberPrograms.program_id, row.program_id)));
      if (clash) throw new Error(`${found.member_number} already has a ${programName} account (${clash.id}). Use Move receipts to join the receipts to it instead.`);
      target = { id: found.member_id, number: found.member_number, name: `${text(found.surname)}, ${text(found.first_name)}` };
    } else {
      const person = input.newMember ?? { surname: "", firstName: "" };
      if (!text(person.surname) || !text(person.firstName)) throw new Error("Enter the new member's surname and first name, or pick an existing member.");
      if (text(person.birthdate) && (!validDate(text(person.birthdate)) || text(person.birthdate) > today)) throw new Error("Enter a valid birthdate for the new member.");
      const stamp = Date.now().toString(36).toUpperCase();
      const id = `MEM-${Date.now()}-SPLIT${stamp.slice(-3)}`, number = await freeMemberNumber(tx);
      await tx.insert(members).values({ member_id: id, member_number: number, surname: text(person.surname).toUpperCase(), first_name: text(person.firstName).toUpperCase(),
        middle_name: text(person.middleName).toUpperCase() || null, name_extension: text(person.nameExtension).toUpperCase() || null, birthdate: text(person.birthdate) || null, claimant_same_address: false, status: member.status });
      target = { id, number, name: `${text(person.surname).toUpperCase()}, ${text(person.firstName).toUpperCase()}` };
    }
    await tx.update(memberPrograms).set({ member_id: target.id, member_number: target.number }).where(eq(memberPrograms.enrollment_id, row.enrollment_id));
    const moved = await tx.update(collections).set({ member_id: target.id, member_number: target.number }).where(eq(collections.enrollment_id, row.enrollment_id)).returning({ id: collections.collection_id });
    const sales = await tx.update(schema.sales).set({ member_number: target.number }).where(and(eq(schema.sales.member_number, member.member_number), eq(schema.sales.program_id, row.program_id))).returning({ id: schema.sales.sale_id });
    const transfers = await tx.update(schema.member_transfers).set({ member_id: target.id, member_number: target.number }).where(eq(schema.member_transfers.enrollment_id, row.enrollment_id)).returning({ id: schema.member_transfers.transfer_id });
    if (text(input.keepFirstName) && text(input.keepFirstName) !== member.first_name) await tx.update(members).set({ first_name: text(input.keepFirstName).toUpperCase() }).where(eq(members.member_id, member.member_id));
    const [left] = await tx.select({ count: sql<number>`count(*)::int` }).from(memberPrograms).where(eq(memberPrograms.member_id, member.member_id));
    const notes = [
      targetId ? "" : `New member ${target.number} ${target.name}. Add details and beneficiaries in Members.`,
      sales.length ? `${sales.length} New Sale(s) now under ${target.number}; the name typed on the New Sale is unchanged.` : `No New Sale of ${programName} was found under ${member.member_number}.`,
      Number(left?.count ?? 0) === 0 ? `${member.member_number} has no account left. Delete it from Members if it should not exist.` : "",
      "Beneficiaries stay with the member they were entered under; add the right ones in Members.",
      text(input.keepFirstName) && text(input.keepFirstName) !== member.first_name ? `${member.member_number} first name ${member.first_name} → ${text(input.keepFirstName).toUpperCase()}.` : "",
    ].filter(Boolean);
    return {
      summary: `${programName} account ${row.enrollment_id} (${text(row.account_status) || "NS"}, ${moved.length} receipt(s)) moves from ${member.member_number} to ${targetId ? "" : "the new member "}${target.number} ${target.name}; its NOPs and status stay.`,
      receipts: [], statuses: [], notes, recordId: member.member_id,
      before: { member: member.member_id, number: member.member_number, firstName: member.first_name, account: row.enrollment_id },
      after: { member: target.id, number: target.number, account: row.enrollment_id, receipts: moved.map((item) => item.id), sales: sales.map((item) => item.id), transfers: transfers.map((item) => item.id) },
    };
  });
}

/** Active programs, for moving receipts to a new account in another program. */
export async function programChoices() {
  const rows = await currentDb().select({ id: programs.program_id, name: programs.program_name, rate: programs.base_pay, status: programs.status }).from(programs).orderBy(programs.program_name);
  return rows.filter((row) => text(row.status).toLowerCase() !== "inactive").map((row) => ({ id: row.id, name: row.name, rate: Number(row.rate ?? 0) }));
}

/** Active branch names, for a new account's branch (Insert New Sale). */
export async function branchChoices() {
  return (await getBranches()).filter((branch) => text(branch.status).toLowerCase() !== "inactive").map((branch) => branch.name).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

/**
 * The MAS a new account can have (owner, December 1, 2026: the MAS was a text field): active employees with MAS duty at the
 * branch, by name, as accounts store it. The page also offers a typed name for an old record's MAS no longer employed.
 */
export async function masChoicesFor(branchName: string) {
  const [employees, branches] = await Promise.all([getEmployees(), getBranches()]);
  const branch = branches.find((item) => item.name.trim().toLowerCase() === text(branchName).toLowerCase());
  if (!branch) return [];
  return employees.filter((employee) => employee.status.toLowerCase() === "active" && employee.masBranchIds.includes(branch.id))
    .map((employee) => employee.name).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

/** Which accounts of the member are in which program, to show where merges join accounts. */
export async function sharedPrograms(keepMemberId: string, otherMemberId: string) {
  const rows = await currentDb().select({ program: programs.program_name }).from(memberPrograms).innerJoin(programs, eq(programs.program_id, memberPrograms.program_id))
    .where(and(eq(memberPrograms.member_id, keepMemberId), sql`${memberPrograms.program_id} in (select program_id from member_programs where member_id = ${otherMemberId})`));
  return rows.map((row) => text(row.program));
}

// ---------------------------------------------------------------- 5. insert a missing receipt

export type InsertInput = {
  enrollmentId: string; orNumber: string; orDate: string; amount: number; months: number;
  collectedByRole?: string; mas?: string; dateRemitted?: string; reactivation?: boolean;
  startNop?: number; startMonth?: string;
  /** An Administrator confirmed the OR number really has no letter (checked by the route). */
  orNoLetter?: boolean;
};

/**
 * Adds a receipt that is missing from an account's history. It is saved Posted and Remitted with no slip, like the
 * receipts imported from the old system, so it does not enter Clearing or Remittances; its incentive and company share
 * are worked out at its NOPs. The account's receipts are numbered again in OR-date order with it.
 */
export function insertReceipt(input: InsertInput, reason: string, apply: boolean) {
  return run("Insert receipt", reason, apply, async (tx) => {
    const today = manilaNow().date;
    const data = await loadAccountData({ enrollmentIds: [text(input.enrollmentId)], includeDeactivated: true }, tx, { lock: true });
    const account = data.accounts[0];
    if (!account) throw new Error("Account not found.");
    const orNumber = normalizeOrNumber(text(input.orNumber));
    const problem = orNumberProblem(orNumber, { noLetter: input.orNoLetter === true });
    if (!orNumber || problem) throw new Error(problem || "Enter the OR number.");
    const confirmedNoLetter = input.orNoLetter === true && /^\d+$/.test(orNumber);
    const used = (await recordedOrNumbers([orNumber], tx)).get(entryKey(orNumber));
    if (used) throw new Error(`OR Number ${orNumber} is already recorded on collection ${used.collectionId}.`);
    const orDate = text(input.orDate), dateRemitted = text(input.dateRemitted) || orDate;
    if (!validDate(orDate) || orDate > today) throw new Error("Enter a valid OR date, today or earlier.");
    if (orDate < account.doi) throw new Error(`The OR date is before the account's DOI (${account.doi}).`);
    if (!validDate(dateRemitted) || dateRemitted < orDate || dateRemitted > today) throw new Error("The Date Remitted must be on or after the OR date, and not in the future.");
    const amount = Math.round(Number(input.amount) * 100) / 100, months = Number(input.months);
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter the amount paid.");
    if (!Number.isInteger(months) || months < 1 || months > 120) throw new Error("Enter the months the receipt covers (1 to 120).");
    const channel = (COLLECTION_CHANNELS as readonly string[]).includes(text(input.collectedByRole)) ? text(input.collectedByRole) : "MAS";
    const mas = text(input.mas) || account.mas;

    const payments = data.payments.filter((payment) => payment.enrollmentId === account.id);
    const id = `COL-FIX-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const added: AccountPayment = { id, enrollmentId: account.id, orDate, orNumber, monthFrom: "", monthTo: "", nopFrom: 0, nopTo: 0, amount, dateRemitted, mas };
    const current = numberingStart(payments.map((payment) => ({ nop: payment.nopFrom, month: payment.monthFrom })), account);
    const start: NumberingStart = { nop: input.startNop === undefined ? current.nop : Number(input.startNop), month: text(input.startMonth) || current.month };
    if (!Number.isInteger(start.nop) || start.nop < 1) throw new Error("The first NOP must be a whole number from 1.");
    if (!validMonth(start.month)) throw new Error("Choose the Month of the first NOP (YYYY-MM).");
    const plan = renumber(start, [...payments, added], (payment) => payment.id === id ? months : span(payment));
    const mine = plan.find((payment) => payment.id === id)!;
    const status = await storeStatus(tx, account, plan, today);
    await tx.insert(collections).values({
      collection_id: id, collection_batch_id: `CBT-FIX-${id.slice(8)}`, enrollment_id: account.id, member_id: account.memberId, member_number: account.memberNumber, program_id: account.programId,
      branch: account.branch, mas, or_number: orNumber, or_date: orDate, amount_collected: amount, month_from: mine.monthFrom, month_to: mine.monthTo, nop_from: mine.nopFrom, nop_to: mine.nopTo,
      reactivation: Boolean(input.reactivation), status: "Posted", created_at: new Date().toISOString(), collected_by_role: channel, remittance_status: "Remitted",
      accountable_name: mas, accountable_role: channel === "Collector" ? "Collector" : channel === "DTO" ? "DTO" : "MAS", remittance_method: "Cash", date_remitted: dateRemitted,
      backdate_reason: `Inserted by Member Corrections: ${text(reason).slice(0, 200)}`,
    });
    const old = new Map(payments.map((payment) => [payment.id, payment]));
    const lines = await saveNumbers(tx, plan, old, account);
    const priced = await repriceCollections(tx, [id, ...lines.map((line) => line.id)]);
    lines.unshift({ id, orNumber, orDate, amount, account: account.id, program: account.programName, before: "(not recorded)", after: coverage(mine) });
    return {
      summary: `OR ${orNumber} (${orDate}, ₱${amount.toLocaleString("en-PH")}) inserted on ${account.programName} account ${account.id} as ${coverage(mine)}; ${lines.length - 1} other receipt(s) renumbered; status ${status.before} → ${status.after}.`,
      receipts: lines, statuses: [status],
      notes: [`Saved as already remitted (no slip), so it does not enter Clearing or Remittances.${priced.repriced ? " Its incentive and company share are worked out at its NOPs." : ""}`, ...(confirmedNoLetter ? [`${NO_LETTER_NOTE}.`] : [])],
      recordId: id,
      before: { account: account.id, status: account.storedStatus },
      after: { collection: id, orNumber, ...(confirmedNoLetter ? { orNumberNote: NO_LETTER_NOTE } : {}), orDate, amount, months, channel, mas, dateRemitted, coverage: coverage(mine), renumbered: lines.slice(1).map(({ id: receipt, before, after }) => ({ id: receipt, before, after })), status: status.after },
    };
  });
}

// ---------------------------------------------------------------- 5b. remove receipts

export type RemoveInput = { collectionIds: string[] };

/**
 * Removes receipts of one member that should not be on record (owner, November 23, 2026: "add remove receipts in the
 * member corrections"), for example one encoded twice or inserted by mistake. Each goes as the Administrator delete
 * takes a collection (lib/admin-delete.ts): the row, its Fidelity rows, receipt-photo links and copy exceptions; the
 * Audit Log keeps the whole row. A receipt that is part of a remittance is refused (that slip's totals would no longer
 * match the cash), as is one a payroll deduction is linked to. Each account's receipts left are numbered again from
 * where the account started, so the next receipt takes the removed one's NOPs, and its status is stored again.
 */
export function removeReceipts(input: RemoveInput, reason: string, apply: boolean) {
  return run("Remove receipts", reason, apply, async (tx) => {
    const today = manilaNow().date;
    const ids = [...new Set((input.collectionIds ?? []).map(text).filter(Boolean))];
    if (!ids.length) throw new Error("Tick the receipts to remove.");
    const rows = await tx.select({ id: collections.collection_id, memberId: collections.member_id, enrollmentId: collections.enrollment_id, status: collections.status, orNumber: collections.or_number, slip: collections.linked_remittance_id })
      .from(collections).where(inArray(collections.collection_id, ids)).for("update");
    if (rows.length !== ids.length) throw new Error("Some receipts were not found. Reload the member.");
    if (rows.some((row) => text(row.status) !== "Posted")) throw new Error("Only posted receipts can be removed.");
    if (new Set(rows.map((row) => row.memberId)).size !== 1) throw new Error("The receipts must belong to one member.");
    const label = (id: string) => `OR ${text(rows.find((row) => row.id === id)?.orNumber) || id}`;
    const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
    const linked = await tx.execute(sql`select collection_id, remittance_id from remittance_collections where collection_id in (${list})`);
    const slips = new Map<string, string>(rows.filter((row) => text(row.slip)).map((row) => [row.id, text(row.slip)]));
    for (const row of (Array.isArray(linked) ? linked : (linked as { rows?: unknown[] }).rows ?? []) as Array<{ collection_id: string; remittance_id: string }>) if (!slips.has(row.collection_id)) slips.set(row.collection_id, text(row.remittance_id));
    if (slips.size) throw new Error(`${[...slips].map(([id, slip]) => `${label(id)} is part of remittance ${slip}`).join("; ")}. Its totals would no longer match the cash: correct it in Remittances (or delete that remittance first), then remove the receipt.`);
    const payroll = await tx.select({ id: schema.payroll_adjustments.collection_id }).from(schema.payroll_adjustments).where(inArray(schema.payroll_adjustments.collection_id, ids));
    if (payroll.length) throw new Error(`${payroll.map((row) => label(text(row.id))).join(", ")} ${payroll.length === 1 ? "is" : "are"} linked to a payroll deduction. Unlink it on Payroll first.`);

    const sourceIds = [...new Set(rows.map((row) => text(row.enrollmentId)))];
    const data = await loadAccountData({ enrollmentIds: sourceIds, includeDeactivated: true }, tx, { lock: true });
    const removed = new Set(ids);
    const old = new Map(data.payments.map((payment) => [payment.id, payment]));
    const receipts: ReceiptLine[] = [], statuses: StatusLine[] = [], notes: string[] = [];
    for (const id of ids) {
      const was = old.get(id);
      if (was) {
        const account = data.accounts.find((item) => item.id === was.enrollmentId);
        receipts.push({ id, orNumber: was.orNumber, orDate: was.orDate, amount: was.amount, account: was.enrollmentId, program: account?.programName ?? "", before: coverage(was), after: "(removed)" });
      }
    }
    await tx.execute(sql`delete from fidelity where collection_id in (${list})`);
    await tx.execute(sql`delete from copy_exceptions where record_id in (${list})`);
    const photos = await tx.execute(sql`select photo_id, entry_ids from receipt_photos where string_to_array(replace(coalesce(entry_ids, ''), ' ', ''), ',') && array[${list}]::text[]`);
    for (const photo of (Array.isArray(photos) ? photos : (photos as { rows?: unknown[] }).rows ?? []) as Array<{ photo_id: string; entry_ids: string }>) {
      const remaining = text(photo.entry_ids).split(",").map(text).filter((entry) => entry && !removed.has(entry));
      if (remaining.length) await tx.execute(sql`update receipt_photos set entry_ids = ${remaining.join(",")} where photo_id = ${photo.photo_id}`);
      else await tx.execute(sql`delete from receipt_photos where photo_id = ${photo.photo_id}`);
    }
    await tx.delete(collections).where(inArray(collections.collection_id, ids));

    const renumbered: ReceiptLine[] = [];
    for (const id of sourceIds) {
      const account = data.accounts.find((item) => item.id === id);
      if (!account) continue;
      const all = data.payments.filter((payment) => payment.enrollmentId === id);
      const left = all.filter((payment) => !removed.has(payment.id));
      // Where the account started, removed receipts included: removing the first receipt does not leave a gap.
      const start = numberingStart(all.map((payment) => ({ nop: payment.nopFrom, month: payment.monthFrom })), account);
      const plan = left.length ? renumber(start, left, span) : [];
      statuses.push(await storeStatus(tx, account, plan, today));
      renumbered.push(...await saveNumbers(tx, plan, old, account));
      if (!left.length) notes.push(`${account.programName} account ${account.id} has no receipts left.`);
    }
    const priced = await repriceCollections(tx, renumbered.map((line) => line.id));
    if (priced.repriced) notes.push(`${priced.repriced} receipt(s) get new incentive figures${priced.slips.length ? `; remittance slips ${priced.slips.join(", ")} follow` : ""}.`);
    notes.push("The removed receipts are kept in full in the Audit Log; their OR numbers can be encoded again.");
    return {
      summary: `${ids.length} receipt(s) removed (${ids.map(label).join(", ")}); ${renumbered.length} other receipt(s) renumbered.`,
      receipts: [...receipts, ...renumbered], statuses, notes, recordId: sourceIds[0] ?? ids[0],
      before: { receipts: receipts.map(({ id, orNumber, orDate, amount, account, before }) => ({ id, orNumber, orDate, amount, account, coverage: before })) },
      after: { removed: ids, renumbered: renumbered.map(({ id, before, after }) => ({ id, before, after })), statuses, repriced: priced.repriced, slips: priced.slips },
    };
  });
}

// ---------------------------------------------------------------- 6. insert a missing New Sale

/**
 * An existing account (enrollmentId), or a new account in another program of the member (memberId, newProgramId, doi,
 * optional doiTime, branch and mas): owner, November 9, 2026, "even that member have ns or any program we can still add
 * new sales to other programs".
 */
export type InsertSaleInput = {
  enrollmentId?: string; applicationNo: string; amountPaid?: number; dateRemitted?: string; mas?: string;
  memberId?: string; newProgramId?: string; doi?: string; doiTime?: string; branch?: string;
};

/** Creates the member's new account in another program for Insert New Sale; returns its ID and a note on the MAS link. */
async function newSaleAccount(tx: Transaction, input: InsertSaleInput, today: string) {
  const [person] = await tx.select().from(members).where(eq(members.member_id, text(input.memberId)));
  if (!person) throw new Error("Member not found.");
  const program = (await getPrograms()).find((item) => item.id === text(input.newProgramId));
  if (!program) throw new Error("Choose the program of the new account.");
  if (text(program.status).toLowerCase() === "inactive") throw new Error(`${program.name} is inactive.`);
  const [existing] = await tx.select({ id: memberPrograms.enrollment_id }).from(memberPrograms).where(and(eq(memberPrograms.member_id, person.member_id), eq(memberPrograms.program_id, program.id)));
  if (existing) throw new Error(`This member already has a ${program.name} account (${existing.id}): choose it as the account instead.`);
  const doi = text(input.doi), doiTime = text(input.doiTime);
  if (!validDate(doi) || doi > today) throw new Error("Enter the new account's DOI (today or earlier).");
  if (doiTime && !isDoiTime(doiTime)) throw new Error(DOI_TIME_MESSAGE);
  const ageError = ageRestrictionError(program, day(person.birthdate), doi);
  if (ageError) throw new Error(`${program.name}: ${ageError}`);
  const branchName = text(input.branch), mas = text(input.mas);
  const branch = (await getBranches()).find((item) => item.name.trim().toLowerCase() === branchName.toLowerCase());
  if (!branch) throw new Error("Choose the branch of the new account.");
  if (!mas) throw new Error("Enter the MAS of the new account.");
  const fixed = fixedNewSaleAmount(program);
  const amount = input.amountPaid === undefined || String(input.amountPaid) === "" ? fixed : Math.round(Number(input.amountPaid) * 100) / 100;
  const id = `ENR-${Date.now()}-SALE${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
  // Dated at its DOI (and time), as a New Sale encoded that day would be; the branch and MAS links are filled by the database from the names.
  await tx.insert(memberPrograms).values({
    enrollment_id: id, member_id: person.member_id, member_number: person.member_number, program_id: program.id, doi, doi_time: doiTime || null, branch: branch.name, mas,
    remittance_method: "Cash", registration_fee: program.registrationFeeRequired, registration_amount: program.registrationFeeRequired ? program.registrationAmount : 0, amount_paid: amount,
    status: "Active", account_status: "NS", date_created: `${doi}T${doiTime || "00:00"}:00+08:00`,
  });
  const [linked] = await tx.select({ mas: memberPrograms.mas_employee_id }).from(memberPrograms).where(eq(memberPrograms.enrollment_id, id));
  return { id, note: linked?.mas ? "" : `MAS ${mas} is not an employee in the system, so the account and New Sale are not linked to one.` };
}

/**
 * Adds the New Sale record of an account that has none (owner, November 9, 2026: "the member has an existing account
 * that is still a new sales but don't have any record"; then "even the acc already have existing programs": an account
 * with receipts too). One New Sale per account. Saved like the New Sales copied
 * from the old system: Remitted with no slip and no encoder, so it does not enter Clearing, Remittances or a clerk's
 * report; its incentive and company share are worked out from the program. The member's details, the program, branch,
 * MAS, DOI and DOI time come from the member and the account; the amount follows the New Sales rule for the program.
 * The account's NOPs do not change (the New Sale's month comes from the program, saleNops); its status is stored again
 * only when the New Sale changes it (what it paid counts toward a flexible program's payoff, Fully Paid).
 */
export function insertNewSale(input: InsertSaleInput, reason: string, apply: boolean) {
  return run("Insert New Sale", reason, apply, (tx) => newSaleWork(tx, input, reason));
}

/** Insert New Sale's work inside the repair's transaction; Add member runs it for the new member's first account. */
async function newSaleWork(tx: Transaction, input: InsertSaleInput, reason: string): Promise<Work> {
  {
    const today = manilaNow().date;
    // A new account in another program is created first; then it gets its New Sale like any account without one.
    const created = text(input.newProgramId) ? await newSaleAccount(tx, input, today) : null;
    const data = await loadAccountData({ enrollmentIds: [created?.id ?? text(input.enrollmentId)], includeDeactivated: true }, tx, { lock: true });
    const account = data.accounts[0];
    if (!account) throw new Error("Choose the account, or a new account in another program.");
    const [existing] = await tx.select({ id: sales.sale_id, applicationNo: sales.application_no }).from(sales).where(and(eq(sales.member_number, account.memberNumber), eq(sales.program_id, account.programId))).limit(1);
    if (existing) throw new Error(`${account.programName} account ${account.id} already has New Sale ${existing.id}${text(existing.applicationNo) ? ` (application ${text(existing.applicationNo)})` : ""}.`);
    const [row] = await tx.select().from(memberPrograms).where(eq(memberPrograms.enrollment_id, account.id));
    const [person] = await tx.select().from(members).where(eq(members.member_id, account.memberId));
    if (!row || !person) throw new Error("Account not found.");
    const program = (await getPrograms()).find((item) => item.id === account.programId);
    if (!program) throw new Error(`Program ${account.programId} not found.`);

    const applicationNo = text(input.applicationNo);
    if (!applicationNo) throw new Error("Enter the application number.");
    if (isIncompleteApplicationNumber(applicationNo)) throw new Error(INCOMPLETE_APPLICATION_MESSAGE);
    const used = (await recordedApplicationNumbers([applicationNo], tx)).get(entryKey(applicationNo));
    if (used) throw new Error(`Application number ${applicationNo} is already on New Sale ${used.saleId} (member ${used.memberNumber || "?"}).`);
    // The amount, as New Sales takes it: a fixed amount unless the program allows editing; a flexible one from its minimum.
    const fixed = fixedNewSaleAmount(program);
    const typed = input.amountPaid === undefined || String(input.amountPaid) === "" ? Number(row.amount_paid ?? fixed) : Number(input.amountPaid);
    const amount = Math.round(typed * 100) / 100;
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter the amount paid.");
    if (program.flexible && Math.round(amount * 100) < Math.round(fixed * 100)) throw new Error(`${program.name} needs at least ${formatPesoShort(fixed)} (the minimum monthly payment).`);
    if (!program.flexible && !program.newSaleAmountEditable && Math.round(amount * 100) !== Math.round(fixed * 100)) throw new Error(`${program.name} has a fixed New Sale amount of ${formatPesoShort(fixed)}. Allow editing in Programs if the paper shows another amount.`);
    if (!account.doi || account.doi > today) throw new Error(`The account's DOI (${account.doi || "none"}) must be set and not in the future; fix it with Fix coverage first.`);
    const dateRemitted = text(input.dateRemitted) || account.doi;
    if (!validDate(dateRemitted) || dateRemitted < account.doi || dateRemitted > today) throw new Error(`The Date Remitted must be on or after the DOI (${showDate(account.doi)}) and not in the future.`);
    const mas = text(input.mas) || account.mas;

    const id = `SALE-FIX-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    await tx.insert(sales).values({
      sale_id: id, date_created: row.date_created ?? `${account.doi}T00:00:00+08:00`, branch: account.branch, mas, date_remitted: dateRemitted,
      member_number: account.memberNumber, surname: person.surname, first_name: person.first_name, middle_name: person.middle_name, name_extension: person.name_extension,
      birthdate: person.birthdate, birthplace: person.birthplace, gender: person.gender, age: person.age, civil_status: person.civil_status, member_contact: person.member_contact,
      address: person.address, claimant_name: person.claimant_name, claimant_contact: person.claimant_contact, claimant_same_address: person.claimant_same_address, claimant_address: person.claimant_address,
      program_id: account.programId, doi: account.doi, doi_time: row.doi_time, payment_method: text(row.remittance_method) || "Cash",
      registration_fee: program.registrationFeeRequired, registration_amount: program.registrationFeeRequired ? program.registrationAmount : 0, amount_paid: amount,
      notes: row.program_terms, application_no: applicationNo, remittance_status: "Remitted", accountable_employee_id: row.mas_employee_id,
      backdate_reason: `Inserted by Member Corrections: ${text(reason).slice(0, 200)}`,
    });
    const priced = await repriceSales(tx, [id]);
    // The status is stored again only when the New Sale changes it (what it paid counts toward a flexible program's
    // payoff). Otherwise it is left as it is: it comes from the DOI and the receipts, and the nightly sync keeps it current.
    const payments = data.payments.filter((payment) => payment.enrollmentId === account.id);
    const after = (await loadAccountData({ enrollmentIds: [account.id], includeDeactivated: true }, tx)).accounts[0];
    const stateOf = (item: LoadedAccount) => { try { return accountState(item, payments, today).status; } catch { return ""; } };
    const was = stateOf(account), now = after ? stateOf(after) : "";
    const statuses: StatusLine[] = [];
    if (created) {
      // A new account is stored with the status the account rules give it from its DOI (NS until a payment is due).
      if (now && now !== "NS") await tx.update(memberPrograms).set({ account_status: now }).where(eq(memberPrograms.enrollment_id, account.id));
      statuses.push({ account: account.id, program: account.programName, before: "(new account)", after: now || "NS" });
    } else if (was && now && was !== now) {
      await tx.update(memberPrograms).set({ account_status: now }).where(eq(memberPrograms.enrollment_id, account.id));
      statuses.push({ account: account.id, program: account.programName, before: account.storedStatus || was, after: now });
    }
    const [saved] = await tx.select({ incentive: sales.mas_incentive, share: sales.remittance_amount }).from(sales).where(eq(sales.sale_id, id));
    return {
      summary: created
        ? `New ${account.programName} account ${account.id} of ${account.memberNumber} (DOI ${showDate(account.doi)}, ${account.branch}, MAS ${account.mas}) with New Sale ${id} (application ${applicationNo}, ${formatPesoShort(amount)}, remitted ${showDate(dateRemitted)}); status ${statuses[0].after}.`
        : `New Sale ${id} (application ${applicationNo}, ${formatPesoShort(amount)}, DOI ${showDate(account.doi)}, remitted ${showDate(dateRemitted)}) inserted on ${account.programName} account ${account.id} of ${account.memberNumber}${payments.length ? ` (${payments.length} receipt(s), NOPs unchanged)` : ""}${statuses.length ? `; status ${statuses[0].before} → ${statuses[0].after}` : ""}.`,
      receipts: [], statuses,
      notes: [
        created
          ? "The account and its New Sale are saved as already remitted (no slip, no encoder), like the New Sales copied from the old system, so they do not enter Clearing, Remittances or a clerk's report. Its receipts can be added with Insert missing receipt."
          : `Saved as already remitted (no slip, no encoder), like the New Sales copied from the old system, so it does not enter Clearing, Remittances or a clerk's report. The account's NOPs do not change${statuses.length ? "; what the New Sale paid changes its status" : ", nor its status"}.`,
        priced.repriced ? `MAS incentive ${formatPesoShort(Number(saved?.incentive ?? 0))}, company share ${formatPesoShort(Number(saved?.share ?? 0))}, from the program.` : "No incentive was worked out (the program's New Sale incentive gives none).",
        `Member details are copied from ${account.memberNumber}; the branch, MAS (${mas}), DOI and payment method from the account.`,
        ...(created?.note ? [created.note] : []),
      ],
      recordId: id,
      before: { account: created ? null : account.id, newSale: null, ...(statuses.length ? { status: statuses[0].before } : {}) },
      after: { ...(created ? { account: account.id, program: account.programName, doi: account.doi, branch: account.branch } : {}), sale: id, applicationNo, amount, dateRemitted, mas, ...(statuses.length ? { status: statuses[0].after } : {}) },
    };
  }
}

// ---------------------------------------------------------------- 7. add a member who already has a record

export type AddMemberInput = Omit<InsertSaleInput, "enrollmentId" | "memberId"> & {
  person: {
    surname: string; firstName: string; middleName?: string; nameExtension?: string; birthdate: string; birthplace?: string; gender?: string; civilStatus?: string;
    contact?: string; address?: string; claimantName?: string; claimantContact?: string; claimantAddress?: string;
  };
  /** The member's PH number from the paper or old-system record; blank gives a new one. */
  memberNumber?: string;
};

/**
 * Adds a member who is missing from the system but already has a record (owner, December 1, 2026: "there is no
 * feature that lets me add member; put it in the member corrections"), for example a member on paper or in the old
 * system who was never encoded. The member is created with their details and their first account (program, DOI,
 * branch, MAS) and its New Sale, saved as already remitted like Insert New Sale (newSaleWork), so nothing enters
 * Clearing, Remittances or a clerk's report. Their receipts are then added with Insert missing receipt and more
 * programs with Insert New Sale. Refused when the PH number is taken or a member with the same name and birthdate
 * is already on record (that is the same person: use Insert New Sale on them).
 */
export function addMember(input: AddMemberInput, reason: string, apply: boolean) {
  return run("Add member", reason, apply, async (tx) => {
    const today = manilaNow().date;
    const person = input.person ?? { surname: "", firstName: "", birthdate: "" };
    const upper = (value: unknown) => text(value).replace(/\s+/g, " ").toUpperCase();
    const surname = upper(person.surname), firstName = upper(person.firstName), birthdate = text(person.birthdate);
    if (!surname || !firstName) throw new Error("Enter the member's surname and first name.");
    if (!validDate(birthdate) || birthdate > today) throw new Error("Enter the member's birthdate (a valid date, not in the future).");
    const gender = text(person.gender), civilStatus = text(person.civilStatus);
    if (gender && !["Female", "Male"].includes(gender)) throw new Error("Choose Female or Male, or leave Sex blank.");
    const [same] = await tx.select({ number: members.member_number }).from(members)
      .where(and(sql`lower(${members.surname}) = ${surname.toLowerCase()}`, sql`lower(${members.first_name}) = ${firstName.toLowerCase()}`, eq(members.birthdate, birthdate))).limit(1);
    if (same) throw new Error(`${surname}, ${firstName} born ${showDate(birthdate)} is already member ${same.number}. Open that member and use Insert New Sale to add a program.`);
    let memberNumber = upper(input.memberNumber);
    if (memberNumber) {
      if (memberNumber.length > 40) throw new Error("The PH number is too long.");
      const [taken] = await tx.select({ id: members.member_id }).from(members).where(sql`lower(${members.member_number}) = ${memberNumber.toLowerCase()}`).limit(1);
      if (taken) throw new Error(`PH number ${memberNumber} is already another member's. Leave it blank for a new number, or open that member.`);
    } else memberNumber = await freeMemberNumber(tx);

    const memberId = `MEM-${Date.now()}-ADD${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    const claimantAddress = text(person.claimantAddress);
    await tx.insert(members).values({
      member_id: memberId, member_number: memberNumber, surname, first_name: firstName, middle_name: upper(person.middleName) || null, name_extension: upper(person.nameExtension) || null,
      birthdate, birthplace: text(person.birthplace) || null, gender: gender || null, age: ageOn(birthdate, today), civil_status: civilStatus || null, member_contact: text(person.contact) || null,
      address: text(person.address) || null, claimant_name: upper(person.claimantName) || null, claimant_contact: text(person.claimantContact) || null,
      claimant_same_address: !claimantAddress && Boolean(text(person.claimantName)), claimant_address: claimantAddress || null, status: "Active",
    });
    // The first account and its New Sale, exactly as Insert New Sale makes a new account (age rule, branch, MAS, amount, application number).
    const sale = await newSaleWork(tx, { ...input, memberId }, reason);
    return {
      ...sale,
      summary: `New member ${memberNumber} ${surname}, ${firstName} (born ${showDate(birthdate)}). ${sale.summary}`,
      notes: [...sale.notes, "After saving, the new member opens here: add their receipts with Insert missing receipt, other programs with Insert New Sale, and beneficiaries in Members."],
      recordId: memberId, memberId,
      before: { member: null },
      after: { member: memberId, memberNumber, surname, firstName, birthdate, ...(sale.after as object) },
    };
  });
}
