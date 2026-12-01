import { and, eq, inArray, sql } from "drizzle-orm";

import { currentDb, getDb, inTransaction, schema, type Queryable } from "@/lib/db";
import { recordCorrection } from "@/lib/record-corrections";
import { createReadableId } from "@/lib/readable-id";
import { getEncoder } from "@/lib/encoder-context";
import { manilaNow } from "@/lib/remittance-deadline";
import { TURNOVER_NOTE_MAX } from "@/lib/entry-controls";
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
  /** Paid by MAS, Returned to MAS, No cash, Entries corrected or Sheet corrected; blank while open. */
  settlement: string; settledCash: number; settledOn: string;
  /** What it does to the cash received: the difference, or nothing when the entries were corrected to match. */
  cashEffect: number;
};

/** Settled with no cash short or over at all: the entries, or the turnover sheet amount typed, were corrected to match. */
const NO_CASH_SETTLEMENTS = ["Entries corrected", "Sheet corrected"];

const toVariance = (row: typeof schema.turnover_variances.$inferSelect): TurnoverVariance => ({
  id: row.variance_id, kind: row.kind, entryIds: row.entry_ids ?? [], branch: text(row.branch), mas: text(row.mas), dateRemitted: text(row.date_remitted),
  controlTotal: Number(row.control_total), systemTotal: Number(row.system_total), difference: Number(row.difference), note: text(row.note), status: row.status,
  remittanceId: text(row.remittance_id), resolution: text(row.resolution), resolvedByName: text(row.resolved_by_name), resolvedAt: text(row.resolved_at),
  encodedByName: text(row.encoded_by_name), encodedByEmployeeId: text(row.encoded_by_employee_id), encodedAt: text(row.encoded_at),
  settlement: text(row.settlement), settledCash: Number(row.settled_cash ?? 0), settledOn: text(row.settled_on),
  cashEffect: NO_CASH_SETTLEMENTS.includes(text(row.settlement)) ? 0 : Number(row.difference),
});

/** Records a saved batch's short or over, inside the batch's own transaction. Nothing is recorded when it matches. */
export async function recordTurnoverVariance(input: { kind: "New Sales" | "Collections"; entryIds: string[]; branch: string; mas: string; accountableEmployeeId: string; dateRemitted: string; controlTotal: number; systemTotal: number; note: string }) {
  const difference = (toCents(input.controlTotal) - toCents(input.systemTotal)) / 100;
  if (!difference || !input.entryIds.length) return null;
  const actor = getEncoder();
  const id = createReadableId("TOV");
  await currentDb().insert(schema.turnover_variances).values({
    variance_id: id, kind: input.kind, entry_ids: input.entryIds, branch: input.branch, mas: input.mas, accountable_employee_id: input.accountableEmployeeId || null,
    date_remitted: input.dateRemitted || null, control_total: input.controlTotal, system_total: input.systemTotal, difference, note: text(input.note).slice(0, TURNOVER_NOTE_MAX) || null,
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
 * The slip's decision. Approved settles the variance with the approver's explanation and how it was settled: `cash`
 * means the difference changed hands now (the MAS paid the short, or the overage was returned to them), which goes in
 * the clerk's report of today; otherwise no cash moved (explained). Rejected leaves it open for the next slip.
 */
export async function decideVariance(tx: Queryable, remittanceId: string, decision: "approve" | "reject", reason: string, cash = false) {
  const t = schema.turnover_variances;
  if (decision === "reject") {
    await tx.update(t).set({ remittance_id: null }).where(and(eq(t.remittance_id, remittanceId), eq(t.status, "Open")));
    return;
  }
  const [open] = await tx.select().from(t).where(and(eq(t.remittance_id, remittanceId), eq(t.status, "Open")));
  if (!open) return;
  const actor = getEncoder();
  const difference = Number(open.difference);
  await tx.update(t).set({
    status: "Resolved", resolution: text(reason).slice(0, 500) || "Approved.", resolved_by_name: actor.name, resolved_at: actor.encodedAt,
    settlement: cash ? (difference < 0 ? "Paid by MAS" : "Returned to MAS") : "No cash", settled_cash: cash ? -difference : 0, settled_on: manilaNow().date,
  }).where(eq(t.variance_id, open.variance_id));
}

/**
 * An approval undone (lib/remittance-workflow.ts undoRemittanceApproval): the variance its approval settled is open again
 * on the same slip, so the next decision settles it. One settled by corrected entries (when the slip was made) stays.
 */
export async function reopenVariance(tx: Queryable, remittanceId: string) {
  const t = schema.turnover_variances;
  await tx.update(t).set({ status: "Open", resolution: null, resolved_by_name: null, resolved_at: null, settlement: null, settled_cash: null, settled_on: null })
    .where(and(eq(t.remittance_id, remittanceId), eq(t.status, "Resolved"), sql`coalesce(${t.settlement}, '') not in ('Entries corrected', 'Sheet corrected')`));
}

const manilaDayOf = (value: string) => value ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date(value)) : "";

/**
 * The clerk's turnover lines for a report: the differences of the batches they encoded in the period (by the Manila
 * day encoded), and the cash that settled one in the period (by the day settled). `branch` "" = every branch.
 */
export async function clerkTurnover(employeeId: string, from: string, to: string, branch = "") {
  const t = schema.turnover_variances;
  const rows = await getDb().select().from(t).where(and(eq(t.encoded_by_employee_id, employeeId),
    sql`(((${t.encoded_at} at time zone 'Asia/Manila')::date between ${from}::date and ${to}::date) or (${t.settled_on} between ${from}::date and ${to}::date and coalesce(${t.settled_cash}, 0) <> 0))`))
    .orderBy(t.row_seq);
  const sameBranch = (value: string) => !branch || text(value).toLowerCase() === branch.trim().toLowerCase();
  const all = rows.map(toVariance).filter((item) => sameBranch(item.branch));
  const encoded = all.filter((item) => { const day = manilaDayOf(item.encodedAt); return day >= from && day <= to; });
  const settled = all.filter((item) => item.settledCash && item.settledOn >= from && item.settledOn <= to);
  return {
    encoded, settled,
    shortOver: encoded.reduce((total, item) => total + toCents(item.cashEffect), 0) / 100,
    settledCash: settled.reduce((total, item) => total + toCents(item.settledCash), 0) / 100,
    open: encoded.filter((item) => item.status === "Open"),
  };
}

const peso = (value: number) => `₱${value.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The Manila day a variance was encoded: the day of the clerk's report it is on (for the report's audit lock). */
export async function varianceDay(varianceId: string) {
  const [row] = await getDb().select({ at: schema.turnover_variances.encoded_at }).from(schema.turnover_variances).where(eq(schema.turnover_variances.variance_id, text(varianceId)));
  return row ? manilaDayOf(text(row.at)) : "";
}

/**
 * The Entry Clerk corrects the turnover sheet amount they typed (owner, December 1, 2026: the clerk saw the short/over in
 * the report and had no way to correct it). For a short or over that is still open, encoded by them (or by anyone, for an
 * Administrator), with a reason. The difference is worked out again from the corrected amount; when it is now nothing it
 * is settled as "Sheet corrected" (no cash short or over, like corrected entries). Its remittance slip, while still
 * waiting for approval, records the corrected cash: actual and difference move by the same change, and the slip is
 * Pending Approval when it now matches, Discrepancy otherwise. Refused once the slip is decided, or when the slip has a
 * cash count (the counted bills are the evidence of the cash handed over; the approver settles it). A wrong entry is
 * corrected through the batch (a returned batch in My Entries), not here. Record Corrections keeps the reason.
 */
export async function correctTurnoverSheet(varianceId: string, controlTotal: unknown, reason: unknown, actor: { employeeId: string; isAdmin: boolean }) {
  const why = text(reason);
  if (why.length < 5 || why.length > 300) throw new Error("Give the reason for the correction (5 to 300 characters), e.g. the sheet says ₱1,250 and ₱1,520 was typed.");
  const amount = Number(controlTotal);
  if (String(controlTotal ?? "").trim() === "" || !Number.isFinite(amount) || amount < 0) throw new Error("Enter the amount on the turnover sheet.");
  const corrected = toCents(amount) / 100;
  const t = schema.turnover_variances, slips = schema.remittances;
  const done = await inTransaction(async (tx) => {
    const [row] = await tx.select().from(t).where(eq(t.variance_id, text(varianceId))).for("update");
    if (!row) throw new Error("Turnover short/over not found.");
    if (!actor.isAdmin && text(row.encoded_by_employee_id) !== actor.employeeId) throw new Error("Only the Entry Clerk who encoded the batch corrects its turnover sheet amount.");
    if (row.status !== "Open") throw new Error(`${row.variance_id} is already settled (${text(row.settlement) || "resolved"}).`);
    const before = Number(row.control_total), change = (toCents(corrected) - toCents(before)) / 100;
    if (!change) throw new Error(`The turnover sheet amount is already ${peso(before)}.`);
    const difference = (toCents(corrected) - toCents(Number(row.system_total))) / 100;
    const actorNow = getEncoder();
    const note = `Turnover sheet amount corrected ${peso(before)} → ${peso(corrected)} by ${actorNow.name}: ${why}`;
    let slip: { id: string; actual: number; difference: number; status: string } | null = null;
    if (row.remittance_id) {
      const [rem] = await tx.select().from(slips).where(eq(slips.remittance_id, row.remittance_id)).for("update");
      if (rem) {
        if (!["Pending Approval", "Discrepancy"].includes(text(rem.status))) throw new Error(`Its remittance ${rem.remittance_id} is already ${text(rem.status).toLowerCase()}; ask the approver.`);
        if (text(rem.cash_count)) throw new Error(`The cash on remittance ${rem.remittance_id} was counted bill by bill when it was handed over, so the amount stands; the approver settles the difference.`);
        const actual = (toCents(Number(rem.total_remittance)) + toCents(change)) / 100;
        const slipDifference = (toCents(actual) - toCents(Number(rem.gross_collection))) / 100;
        slip = { id: rem.remittance_id, actual, difference: slipDifference, status: slipDifference === 0 ? "Pending Approval" : "Discrepancy" };
        await tx.update(slips).set({ total_remittance: actual, difference: slipDifference, status: slip.status, remarks: [text(rem.remarks), note].filter(Boolean).join(" | ") }).where(eq(slips.remittance_id, rem.remittance_id));
      }
    }
    await tx.update(t).set({
      control_total: corrected, difference, note: [text(row.note), note].filter(Boolean).join(" | ").slice(0, 1000),
      ...(difference === 0 ? { status: "Resolved", resolution: note.slice(0, 500), resolved_by_name: actorNow.name, resolved_at: actorNow.encodedAt, settlement: "Sheet corrected", settled_cash: 0, settled_on: manilaNow().date } : {}),
    }).where(eq(t.variance_id, row.variance_id));
    return { id: row.variance_id, before: { controlTotal: before, difference: Number(row.difference) }, after: { controlTotal: corrected, difference, settled: difference === 0, slip }, slip, difference };
  });
  await recordCorrection("Turnover sheet amount", done.id, why, done.before, done.after).catch(() => {});
  return done;
}

/** Open variances, newest first (Exceptions). */
export async function openVariances(limit = 300) {
  const rows = await getDb().select().from(schema.turnover_variances).where(eq(schema.turnover_variances.status, "Open")).orderBy(sql`${schema.turnover_variances.row_seq} desc`).limit(limit);
  return rows.map(toVariance);
}
