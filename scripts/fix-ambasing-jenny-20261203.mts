/**
 * December 3, 2026 (owner: "yes, also for jenny there is 28"): three entries that left cash on hand the clerks do not hold.
 *
 * 1. AMBASING, CHARNNY (CALINAN), December 1: CANCILLER, MICHAEL's Collections handover CLR-20261201054448-VF4S received
 *    4,018.70 for 4,185.90 expected (short 167.20, open TOV-20261201055905-J5IY). On December 2 BAUTISTA, JO-ANN E.
 *    corrected COL-20261201055905-Y2V8 380 → 570 (company share 334.40 → 501.60, +167.20); the slip's expected became
 *    4,353.10 but the short kept the old system total 4,185.90. On December 3 the clerk set cash received 4,353.10, so the
 *    slip matches and the stale short turned into a 167.20 over her report counted as cash and carried. Fix: the
 *    turnover's system total follows the entry correction (+167.20, lib/turnover-variance.ts followEntriesEdit, which
 *    entry edits now call), difference 0, settled Entries corrected.
 * 2. AMBASING, CHARNNY, December 2: the 16 Fidelity on ASILO, MARY JANE's Bank Deposit batch CBT-20261202052324-S6QZ
 *    (COL-20261202052324-631Q) was paid in cash: the bank record is 1,084 without it and her cash deposit for ASILO is
 *    226 = 210 cash collection + 16. Saved before Paid by existed, so it took the batch method. Fix: Fidelity paid by Cash.
 * 3. CABALLERO, JENNY (MINTAL), December 1: ALCARIA, EMERITA paid 8,225 all by bank transfer (refs 2903353 / 2824475) for
 *    8,197 of entries; the 28 is her Fidelity, recorded as a Fidelity slip, which counts as cash when Paid by is blank. The
 *    bank records (660 + 5,665 + 1,900 = 8,225) already hold it. Fix: the slip's Fidelity paid by Bank Transfer with those refs.
 *
 * After: both clerks end December 1, 2 and 3 at 0. The Audit Log and Record Corrections keep the old values.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-ambasing-jenny-20261203.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-ambasing-jenny-20261203.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const REMITTANCE = "REM-20261201055906-1IO1", VARIANCE = "TOV-20261201055905-J5IY", ASILO_ENTRY = "COL-20261202052324-631Q";
const JENNY = { employeeId: "MD-2026-0078", name: "CABALLERO, JENNY", branch: "MINTAL" };
const CHARNNY = { employeeId: "DNDO-2026-0002", name: "AMBASING, CHARNNY", branch: "CALINAN" };
const { runAsSystem } = await import("../lib/encoder-context");
const { getDb, inTransaction } = await import("../lib/db");
const { buildClerkReport } = await import("../lib/clerk-report");
const { followEntriesEdit } = await import("../lib/turnover-variance");
const schema = await import("../db/schema");
const { and, eq, ilike, notInArray } = await import("drizzle-orm");
const show = async (label: string) => {
  for (const clerk of [CHARNNY, JENNY]) for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
    const { cash } = await buildClerkReport("daily", day, clerk, clerk.branch);
    console.log(`${label} ${clerk.name} ${day}: opening ${cash.cashBeg} · cash in ${cash.totalCashIn} · out ${cash.totalCashOut} · ending ${cash.remainingCashOnHand}`);
  }
};
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  const db = getDb();
  const [slip] = await db.select().from(schema.remittances).where(eq(schema.remittances.remittance_id, REMITTANCE));
  const [variance] = await db.select().from(schema.turnover_variances).where(eq(schema.turnover_variances.variance_id, VARIANCE));
  if (!slip || Number(slip.total_remittance) !== 4353.1 || Number(slip.gross_collection) !== 4353.1 || !["Pending Approval", "Discrepancy"].includes(String(slip.status))) throw new Error(`Unexpected remittance: ${JSON.stringify({ total: slip?.total_remittance, gross: slip?.gross_collection, status: slip?.status })}`);
  if (!variance || variance.status !== "Open" || Number(variance.difference) !== 167.2 || Number(variance.system_total) !== 4185.9) throw new Error(`Unexpected variance: ${JSON.stringify({ status: variance?.status, difference: variance?.difference })}`);
  const [entry] = await db.select().from(schema.collections).where(eq(schema.collections.collection_id, ASILO_ENTRY));
  if (!entry || Number(entry.fidelity_amount) !== 16 || String(entry.fidelity_paid_by ?? "") !== "" || entry.encoded_by_employee_id !== CHARNNY.employeeId) throw new Error(`Unexpected entry: ${JSON.stringify({ fidelity: entry?.fidelity_amount, paidBy: entry?.fidelity_paid_by })}`);
  const r = schema.remittances;
  const fidelitySlips = await db.select().from(r).where(and(eq(r.remittance_type, "Fidelity"), ilike(r.mas, "ALCARIA, EMERITA%"), eq(r.date_remitted, "2026-12-01"), notInArray(r.status, ["Voided", "Rejected"])));
  const alcaria = fidelitySlips.filter((row) => Number(row.fidelity_amount) === 28 && [row.received_by_employee_id, row.encoded_by_employee_id].includes(JENNY.employeeId));
  if (alcaria.length !== 1 || String(alcaria[0].fidelity_paid_by ?? "") !== "") throw new Error(`Unexpected ALCARIA Fidelity slips: ${JSON.stringify(fidelitySlips.map((row) => ({ id: row.remittance_id, amount: row.fidelity_amount, paidBy: row.fidelity_paid_by })))}`);
  console.log(`1. ${VARIANCE} system total 4,185.90 → 4,353.10 (slip ${REMITTANCE} expected and cash received 4,353.10): +167.20 over → 0, settled Entries corrected`);
  console.log(`2. ${ASILO_ENTRY} Fidelity 16 paid by (blank = Bank Deposit) → Cash`);
  console.log(`3. ${alcaria[0].remittance_id} ALCARIA Fidelity 28 paid by (blank = cash) → Bank Transfer, ref 2903353 / 2824475`);
  await show("before");
  if (!apply) { console.log("Dry run: nothing saved. Add --apply to save."); return; }
  await inTransaction(async (tx) => {
    const settled = await followEntriesEdit(tx, REMITTANCE, 167.2, "Entry COL-20261201055905-Y2V8 corrected December 2 (380 → 570, company share +167.20); system total followed by the owner fix, December 3, 2026");
    if (!settled?.settled) throw new Error(`The difference did not settle: ${JSON.stringify(settled)}`);
    await tx.update(schema.collections).set({ fidelity_paid_by: "Cash" }).where(and(eq(schema.collections.collection_id, ASILO_ENTRY), eq(schema.collections.fidelity_amount, 16)));
    await tx.update(r).set({ fidelity_paid_by: "Bank Transfer", fidelity_reference: "2903353 / 2824475" }).where(eq(r.remittance_id, alcaria[0].remittance_id));
  });
  console.log("Applied.");
  await show("after ");
});
process.exit(0);
