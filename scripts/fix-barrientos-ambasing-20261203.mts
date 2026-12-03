/**
 * December 3, 2026 (owner: "fix barrientos report, and ambasing why negative in december 3"):
 *
 * 1. BARRIENTOS, RUTCHELYN (TORIL): the 16,024.80 she still held at the end of December 1 was recorded twice as Turned
 *    over to Finance, both waiting for Finance: DEP-20261203014908-E45F dated December 2 (recorded 09:49) and
 *    DEP-20261203051423-LM0E dated December 1 (recorded 13:14), so December 2 went to -16,024.80 and carried. Fix: void the
 *    December 2 record and keep the December 1 one (the day whose cash it is, as the other clerks record it).
 * 2. AMBASING, CHARNNY (CALINAN), December 3: PUYA, JIRAMAY's batch CBT-20261203051333-DS0B (722.40) is a Bank Deposit
 *    batch, so no cash came in, and a minute later she typed DEP-20261203051455-RBW0 rcbc 722.40 (ref 01031226028961) as a
 *    cash deposit, which took 722.40 out of cash she never held (-722.40). Fix: that record becomes non-cash (it is the
 *    batch's bank record).
 *
 * The Audit Log keeps the old values. Prints the reports before and after.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-barrientos-ambasing-20261203.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-barrientos-ambasing-20261203.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const DUPLICATE = "DEP-20261203014908-E45F", KEPT = "DEP-20261203051423-LM0E", TYPED = "DEP-20261203051455-RBW0";
const BARRIENTOS = { employeeId: "MD-2026-0081", name: "BARRIENTOS, RUTCHELYN", branch: "TORIL" };
const AMBASING = { employeeId: "DNDO-2026-0002", name: "AMBASING, CHARNNY", branch: "CALINAN" };
const { runAsSystem } = await import("../lib/encoder-context");
const { inTransaction } = await import("../lib/db");
const { buildClerkReport } = await import("../lib/clerk-report");
const schema = await import("../db/schema");
const { inArray } = await import("drizzle-orm");
const show = async (label: string) => {
  for (const clerk of [BARRIENTOS, AMBASING]) for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
    const { cash } = await buildClerkReport("daily", day, clerk, clerk.branch);
    console.log(`${label} ${clerk.name} ${clerk.branch} ${day}: opening ${cash.cashBeg} · cash in ${cash.totalCashIn} · out ${cash.totalCashOut} · ending ${cash.remainingCashOnHand} · bank or e-wallet ${cash.nonCashRecorded}`);
  }
};
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  await show("before");
  if (!apply) {
    const d = schema.bank_deposits;
    await inTransaction(async (tx) => {
      const rows = await tx.select().from(d).where(inArray(d.deposit_id, [DUPLICATE, KEPT, TYPED]));
      for (const row of rows) console.log(`${row.deposit_id} ${row.deposit_date} ${row.branch} ${row.transfer_type} ${row.amount} non-cash ${row.non_cash} ${row.status} finance ${row.finance_status ?? ""}`);
    });
    console.log("Dry run: nothing saved. Add --apply to save.");
    return;
  }
  const d = schema.bank_deposits;
  await inTransaction(async (tx) => {
    const rows = await tx.select().from(d).where(inArray(d.deposit_id, [DUPLICATE, KEPT, TYPED])).for("update");
    const byId = new Map(rows.map((row) => [row.deposit_id, row]));
    const dup = byId.get(DUPLICATE), kept = byId.get(KEPT), typed = byId.get(TYPED);
    if (!dup || !kept || dup.status === "Voided" || kept.status === "Voided" || Number(dup.amount) !== 16024.8 || Number(kept.amount) !== 16024.8 || dup.finance_status === "Confirmed") throw new Error("The Finance records changed since; check them first.");
    if (!typed || typed.status === "Voided" || typed.non_cash || Number(typed.amount) !== 722.4) throw new Error("The typed deposit changed since; check it first.");
    await tx.update(d).set({ status: "Voided", void_reason: `Owner fix December 3, 2026: the same 16,024.80 is recorded as ${KEPT} dated December 1` }).where(inArray(d.deposit_id, [DUPLICATE]));
    await tx.update(d).set({ non_cash: true }).where(inArray(d.deposit_id, [TYPED]));
  });
  console.log("Applied.");
  await show("after ");
});
process.exit(0);
