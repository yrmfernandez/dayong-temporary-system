import { isSalaryDeduction } from "@/lib/salary-deduction";
import { refuseOnDayOff } from "@/lib/day-off";
import { batchPaidBy } from "@/lib/remittance-methods";
import { applyPendingCash, pendingCashAsked } from "@/lib/pending-cash";
import { clearingProblem, dateRemittedReasonProblem, pickedClearingProblem, releaseSubmissionClearing, waitingBatchProblem } from "@/lib/clearing";
import { normalizeOrNumber, orNumberProblem } from "@/lib/or-number";
import { submitCashAfterSave } from "@/lib/remittance-workflow";
import { createReadableId } from "@/lib/readable-id";
import { manilaNow } from "@/lib/remittance-deadline";
import { cashCountNote, cashCountsProblem, cashCountTotal, checkBackdate, controlTotalProblem, expectedCash, lateCheckDay, lateEntryReason, PAYMENT_REFERENCE_MAX, paymentReferenceProblem, type VarianceRow } from "@/lib/entry-controls";
import { recordBatchTransfer } from "@/lib/clerk-cash";
import { recordTurnoverVariance, TURNOVER_NOTE_MAX, varianceLabel } from "@/lib/turnover-variance";
import { loadWorkCalendar } from "@/lib/work-calendar";
import { blockingDateProblem } from "@/lib/date-checks";
import { currentEncoder, getEncoder, withEncoder } from "@/lib/encoder-context";
import { toCents } from "@/lib/money";
import { userWithPageAccess } from "@/lib/auth-server";
import { inTransaction, isUniqueViolation } from "@/lib/db";
import { loadAccountData, commitCollections, type NewCollection } from "@/lib/account-data";
import { accountState, COLLECTION_CHANNELS, incentiveRoleFor, validatePayment, type AccountPayment } from "@/lib/account-rules";
import { findActivePaymentMethod } from "@/lib/remittance-methods";
import { calculateRemittance, differentRateOf, noIncentiveReasonOf, tiersForBranch, withoutIncentive } from "@/lib/remittance";
import { getEmployees } from "@/lib/employees";
import { getBranches } from "@/lib/google-sheets-data";
import { entryKey, recordedOrNumbers } from "@/lib/duplicate-entries";
import { handoverForSave, settleHandover } from "@/lib/mas-handover";
import { markCollectionSubmissionSaved, reviewableCollectionSubmission, waitingSubmissionProblem } from "@/lib/collection-submissions";
import type { SessionUser } from "@/lib/auth";
import { validDate } from "@/lib/manila-date";
import { sameName } from "@/lib/match-keys";

/**
 * The same branch or MAS name, ignoring case and extra spaces: accounts keep the MAS as first encoded (e.g. "Nagliba,
 * Marissa") while the employee and the Clearing pick may be spelled "NAGLIBA, MARISSA" (owner, October 13, 2026).
 */

/** What the save says about the handover: still waiting for its other batches, or counted and matching. */
const handoverText = (settled: { waiting: number; variance: unknown } | null) => !settled ? "" : settled.waiting
  ? ` The handover is worked out when its other batch${settled.waiting === 1 ? " is" : "es are"} saved (${settled.waiting} still to save).`
  : " The handover matches: everything handed over is accounted for.";

export async function GET(request: Request) {
  if (!(await userWithPageAccess("/collections"))) return Response.json({ success: false, message: "You do not have access to Collections." }, { status: 403 });
  try {
    const { searchParams } = new URL(request.url);
    const data = await loadAccountData({ memberId: searchParams.get("memberId") ?? "" });
    // A DTO batch takes any account of the branch, whatever its MAS (owner, October 13, 2026).
    const dto = searchParams.get("dto") === "1";
    const matches = data.accounts.filter((a) => a.programId === searchParams.get("programId") && sameName(a.branch, searchParams.get("branch")) && (dto || sameName(a.mas, searchParams.get("mas"))));
    if (matches.length !== 1) return Response.json({ success: false, message: "A unique active program enrollment was not found. A program deactivated for this member, or any account of a member marked Deceased, takes no collections." }, { status: 404 });
    const account = matches[0];
    // A Returned batch open on the form: its own entries are left out, so the account starts where they start.
    const except = new Set((searchParams.get("except") ?? "").split(",").filter(Boolean));
    const history = data.payments.filter((p) => p.enrollmentId === account.id && !except.has(p.id)).sort((a, b) => b.nopTo - a.nopTo);
    return Response.json({ success: true, account: { ...account, ...accountState(account, history) }, history: history.map((p) => ({ ...p, memberId: account.memberId, programId: account.programId, monthOf: p.monthTo, nop: p.nopTo, amountCollected: p.amount })) });
  } catch (error) { return Response.json({ success: false, message: error instanceof Error ? error.message : "Unable to load account." }, { status: 500 }); }
}

export const POST = withEncoder(async (request: Request) => {
  // Day Off locks the day's entries (lib/day-off.ts).
  const dayOff = await refuseOnDayOff();
  if (dayOff) return dayOff;
  const user = await userWithPageAccess("/collections");
  if (!user) return Response.json({ success: false, message: "You do not have access to Collections." }, { status: 403 });
  return saveCollections(request, user);
});

async function saveCollections(request: Request, user: SessionUser) {
  let writing = false;
  try {
    const body = await request.json();
    const branch = String(body.branch ?? "").trim();
    /*
     * DTO batch (owner, October 13, 2026): the member paid at the office, often because their MAS resigned or is
     * inactive. The clerk who received the cash is accountable; there is no clearing (the clerk received it directly),
     * any account of the branch may be paid whatever its MAS, the account keeps its MAS on record, and no incentive,
     * penalty or Fidelity applies.
     */
    const dto = body.dto === true;
    const clerk = currentEncoder();
    const mas = dto ? "" : String(body.mas ?? "").trim();
    const accountableEmployeeId = dto ? clerk?.employeeId ?? "" : String(body.accountableEmployeeId ?? "").trim();
    const dateRemitted = String(body.dateRemitted ?? "");
    const autoApproveRemittance = body.autoApproveRemittance === true;
    if (!branch || (!dto && !mas) || !accountableEmployeeId || !validDate(dateRemitted) || !Array.isArray(body.collections) || !body.collections.length) throw new Error(dto ? "Branch, Date Remitted and collections are required; DTO needs a signed-in employee." : "Branch, accountable Collector/MAS, Date Remitted, and collections are required.");
    if (dto && dateRemitted > manilaNow().date) throw new Error("The Date Remitted cannot be in the future.");
    const [employees, branches] = await Promise.all([getEmployees(), getBranches()]);
    const selectedBranch = branches.find((item) => item.name === branch && item.status === "active");
    const accountable = dto
      ? employees.find((employee) => employee.id === accountableEmployeeId && employee.status.toLowerCase() === "active")
      : employees.find((employee) => employee.id === accountableEmployeeId && employee.name === mas && employee.status.toLowerCase() === "active" && selectedBranch && employee.branchIds.includes(selectedBranch.id));
    if (!selectedBranch) throw new Error("Select an active branch.");
    if (!accountable) throw new Error(dto ? "DTO needs your own active employee record: you are accountable for the cash you received." : "Select an active accountable employee assigned to the selected branch.");
    // A batch the MAS submitted from the field (lib/collection-submissions.ts): it must be this branch's and MAS's and
    // still waiting; it is marked Saved in the same transaction below.
    // Kept on a DTO save too (November 20, 2026): dropping it left the batch waiting for good, as it could not be saved again.
    const submissionId = String(body.submissionId ?? "").trim();
    const submission = submissionId ? await reviewableCollectionSubmission(user, submissionId, selectedBranch.id, accountable.id, dto ? "" : String(body.clearingId ?? ""), { dto }) : null;
    let dateRemittedReason = "";
    // The clearing (handover) picked in From Clearing, kept on each row (two handovers a day, October 29, 2026).
    const clearingId = dto ? "" : String(body.clearingId ?? "").trim();
    if (!dto) {
      const pickedProblem = clearingId ? await pickedClearingProblem(clearingId, accountable.id, selectedBranch.name, dateRemitted, "Collections") : "";
      if (pickedProblem) throw new Error(pickedProblem);
      // Encoding follows Clearing: the accountable person must be cleared for this branch on the Date Remitted.
      const notCleared = await clearingProblem(accountable.id, accountable.name, selectedBranch.name, dateRemitted, "Collections");
      if (notCleared) throw new Error(notCleared);
      // No second batch while one for the same person and day is waiting for approval (double entries; lib/clearing.ts).
      // A MAS batch is exempt: it is saved once, and two of them can share a handover (owner, November 4, 2026).
      const waiting = submission ? "" : await waitingBatchProblem(accountable.id, accountable.name, selectedBranch.name, dateRemitted, "Collections", clearingId);
      if (waiting) throw new Error(waiting);
      // A Date Remitted moved off the clearing day (encoding delayed by meetings and the like) needs a reason, kept on each row.
      dateRemittedReason = String(body.dateRemittedReason ?? "").trim().slice(0, 300);
      const reasonProblem = await dateRemittedReasonProblem(accountable.id, selectedBranch.name, dateRemitted, dateRemittedReason, "Collections");
      if (reasonProblem) throw new Error(reasonProblem);
    }
    // Batch-level details: who brought the payments in and how the MAS remitted them.
    const collectedBy = dto ? "DTO" : String(body.collectedBy ?? "").trim();
    // ORC, outright commission (owner, October 13, 2026): set per Collector batch; the Collector earns half of the MAS incentive.
    const orc = !dto && body.orc === true;
    if (orc && collectedBy !== "Collector") throw new Error("ORC (outright commission) applies only when the batch is collected by a Collector.");
    if (!(COLLECTION_CHANNELS as readonly string[]).includes(collectedBy)) throw new Error("Select whether the batch was collected by MAS, Collector, or DTO (Direct to Office).");
    /*
     * Whose members (owner, November 3, 2026): a Collector collects the members of a MAS of the branch, chosen as Members
     * of MAS (memberMas; the Collector themself for accounts assigned to them). The Collector stays accountable for the
     * cash; each payment keeps the account's MAS on record and as the original MAS. A From Clearing batch collected by
     * DTO may hold another MAS's members too (owner, November 11, 2026: a Collector's batch marked DTO).
     *
     * A batch a MAS submitted (lib/collection-submissions.ts) takes the clerk's choices of Collected by, whose members and
     * ORC (owner, November 11, 2026); only its MAS (the accountable person, checked above) stays.
     */
    const memberMas = collectedBy === "Collector" || collectedBy === "DTO" ? String(body.memberMas ?? "").trim() || mas : mas;
    const originalMas = collectedBy === "Collector" || (collectedBy === "DTO" && !sameName(memberMas, mas)) ? memberMas : "";
    // Counted at Mark remitted (lib/mas-handover.ts, from December 1, 2026): the handover gives the method and reference,
    // and its short or over is worked out once, when its last batch is saved; no cash count or turnover total here.
    const handover = clearingId ? await handoverForSave(clearingId) : null;
    const paymentMethod = await findActivePaymentMethod(handover ? handover.method : String(body.paymentMethod ?? ""));
    const paymentReference = handover ? handover.reference : String(body.paymentReference ?? "").trim();
    // Required again when the method is not cash (owner, November 27, 2026; optional from October 8): it is the remarks
    // of the batch's Bank Deposits record (lib/clerk-cash.ts recordBatchTransfer). Cash batches send none.
    const referenceProblem = paymentMethod.isCash ? (paymentReference.length > PAYMENT_REFERENCE_MAX ? `The payment reference must be ${PAYMENT_REFERENCE_MAX} characters or fewer.` : "") : paymentReferenceProblem(paymentReference, paymentMethod.name);
    if (referenceProblem) throw new Error(referenceProblem);
    // Salary deduction (owner, December 4, 2026): staff programs paid from their salary, encoded as DTO (lib/salary-deduction.ts).
    if (isSalaryDeduction(paymentMethod.name) && !dto) throw new Error("Salary deduction is for a DTO batch: the employee's own program paid from their salary. Choose Collected by: DTO.");
    // A remittance penalty is charged to the accountable MAS/Collector (paid from their own money), not to members.
    // It is added once to the batch's total remittance and stored on the batch's first Collection row.
    const penalty = Math.round((Number(body.penalty) || 0) * 100) / 100;
    const penaltyNote = String(body.penaltyNote ?? "").trim();
    if (!Number.isFinite(penalty) || penalty < 0) throw new Error("The penalty must be zero or a positive amount.");
    if (penalty > 0 && penaltyNote.length < 3) throw new Error("Explain what the penalty is for (at least 3 characters).");
    if (penaltyNote.length > 300) throw new Error("The penalty note must be 300 characters or fewer.");
    if (dto && penalty > 0) throw new Error("A DTO batch has no MAS to charge a penalty to.");
    // Fidelity: the accountable employee's own money handed over with this batch. It has no limit, leaves incentives
    // untouched, and is added to the batch's total remittance.
    const fidelity = Math.round((Number(body.fidelityAmount) || 0) * 100) / 100;
    if (!Number.isFinite(fidelity) || fidelity < 0) throw new Error("Fidelity must be zero or a positive amount.");
    if (dto && fidelity > 0) throw new Error("A DTO batch has no MAS whose Fidelity it could be.");
    if (autoApproveRemittance) {
      // Same rule as Remittances: anyone who can encode may confirm full physical cash; other methods are verified there.
      if (!paymentMethod.isCash) throw new Error(`${paymentMethod.name} payments are verified in Remittances before approval.`);
      // Approval needs a receipt photo, which can only be attached once the collections exist. The Collections form saves
      // the batch, attaches the photo, then approves through Remittances, so approving here would fail after saving.
      throw new Error("Receipt photos are required before a remittance is approved. Save the batch, attach the receipt photo, then approve it.");
    }
    const entries: Array<Record<string, unknown>> = body.collections;
    // Late OR dates skip Sundays and the branch's declared non-working days (lib/working-days.ts).
    const calendar = await loadWorkCalendar(selectedBranch.name);
    const saved = await inTransaction(async (tx) => {
      // The batch's accounts stay locked until it is saved: a concurrent batch for the same account, on any server, waits
      // and then validates against this batch's payments.
      const [data, recordedReceipts] = await Promise.all([
        loadAccountData({ memberPrograms: entries.map((entry) => ({ memberNumber: String(entry.memberNumber ?? "").trim(), programId: String(entry.programId ?? "") })) }, tx, { lock: true }),
        recordedOrNumbers(entries.map((entry) => entry.orNumber), tx),
      ]);
      const payments = [...data.payments];
      // Each OR Number is one receipt for one entry: reusing one, here or in an earlier batch, is a double entry.
      const batchReceipts = new Map<string, string>();
      const touched = new Map<string, typeof data.accounts[number]>();
      // Accounts with Waiver selected on an earlier receipt in this batch: their later receipts are not asked again
      // (owner, October 28, 2026) and are saved with the Waiver on record.
      const waived = new Set<string>();
      const rows: NewCollection[] = [];
      const timestamp = new Date().toISOString();
      const batchId = createReadableId("CBT");
      let grossCents = 0, remittanceCents = 0;
      const causeRows: VarianceRow[] = [];
      for (const entry of entries) {
        const matches = data.accounts.filter((a) => a.memberNumber === String(entry.memberNumber ?? "").trim() && a.programId === entry.programId);
        if (matches.length !== 1) throw new Error("A unique active program enrollment was not found. A program deactivated for this member, or any account of a member marked Deceased, takes no collections.");
        const account = matches[0];
        if (!sameName(account.branch, branch) || (!dto && !sameName(account.mas, memberMas))) throw new Error(`Collection for ${account.memberNumber} must use its assigned Branch${dto ? "" : collectedBy === "Collector" || originalMas ? ` and be a member of ${memberMas}` : " and MAS"}.`);
        // The payment keeps the account's MAS on record; in a DTO or Collector batch the cash is someone else's to account for.
        const accountMas = dto ? account.mas : memberMas;
        const input = {
          monthFrom: String(entry.monthFrom ?? ""), monthTo: String(entry.monthTo ?? ""), nopFrom: Number(entry.nopFrom), nopTo: Number(entry.nopTo), amount: Number(entry.amountCollected),
          orDate: String(entry.orDate ?? ""), orNumber: normalizeOrNumber(String(entry.orNumber ?? "")), waiver: String(entry.ifSuspended ?? ""),
          collectedByRole: collectedBy, originalMas,
        };
        if (!input.waiver && waived.has(account.id)) input.waiver = "Waiver";
        if (input.waiver === "Waiver") waived.add(account.id);
        // The OR number ends with the branch letter (lib/or-number.ts).
        const orProblem = orNumberProblem(input.orNumber);
        if (orProblem) throw new Error(`Collection for ${account.memberNumber}: ${orProblem}`);
        // Judged from the Date Remitted when it was changed with a reason, which already explains the late encoding.
        const ownReason = String(entry.backdateReason ?? "").trim().slice(0, 300);
        checkBackdate(input.orDate, ownReason, `Collection for ${account.memberNumber}`, lateCheckDay(dateRemitted, dateRemittedReason), calendar);
        const backdateReason = lateEntryReason(input.orDate, ownReason, dateRemittedReason, manilaNow().date, calendar);
        const dateProblem = blockingDateProblem({ receiptDate: input.orDate, dateRemitted, today: manilaNow().date });
        if (dateProblem) throw new Error(`Collection for ${account.memberNumber}: ${dateProblem}`);
        const receipt = entryKey(input.orNumber);
        const recorded = recordedReceipts.get(receipt);
        if (recorded) throw new Error(`OR Number ${input.orNumber} is already recorded (collection ${recorded.collectionId}${recorded.memberNumber ? ` for member ${recorded.memberNumber}` : ""}). Each OR Number is used once.`);
        if (receipt && batchReceipts.has(receipt)) throw new Error(`OR Number ${input.orNumber} is entered twice in this batch (${batchReceipts.get(receipt)} and ${account.memberNumber}). Each OR Number is used once.`);
        if (receipt) batchReceipts.set(receipt, account.memberNumber);
        // Named, so the clerk knows which of the batch's entries to fix (December 12, 2026: a 15-entry handover was
        // refused with only "Payment must begin with 2026-12", as an account had been paid since the form loaded it).
        try {
          validatePayment(account, payments, input);
        } catch (error) {
          throw new Error(`Collection for ${account.memberNumber} (${input.monthFrom}${input.monthTo !== input.monthFrom ? ` to ${input.monthTo}` : ""}): ${error instanceof Error ? error.message : "cannot be saved."}`);
        }
        // Reactivation is per entry: whoever collected earns only 10%; it cannot be in an ORC batch.
        const reactivation = entry.reactivation === "Yes";
        if (orc && reactivation) throw new Error(`Collection for ${account.memberNumber}: a reactivation cannot be in an ORC batch.`);
        // Different incentives (owner, November 6, 2026): ticked by the Entry Clerk on a MAS batch, with the incentive
        // typed on the collection (November 9, 2026), used in place of the usual MAS rate.
        const programTiers = data.incentives.filter((tier) => tier.programId === account.programId);
        const different = differentRateOf(entry.differentIncentive, entry.differentIncentiveType, entry.differentIncentiveAmount, `Collection for ${account.memberNumber}: Different incentives`);
        if (different && collectedBy !== "MAS") throw new Error(`Collection for ${account.memberNumber}: Different incentives apply only to a batch collected by MAS.`);
        const quote = calculateRemittance(account.basePay, tiersForBranch(programTiers, selectedBranch.id, different), incentiveRoleFor(collectedBy), input.nopFrom, input.nopTo, input.amount, account.flexible, account.maxMonthlyPayment, { orc, reactivation });
        // No incentive (owner, October 20, 2026): the collector earns nothing on this one; it is remitted whole. A DTO
        // batch earns no incentive anyway.
        const noIncentiveReason = dto ? "" : noIncentiveReasonOf(entry.noIncentive, entry.noIncentiveReason, `Collection for ${account.memberNumber}`);
        const kept = noIncentiveReason ? withoutIncentive(input.amount, quote.remittance) : { remittance: quote.remittance, forfeited: 0 };
        // Client totals are only a preview. Persist the authoritative server calculation.
        grossCents += Math.round(quote.gross * 100);
        remittanceCents += Math.round(kept.remittance * 100);
        causeRows.push({ label: `Member ${account.memberNumber}`, collected: input.amount, net: kept.remittance, months: input.nopTo - input.nopFrom + 1 });
        const id = createReadableId("COL");
        const payment: AccountPayment = { ...input, id, enrollmentId: account.id, dateRemitted, mas: accountMas };
        payments.push(payment);
        touched.set(account.id, account);
        // Penalty and Fidelity belong to the batch and are stored on its first row. forfeited_incentive is set at
        // remittance (or here, for No incentive); backdate_reason when the OR date is more than a day old; date_remitted is the batch's Date Remitted,
        // so the dates can be checked against each other later.
        const first = !rows.length;
        rows.push({
          collection_id: id, collection_batch_id: batchId, enrollment_id: account.id, member_id: account.memberId, member_number: account.memberNumber, program_id: account.programId,
          branch, mas: accountMas, or_number: input.orNumber, or_date: input.orDate, amount_collected: input.amount, month_from: input.monthFrom, month_to: input.monthTo,
          nop_from: input.nopFrom, nop_to: input.nopTo, reactivation: entry.reactivation === "Yes", transferred: entry.transferred === "Yes",
          suspended: input.waiver || null, original_mas: input.originalMas || null, status: "Posted", created_at: timestamp,
          collected_by_role: input.collectedByRole, remittance_amount: kept.remittance, forfeited_incentive: kept.forfeited > 0 ? kept.forfeited : null, no_incentive_reason: noIncentiveReason || null, different_incentive: Boolean(different), different_incentive_type: different?.type ?? null, different_incentive_amount: different?.amount ?? null, remittance_breakdown: quote.breakdown, remittance_status: "Outstanding",
          accountable_employee_id: accountableEmployeeId, accountable_name: dto ? accountable.name : mas, accountable_role: dto ? "DTO" : "MAS", remittance_method: paymentMethod.name, payment_reference: paymentReference || null,
          penalty_amount: first && penalty > 0 ? penalty : null, penalty_note: first && penalty > 0 ? penaltyNote : null, fidelity_amount: first && fidelity > 0 ? fidelity : null,
          backdate_reason: backdateReason || null, date_remitted: dateRemitted, date_remitted_reason: dateRemittedReason || null,
          clearing_id: clearingId || null,
        });
      }
      // The batch's total remittance (server calculation, plus Fidelity) is compared with the net total on the turnover
      // sheet. Short or over still saves; the difference is recorded with the batch (lib/turnover-variance.ts).
      const totalRemittance = (remittanceCents + Math.round(fidelity * 100)) / 100;
      // Paid by for the Fidelity and penalty (owner, December 2, 2026; lib/payment-parts.ts): kept on the first row; each
      // part goes to cash or to Bank Deposits as a transfer of its own method and reference.
      const paidBy = await batchPaidBy(body, { method: paymentMethod, reference: paymentReference, remittance: remittanceCents / 100, fidelity, penalty, handover: Boolean(handover) });
      if (rows[0]) Object.assign(rows[0], { fidelity_paid_by: paidBy.fidelityPaidBy || null, fidelity_reference: paidBy.fidelityReference || null, penalty_paid_by: paidBy.penaltyPaidBy || null, penalty_reference: paidBy.penaltyReference || null });
      // Cash batch (owner, November 27, 2026): the cash counted, compared with total remittance + penalty; recorded as
      // control total = counted − penalty (lib/entry-controls.ts). A page opened before still sends the control total.
      // Counted by denomination (cashCount): the total is worked out from the pieces, not taken from the page.
      const cashCount = !handover && paymentMethod.isCash && (body.cashCount !== undefined || body.cashCounted !== undefined);
      const countsProblem = cashCount && body.cashCount !== undefined ? cashCountsProblem(body.cashCount) : "";
      if (countsProblem) throw new Error(countsProblem);
      const counted = body.cashCount !== undefined ? cashCountTotal(body.cashCount) : Number(body.cashCounted);
      // Pending cash of this MAS the clerk already holds (owner, December 2, 2026; lib/pending-cash.ts): that part of the
      // batch is not counted again, so the cash counted is compared with the rest. Checked and linked after the save below.
      const pendingAsked = cashCount && !dto ? pendingCashAsked(body.pendingCash) : 0;
      // Bank or e-wallet pending of this MAS (owner, December 3, 2026): money already in the bank for these entries.
      const bankPendingAsked = !handover && !cashCount && !paymentMethod.isCash && !dto ? pendingCashAsked(body.pendingCash) : 0;
      // A cash batch counts only its cash parts: Fidelity or penalty paid by GCash or bank is not in the cash.
      const expectedNow = (toCents(expectedCash(totalRemittance, penalty) ?? 0) - toCents(pendingAsked) - toCents(paidBy.split.nonCashExtras)) / 100;
      const controlProblem = handover ? "" : cashCount ? controlTotalProblem(counted, expectedNow, true, pendingAsked > 0) : controlTotalProblem(body.controlTotal, totalRemittance);
      if (controlProblem) throw new Error(controlProblem);
      const controlNote = String(body.controlTotalNote ?? "").trim();
      if (controlNote.length > TURNOVER_NOTE_MAX) throw new Error(`The turnover note must be ${TURNOVER_NOTE_MAX} characters or fewer.`);
      // An account in a MAS batch still waiting is saved through that batch, or the batch stays waiting for good.
      const inWaitingBatch = await waitingSubmissionProblem([...touched.values()].map((account) => ({ enrollmentId: account.id, label: `Member ${account.memberNumber}` })), submissionId);
      if (inWaitingBatch) throw new Error(inWaitingBatch);
      writing = true;
      await commitCollections(tx, rows, [...touched.values()], payments);
      const ids = rows.map((row) => row.collection_id);
      // submissionCount: the members on the batch when the clerk opened it; the MAS may have added more today since.
      if (submissionId) await markCollectionSubmissionSaved(submissionId, ids, body.submissionCount);
      // A bank or e-wallet batch is recorded in Bank Deposits (non-cash) with its MAS and reference, from December 1, 2026,
      // with its Fidelity and penalty: they come with the transfer, not as cash (owner, December 2, 2026).
      const pendingUsed = pendingAsked > 0 || bankPendingAsked > 0 ? await applyPendingCash({ employeeId: getEncoder().employeeId, branch: selectedBranch.name, masEmployeeId: accountable.id, batch: "Collections", entryIds: ids, applied: body.pendingCash, batchTotal: totalRemittance, cash: pendingAsked > 0 }) : { total: 0, note: "" };
      // The bank or e-wallet pending taken is already in Bank Deposits (its line's record or its handover's): left out here.
      let held = bankPendingAsked > 0 ? toCents(pendingUsed.total) : 0;
      if (!handover) for (const transfer of paidBy.split.transfers) {
        const off = Math.min(held, toCents(transfer.amount)); held -= off;
        if (toCents(transfer.amount) - off > 0) await recordBatchTransfer({ kind: "Collections", branch: selectedBranch.name, mas: accountable.name, method: transfer.method, reference: transfer.reference, amount: (toCents(transfer.amount) - off) / 100, entryIds: [batchId], parts: transfer.parts });
      }
      if (handover) {
        const settled = await settleHandover({ clearingId, kind: "Collections", entryIds: ids, batchTotal: totalRemittance, branch: selectedBranch.name, mas: accountable.name, accountableEmployeeId: accountable.id, dateRemitted });
        return { ids, grossCents, variance: settled?.variance ?? null, cashCount: false, handover: settled };
      }
      const variance = await recordTurnoverVariance({ kind: "Collections", entryIds: ids, branch: selectedBranch.name, mas: accountable.name, accountableEmployeeId: accountable.id, dateRemitted, controlTotal: cashCount ? (toCents(totalRemittance) + toCents(counted || 0) - toCents(expectedNow)) / 100 : Math.round(Number(body.controlTotal) * 100) / 100, systemTotal: totalRemittance, note: cashCount ? [cashCountNote(counted || 0, penalty, controlNote, body.cashCount), pendingUsed.note].filter(Boolean).join(" | ") : [controlNote, pendingUsed.note].filter(Boolean).join(" | "), context: { fidelity, penalty, cash: cashCount, controlTotal: cashCount ? undefined : Number(body.controlTotal), rows: causeRows } });
      return { ids, grossCents, variance, cashCount, handover: null };
    });
    // Saved as DTO, the batch's Mark remitted clearing (the MAS's handover) gets no entries: removed, as nothing is encoded under it.
    if (submission && dto && submission.clearingId) await releaseSubmissionClearing(submission.clearingId, `MAS batch ${submission.id} was saved as DTO (${saved.ids.join(", ")}); nothing was encoded under this handover`);
    // Paid in cash: straight to Pending Approval (lib/entry-batches.ts); other methods wait for the receipt photo.
    const slips = await submitCashAfterSave(saved.ids);
    const varianceText = saved.variance ? ` ${saved.handover ? "Handover count" : saved.cashCount ? "Cash count" : "Turnover sheet"} ${varianceLabel(saved.variance.difference).toLowerCase()} (${saved.variance.id}); the slip goes to Discrepancy.` : handoverText(saved.handover);
    return Response.json({ success: true, collectionIds: saved.ids, slips, varianceId: saved.variance?.id, grossCollection: saved.grossCents / 100, message: `${saved.ids.length} collection(s) saved${penalty > 0 ? ` with a ${penalty.toLocaleString("en-PH", { style: "currency", currency: "PHP" })} penalty` : ""}.${varianceText} ${slips.length ? `Cash sent for approval: ${slips.join(", ")}.` : "Attach the receipt photo in My Entries to send them for approval."}` }, { status: 201 });
  } catch (error) {
    // Another save used the same OR Number at the same moment; the database's unique rule refused this one.
    if (isUniqueViolation(error, "collections_or_key_unique")) return Response.json({ success: false, message: "One of these OR Numbers was just recorded by another save. Each OR Number is used once; check the receipts and try again." }, { status: 409 });
    return Response.json({ success: false, message: error instanceof Error ? error.message : "Unable to save collections." }, { status: writing ? 500 : 400 });
  }
}
