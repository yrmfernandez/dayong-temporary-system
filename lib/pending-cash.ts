import { isSalaryDeduction } from "@/lib/salary-deduction";
import { and, asc, eq, inArray, lte, ne, sql } from "drizzle-orm";

import { currentDb, encodedBy, inTransaction, schema } from "@/lib/db";
import { CARRY_START } from "@/lib/cash-carry";
import { getEncoder } from "@/lib/encoder-context";
import { createReadableId } from "@/lib/readable-id";
import { manilaNow } from "@/lib/remittance-deadline";
import { validDate } from "@/lib/manila-date";
import { toCents } from "@/lib/money";

/**
 * Pending cash, per MAS (owner, December 2, 2026; mockup approved the same day; from CARRY_START).
 *
 * The cash a MAS handed to the Entry Clerk that is encoded on a later day. Before, the clerk typed one amount, "Pending
 * cash, to be encoded", on the report; nothing told when it was encoded, whether all of it was, or whose it was.
 *
 *   1. The clerk records a line on the report's Notes tab: the MAS, the amount, Collections / New Sales / Both, the day
 *      received (the report's day) and a note.
 *   2. A later Cash batch of that MAS saved by the same clerk for the same branch shows the open lines; the clerk says
 *      how much of the batch is that pending cash (filled in oldest first). The batch then expects only the rest as cash
 *      counted, so a batch with pending cash and new cash of the day works out the short or over on the new cash only.
 *      A batch may take part of a line (Partly encoded); the rest stays pending.
 *   3. The rest that will not be encoded is closed: returned to the MAS, typed wrong, or encoded elsewhere.
 *
 * Cash on hand: a report's pending cash is what is still pending at the end of its last day (it is real cash held). It
 * is not carried: the entries bring it in when encoded. A confirmed cash count holds the pending cash too, so the carry
 * from a count takes out the lines still pending at the count (lib/clerk-report.ts cashHeldAtStart).
 *
 * The lines belong to the clerk who recorded them (cash on hand is per clerk and branch). Not flagged in Exceptions or
 * Audits (owner, December 2, 2026: it is counted in their cash on hand, and may be remitted to Finance the same day).
 *
 * Paid by (owner, December 3, 2026: "what if Pending cash, to be encoded (per MAS) is also applies in non cash?"): a line
 * paid by bank or e-wallet, with its reference, is money in the bank for entries still to be encoded. It is never cash:
 * the report counts it with the bank or e-wallet receipts the day received and off when encoded, like cash pending in the
 * cash on hand. It takes only a bank or e-wallet over (a cash line only a cash over), and it is in Bank Deposits once: the
 * part a handover already recorded is not recorded again; the rest is the line's own non-cash record (deposit_id). A bank
 * or e-wallet batch that encodes it takes it in its save bar, and its own Bank Deposits record leaves that part out.
 */
const text = (value: unknown) => String(value ?? "").trim();
const round = (value: number) => Math.round(value * 100) / 100;
const branchKey = (value: unknown) => text(value).toLowerCase();
const { pending_cash: lines, pending_cash_uses: uses } = schema;

export const PENDING_KINDS = ["Collections", "New Sales", "Both"] as const;
export type PendingKind = (typeof PENDING_KINDS)[number];
export const CLOSE_KINDS = ["Returned to the MAS", "Typed wrong", "Encoded elsewhere"] as const;

export type PendingUse = { id: string; entryKind: string; entryIds: string[]; amount: number; appliedOn: string; by: string };
export type PendingLine = {
  id: string; employeeId: string; branch: string; masEmployeeId: string; masName: string; kind: PendingKind; amount: number; receivedOn: string; note: string;
  /** As of the day asked for: encoded by batches, closed, and still pending. */
  encoded: number; closed: number; left: number; status: "Not encoded" | "Partly encoded" | "Encoded" | "Closed";
  closeKind: string; closeReason: string; closedOn: string; uses: PendingUse[]; recordedBy: string;
  /** Paid by: "" is cash; otherwise the bank or e-wallet method, its reference, and the line's own Bank Deposits record. */
  paidBy: string; reference: string; cash: boolean; depositId: string;
};

/** The line as of the end of `day` (uses and a closing after it do not count yet). */
function lineAsOf(row: typeof lines.$inferSelect, rowUses: Array<typeof uses.$inferSelect>, day: string): PendingLine {
  const counted = rowUses.filter((use) => text(use.applied_on) <= day);
  const encoded = round(counted.reduce((total, use) => total + Number(use.amount), 0));
  const closed = row.closed_on && text(row.closed_on) <= day ? Number(row.closed_amount) || 0 : 0;
  const left = round(Number(row.amount) - encoded - closed);
  const status = left > 0 ? (encoded > 0 ? "Partly encoded" : "Not encoded") : closed > 0 ? "Closed" : "Encoded";
  return {
    id: row.pending_id, employeeId: row.employee_id, branch: row.branch, masEmployeeId: text(row.mas_employee_id), masName: row.mas_name,
    kind: (PENDING_KINDS as readonly string[]).includes(row.entry_kind) ? row.entry_kind as PendingKind : "Collections", amount: Number(row.amount),
    receivedOn: text(row.received_on), note: text(row.note), encoded, closed, left: Math.max(0, left), status,
    closeKind: closed ? text(row.close_kind) : "", closeReason: closed ? text(row.close_reason) : "", closedOn: closed ? text(row.closed_on) : "",
    uses: counted.map((use) => ({ id: use.use_id, entryKind: use.entry_kind, entryIds: use.entry_ids ?? [], amount: Number(use.amount), appliedOn: text(use.applied_on), by: text(use.encoded_by_name) })),
    recordedBy: text(row.encoded_by_name),
    paidBy: text(row.paid_by), reference: text(row.reference), cash: !text(row.paid_by), depositId: text(row.deposit_id),
  };
}

/** A clerk's lines (not voided) received on or before `day`, as of the end of `day`; `branch` "" = every branch. */
export async function pendingLines(employeeId: string, day: string, branch = ""): Promise<PendingLine[]> {
  let rows: Array<typeof lines.$inferSelect>;
  try {
    rows = await currentDb().select().from(lines)
      .where(and(eq(lines.employee_id, employeeId), ne(lines.status, "Voided"), lte(lines.received_on, day)))
      .orderBy(asc(lines.received_on), asc(lines.row_seq));
  } catch (error) {
    // Before migration 0064 reaches a database the reports still open, with no pending cash per MAS.
    if ((error as { code?: string; cause?: { code?: string } })?.code === "42P01" || (error as { cause?: { code?: string } })?.cause?.code === "42P01") return [];
    throw error;
  }
  const mine = rows.filter((row) => !branch || branchKey(row.branch) === branchKey(branch));
  if (!mine.length) return [];
  const used = await currentDb().select().from(uses).where(inArray(uses.pending_id, mine.map((row) => row.pending_id))).orderBy(asc(uses.applied_on), asc(uses.row_seq));
  return mine.map((row) => lineAsOf(row, used.filter((use) => use.pending_id === row.pending_id), day));
}

/**
 * Pending cash as cash flow (owner, December 2, 2026: CABALLERO, JENNY's Dec 2 report counted again the ₱2,078 she
 * received on Dec 1 and encoded on Dec 2, as her report has no confirmed cash count to carry from). The cash comes in
 * the day it is received; when it is encoded later the same amount is taken off, as the entries bring it in again;
 * closing the rest takes it out. So any report, carried or not, and a cash count (which holds the pending cash) agree.
 * `inRange(day)` says which days count; lines read as of the last day.
 */
export function pendingFlow(list: PendingLine[], inRange: (day: string) => boolean, branch = "", cash = true) {
  // Cash lines by default (the cash on hand); cash = false: the bank or e-wallet lines (the bank receipts).
  const mine = list.filter((line) => line.cash === cash && (!branch || branchKey(line.branch) === branchKey(branch)));
  const received = round(mine.filter((line) => inRange(line.receivedOn)).reduce((total, line) => total + line.amount, 0));
  const encoded = round(mine.reduce((total, line) => total + line.uses.filter((use) => inRange(use.appliedOn)).reduce((sum, use) => sum + use.amount, 0), 0));
  const closed = round(mine.filter((line) => line.closedOn && inRange(line.closedOn)).reduce((total, line) => total + line.closed, 0));
  return { received, encoded, closed, net: round(received - encoded - closed) };
}

/** The cash still pending at the end of a day, from lines read as of that day. */
export const pendingLeft = (list: PendingLine[], branch = "", cash = true) => round(list.filter((line) => line.cash === cash && (!branch || branchKey(line.branch) === branchKey(branch))).reduce((total, line) => total + line.left, 0));

function lineFields(input: Record<string, unknown>) {
  const amount = round(Number(input.amount));
  const masName = text(input.masName).slice(0, 150), masEmployeeId = text(input.masEmployeeId).slice(0, 60);
  const kind = text(input.kind) || "Collections";
  if (!masName) throw new Error("Choose the MAS whose cash this is.");
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter the amount received.");
  if (!(PENDING_KINDS as readonly string[]).includes(kind)) throw new Error("Choose Collections, New Sales or Both.");
  const paidBy = text(input.paidBy).slice(0, 60), reference = text(input.reference).slice(0, 100);
  const nonCash = Boolean(paidBy) && paidBy.toLowerCase() !== "cash";
  if (nonCash && !reference) throw new Error(`Enter the ${paidBy} reference no.`);
  return { mas_name: masName, mas_employee_id: masEmployeeId || null, entry_kind: kind, amount, note: text(input.note).slice(0, 300) || null, paid_by: nonCash ? paidBy : null, reference: nonCash ? reference : null };
}

/** Paid by must be an active bank or e-wallet method (Master Data); blank or Cash is cash. */
async function assertPaidBy(paidBy: string | null) {
  if (!paidBy) return;
  const { getPaymentMethods } = await import("@/lib/remittance-methods");
  const method = (await getPaymentMethods()).find((item) => item.status === "active" && item.name.toLowerCase() === paidBy.toLowerCase());
  if (!method) throw new Error(`Paid by: ${paidBy} is not an active remittance method.`);
  if (method.isCash) throw new Error(`Paid by: ${paidBy} is a cash method; leave Paid by on Cash.`);
  if (isSalaryDeduction(method.name)) throw new Error("Paid by: Salary deduction is not pending cash; encode those entries as a DTO batch paid by Salary deduction.");
}

/** The line's own Bank Deposits record (non-cash): made, changed or voided with the line. */
async function writeLineDeposit(row: { pending_id: string; deposit_id: string | null; received_on: string }, fields: ReturnType<typeof lineFields>, amount: number, clerk: { employeeId: string; name: string; branch: string }) {
  const { addDeposit } = await import("@/lib/clerk-cash");
  const depositsTable = schema.bank_deposits;
  if (row.deposit_id) await currentDb().update(depositsTable).set({ status: "Voided", void_reason: `Pending cash ${row.pending_id} changed` }).where(eq(depositsTable.deposit_id, row.deposit_id));
  let depositId: string | null = null;
  if (fields.paid_by && amount > 0) {
    const saved = await addDeposit({ date: text(row.received_on), amount, bankAccount: fields.paid_by, transferType: fields.paid_by, mas: fields.mas_name, remarks: `Ref ${fields.reference} · Pending cash ${row.pending_id}`, nonCash: true }, clerk);
    depositId = saved.id;
  }
  await currentDb().update(lines).set({ deposit_id: depositId }).where(eq(lines.pending_id, row.pending_id));
}

/**
 * Part of a bank or e-wallet line is in a handover's record (lib/mas-handover.ts settleHandover records every line of a
 * bank-only handover): its own record drops that part, voided when nothing is left.
 */
export async function releasePendingDeposit(pendingId: string, amount: number) {
  const [row] = await currentDb().select().from(lines).where(eq(lines.pending_id, pendingId)).for("update");
  if (!row?.deposit_id || !(amount > 0)) return;
  const depositsTable = schema.bank_deposits;
  const [deposit] = await currentDb().select().from(depositsTable).where(eq(depositsTable.deposit_id, row.deposit_id)).for("update");
  if (!deposit || deposit.status === "Voided") return;
  const left = round(Number(deposit.amount) - amount);
  await currentDb().update(depositsTable).set(left > 0 ? { amount: left } : { status: "Voided", void_reason: `In the handover's record (pending cash ${pendingId})` }).where(eq(depositsTable.deposit_id, row.deposit_id));
  if (left <= 0) await currentDb().update(lines).set({ deposit_id: null }).where(eq(lines.pending_id, pendingId));
}

/** Records a line on the clerk's report of `received_on` (from CARRY_START, not after today). */
export async function addPendingCash(input: Record<string, unknown>, clerk: { employeeId: string; name: string; branch: string }, today = manilaNow().date) {
  getEncoder();
  const fields = lineFields(input), receivedOn = text(input.date);
  await assertPaidBy(fields.paid_by);
  if (!text(clerk.branch)) throw new Error("Choose the branch of the report.");
  if (!validDate(receivedOn) || receivedOn < CARRY_START) throw new Error(`Pending cash per MAS is recorded from ${CARRY_START}.`);
  if (receivedOn > today) throw new Error("The day received cannot be after today.");
  const id = createReadableId("PND");
  // The MAS's over of that day already counted this money (owner, December 3, 2026): it is taken off the over, so it counts once.
  const { absorbPendingCash, openNonCashOver } = await import("@/lib/turnover-variance");
  const where = { clerkEmployeeId: clerk.employeeId, masEmployeeId: text(fields.mas_employee_id), branch: clerk.branch, day: receivedOn };
  const nonCash = Boolean(fields.paid_by);
  const { absorbed, bankOver } = await inTransaction(async (tx) => {
    await currentDb().insert(lines).values({ pending_id: id, employee_id: clerk.employeeId, employee_name: clerk.name, branch: clerk.branch, received_on: receivedOn, status: "Open", ...fields, ...encodedBy() });
    // A cash line takes a cash over, a bank or e-wallet line a bank or e-wallet over.
    const taken = await absorbPendingCash(tx, { pendingId: id, ...where, amount: fields.amount, nonCash });
    // Bank or e-wallet: in Bank Deposits once; what a handover's record already holds is not recorded again.
    if (nonCash) await writeLineDeposit({ pending_id: id, deposit_id: null, received_on: receivedOn }, fields, round(fields.amount - taken.inHandover), clerk);
    // A bank or e-wallet over that day is not this cash (owner, December 3, 2026): said in the message, not taken off.
    return { absorbed: taken.taken, bankOver: nonCash ? 0 : await openNonCashOver(tx, where) };
  });
  return { id, absorbed, bankOver, nonCash };
}

/** Refuses to void or change a line already taken off a short or over (absorbPendingCash), which would count it twice again. */
async function assertNotInVariance(id: string) {
  const { pendingInVariance } = await import("@/lib/turnover-variance");
  const variance = await pendingInVariance(currentDb(), id);
  if (variance) throw new Error(`This pending cash was taken off the over ${variance} (the money was in the MAS's handover). It can no longer be voided or changed here: encode it, or ask an Administrator to correct the over.`);
}

async function lockLine(id: string) {
  const [row] = await currentDb().select().from(lines).where(eq(lines.pending_id, text(id))).for("update");
  if (!row || row.status === "Voided") throw new Error("Pending cash not found.");
  return row;
}
async function usesOf(id: string) { return currentDb().select().from(uses).where(eq(uses.pending_id, id)); }
const owns = (row: typeof lines.$inferSelect, by: { employeeId: string; isAdmin: boolean }) => by.isAdmin || row.employee_id === by.employeeId;

/** Edits the MAS, amount, kind or note, while nothing of it is encoded or closed. */
export async function editPendingCash(id: string, input: Record<string, unknown>, by: { employeeId: string; isAdmin: boolean }) {
  getEncoder();
  const fields = lineFields(input);
  await assertPaidBy(fields.paid_by);
  await inTransaction(async () => {
    const row = await lockLine(id);
    if (!owns(row, by)) throw new Error("You can edit only pending cash you recorded.");
    if ((await usesOf(row.pending_id)).length || row.closed_on) throw new Error("Part of this pending cash is already encoded or closed: it can no longer be edited. Close the rest instead.");
    await assertNotInVariance(row.pending_id);
    await currentDb().update(lines).set(fields).where(eq(lines.pending_id, row.pending_id));
    // Its own Bank Deposits record follows (made, changed, or voided when it is cash now).
    if (row.deposit_id || fields.paid_by) await writeLineDeposit(row, fields, fields.amount, { employeeId: row.employee_id, name: text(row.employee_name), branch: row.branch });
  });
}

/** Voids a line recorded by mistake, while nothing of it is encoded or closed. */
export async function voidPendingCash(id: string, reason: string, by: { employeeId: string; isAdmin: boolean }) {
  getEncoder();
  if (text(reason).length < 3) throw new Error("Give the reason for voiding the pending cash.");
  await inTransaction(async () => {
    const row = await lockLine(id);
    if (!owns(row, by)) throw new Error("You can void only pending cash you recorded.");
    if ((await usesOf(row.pending_id)).length || row.closed_on) throw new Error("Part of this pending cash is already encoded or closed: it cannot be voided. Close the rest instead.");
    await assertNotInVariance(row.pending_id);
    await currentDb().update(lines).set({ status: "Voided", void_reason: text(reason).slice(0, 300) }).where(eq(lines.pending_id, row.pending_id));
    if (row.deposit_id) await currentDb().update(schema.bank_deposits).set({ status: "Voided", void_reason: `Pending cash ${row.pending_id} voided` }).where(eq(schema.bank_deposits.deposit_id, row.deposit_id));
  });
}

/** Closes the rest that will not be encoded, today: it leaves the cash on hand of today's report. */
export async function closePendingCash(id: string, input: { kind?: unknown; reason?: unknown }, by: { employeeId: string; isAdmin: boolean; name: string }, today = manilaNow().date) {
  getEncoder();
  const kind = text(input.kind), reason = text(input.reason);
  if (!(CLOSE_KINDS as readonly string[]).includes(kind)) throw new Error("Choose what happened to the rest: returned to the MAS, typed wrong, or encoded elsewhere.");
  if (reason.length < 3) throw new Error("Give the reason for closing the rest.");
  return inTransaction(async () => {
    const row = await lockLine(id);
    if (!owns(row, by)) throw new Error("You can close only pending cash you recorded.");
    if (row.closed_on) throw new Error("This pending cash is already closed.");
    const line = lineAsOf(row, await usesOf(row.pending_id), "9999-12-31");
    if (line.left <= 0) throw new Error("Nothing of this pending cash is left to close: it is all encoded.");
    await currentDb().update(lines).set({ closed_amount: line.left, close_kind: kind, close_reason: reason.slice(0, 300), closed_on: today, closed_by_name: by.name }).where(eq(lines.pending_id, row.pending_id));
    return { id: row.pending_id, closed: line.left };
  });
}

const kindFits = (lineKind: string, batch: "Collections" | "New Sales") => lineKind === "Both" || lineKind === batch;

/** The clerk's lines of a MAS for a branch with cash still pending now, oldest first, for a batch's save bar. */
export async function openPendingFor(employeeId: string, branch: string, masEmployeeId: string, batch: "Collections" | "New Sales", cash = true) {
  if (!text(masEmployeeId) || !text(branch)) return [];
  // A cash batch takes cash lines, a bank or e-wallet batch bank or e-wallet lines.
  return (await pendingLines(employeeId, "9999-12-31", branch)).filter((line) => line.cash === cash && line.masEmployeeId === text(masEmployeeId) && line.left > 0 && kindFits(line.kind, batch) && !line.closedOn);
}

/** How much of each line to take, oldest first, up to `total` (what the save bar fills in). */
export function fillOldestFirst(open: Array<{ id: string; left: number }>, total: number) {
  let rest = toCents(Math.max(0, total));
  return open.map((line) => { const take = Math.min(rest, toCents(line.left)); rest -= take; return { id: line.id, amount: take / 100 }; }).filter((item) => item.amount > 0);
}

/** The total pending cash a save asks to take (checked line by line when it is applied). */
export const pendingCashAsked = (applied: unknown) => round((Array.isArray(applied) ? applied : []).reduce((total: number, item) => {
  const amount = Number((item as { amount?: unknown })?.amount);
  return total + (Number.isFinite(amount) && amount > 0 ? amount : 0);
}, 0));

/**
 * Inside a Cash batch's save: links the pending cash the clerk said is in the batch. Each line must be the clerk's, for
 * the batch's branch and MAS and kind, with that much still pending; together no more than the batch's total
 * remittance. Locks the lines, so two saves cannot take the same cash. Returns the total taken and a note.
 */
export async function applyPendingCash(input: { employeeId: string; branch: string; masEmployeeId: string; batch: "Collections" | "New Sales"; entryIds: string[]; applied: unknown; batchTotal: number; today?: string; cash?: boolean }) {
  const cash = input.cash !== false;
  const wanted = (Array.isArray(input.applied) ? input.applied : [])
    .map((item) => ({ id: text((item as { id?: unknown })?.id), amount: round(Number((item as { amount?: unknown })?.amount)) }))
    .filter((item) => item.id && Number.isFinite(item.amount) && item.amount > 0);
  if (!wanted.length) return { total: 0, note: "" };
  if (new Set(wanted.map((item) => item.id)).size !== wanted.length) throw new Error("The same pending cash is listed twice.");
  const total = round(wanted.reduce((sum, item) => sum + item.amount, 0));
  if (toCents(total) > toCents(input.batchTotal)) throw new Error(`The pending cash taken (₱${total.toFixed(2)}) is more than the batch's total remittance (₱${input.batchTotal.toFixed(2)}).`);
  const today = input.today ?? manilaNow().date, parts: string[] = [];
  for (const item of wanted) {
    const row = await lockLine(item.id);
    if (row.employee_id !== input.employeeId) throw new Error(`Pending cash ${row.pending_id} was recorded by another clerk.`);
    if (branchKey(row.branch) !== branchKey(input.branch)) throw new Error(`Pending cash ${row.pending_id} is for ${row.branch}, not ${input.branch}.`);
    if (text(row.mas_employee_id) !== text(input.masEmployeeId)) throw new Error(`Pending cash ${row.pending_id} is ${row.mas_name}'s, not this batch's MAS.`);
    if (!kindFits(row.entry_kind, input.batch)) throw new Error(`Pending cash ${row.pending_id} is for ${row.entry_kind}, not ${input.batch}.`);
    if (row.closed_on) throw new Error(`Pending cash ${row.pending_id} is closed.`);
    if (!text(row.paid_by) !== cash) throw new Error(`Pending cash ${row.pending_id} is ${text(row.paid_by) || "cash"}: ${cash ? "a cash batch takes only cash pending" : "a bank or e-wallet batch takes only bank or e-wallet pending"}.`);
    const line = lineAsOf(row, await usesOf(row.pending_id), "9999-12-31");
    if (toCents(item.amount) > toCents(line.left)) throw new Error(`Only ₱${line.left.toFixed(2)} of pending cash ${row.pending_id} is still pending.`);
    await currentDb().insert(uses).values({ use_id: createReadableId("PNU"), pending_id: row.pending_id, entry_kind: input.batch, entry_ids: input.entryIds, amount: item.amount, applied_on: today, ...encodedBy() });
    parts.push(`₱${item.amount.toFixed(2)} of ${row.pending_id} (${row.received_on})`);
  }
  return { total, note: `Pending cash ${parts.join(", ")}` };
}

/**
 * Batches already encoded that may hold a line's cash (owner, December 2, 2026: CABALLERO, JENNY encoded SUYMAN,
 * NELSON's ₱2,078 at 13:35 and recorded it as pending cash at 15:38, so it stayed pending and was counted twice): the
 * clerk's batches of the line's MAS and branch encoded on or after the day received, of the line's kind, with how much
 * of each is not yet linked to pending cash. Collections by batch; New Sales by the save they were encoded in.
 */
export type EncodedBatch = { key: string; kind: "Collections" | "New Sales"; encodedOn: string; dateRemitted: string; entryIds: string[]; total: number; linked: number; free: number };
const rowsOf = <T,>(result: unknown): T[] => (Array.isArray(result) ? result : (result as { rows?: T[] }).rows ?? []) as T[];
async function batchesFor(row: typeof lines.$inferSelect): Promise<EncodedBatch[]> {
  const day = (column: string) => sql.raw(`((coalesce(${column})) at time zone 'Asia/Manila')::date`);
  const found: EncodedBatch[] = [];
  const add = (kind: EncodedBatch["kind"], list: Array<{ key: string; encoded_on: string; date_remitted: string; ids: string[]; total: number }>) => list.forEach((item) => found.push({ key: item.key, kind, encodedOn: text(item.encoded_on), dateRemitted: text(item.date_remitted), entryIds: item.ids ?? [], total: round(Number(item.total) || 0), linked: 0, free: 0 }));
  if (kindFits(row.entry_kind, "Collections")) add("Collections", rowsOf(await currentDb().execute(sql`
    select collection_batch_id as key, min(${day("encoded_at, created_at")})::text as encoded_on, max(date_remitted)::text as date_remitted, array_agg(collection_id order by collection_id) as ids,
      sum(coalesce(remittance_amount, 0) + coalesce(fidelity_amount, 0))::float8 as total
    from collections where encoded_by_employee_id = ${row.employee_id} and accountable_employee_id = ${text(row.mas_employee_id)} and lower(trim(coalesce(branch, ''))) = ${branchKey(row.branch)}
      and lower(coalesce(status, '')) = 'posted' and ${day("encoded_at, created_at")} >= ${row.received_on}::date and collection_batch_id is not null
    group by collection_batch_id order by 2, 1`)));
  if (kindFits(row.entry_kind, "New Sales")) add("New Sales", rowsOf(await currentDb().execute(sql`
    select coalesce(encoded_at, date_created)::text as key, min(${day("encoded_at, date_created")})::text as encoded_on, max(date_remitted)::text as date_remitted, array_agg(sale_id order by sale_id) as ids,
      sum(coalesce(remittance_amount, amount_paid, 0) + coalesce(fidelity_amount, 0))::float8 as total
    from sales where encoded_by_employee_id = ${row.employee_id} and accountable_employee_id = ${text(row.mas_employee_id)} and lower(trim(coalesce(branch, ''))) = ${branchKey(row.branch)}
      and ${day("encoded_at, date_created")} >= ${row.received_on}::date
    group by 1 order by 2, 1`)));
  if (!found.length) return [];
  const allIds = found.flatMap((batch) => batch.entryIds);
  const linked = rowsOf<{ entry_ids: string[]; amount: number }>(await currentDb().execute(sql`select entry_ids, amount::float8 as amount from pending_cash_uses where entry_ids ?| array[${sql.join(allIds.map((id) => sql`${id}`), sql`, `)}]::text[]`));
  return found.map((batch) => {
    const taken = round(linked.filter((use) => (use.entry_ids ?? []).some((id) => batch.entryIds.includes(id))).reduce((total, use) => total + Number(use.amount), 0));
    return { ...batch, linked: taken, free: round(Math.max(0, batch.total - taken)) };
  });
}

/** The batches a line may be linked to (the clerk's own line), with cash not yet linked. */
export async function encodedBatchesFor(id: string, by: { employeeId: string; isAdmin: boolean }) {
  const [row] = await currentDb().select().from(lines).where(eq(lines.pending_id, text(id)));
  if (!row || row.status === "Voided") throw new Error("Pending cash not found.");
  if (!owns(row, by)) throw new Error("You can see only pending cash you recorded.");
  return (await batchesFor(row)).filter((batch) => batch.free > 0);
}

/**
 * Links a line to a batch already encoded: that much of it was encoded on the batch's day (it leaves the pending cash
 * from that day's report). No more than still pending, nor than the batch's cash not yet linked.
 */
export async function linkPendingToBatch(id: string, input: { batchKey?: unknown; amount?: unknown }, by: { employeeId: string; isAdmin: boolean }, lockProblem?: (day: string) => Promise<string>) {
  getEncoder();
  return inTransaction(async () => {
    const row = await lockLine(id);
    if (!owns(row, by)) throw new Error("You can link only pending cash you recorded.");
    if (row.closed_on) throw new Error("This pending cash is closed.");
    const batch = (await batchesFor(row)).find((item) => item.key === text(input.batchKey));
    if (!batch) throw new Error(`That batch is not one of ${row.mas_name}'s batches you encoded on or after ${row.received_on}.`);
    if (batch.free <= 0) throw new Error("That batch is already all linked to pending cash.");
    // The link changes only the report of the day the batch was encoded (applied_on), not the day received (owner,
    // December 10, 2026: BARRIENTOS, RUTCHELYN's Dec 7 pending cash, encoded in a Dec 10 batch, was refused because Dec 7
    // is approved in the audit). So the audit lock is the batch's day.
    const locked = lockProblem ? await lockProblem(batch.encodedOn) : "";
    if (locked) throw new Error(locked);
    const line = lineAsOf(row, await usesOf(row.pending_id), "9999-12-31");
    const amount = round(Number(input.amount ?? Math.min(line.left, batch.free)));
    if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter how much of the pending cash this batch encoded.");
    if (toCents(amount) > toCents(line.left)) throw new Error(`Only ₱${line.left.toFixed(2)} of this pending cash is still pending.`);
    if (toCents(amount) > toCents(batch.free)) throw new Error(`Only ₱${batch.free.toFixed(2)} of that batch is not yet linked to pending cash.`);
    await currentDb().insert(uses).values({ use_id: createReadableId("PNU"), pending_id: row.pending_id, entry_kind: batch.kind, entry_ids: batch.entryIds, amount, applied_on: batch.encodedOn, ...encodedBy() });
    return { id: row.pending_id, amount, encodedOn: batch.encodedOn, left: round(line.left - amount) };
  });
}

/** After a line is recorded: batches already encoded that may hold it, for a warning. */
export async function alreadyEncodedHint(id: string) {
  const [row] = await currentDb().select().from(lines).where(eq(lines.pending_id, text(id)));
  if (!row) return "";
  const batches = (await batchesFor(row)).filter((batch) => batch.free > 0);
  if (!batches.length) return "";
  return ` ${row.mas_name} already has ${batches.length === 1 ? "a batch" : `${batches.length} batches`} you encoded on or after ${row.received_on} (${batches.map((batch) => `${batch.kind} ${batch.encodedOn}, ₱${batch.free.toFixed(2)}`).join("; ")}). If this cash is in it, press Already encoded on the line, or it is counted twice.`;
}

/** Entries deleted (Administrator delete, Member Corrections): the pending cash they took is pending again. */
export async function releasePendingUses(entryIds: string[]) {
  if (!entryIds.length) return;
  await currentDb().execute(sql`delete from pending_cash_uses where entry_ids ?| array[${sql.join(entryIds.map((id) => sql`${id}`), sql`, `)}]::text[]`);
}
