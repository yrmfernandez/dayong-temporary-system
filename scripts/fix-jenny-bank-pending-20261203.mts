/**
 * December 3, 2026 (owner: "do it", pending cash paid by bank): CABALLERO, JENNY's ALCARIA, EMERITA handover
 * CLR-20261203065742-WJY9 was 1,686 all by bank transfer (ref 2449884) for 1,466; the 220 is for entries still to be
 * encoded. Her cash pending line for it was voided (scripts/fix-pending-bank-over-20261203.mts) and the over is open with
 * the bank receipts. Records it again as pending paid by Bank Transfer: it takes the bank over (TOV-20261203071259-FCK5,
 * settled Pending cash recorded), is not cash, and needs no Bank Deposits record of its own (the handover's holds it).
 * When she encodes ALCARIA's entries as a Bank Transfer batch, she takes it in the save bar and nothing doubles.
 * Run after migration 0066 (npm run prod -- npm run db:migrate).
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-jenny-bank-pending-20261203.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-jenny-bank-pending-20261203.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const VARIANCE = "TOV-20261203071259-FCK5";
const clerk = { employeeId: "MD-2026-0078", name: "CABALLERO, JENNY", branch: "MINTAL" };
const { runAsSystem } = await import("../lib/encoder-context");
const { getDb, inTransaction } = await import("../lib/db");
const { buildClerkReport } = await import("../lib/clerk-report");
const { addPendingCash } = await import("../lib/pending-cash");
const { sql } = await import("drizzle-orm");
const rowsOf = <T,>(result: unknown) => (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as T[];
class DryRun extends Error {}
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  const [over] = rowsOf<{ status: string; difference: number; mas_id: string; mas: string }>(await getDb().execute(sql`select status, difference::float8 as difference, accountable_employee_id as mas_id, mas from turnover_variances where variance_id = ${VARIANCE}`));
  if (!over || over.status !== "Open" || over.difference !== 220) throw new Error(`Unexpected over: ${JSON.stringify(over)}`);
  const show = async (label: string) => {
    const { cash } = await buildClerkReport("daily", "2026-12-03", clerk, clerk.branch);
    console.log(`${label} Dec 3: pending cash ${cash.pendingCash} · pending bank ${cash.pendingBank} · over on bank batches ${cash.turnoverNonCash} · bank or e-wallet ${cash.nonCashNet} · ending cash ${cash.remainingCashOnHand}`);
  };
  await show("before");
  try {
    await inTransaction(async () => {
      const saved = await addPendingCash({ masEmployeeId: over.mas_id, masName: over.mas, amount: 220, kind: "Collections", date: "2026-12-03", paidBy: "Bank Transfer", reference: "2449884", note: "In handover CLR-20261203065742-WJY9 (1,686 by bank for 1,466): entries still to be encoded" }, clerk, "2026-12-03");
      console.log(`${saved.id}: pending Bank Transfer 220 for ${over.mas}; took ${saved.absorbed} off ${VARIANCE}`);
      if (saved.absorbed !== 220) throw new Error("It did not take the whole over; nothing saved.");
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
