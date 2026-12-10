import { and, eq, inArray, sql } from "drizzle-orm";

import type { SessionUser } from "@/lib/auth";
import { addDeposit } from "@/lib/clerk-cash";
import { getDb, inTransaction, schema, type Queryable } from "@/lib/db";
import { getEncoder } from "@/lib/encoder-context";
import { paymentReferenceProblem } from "@/lib/entry-controls";
import { getBranches } from "@/lib/google-sheets-data";
import { toCents } from "@/lib/money";
import { manilaNow } from "@/lib/remittance-deadline";
import { getPaymentMethods } from "@/lib/remittance-methods";
import { reviewBranches } from "@/lib/sale-submissions";
import { OWED_BY_MAS } from "@/lib/turnover-variance";

/**
 * Shorts the MAS pays later (owner, December 10, 2026: "we need to handle something like this in future … in easy way to
 * settle the short"; CABALLERO, JENNY's DEGAMO, NELIA short of ₱34 was approved as No cash on Dec 9 and paid on Dec 10,
 * which needed Undo approval). Approving a short slip now offers **MAS will pay later**: the short is settled as Owed by
 * MAS (no cash yet), so the slip and the report are not held up, and it stays on the MAS until paid:
 *
 *   - at Mark remitted, the window lists the MAS's owed shorts in the branch, ticked, and adds them to what is expected;
 *     the handover's own short or over leaves them out (settleHandover), and they are paid with that handover;
 *   - on the clerk's report, **MAS paid now** records it at any time, by cash or by GCash or bank with its reference no.
 *
 * Paid: Paid by MAS, the cash in the report of the clerk who received it on that day (Turnover settled), or with the
 * bank receipts when paid by GCash or bank (settled_method, plus its own non-cash Bank Deposits record).
 */
const text = (value: unknown) => String(value ?? "").trim();
const peso = (value: number) => value.toLocaleString("en-PH", { style: "currency", currency: "PHP" });

export type OwedShort = { id: string; kind: string; branch: string; mas: string; masEmployeeId: string; dateRemitted: string; amount: number; remittanceId: string; note: string; resolution: string; encodedByName: string };

const toOwed = (row: typeof schema.turnover_variances.$inferSelect): OwedShort => ({
  id: row.variance_id, kind: row.kind, branch: text(row.branch), mas: text(row.mas), masEmployeeId: text(row.accountable_employee_id), dateRemitted: text(row.date_remitted),
  amount: -Number(row.difference), remittanceId: text(row.remittance_id), note: text(row.note), resolution: text(row.resolution), encodedByName: text(row.encoded_by_name),
});

/** Shorts still owed: of a branch (by name), of one MAS there, or (no branch) the ones the clerk encoded. Oldest first. */
export async function owedShorts(filter: { branch?: string; masEmployeeId?: string; encodedBy?: string }, db: Queryable = getDb()) {
  const t = schema.turnover_variances;
  const where = [eq(t.settlement, OWED_BY_MAS)];
  if (text(filter.branch)) where.push(sql`lower(trim(${t.branch})) = ${text(filter.branch).toLowerCase()}`);
  else if (text(filter.encodedBy)) where.push(eq(t.encoded_by_employee_id, text(filter.encodedBy)));
  else return [];
  if (text(filter.masEmployeeId)) where.push(eq(t.accountable_employee_id, text(filter.masEmployeeId)));
  return (await db.select().from(t).where(and(...where)).orderBy(t.date_remitted, t.row_seq)).map(toOwed);
}

/**
 * Marks owed shorts paid, inside the caller's transaction. `method` blank = cash (Turnover settled in the clerk's report);
 * a bank or e-wallet method keeps it with the bank receipts. `clearingId`: the Mark remitted handover it came with.
 */
export async function markOwedShortsPaid(tx: Queryable, ids: string[], input: { method: string; reference: string; clearingId?: string; how: string }) {
  if (!ids.length) return [];
  const actor = getEncoder(), today = manilaNow().date, t = schema.turnover_variances;
  const paid = await tx.update(t).set({
    settlement: "Paid by MAS", settled_cash: sql`-${t.difference}`, settled_on: today, settled_by_employee_id: actor.employeeId,
    settled_method: text(input.method) || null, settled_reference: text(input.reference) || null, settled_clearing_id: text(input.clearingId) || null,
    resolution: sql`left(concat_ws(' | ', ${t.resolution}, ${`Short paid ${today} by ${input.how}, received by ${actor.name}`}::text), 500)`,
  }).where(and(inArray(t.variance_id, ids), eq(t.settlement, OWED_BY_MAS))).returning({ id: t.variance_id, amount: t.settled_cash, mas: t.mas, branch: t.branch });
  if (paid.length !== ids.length) throw new Error("A short was just paid or changed by someone else. Close the window and open it again.");
  return paid.map((row) => ({ id: row.id, amount: Number(row.amount), mas: text(row.mas), branch: text(row.branch) }));
}

/** Total of the owed shorts paid with a handover: in what it received, so not an over (lib/mas-handover.ts settleHandover). */
export async function owedPaidWithHandover(db: Queryable, clearingId: string) {
  const t = schema.turnover_variances;
  const [row] = await db.select({ total: sql<string>`coalesce(sum(${t.settled_cash}), 0)` }).from(t).where(eq(t.settled_clearing_id, text(clearingId)));
  return toCents(Number(row?.total) || 0) / 100;
}

/**
 * MAS paid now, from the clerk's report: the whole short, by cash or by an active bank or e-wallet method with its
 * reference no. Only an Entry Clerk of the short's branch (administrators: any).
 */
export async function payOwedShort(user: SessionUser, input: { varianceId?: unknown; method?: unknown; reference?: unknown }) {
  const id = text(input.varianceId);
  const t = schema.turnover_variances;
  const [row] = await getDb().select().from(t).where(eq(t.variance_id, id));
  if (!row) throw new Error("Short not found.");
  if (text(row.settlement) !== OWED_BY_MAS) throw new Error(text(row.settlement) === "Paid by MAS" ? "This short was already paid." : "This short is not owed by the MAS.");
  const scope = await reviewBranches(user);
  if (scope) {
    const branch = (await getBranches()).find((item) => item.name.trim().toLowerCase() === text(row.branch).toLowerCase());
    if (!branch || !scope.includes(branch.id)) throw new Error(`Only an Entry Clerk of ${text(row.branch)} records this short as paid.`);
  }
  const methods = (await getPaymentMethods()).filter((item) => item.status === "active");
  const chosen = methods.find((item) => item.name.toLowerCase() === (text(input.method) || "cash").toLowerCase());
  if (!chosen) throw new Error(`${text(input.method) || "Cash"} is not an active remittance method.`);
  const reference = chosen.isCash ? "" : text(input.reference);
  if (!chosen.isCash) {
    const problem = paymentReferenceProblem(reference, chosen.name);
    if (problem) throw new Error(problem);
  }
  const amount = -Number(row.difference);
  const actor = getEncoder();
  return inTransaction(async (tx) => {
    const [paid] = await markOwedShortsPaid(tx, [id], { method: chosen.isCash ? "" : chosen.name, reference, how: chosen.isCash ? "cash" : `${chosen.name} ref ${reference}` });
    // GCash or bank: its own non-cash record, with the bank receipts (as pending cash paid by bank does).
    if (!chosen.isCash) await addDeposit({ date: manilaNow().date, amount, bankAccount: chosen.name, transferType: chosen.name, mas: text(row.mas), nonCash: true, remarks: `Ref ${reference} · Short ${id} paid by MAS` }, { employeeId: actor.employeeId, name: actor.name, branch: text(row.branch) });
    return { id, mas: paid.mas, amount, method: chosen.name, cash: chosen.isCash, message: `${paid.mas}'s short of ${peso(amount)} (${row.date_remitted ? `remitted ${text(row.date_remitted)}` : id}) recorded as paid by ${chosen.isCash ? "cash: it is in your report of today as Turnover settled" : `${chosen.name} ref ${reference}: with the bank receipts in your report of today`}.` };
  });
}

/** The owed shorts ticked in the Mark remitted window, checked: still owed, of this MAS and branch. */
export async function owedForHandover(db: Queryable, ids: string[], masEmployeeId: string, branch: string) {
  if (!ids.length) return [];
  const owed = await owedShorts({ branch, masEmployeeId }, db);
  const picked = owed.filter((item) => ids.includes(item.id));
  if (picked.length !== ids.length) throw new Error("A short ticked is no longer owed by this MAS (paid or changed meanwhile). Close the window and open it again.");
  return picked;
}
