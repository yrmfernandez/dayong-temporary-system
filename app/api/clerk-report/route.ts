import { refuseOnDayOff } from "@/lib/day-off";
import { canAccessPath } from "@/lib/access-control";
import { canManageUsers, getSessionUser } from "@/lib/auth-server";
import { buildClerkReport } from "@/lib/clerk-report";
import { payOwedShort } from "@/lib/owed-shorts";
import { asAuditPeriod, auditedEmployees, clerkAuditView, clerkItemDay, periodSpan, reportLockProblem, type AuditPeriod } from "@/lib/daily-audit";
import { getEmployees } from "@/lib/employees";
import { manilaNow } from "@/lib/remittance-deadline";
import { getReportRemarks } from "@/lib/report-remarks";
import { addDeposit, editDeposit, sameFinanceTurnover, saveCashBeg, saveReportNotes, voidDeposit } from "@/lib/clerk-cash";
import { formatDate } from "@/lib/date-format";
import { FINANCE_TURNOVER } from "@/lib/cash-turnover";
import { listCashCounts, recordCashCount } from "@/lib/cash-position";
import { depositDayProblem } from "@/lib/deposit-day";
import { addPendingCash, alreadyEncodedHint, closePendingCash, editPendingCash, linkPendingToBatch, voidPendingCash } from "@/lib/pending-cash";
import { withEncoder } from "@/lib/encoder-context";
import { createExpense, deleteExpense, editExpense } from "@/lib/finance-data";
import { getBranches } from "@/lib/google-sheets-data";
import { expensePhotoIds, expensePhotosFrom, saveExpensePhotos } from "@/lib/receipt-photos";
import { createFidelitySlip, editFidelitySlip, voidFidelitySlip } from "@/lib/remittance-workflow";
import { changeReturnedWeekly, clerkPeriods, isPeriodKind, periodView, resubmitPeriod, submitPeriod } from "@/lib/report-periods";

const text = (value: unknown) => String(value ?? "").trim();
const same = (a: unknown, b: unknown) => text(a).toLowerCase() === text(b).toLowerCase();

/**
 * Reports are per branch (owner, October 13, 2026): a clerk assigned to several branches gets each branch's report.
 * The branches a clerk can choose are their primary branch and the branches they are assigned to in Employees (owner:
 * only the assigned ones; entries encoded for another branch show under All branches).
 */
async function clerkBranches(employeeId: string) {
  const [employees, branches] = await Promise.all([getEmployees(), getBranches()]);
  const employee = employees.find((item) => item.id === employeeId);
  const assigned = branches.filter((branch) => employee?.clerkBranchIds.includes(branch.id)).map((branch) => branch.name);
  const names = [...new Map([employee?.branch ?? "", ...assigned].map(text).filter(Boolean).map((name) => [name.toLowerCase(), name])).values()];
  return { primary: employee?.branch ?? "", names, active: branches.filter((branch) => branch.status === "active").map((branch) => branch.name) };
}

/** Active employees assigned to the branch (every active employee when no branch), for a Fidelity entry's MAS. */
async function masChoices(branchName: string) {
  const [employees, branches] = await Promise.all([getEmployees(), getBranches()]);
  const branch = branches.find((item) => same(item.name, branchName));
  return employees.filter((employee) => employee.status.toLowerCase() === "active" && (!branch || employee.branchIds.includes(branch.id)))
    .map((employee) => ({ id: employee.id, name: employee.name })).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Who in Finance can receive cash remitted to Finance (owner, December 1, 2026: "it should be employee list that have the
 * finance role"): active employees with an operational role named Finance (any role with "finance" in its name).
 */
async function financeChoices() {
  return (await getEmployees()).filter((employee) => employee.status.toLowerCase() === "active" && employee.roles.some((role) => /finance/i.test(role)))
    .map((employee) => ({ id: employee.id, name: employee.name })).sort((a, b) => a.name.localeCompare(b.name));
}

/** Refuses cash remitted to Finance whose receiver is not an active Finance employee. */
async function assertFinanceReceiver(body: Record<string, unknown>) {
  if (text(body.transferType) !== FINANCE_TURNOVER) return;
  const choices = await financeChoices();
  if (!choices.length) throw new Error("No active employee has the Finance role yet. Ask an Administrator to give the Finance role to the employees who receive the cash (Employees), then choose the one who received it.");
  if (!choices.some((choice) => same(choice.name, body.bankAccount))) throw new Error("Choose who in Finance received the cash from the list (employees with the Finance role).");
}

/**
 * An Entry Clerk's report (?kind=daily|weekly|monthly|yearly&date=YYYY-MM-DD). A clerk always gets their own. People
 * who review reports (Report Review or Audits access) may choose any Entry Clerk with ?employeeId=.
 * Weekly and monthly (owner, October 30, 2026; lib/report-periods.ts): the clerk's submitted report containing `date`,
 * or the one not submitted yet (&to= its last day, or the last weekly a monthly covers); `period` lists them.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !["/reports", "/admin-reports", "/audit"].some((path) => canAccessPath(user, path))) return Response.json({ success: false, message: "You do not have access to reports." }, { status: 403 });
  try {
    const params = new URL(request.url).searchParams;
    const kind = asAuditPeriod(params.get("kind"));
    const date = params.get("date")?.trim() || manilaNow().date;
    const canChoose = canAccessPath(user, "/admin-reports") || canAccessPath(user, "/audit");
    const clerks = canChoose ? await auditedEmployees() : [];
    const requested = canChoose ? params.get("employeeId")?.trim() || clerks[0]?.employeeId || user.employeeId : user.employeeId;
    const employee = clerks.find((clerk) => clerk.employeeId === requested) ?? (await getEmployees()).map((item) => ({ employeeId: item.id, name: item.name, branch: item.branch })).find((item) => item.employeeId === requested);
    const clerk = employee ?? { employeeId: user.employeeId, name: user.name };
    // ?branch=NAME for one branch, ?branch=all for every branch (Audits); by default the clerk's primary branch.
    const own = await clerkBranches(clerk.employeeId);
    const asked = params.get("branch")?.trim() ?? "";
    const branch = asked.toLowerCase() === "all" ? "" : asked || own.primary || own.names[0] || "";
    // &to=calendar (owner, November 26, 2026): any past calendar week or month, view only, whether or not the clerk
    // submitted it; the submitted reports are still listed for the picker.
    const calendar = isPeriodKind(kind) && params.get("to")?.trim() === "calendar";
    const period = !isPeriodKind(kind) ? null
      : calendar ? { kind, periods: await clerkPeriods(clerk.employeeId, kind), current: null, draft: null, span: periodSpan(kind, date), calendar: true }
      : await periodView(kind, clerk.employeeId, date, params.get("to")?.trim() ?? "");
    const report = await buildClerkReport(kind, period?.span.start ?? date, { ...clerk, branch: own.primary || ("branch" in clerk ? clerk.branch : "") }, branch, calendar ? undefined : period?.span);
    const branchChoices = [...new Map([...own.names, ...(branch ? [branch] : [])].map((name) => [name.toLowerCase(), name])).values()];
    // Remarks left on this clerk's report for the same period.
    const remarks = (await getReportRemarks(report.from, report.to)).filter((remark) => remark.scope === report.encoder.name);
    // Only the clerk records expenses, deposits and notes, on their own report.
    const isOwn = report.encoder.employeeId === user.employeeId;
    // The audit of this report, so the clerk knows it is approved and its findings (owner, October 27, 2026).
    const audit = await clerkAuditView(report.encoder.employeeId, kind, report.from);
    // The clerk's cash counts (lib/cash-position.ts), latest first, for the Cash count tab and its status.
    const cashCounts = (await listCashCounts(report.encoder.employeeId, 20)).filter((count) => !branch || count.branch.toLowerCase() === branch.toLowerCase());
    return Response.json({ success: true, report, period, remarks, canChoose, isOwn, audit, cashCounts, branch: branch || "all", branchChoices, masChoices: isOwn ? await masChoices(branch) : [], financeChoices: isOwn ? await financeChoices() : [], clerks: clerks.map((clerk) => ({ employeeId: clerk.employeeId, name: clerk.name, branch: clerk.branch })) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return Response.json({ success: false, message: error instanceof Error ? error.message : "Unable to build the report." }, { status: 400 });
  }
}

/**
 * The days a report action changes, for the audit lock: an expense falls on the day it is recorded (today, or the day an
 * existing one was recorded), a deposit or Fidelity slip on its date (both the old and the new date when edited), notes
 * and Cash Beg on their own period. "" when nothing locks the action.
 */
async function lockedBy(body: Record<string, unknown>, employeeId: string) {
  const days: Array<[string, AuditPeriod]> = [];
  const id = text(body.id), action = text(body.action);
  if (action === "add-expense") days.push([manilaNow().date, "daily"]);
  if (action === "edit-expense" || action === "delete-expense") days.push([await clerkItemDay("expense", id), "daily"]);
  if (action === "add-deposit" || action === "add-fidelity") days.push([text(body.date), "daily"]);
  if (action === "edit-deposit" || action === "edit-fidelity") days.push([text(body.date), "daily"]);
  if (["edit-deposit", "void-deposit"].includes(action)) days.push([await clerkItemDay("deposit", id), "daily"]);
  if (["edit-fidelity", "void-fidelity"].includes(action)) days.push([await clerkItemDay("fidelity", id), "daily"]);
  // Pending cash per MAS (lib/pending-cash.ts): on the day received; closing the rest falls on today.
  if (action === "add-pending") days.push([text(body.date), "daily"]);
  if (["edit-pending", "void-pending"].includes(action)) days.push([await clerkItemDay("pending", id), "daily"]);
  if (action === "close-pending") days.push([manilaNow().date, "daily"]);
  // A short paid later is in today's report (lib/owed-shorts.ts).
  if (action === "pay-owed-short") days.push([manilaNow().date, "daily"]);
  // link-pending: locked by the day of the batch it is linked to, checked in linkPendingToBatch (not the day received).
  if (action === "save-notes" || action === "save-cash-beg") {
    const kind = asAuditPeriod(body.kind);
    days.push([periodStart(kind, text(body.date)), kind]);
  }
  for (const [day, from] of days) {
    const problem = await reportLockProblem(employeeId, day, from);
    if (problem) return problem;
  }
  return "";
}

/** The first day of the report: a weekly's or monthly's is the date sent (report.from), the rest are calendar periods. */
const periodStart = (kind: AuditPeriod, date: string) => (isPeriodKind(kind) ? date : periodSpan(kind, date).start);

/**
 * What a clerk records on their own report: an expense (saved in Expenses for their branch, so Finance sees it), a
 * cash deposit to the bank, voiding a mistaken deposit, and the report's notes. Always for the signed-in clerk.
 */
export const POST = withEncoder(async (request: Request) => {
  // Day Off locks the day's entries (lib/day-off.ts).
  const dayOff = await refuseOnDayOff();
  if (dayOff) return dayOff;
  const user = await getSessionUser();
  if (!user || !canAccessPath(user, "/reports")) return Response.json({ success: false, message: "You do not have access to reports." }, { status: 403 });
  try {
    const body = await request.json() as Record<string, unknown>;
    const employees = await getEmployees();
    const me = employees.find((employee) => employee.id === user.employeeId);
    // The branch whose report the clerk is on: an active branch, else their primary branch.
    const { active } = await clerkBranches(user.employeeId);
    const chosen = active.find((name) => same(name, body.branch)) ?? "";
    const clerk = { employeeId: user.employeeId, name: me?.name || user.name, branch: chosen || me?.branch || "" };
    // An approved report is locked for the clerk until an Administrator allows editing it (lib/daily-audit.ts).
    const locked = await lockedBy(body, user.employeeId);
    if (locked) throw new Error(locked);
    switch (body.action) {
      // MAS paid now (owner, December 10, 2026; lib/owed-shorts.ts): a short the MAS owes, paid in cash, GCash or bank.
      case "pay-owed-short": {
        const paid = await payOwedShort(user, body);
        return Response.json({ success: true, message: paid.message });
      }
      // The cash the clerk holds for the branch, counted at the start of a day, for Finance to confirm (owner, November 24, 2026).
      case "add-cash-count": {
        if (!clerk.branch) throw new Error("Choose the branch of the report first.");
        const saved = await recordCashCount({ employeeId: clerk.employeeId, name: clerk.name }, { ...body, branch: clerk.branch }, manilaNow().date);
        return Response.json({ success: true, message: `Cash count ${saved.id} recorded for ${clerk.branch}. It starts your carried cash once Finance confirms it.` });
      }
      case "add-expense": {
        if (!clerk.branch) throw new Error("Choose the branch of the report, or ask an administrator to set your primary branch in Employees.");
        // At least one photo of the receipt (owner, October 21, 2026).
        const saved = await createExpense({ ...body, branch: clerk.branch, paidBy: "Cash on Hand", paymentMethod: "Cash" });
        return Response.json({ success: true, message: `Expense ${saved.id} saved with ${saved.photos} receipt photo${saved.photos === 1 ? "" : "s"}.` });
      }
      case "add-deposit": {
        const dayProblem = depositDayProblem(body);
        if (dayProblem) throw new Error(dayProblem);
        await assertFinanceReceiver(body);
        if (text(body.transferType) === FINANCE_TURNOVER && body.confirmed !== true) {
          const same = await sameFinanceTurnover(clerk, text(body.date), Math.round(Number(body.amount) * 100) / 100);
          if (same) return Response.json({ success: false, confirm: `₱${Number(body.amount).toLocaleString("en-PH", { minimumFractionDigits: 2 })} to Finance is already recorded for ${clerk.branch} on ${formatDate(same.date)} (${same.id}). The same cash is recorded once, on the day whose cash it is: if this is that cash, cancel and edit or void the other record. Save another turnover of the same amount?` }, { status: 409 });
        }
        const saved = await addDeposit(body, clerk);
        return Response.json({ success: true, message: `Deposit ${saved.id} saved.` });
      }
      // Fidelity handed in after the MAS's entries were encoded: its own slip, approved in Remittances (October 13, 2026).
      case "add-fidelity":
      case "edit-fidelity": {
        if (!clerk.branch) throw new Error("Choose the branch of the report.");
        const mas = employees.find((employee) => employee.id === text(body.masEmployeeId));
        if (!mas) throw new Error("Choose the MAS whose Fidelity this is.");
        const input = { masEmployeeId: mas.id, masName: mas.name, amount: Number(body.amount), date: text(body.date), remarks: text(body.remarks), paidBy: text(body.paidBy), reference: text(body.reference) };
        if (body.action === "add-fidelity") {
          const saved = await createFidelitySlip({ ...input, branch: clerk.branch });
          return Response.json({ success: true, message: `Fidelity ${saved.id} saved; it counts in ${mas.name}'s Fidelity once approved in Remittances.` });
        }
        await editFidelitySlip(text(body.id), input, { employeeId: user.employeeId, isAdmin: await canManageUsers() });
        return Response.json({ success: true, message: "Fidelity updated." });
      }
      case "void-fidelity":
        await voidFidelitySlip(text(body.id), text(body.reason), { employeeId: user.employeeId, isAdmin: await canManageUsers() });
        return Response.json({ success: true, message: "Fidelity voided." });
      case "edit-expense": {
        // More receipt photos may be added; an expense saved before photos were required gets one when it is edited.
        const id = text(body.id), photos = expensePhotosFrom(body.photos);
        if (!photos.length && !(await expensePhotoIds()).get(id)?.length) throw new Error("Attach a photo of the receipt.");
        await editExpense(id, body, { employeeId: user.employeeId, isAdmin: await canManageUsers() });
        await saveExpensePhotos(id, photos);
        return Response.json({ success: true, message: photos.length ? `Expense updated; ${photos.length} receipt photo${photos.length === 1 ? "" : "s"} added.` : "Expense updated." });
      }
      case "delete-expense":
        await deleteExpense(String(body.id ?? ""), String(body.reason ?? ""), { employeeId: user.employeeId, isAdmin: await canManageUsers() });
        return Response.json({ success: true, message: "Expense deleted." });
      case "edit-deposit": {
        const dayProblem = depositDayProblem(body);
        if (dayProblem) throw new Error(dayProblem);
        await assertFinanceReceiver(body);
        await editDeposit(String(body.id ?? ""), body, { employeeId: user.employeeId, isAdmin: await canManageUsers() });
        return Response.json({ success: true, message: "Deposit updated." });
      }
      case "void-deposit":
        await voidDeposit(String(body.id ?? ""), String(body.reason ?? ""), { employeeId: user.employeeId, isAdmin: await canManageUsers() });
        return Response.json({ success: true, message: "Deposit voided." });
      // Pending cash per MAS (owner, December 2, 2026; lib/pending-cash.ts).
      case "add-pending":
      case "edit-pending": {
        if (!clerk.branch) throw new Error("Choose the branch of the report.");
        const mas = employees.find((employee) => employee.id === text(body.masEmployeeId));
        if (!mas) throw new Error("Choose the MAS whose cash this is.");
        const input = { ...body, masEmployeeId: mas.id, masName: mas.name };
        if (body.action === "add-pending") {
          const dayProblem = depositDayProblem(body);
          if (dayProblem) throw new Error(dayProblem.replace(/deposit/gi, "pending cash"));
          const saved = await addPendingCash(input, clerk);
          const taken = saved.absorbed > 0 ? ` ₱${saved.absorbed.toLocaleString("en-PH", { minimumFractionDigits: 2 })} of it was counted as an over of ${mas.name}'s ${saved.nonCash ? "bank or e-wallet " : ""}handover that day, so the over went down by the same: it counts once.` : "";
          if (saved.nonCash) return Response.json({ success: true, message: `Pending ${text(body.paidBy)} ${saved.id} recorded for ${mas.name}: money in the bank for entries still to be encoded, with your bank or e-wallet receipts, not cash.${taken} The bank or e-wallet batch that encodes it takes it in its save bar.${await alreadyEncodedHint(saved.id)}` });
          const bank = saved.bankOver > 0 ? ` Note: ${mas.name}'s over of ₱${saved.bankOver.toLocaleString("en-PH", { minimumFractionDigits: 2 })} that day was paid by bank or e-wallet, so it is money in the bank, not cash. Pending cash is cash in your hands: if this money came by bank, void this line; the over stays with the bank receipts until those entries are encoded.` : "";
          return Response.json({ success: true, message: `Pending cash ${saved.id} recorded for ${mas.name}. It is in your cash on hand until encoded.${taken}${bank}${await alreadyEncodedHint(saved.id)}` });
        }
        await editPendingCash(text(body.id), input, { employeeId: user.employeeId, isAdmin: await canManageUsers() });
        return Response.json({ success: true, message: "Pending cash updated." });
      }
      case "void-pending":
        await voidPendingCash(text(body.id), text(body.reason), { employeeId: user.employeeId, isAdmin: await canManageUsers() });
        return Response.json({ success: true, message: "Pending cash voided." });
      // A line whose cash was encoded before it was recorded (owner, December 2, 2026).
      case "link-pending": {
        const linked = await linkPendingToBatch(text(body.id), { batchKey: body.batchKey, amount: body.amount }, { employeeId: user.employeeId, isAdmin: await canManageUsers() }, (day) => reportLockProblem(user.employeeId, day, "daily"));
        return Response.json({ success: true, message: `₱${linked.amount.toFixed(2)} of pending cash ${linked.id} marked encoded on ${linked.encodedOn}${linked.left > 0 ? `; ₱${linked.left.toFixed(2)} still pending` : ""}.` });
      }
      case "close-pending": {
        const closed = await closePendingCash(text(body.id), { kind: body.closeKind, reason: body.reason }, { employeeId: user.employeeId, isAdmin: await canManageUsers(), name: clerk.name });
        return Response.json({ success: true, message: `₱${closed.closed.toFixed(2)} of pending cash ${closed.id} closed; it leaves today's cash on hand.` });
      }
      case "save-notes": {
        const kind = asAuditPeriod(body.kind);
        await saveReportNotes(user.employeeId, kind, periodStart(kind, String(body.date ?? "")), body, chosen);
        return Response.json({ success: true, message: "Report notes saved." });
      }
      case "save-cash-beg": {
        // The clerk's own report only: the Cash Beg they received for this period, with the reason (lib/clerk-cash.ts).
        const kind = asAuditPeriod(body.kind);
        await saveCashBeg(user.employeeId, kind, periodStart(kind, String(body.date ?? "")), body, chosen);
        return Response.json({ success: true, message: body.cashBeg === "" || body.cashBeg === null ? "Cash Beg cleared." : "Cash Beg saved." });
      }
      // The clerk submits a weekly (up to the day chosen) or monthly (up to the weekly chosen), or a returned one again.
      case "submit-period": {
        const kind = asAuditPeriod(body.kind);
        if (!isPeriodKind(kind)) throw new Error("Only weekly and monthly reports are submitted.");
        const saved = await submitPeriod(kind, clerk, { from: text(body.from), to: text(body.to) });
        return Response.json({ success: true, ...saved, message: `${kind === "weekly" ? "Weekly" : "Monthly"} report submitted. It is locked until the audit approves it or returns it to you.` });
      }
      // A returned weekly: the clerk changes its From and To before submitting it again (November 12, 2026).
      case "change-period-dates": {
        if (asAuditPeriod(body.kind) !== "weekly") throw new Error("Only a returned weekly report has its days changed.");
        const saved = await changeReturnedWeekly(user.employeeId, text(body.date), { from: text(body.from), to: text(body.to) });
        return Response.json({ success: true, ...saved, message: "Days changed. Check the report, then submit it again." });
      }
      case "resubmit-period": {
        const kind = asAuditPeriod(body.kind);
        if (!isPeriodKind(kind)) throw new Error("Only weekly and monthly reports are submitted.");
        // A returned weekly is submitted with the days in its boxes: changed ones are saved first (November 12, 2026).
        let start = text(body.date);
        const from = text(body.from), to = text(body.to);
        if (kind === "weekly" && from && to) {
          const week = (await clerkPeriods(user.employeeId, "weekly")).find((item) => item.start === start);
          if (week && (week.start !== from || week.end !== to)) { await changeReturnedWeekly(user.employeeId, start, { from, to }); start = from; }
        }
        await resubmitPeriod(kind, user.employeeId, start);
        return Response.json({ success: true, message: start === text(body.date) ? "Report submitted again." : `Days changed and the report submitted again.` });
      }
      default:
        return Response.json({ success: false, message: "Unknown report action." }, { status: 400 });
    }
  } catch (error) {
    return Response.json({ success: false, message: error instanceof Error ? error.message : "Unable to save." }, { status: 400 });
  }
});
