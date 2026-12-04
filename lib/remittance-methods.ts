import { isSalaryDeduction } from "@/lib/salary-deduction";
import { asc, eq } from "drizzle-orm";

import { currentDb, encodedBy, schema } from "@/lib/db";
import { createReadableId } from "@/lib/readable-id";
import { splitParts } from "@/lib/payment-parts";

const text = (value: unknown) => String(value ?? "").trim();
const methods = schema.remittance_methods;

export type PaymentMethod = {
  id: string;
  name: string;
  /** Cash is handed over physically; other methods are verified against a bank or e-wallet reference. */
  isCash: boolean;
  requiresReference: boolean;
  status: "active" | "inactive";
};

export async function getPaymentMethods(): Promise<PaymentMethod[]> {
  const rows = await currentDb().select().from(methods).orderBy(asc(methods.remittance_method_id));
  return rows.map((row) => ({
    id: row.remittance_method_id,
    name: text(row.method_name),
    isCash: row.is_cash,
    requiresReference: row.requires_reference,
    status: text(row.status).toLowerCase() === "inactive" ? "inactive" : "active",
  }));
}

export async function findActivePaymentMethod(name: string) {
  const method = (await getPaymentMethods()).find((item) => item.status === "active" && item.name.toLowerCase() === text(name).toLowerCase());
  if (!method) throw new Error("Select an active remittance method.");
  return method;
}

export async function savePaymentMethod(input: Record<string, unknown>) {
  const id = text(input.id), name = text(input.name);
  const isCash = Boolean(input.isCash), requiresReference = !isCash && Boolean(input.requiresReference);
  const status = text(input.status) === "inactive" ? "inactive" : "active";
  if (!name || name.length > 60) throw new Error("Enter a remittance method name of up to 60 characters.");
  const existing = await getPaymentMethods();
  if (existing.some((method) => method.name.toLowerCase() === name.toLowerCase() && method.id !== id)) throw new Error("That remittance method already exists.");
  const values = { method_name: name, is_cash: isCash, requires_reference: requiresReference, status };
  if (id) {
    const updated = await currentDb().update(methods).set(values).where(eq(methods.remittance_method_id, id)).returning({ id: methods.remittance_method_id });
    if (!updated.length) throw new Error("Remittance method not found.");
    return { id, name, isCash, requiresReference, status };
  }
  const created = createReadableId("PMT");
  await currentDb().insert(methods).values({ remittance_method_id: created, ...values, ...encodedBy() });
  return { id: created, name, isCash, requiresReference, status };
}

/**
 * Paid by for the Fidelity and penalty of a batch being saved (owner, December 2, 2026; lib/payment-parts.ts). Blank =
 * same as the remittance method; otherwise an active method. A non-cash part with its own method needs its own reference.
 * A handover batch (Mark remitted) keeps them with the handover's lines. Returns what is stored on the batch's first row
 * and the split into cash and Bank Deposits transfers.
 */
export async function batchPaidBy(body: Record<string, unknown>, batch: { method: PaymentMethod; reference: string; remittance: number; fidelity: number; penalty: number; handover: boolean }) {
  const all = (await getPaymentMethods()).filter((item) => item.status === "active");
  const cashNames = new Set(all.filter((item) => item.isCash).map((item) => item.name.toLowerCase()).concat("cash"));
  const own = (value: unknown, amount: number) => {
    const name = batch.handover || !(amount > 0) ? "" : text(value);
    if (!name || name.toLowerCase() === batch.method.name.toLowerCase()) return "";
    const found = all.find((item) => item.name.toLowerCase() === name.toLowerCase());
    if (!found) throw new Error(`${name} is not an active remittance method.`);
    // A MAS's Fidelity or penalty is their own money handed over, never a salary deduction (lib/salary-deduction.ts).
    if (isSalaryDeduction(found.name)) throw new Error("Salary deduction cannot pay the Fidelity or penalty.");
    return found.name;
  };
  const fidelityPaidBy = own(body.fidelityPaidBy, batch.fidelity), penaltyPaidBy = own(body.penaltyPaidBy, batch.penalty);
  const fidelityReference = fidelityPaidBy ? text(body.fidelityReference).slice(0, 100) : "", penaltyReference = penaltyPaidBy ? text(body.penaltyReference).slice(0, 100) : "";
  const split = splitParts({ remittance: batch.remittance, method: batch.method.name, reference: batch.reference, fidelity: batch.fidelity, fidelityPaidBy, fidelityReference, penalty: batch.penalty, penaltyPaidBy, penaltyReference }, (method) => cashNames.has(method.toLowerCase()));
  if (split.problem) throw new Error(split.problem);
  return { fidelityPaidBy, fidelityReference, penaltyPaidBy, penaltyReference, split };
}
