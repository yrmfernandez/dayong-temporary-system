/**
 * December 3, 2026 (owner: "it should also apply to other clerks"): Bank Deposits records typed by hand as non-cash
 * whose entries were encoded as Cash, so the money never left the clerk's cash on hand although it is in the bank:
 * PAÑARES, NIMFA (her AUB deposits of the day's cash and GCash; every entry of hers is cash), BARRIENTOS, RUTCHELYN (MAS
 * deposits of November 29 to December 1 for collections encoded as Cash), ABESIA, DARYL JANE (GCash 943, TIBUNGCO).
 * Fix: these records become cash deposited (non_cash false), so they take the cash out like a bank deposit. The Audit
 * Log keeps the old value. Prints each branch's report before and after.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-non-cash-typed-20261203.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-non-cash-typed-20261203.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const IDS = [
  "DEP-20261201073236-1KXF", "DEP-20261201073420-ZNL6", "DEP-20261201073540-M9Y2", "DEP-20261202052854-P8QM", "DEP-20261202052957-3VCF", "DEP-20261201074102-TM9F",
  "DEP-20261202052658-WCRA", "DEP-20261201072750-HARZ", "DEP-20261201073016-5X4F", "DEP-20261202064131-I6R0", "DEP-20261202053225-T3YN",
  "DEP-20261203004739-27ZS", "DEP-20261203010549-XWW5", "DEP-20261203005502-59PR", "DEP-20261203005111-1V97", "DEP-20261203004959-6OS1",
  "DEP-20261201091847-DD5O",
];
const { runAsSystem } = await import("../lib/encoder-context");
const { inTransaction } = await import("../lib/db");
const { buildClerkReport } = await import("../lib/clerk-report");
const schema = await import("../db/schema");
const { inArray } = await import("drizzle-orm");
class DryRun extends Error {}
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  try {
    await inTransaction(async (tx) => {
      const rows = await tx.select().from(schema.bank_deposits).where(inArray(schema.bank_deposits.deposit_id, IDS)).for("update");
      if (rows.length !== IDS.length || rows.some((row) => !row.non_cash || row.status === "Voided" || row.handover_clearing_id)) throw new Error(`Unexpected records: ${rows.length} of ${IDS.length}, or one changed since.`);
      const branches = [...new Map(rows.map((row) => [`${row.employee_id}|${row.branch}`, { employeeId: String(row.employee_id), name: String(row.employee_name), branch: String(row.branch) }])).values()];
      const show = async () => {
        const out: string[] = [];
        for (const clerk of branches) for (const day of ["2026-12-01", "2026-12-02", "2026-12-03"]) {
          const { cash } = await buildClerkReport("daily", day, clerk, clerk.branch);
          out.push(`${clerk.name} ${clerk.branch} ${day}: bank deposits ${cash.forwardedToBank} · non-cash recorded ${cash.nonCashRecorded} · ending ${cash.remainingCashOnHand}`);
        }
        return out;
      };
      const before = await show();
      await tx.update(schema.bank_deposits).set({ non_cash: false }).where(inArray(schema.bank_deposits.deposit_id, IDS));
      const after = await show();
      before.forEach((line, index) => console.log(`${line}\n   after → ${after[index].split(": ")[1]}`));
      if (!apply) throw new DryRun();
    });
    console.log("Applied.");
  } catch (error) {
    if (error instanceof DryRun) console.log("Dry run: nothing saved. Add --apply to save.");
    else throw error;
  }
});
process.exit(0);
