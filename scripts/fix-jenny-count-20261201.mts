/**
 * CABALLERO, JENNY (MINTAL), December 3, 2026 (owner: "go ahead, we need to fix it"): at 16:25 on December 2 she recorded a
 * cash count of 70,965 dated December 1 (CNT-20261202082522-GYMV), 18 seconds before her 70,965 Remitted to Finance dated
 * December 1; Finance confirmed it at 18:44. A count is the cash held before the day's transactions, so Dec 1 opened with
 * 70,965, counted the same cash twice (Total cash available 150,403.70) and carried 71,301 to Dec 2. It was the cash at the
 * end of Dec 1. Fix: set the count Rejected with a note (the clerk sees it); Dec 1 and Dec 2 then open with no count.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-jenny-count-20261201.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-jenny-count-20261201.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const COUNT = "CNT-20261202082522-GYMV", CLERK = "MD-2026-0078";
const NOTE = "Rejected by the system (owner, December 3, 2026): 70,965 was the cash at the end of December 1, the amount remitted to Finance, not the cash held before the day's transactions. Record a new count of the cash you hold before today's entries.";
const { runAsSystem, getEncoder } = await import("../lib/encoder-context");
const { inTransaction } = await import("../lib/db");
const { buildClerkReport } = await import("../lib/clerk-report");
const schema = await import("../db/schema");
const { eq } = await import("drizzle-orm");
const clerk = { employeeId: CLERK, name: "CABALLERO, JENNY", branch: "MINTAL" };
const show = async (label: string) => {
  for (const day of ["2026-12-01", "2026-12-02"]) {
    const { cash } = await buildClerkReport("daily", day, clerk, "MINTAL");
    console.log(`${label} ${day}: opening ${cash.cashBeg} · total cash available ${cash.totalCashIn} · out ${cash.totalCashOut} · ending ${cash.remainingCashOnHand}`);
  }
};
class DryRun extends Error {}
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  await show("before");
  try {
    await inTransaction(async (tx) => {
      const [row] = await tx.select().from(schema.cash_counts).where(eq(schema.cash_counts.count_id, COUNT)).for("update");
      if (!row || row.employee_id !== CLERK || row.status !== "Confirmed" || Number(row.amount) !== 70965) throw new Error(`Unexpected count: ${JSON.stringify(row)}`);
      const actor = getEncoder();
      await tx.update(schema.cash_counts).set({ status: "Rejected", decided_by_employee_id: null, decided_by_name: "System (owner fix)", decided_at: actor.encodedAt, decision_note: NOTE })
        .where(eq(schema.cash_counts.count_id, COUNT));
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
