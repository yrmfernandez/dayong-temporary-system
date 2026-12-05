/**
 * BARRIENTOS, RUTCHELYN (TORIL), December 5, 2026 (owner: "barrientos have -308.00 opening balance, how to fix this";
 * "jo ann correction is correct"). On December 5 BAUTISTA, JO-ANN E. corrected ABENOJA's OR 20293 B
 * (COL-20261201112422-U0D6, encoded December 1) from 700 (net 616) to 350 (net 308): "Corrected the amount remitted".
 * The 16,024.80 Turned over to Finance dated December 1 (DEP-20261203051423-LM0E) was typed from the report before the
 * correction, so December 1 ended at -308 and carried. The correction stands, so the cash turned over was 15,716.80.
 * Fix: set that record to 15,716.80 with a note (Finance's confirmation is kept). The Audit Log keeps the old amount.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-barrientos-turnover-20261205.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-barrientos-turnover-20261205.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const DEPOSIT = "DEP-20261203051423-LM0E", FROM = 16024.8, TO = 15716.8;
const NOTE = "Amount corrected by the system (owner, December 5, 2026): 16,024.80 to 15,716.80 after OR 20293 B (COL-20261201112422-U0D6) was corrected from 616 to 308 net.";
const clerk = { employeeId: "MD-2026-0081", name: "BARRIENTOS, RUTCHELYN" };
const { runAsSystem } = await import("../lib/encoder-context");
const { inTransaction } = await import("../lib/db");
const { buildClerkReport } = await import("../lib/clerk-report");
const { reportLockProblem } = await import("../lib/daily-audit");
const schema = await import("../db/schema");
const { eq } = await import("drizzle-orm");
const show = async (label: string) => {
  for (const branch of ["TORIL", ""]) for (const day of ["2026-12-01", "2026-12-02", "2026-12-05"]) {
    const { cash } = await buildClerkReport("daily", day, clerk, branch);
    console.log(`${label} ${branch || "(all)"} ${day}: opening ${cash.cashBeg} · in ${cash.totalCashIn} · turned over ${cash.turnedOverToFinance} · out ${cash.totalCashOut} · ending ${cash.remainingCashOnHand}`);
  }
};
class DryRun extends Error {}
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  console.log(`Dec 1 lock: ${(await reportLockProblem(clerk.employeeId, "2026-12-01")) || "open"}`);
  await show("before");
  try {
    await inTransaction(async (tx) => {
      const d = schema.bank_deposits;
      const [row] = await tx.select().from(d).where(eq(d.deposit_id, DEPOSIT)).for("update");
      if (!row || row.employee_id !== clerk.employeeId || row.status !== "Posted" || Number(row.amount) !== FROM || row.transfer_type !== "Turned over to Finance") throw new Error(`Unexpected record: ${JSON.stringify(row)}`);
      await tx.update(d).set({ amount: TO, remarks: [row.remarks, NOTE].filter(Boolean).join(" · ") }).where(eq(d.deposit_id, DEPOSIT));
      await show("after ");
      if (!apply) throw new DryRun();
    });
    console.log("Applied.");
  } catch (error) {
    if (error instanceof DryRun) console.log("Dry run: nothing saved. Add --apply to save.");
    else throw error;
  }
});
process.exit(0);
