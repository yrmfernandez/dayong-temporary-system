/**
 * How each part of a batch was paid (owner, December 2, 2026, approved mockup "Fidelity and penalty: cash or non-cash,
 * like the remittance"). A batch has its remittance method; the Fidelity and the penalty each have their own Paid by,
 * blank meaning the same as the remittance. Each part then goes to the cash on hand (paid in cash) or to bank / e-wallet
 * (not cash), in the clerk's report, the carried cash and the cash counted, and the non-cash parts are recorded in Bank
 * Deposits (non-cash, no cash out), one record per transfer (method and reference).
 *
 * No runtime imports: the forms, the save routes and the tests use it as is.
 */
export const SAME_AS_REMITTANCE = "";
const text = (value: unknown) => String(value ?? "").trim();
const cents = (value: number) => Math.round((Number(value) || 0) * 100);

/** The method a part was paid by: its own, or the remittance method when blank. */
export const paidByOf = (own: unknown, remittanceMethod: string) => text(own) || text(remittanceMethod) || "Cash";

export type Part = { part: "Remittance" | "Fidelity" | "Penalty"; amount: number; method: string; reference: string };

/**
 * The batch's parts with their method and reference, and what is cash and what goes to Bank Deposits. `isCash` says
 * whether a method is cash (Master Data → Remittance methods). A part with the remittance method uses the batch's
 * reference; a part with its own non-cash method needs its own reference (`problem` says so).
 */
export function splitParts(input: {
  remittance: number; method: string; reference?: string;
  fidelity?: number; fidelityPaidBy?: string; fidelityReference?: string;
  penalty?: number; penaltyPaidBy?: string; penaltyReference?: string;
}, isCash: (method: string) => boolean) {
  const own = (paidBy: unknown, reference: unknown) => {
    const method = paidByOf(paidBy, input.method);
    const same = !text(paidBy) || text(paidBy).toLowerCase() === text(input.method).toLowerCase();
    return { method, reference: same ? text(input.reference) : text(reference) };
  };
  const parts: Part[] = [
    { part: "Remittance", amount: Number(input.remittance) || 0, method: paidByOf("", input.method), reference: text(input.reference) },
    { part: "Fidelity", amount: Number(input.fidelity) || 0, ...own(input.fidelityPaidBy, input.fidelityReference) },
    { part: "Penalty", amount: Number(input.penalty) || 0, ...own(input.penaltyPaidBy, input.penaltyReference) },
  ].filter((item) => cents(item.amount) > 0) as Part[];
  const cash = parts.filter((item) => isCash(item.method)), nonCash = parts.filter((item) => !isCash(item.method));
  // One Bank Deposits record per transfer: the same method and reference together.
  const transfers = [...nonCash.reduce((map, item) => {
    const key = `${item.method.toLowerCase()}|${item.reference.toLowerCase()}`;
    const found = map.get(key) ?? { method: item.method, reference: item.reference, amount: 0, parts: [] as string[] };
    found.amount = (cents(found.amount) + cents(item.amount)) / 100; found.parts.push(item.part);
    return map.set(key, found);
  }, new Map<string, { method: string; reference: string; amount: number; parts: string[] }>()).values()];
  const missing = nonCash.find((item) => item.part !== "Remittance" && !item.reference);
  return {
    parts,
    cashTotal: cash.reduce((total, item) => total + cents(item.amount), 0) / 100,
    nonCashTotal: nonCash.reduce((total, item) => total + cents(item.amount), 0) / 100,
    /** The non-cash Fidelity and penalty (taken off the cash counted of a cash batch). */
    nonCashExtras: nonCash.filter((item) => item.part !== "Remittance").reduce((total, item) => total + cents(item.amount), 0) / 100,
    transfers,
    problem: missing ? `Enter the ${missing.method} reference no. of the ${missing.part.toLowerCase()} (the transaction or deposit slip number).` : "",
  };
}
