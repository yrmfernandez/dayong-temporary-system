import { and, eq, inArray, sql } from "drizzle-orm";

import { currentDb, getDb, schema, type Queryable } from "@/lib/db";
import { createReadableId } from "@/lib/readable-id";
import { getEncoder } from "@/lib/encoder-context";
import { manilaNow } from "@/lib/remittance-deadline";
import { TURNOVER_NOTE_MAX, varianceCauses, varianceCausesNote } from "@/lib/entry-controls";
import { toCents } from "@/lib/money";

export { TURNOVER_NOTE_MAX, varianceLabel } from "@/lib/entry-controls";

/**
 * Turnover short or over (owner, October 29, 2026). A New Sales or Collections batch saves even when its total
 * remittance is not the control total on the MAS's turnover sheet; the difference is recorded here so it is traced and
 * settled instead of blocking the clerk.
 *
 *   difference = control total − total remittance (both include Fidelity; a penalty is separate)
 *   negative: SHORT, the MAS handed over less than the entries need; positive: OVER, more than they need.
 *
 * How it is followed up:
 *   1. The batch's remittance slip records the cash at the turnover sheet amount, so it goes to Discrepancy and cannot
 *      be approved without an explanation of how it was settled (lib/remittance-workflow.ts decideCashRemittance).
 *   2. If the clerk finds the mistake and corrects the entries (a returned batch fixed in My Entries), the next slip
 *      compares the corrected entries with the same turnover total: a match settles it by itself.
 *   3. Open ones are listed in Exceptions → Turnover short or over, with the MAS, clerk, entries and note.
 *
 * In the Entry Clerk's report (owner, October 29, 2026: shown in the report, not carried as a balance): the cash
 * summary has a Turnover short/over line, the difference of the batches the clerk encoded in the period, so Remaining
 * Cash on Hand is the cash really received; and a Turnover settled line, the cash that changed hands to settle one
 * (+ the MAS paid the short, − the overage returned), in the report of the day it was settled. A report cannot be
 * approved in Audits while one of its turnover differences is still open (lib/daily-audit.ts).
 */
const text = (value: unknown) => String(value ?? "").trim();

export type TurnoverVariance = {
  id: string; kind: string; entryIds: string[]; branch: string; mas: string; dateRemitted: string;
  controlTotal: number; systemTotal: number; difference: number; note: string; status: string; remittanceId: string;
  resolution: string; resolvedByName: string; resolvedAt: string; encodedByName: string; encodedByEmployeeId: string; encodedAt: string;
  /** Paid by MAS, Returned to MAS, No cash, Owed by MAS, Entries corrected or Remittance corrected; blank while open. */
  settlement: string; settledCash: number; settledOn: string;
  /** A short paid later (lib/owed-shorts.ts): who received it (blank: the clerk who encoded it), and how (blank = cash). */
  settledByEmployeeId: string; settledMethod: string; settledReference: string; settledClearingId: string; accountableEmployeeId: string;
  /** What it does to the cash received: the difference, or nothing when the entries were corrected to match. */
  cashEffect: number;
};

/** Settled with no cash short or over at all: the entries, or the remittance's cash received, were corrected to match. */
const NO_CASH_SETTLEMENTS = ["Entries corrected", "Remittance corrected", "Pending cash recorded"];

const toVariance = (row: typeof schema.turnover_variances.$inferSelect): TurnoverVariance => ({
  id: row.variance_id, kind: row.kind, entryIds: row.entry_ids ?? [], branch: text(row.branch), mas: text(row.mas), dateRemitted: text(row.date_remitted),
  controlTotal: Number(row.control_total), systemTotal: Number(row.system_total), difference: Number(row.difference), note: text(row.note), status: row.status,
  remittanceId: text(row.remittance_id), resolution: text(row.resolution), resolvedByName: text(row.resolved_by_name), resolvedAt: text(row.resolved_at),
  encodedByName: text(row.encoded_by_name), encodedByEmployeeId: text(row.encoded_by_employee_id), encodedAt: text(row.encoded_at),
  settlement: text(row.settlement), settledCash: Number(row.settled_cash ?? 0), settledOn: text(row.settled_on),
  settledByEmployeeId: text(row.settled_by_employee_id), settledMethod: text(row.settled_method), settledReference: text(row.settled_reference), settledClearingId: text(row.settled_clearing_id), accountableEmployeeId: text(row.accountable_employee_id),
  cashEffect: NO_CASH_SETTLEMENTS.includes(text(row.settlement)) ? 0 : Number(row.difference),
});

/**
 * Records a saved batch's short or over, inside the batch's own transaction. Nothing is recorded when it matches.
 * `context`: the batch's Fidelity, penalty and entries, so the likely cause (lib/entry-controls.ts varianceCauses) is
 * kept after the clerk's note ("Likely: Fidelity ₱56.00 left out") for whoever settles it (owner, December 2, 2026).
 */
export async function recordTurnoverVariance(input: { kind: "New Sales" | "Collections"; entryIds: string[]; branch: string; mas: string; accountableEmployeeId: string; dateRemitted: string; controlTotal: number; systemTotal: number; note: string; context?: Parameters<typeof varianceCauses>[1] }) {
  const difference = (toCents(input.controlTotal) - toCents(input.systemTotal)) / 100;
  if (!difference || !input.entryIds.length) return null;
  const actor = getEncoder();
  const id = createReadableId("TOV");
  const likely = input.context ? varianceCausesNote(varianceCauses(difference, input.context)) : "";
  const note = [text(input.note).slice(0, TURNOVER_NOTE_MAX), likely].filter(Boolean).join(" | ").slice(0, 1000);
  await currentDb().insert(schema.turnover_variances).values({
    variance_id: id, kind: input.kind, entry_ids: input.entryIds, branch: input.branch, mas: input.mas, accountable_employee_id: input.accountableEmployeeId || null,
    date_remitted: input.dateRemitted || null, control_total: input.controlTotal, system_total: input.systemTotal, difference, note: note || null,
    encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: actor.encodedAt,
  });
  return { id, difference };
}

/** The open variance of a batch, found by any of its entries. */
export async function openVarianceFor(entryIds: string[], db: Queryable = currentDb()) {
  const ids = [...new Set(entryIds.map(text).filter(Boolean))];
  if (!ids.length) return null;
  const [row] = await db.select().from(schema.turnover_variances)
    .where(and(eq(schema.turnover_variances.status, "Open"), sql`${schema.turnover_variances.entry_ids} ?| array[${sql.join(ids.map((id) => sql`${id}`), sql`, `)}]::text[]`))
    .orderBy(schema.turnover_variances.row_seq).limit(1);
  return row ? toVariance(row) : null;
}

/** The variance on a slip, open or settled (the Discrepancy breakdown and Remittances show it). */
export async function varianceOfSlip(remittanceId: string, db: Queryable = getDb()) {
  const [row] = await db.select().from(schema.turnover_variances).where(eq(schema.turnover_variances.remittance_id, text(remittanceId))).orderBy(schema.turnover_variances.row_seq).limit(1);
  return row ? toVariance(row) : null;
}

/** Variances of several slips, by slip. */
export async function variancesOfSlips(remittanceIds: string[]) {
  const ids = [...new Set(remittanceIds.map(text).filter(Boolean))];
  if (!ids.length) return new Map<string, TurnoverVariance>();
  const rows = await getDb().select().from(schema.turnover_variances).where(inArray(schema.turnover_variances.remittance_id, ids));
  return new Map(rows.map((row) => [text(row.remittance_id), toVariance(row)]));
}

/**
 * Links the variance to the slip made for its batch, with the difference as it is now: a batch corrected to match the
 * turnover sheet settles it ("Entries corrected"); one corrected only in part keeps the difference that is left.
 */
export async function linkVarianceToSlip(tx: Queryable, variance: TurnoverVariance, remittanceId: string, offset: number) {
  const actor = getEncoder();
  const left = toCents(offset) / 100;
  await tx.update(schema.turnover_variances).set(!left
    ? { remittance_id: remittanceId, status: "Resolved", resolution: "Entries corrected: they now match the turnover sheet.", resolved_by_name: actor.name, resolved_at: actor.encodedAt, settlement: "Entries corrected", settled_cash: 0, settled_on: manilaNow().date }
    : { remittance_id: remittanceId, difference: left, system_total: (toCents(variance.controlTotal) - toCents(left)) / 100 })
    .where(eq(schema.turnover_variances.variance_id, variance.id));
}

/**
 * How an approver settles a slip's short or over: true, the cash changed hands now; "later", a short the MAS still owes
 * and pays later (owner, December 10, 2026; lib/owed-shorts.ts); false, no cash (explained).
 */
export type SettleCash = boolean | "later";
export const OWED_BY_MAS = "Owed by MAS";

/**
 * The slip's decision. Approved settles the variance with the approver's explanation and how it was settled: `cash`
 * means the difference changed hands now (the MAS paid the short, or the overage was returned to them), which goes in
 * the clerk's report of today; "later" keeps a short as Owed by MAS until it is paid (lib/owed-shorts.ts); otherwise no
 * cash moved (explained). Rejected leaves it open for the next slip.
 */
export async function decideVariance(tx: Queryable, remittanceId: string, decision: "approve" | "reject", reason: string, cash: SettleCash = false) {
  const t = schema.turnover_variances;
  if (decision === "reject") {
    await tx.update(t).set({ remittance_id: null }).where(and(eq(t.remittance_id, remittanceId), eq(t.status, "Open")));
    return;
  }
  const [open] = await tx.select().from(t).where(and(eq(t.remittance_id, remittanceId), eq(t.status, "Open")));
  if (!open) return;
  const actor = getEncoder();
  const difference = Number(open.difference);
  // Only a short can be owed; an over owed back to the MAS is returned or explained as before.
  const owed = cash === "later" && difference < 0;
  const paid = cash === true;
  await tx.update(t).set({
    status: "Resolved", resolution: text(reason).slice(0, 500) || "Approved.", resolved_by_name: actor.name, resolved_at: actor.encodedAt,
    settlement: owed ? OWED_BY_MAS : paid ? (difference < 0 ? "Paid by MAS" : "Returned to MAS") : "No cash", settled_cash: paid ? -difference : 0, settled_on: owed ? null : manilaNow().date,
  }).where(eq(t.variance_id, open.variance_id));
}

/**
 * An approval undone (lib/remittance-workflow.ts undoRemittanceApproval): the variance its approval settled is open again
 * on the same slip, so the next decision settles it. One settled by corrected entries (when the slip was made) stays.
 */
export async function reopenVariance(tx: Queryable, remittanceId: string) {
  const t = schema.turnover_variances;
  await tx.update(t).set({ status: "Open", resolution: null, resolved_by_name: null, resolved_at: null, settlement: null, settled_cash: null, settled_on: null })
    .where(and(eq(t.remittance_id, remittanceId), eq(t.status, "Resolved"), sql`coalesce(${t.settlement}, '') not in ('Entries corrected', 'Remittance corrected', 'Pending cash recorded')`,
      // An owed short already paid later stays paid: its cash is in the report of the clerk who received it.
      sql`${t.settled_by_employee_id} is null`));
}

const manilaDayOf = (value: string) => value ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date(value)) : "";

/**
 * The short or overs (by ID) whose batch was paid by bank or e-wallet (owner, December 3, 2026: CABALLERO, JENNY's
 * ALCARIA, EMERITA handover was 1,686 all by bank transfer for 1,466, and the 220 over counted as cash on hand): their
 * entries' method is not a cash method (Master Data; blank is cash). Such a difference is money in the bank, not cash.
 */
export async function nonCashVarianceIds(db: Queryable, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const result = await db.execute(sql`select v.variance_id as id from turnover_variances v where v.variance_id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) and exists (
      select 1 from (select collection_id as id, remittance_method as method from collections union all select sale_id, payment_method from sales) e
      where e.id in (select jsonb_array_elements_text(v.entry_ids)) and coalesce(trim(e.method), '') <> ''
        and lower(trim(e.method)) not in (select lower(trim(method_name)) from remittance_methods where is_cash))`);
  return new Set(((Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ id: string }>).map((row) => row.id));
}

/**
 * The clerk's turnover lines for a report: the differences of the batches they encoded in the period (by the Manila
 * day encoded), and the cash that settled one in the period (by the day settled). `branch` "" = every branch.
 * A difference on a bank or e-wallet batch is not cash (nonCashVarianceIds): it is in nonCashShortOver, not shortOver.
 */
export async function clerkTurnover(employeeId: string, from: string, to: string, branch = "") {
  const t = schema.turnover_variances;
  // Settled cash is in the report of the clerk who received it: a short paid later (settled_by_employee_id), else the
  // clerk who encoded the batch.
  const rows = await getDb().select().from(t).where(sql`((${t.encoded_by_employee_id} = ${employeeId} and (${t.encoded_at} at time zone 'Asia/Manila')::date between ${from}::date and ${to}::date)
    or (coalesce(${t.settled_by_employee_id}, ${t.encoded_by_employee_id}) = ${employeeId} and ${t.settled_on} between ${from}::date and ${to}::date and coalesce(${t.settled_cash}, 0) <> 0))`)
    .orderBy(t.row_seq);
  const sameBranch = (value: string) => !branch || text(value).toLowerCase() === branch.trim().toLowerCase();
  const all = rows.map(toVariance).filter((item) => sameBranch(item.branch));
  const encoded = all.filter((item) => { const day = manilaDayOf(item.encodedAt); return item.encodedByEmployeeId === employeeId && day >= from && day <= to; });
  const settledAll = all.filter((item) => item.settledCash && item.settledOn >= from && item.settledOn <= to && (item.settledByEmployeeId || item.encodedByEmployeeId) === employeeId);
  // A short paid later by GCash or bank (settled_method) is with the bank receipts, not cash.
  const settled = settledAll.filter((item) => !item.settledMethod);
  const settledNonCash = settledAll.filter((item) => item.settledMethod);
  const nonCash = await nonCashVarianceIds(getDb(), encoded.map((item) => item.id));
  return {
    encoded: encoded.map((item) => ({ ...item, nonCash: nonCash.has(item.id) })), settled,
    shortOver: encoded.filter((item) => !nonCash.has(item.id)).reduce((total, item) => total + toCents(item.cashEffect), 0) / 100,
    nonCashShortOver: encoded.filter((item) => nonCash.has(item.id)).reduce((total, item) => total + toCents(item.cashEffect), 0) / 100,
    settledCash: settled.reduce((total, item) => total + toCents(item.settledCash), 0) / 100,
    settledNonCash: settledNonCash.reduce((total, item) => total + toCents(item.settledCash), 0) / 100, settledNonCashItems: settledNonCash,
    open: encoded.filter((item) => item.status === "Open"),
  };
}

/**
 * Pending cash recorded for a MAS (lib/pending-cash.ts addPendingCash; owner, December 3, 2026: "when the MAS remitted an
 * amount, but some of it is to be encoded, but if the clerk add in the to be encoded it will be doubled"): the money for
 * entries still to be encoded was already counted as an over of the MAS's handover or batch that day, so it counted
 * twice, once as the over and once as pending cash. The clerk's open overs of that MAS, branch and day remitted (oldest
 * first) go down by the pending amount: the turnover amount and the slip's cash received by the same, the difference
 * worked out again, settled as "Pending cash recorded" when nothing is left. The note names the pending line, so it can
 * no longer be voided or edited without correcting the over (pendingInVariance). Returns how much was taken off.
 */
export async function absorbPendingCash(tx: Queryable, input: { pendingId: string; clerkEmployeeId: string; masEmployeeId: string; branch: string; day: string; amount: number; nonCash?: boolean }) {
  const t = schema.turnover_variances;
  // inHandover: taken off a handover's over, whose record (bank or e-wallet) already holds that money.
  if (!input.masEmployeeId || !(input.amount > 0)) return { taken: 0, inHandover: 0 };
  const overs = await tx.select().from(t).where(and(eq(t.status, "Open"), eq(t.encoded_by_employee_id, input.clerkEmployeeId), eq(t.accountable_employee_id, input.masEmployeeId),
    sql`lower(trim(coalesce(${t.branch}, ''))) = ${input.branch.trim().toLowerCase()}`, sql`${t.date_remitted} = ${input.day}::date`, sql`${t.difference} > 0`)).orderBy(t.row_seq).for("update");
  let left = toCents(input.amount);
  const actor = getEncoder();
  // A cash line takes only a cash over; a bank or e-wallet line only a bank or e-wallet over (owner, December 3, 2026).
  const nonCash = await nonCashVarianceIds(tx, overs.map((row) => row.variance_id));
  let inHandover = 0;
  for (const row of overs.filter((item) => nonCash.has(item.variance_id) === (input.nonCash === true))) {
    if (left <= 0) break;
    const take = Math.min(left, toCents(Number(row.difference)));
    left -= take;
    if (text(row.note).startsWith("Handover CLR-")) inHandover += take;
    const difference = (toCents(Number(row.difference)) - take) / 100, controlTotal = (toCents(Number(row.control_total)) - take) / 100;
    const note = `Pending cash ${input.pendingId} recorded: −₱${(take / 100).toFixed(2)} (to be encoded, not an over)`;
    await tx.update(t).set({
      control_total: controlTotal, difference, note: [text(row.note), note].filter(Boolean).join(" | ").slice(0, 2000),
      ...(difference === 0 ? { status: "Resolved", resolution: note.slice(0, 500), resolved_by_name: actor.name, resolved_at: actor.encodedAt, settlement: "Pending cash recorded", settled_cash: 0, settled_on: manilaNow().date } : {}),
    }).where(eq(t.variance_id, row.variance_id));
    // The batch's slip: its cash received loses the same (it is not money for those entries).
    if (row.remittance_id) await tx.execute(sql`update remittances set total_remittance = round((coalesce(total_remittance, 0) - ${take / 100})::numeric, 2),
        difference = round((coalesce(total_remittance, 0) - ${take / 100} - coalesce(gross_collection, 0))::numeric, 2),
        status = case when status = 'Discrepancy' and round((coalesce(total_remittance, 0) - ${take / 100} - coalesce(gross_collection, 0))::numeric, 2) = 0 then 'Pending Approval' else status end
      where remittance_id = ${row.remittance_id} and status in ('Pending Approval', 'Discrepancy')`);
  }
  return { taken: (toCents(input.amount) - left) / 100, inHandover: inHandover / 100 };
}

/** The clerk's open overs of a MAS, branch and day remitted on a bank or e-wallet batch: money in the bank, not pending cash. */
export async function openNonCashOver(tx: Queryable, input: { clerkEmployeeId: string; masEmployeeId: string; branch: string; day: string }) {
  const t = schema.turnover_variances;
  if (!input.masEmployeeId) return 0;
  const overs = await tx.select({ id: t.variance_id, difference: t.difference }).from(t).where(and(eq(t.status, "Open"), eq(t.encoded_by_employee_id, input.clerkEmployeeId), eq(t.accountable_employee_id, input.masEmployeeId),
    sql`lower(trim(coalesce(${t.branch}, ''))) = ${input.branch.trim().toLowerCase()}`, sql`${t.date_remitted} = ${input.day}::date`, sql`${t.difference} > 0`));
  const nonCash = await nonCashVarianceIds(tx, overs.map((row) => row.id));
  return overs.filter((row) => nonCash.has(row.id)).reduce((total, row) => total + toCents(Number(row.difference)), 0) / 100;
}

/** The short or over, or the handover, a pending line was taken off (absorbPendingCash, lib/mas-handover.ts settleHandover), or null. */
export async function pendingInVariance(tx: Queryable, pendingId: string) {
  const t = schema.turnover_variances, c = schema.clearings;
  const like = `%Pending cash ${pendingId} %`;
  const [row] = await tx.select({ id: t.variance_id }).from(t).where(sql`${t.note} like ${like}`).limit(1);
  if (row) return row.id;
  const [handover] = await tx.select({ id: c.clearing_id }).from(c).where(sql`${c.handover_note} like ${like}`).limit(1);
  return handover?.id ?? null;
}

/**
 * A remittance slip waiting for approval whose cash received was edited (lib/remittance-workflow.ts editRemittance;
 * owner, December 1, 2026: the clerk fixes a short or over by editing the remittance). The open short or over on the slip
 * moves with it: the turnover amount by the same change, the difference worked out again. When nothing is left it is
 * settled as "Remittance corrected" (no cash short or over, like corrected entries). Returns what it did, or null when
 * the slip has no open short or over.
 */
export async function followSlipEdit(tx: Queryable, remittanceId: string, change: number, note: string) {
  const t = schema.turnover_variances;
  const [row] = await tx.select().from(t).where(and(eq(t.remittance_id, remittanceId), eq(t.status, "Open"))).for("update");
  if (!row || !change) return null;
  const controlTotal = (toCents(Number(row.control_total)) + toCents(change)) / 100;
  const difference = (toCents(controlTotal) - toCents(Number(row.system_total))) / 100;
  const actor = getEncoder();
  await tx.update(t).set({
    control_total: controlTotal, difference, note: [text(row.note), note].filter(Boolean).join(" | ").slice(0, 1000),
    ...(difference === 0 ? { status: "Resolved", resolution: note.slice(0, 500), resolved_by_name: actor.name, resolved_at: actor.encodedAt, settlement: "Remittance corrected", settled_cash: 0, settled_on: manilaNow().date } : {}),
  }).where(eq(t.variance_id, row.variance_id));
  return { id: row.variance_id, encodedByEmployeeId: text(row.encoded_by_employee_id), encodedAt: text(row.encoded_at), before: Number(row.difference), difference, settled: difference === 0 };
}

/**
 * An entry on a slip with an open short or over was corrected (lib/entry-edit.ts followSlip): the expected amount moved
 * by `change`, so the turnover's system total moves with it and the difference is worked out again; settled as "Entries
 * corrected" (no cash short or over) when nothing is left. Owner, December 3, 2026: AMBASING, CHARNNY's CANCILLER batch
 * was corrected +167.20 on December 2 while its short of 167.20 stayed against the old total, so after she matched the
 * cash received her report showed a 167.20 over she did not hold. Returns what it did, or null.
 */
export async function followEntriesEdit(tx: Queryable, remittanceId: string, change: number, note: string) {
  const t = schema.turnover_variances;
  if (!remittanceId || !change) return null;
  const [row] = await tx.select().from(t).where(and(eq(t.remittance_id, remittanceId), eq(t.status, "Open"))).for("update");
  if (!row) return null;
  const systemTotal = (toCents(Number(row.system_total)) + toCents(change)) / 100;
  const difference = (toCents(Number(row.control_total)) - toCents(systemTotal)) / 100;
  const actor = getEncoder();
  await tx.update(t).set({
    system_total: systemTotal, difference, note: [text(row.note), note].filter(Boolean).join(" | ").slice(0, 1000),
    ...(difference === 0 ? { status: "Resolved", resolution: note.slice(0, 500), resolved_by_name: actor.name, resolved_at: actor.encodedAt, settlement: "Entries corrected", settled_cash: 0, settled_on: manilaNow().date } : {}),
  }).where(eq(t.variance_id, row.variance_id));
  return { id: row.variance_id, before: Number(row.difference), difference, settled: difference === 0 };
}

/** A handover's short or over (lib/mas-handover.ts settleHandover): it covers every batch of the handover, not one. */
export const isHandoverVariance = (note: string) => text(note).startsWith("Handover CLR-");

/**
 * The Total amount remitted typed on a returned batch (owner, December 11, 2026: "when an entry is rejected, clerk can't
 * edit the total amount remitted"): the turnover amount the batch's next slip records as received. The open short or
 * over takes it, against the entries as now saved (`systemTotal`), and is settled as Remittance corrected when they match;
 * a batch that had none gets one, under the clerk and the time the batch was encoded, so it is in the report of that day
 * as when it was first saved. Not for a handover's short or over (it covers the whole handover). Returns what it did.
 */
export async function setReturnedTurnover(tx: Queryable, input: {
  entryIds: string[]; kind: "New Sales" | "Collections"; branch: string; mas: string; accountableEmployeeId: string; dateRemitted: string;
  encodedBy: { userId: string; employeeId: string; name: string; at: string }; controlTotal: number; systemTotal: number; note: string;
}) {
  const t = schema.turnover_variances;
  const actor = getEncoder();
  const controlTotal = toCents(input.controlTotal) / 100, systemTotal = toCents(input.systemTotal) / 100;
  const difference = (toCents(controlTotal) - toCents(systemTotal)) / 100;
  const open = await openVarianceFor(input.entryIds, tx);
  if (open && isHandoverVariance(open.note)) throw new Error("This batch's short or over is its handover's, so the total amount remitted is the handover's. Ask an administrator to correct the handover.");
  if (open) {
    await tx.update(t).set({
      control_total: controlTotal, system_total: systemTotal, difference, note: [open.note, input.note].filter(Boolean).join(" | ").slice(0, 1000),
      ...(difference === 0 ? { status: "Resolved", resolution: input.note.slice(0, 500), resolved_by_name: actor.name, resolved_at: actor.encodedAt, settlement: "Remittance corrected", settled_cash: 0, settled_on: manilaNow().date } : {}),
    }).where(eq(t.variance_id, open.id));
    return { id: open.id, before: open.difference, difference, settled: difference === 0 };
  }
  if (!difference || !input.entryIds.length) return null;
  const id = createReadableId("TOV");
  await tx.insert(t).values({
    variance_id: id, kind: input.kind, entry_ids: input.entryIds, branch: input.branch, mas: input.mas, accountable_employee_id: input.accountableEmployeeId || null,
    date_remitted: input.dateRemitted || null, control_total: controlTotal, system_total: systemTotal, difference, note: input.note.slice(0, 1000) || null,
    encoded_by_user_id: input.encodedBy.userId || null, encoded_by_employee_id: input.encodedBy.employeeId || null, encoded_by_name: input.encodedBy.name || null, encoded_at: input.encodedBy.at || actor.encodedAt,
  });
  return { id, before: 0, difference, settled: false };
}

/** The Manila day a slip's open short or over was encoded: the clerk's report it is on (for that report's audit lock). */
export async function openVarianceDayOfSlip(remittanceId: string) {
  const t = schema.turnover_variances;
  const [row] = await getDb().select({ at: t.encoded_at, by: t.encoded_by_employee_id }).from(t).where(and(eq(t.remittance_id, text(remittanceId)), eq(t.status, "Open")));
  return row ? { day: manilaDayOf(text(row.at)), employeeId: text(row.by) } : null;
}

/** Open variances, newest first (Exceptions). */
export async function openVariances(limit = 300) {
  const rows = await getDb().select().from(schema.turnover_variances).where(eq(schema.turnover_variances.status, "Open")).orderBy(sql`${schema.turnover_variances.row_seq} desc`).limit(limit);
  return rows.map(toVariance);
}
