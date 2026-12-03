/**
 * December 3, 2026 (owner: "in jenny report, there is over, she put it in the pending to be encoding but it becomes cash
 * even it is not cash"): CABALLERO, JENNY's ALCARIA, EMERITA handover CLR-20261203065742-WJY9 was 1,686 all by bank
 * transfer for 1,466; she recorded the 220 over as pending cash PND-20261203073908-LNCB, which took it off the over
 * (TOV-20261203071259-FCK5, settled Pending cash recorded) and counted 220 as cash on hand she does not hold. Now an over
 * on a bank or e-wallet batch is with the bank receipts and pending cash is not taken off it (lib/turnover-variance.ts).
 *
 * Finds every pending line taken off an over of a bank or e-wallet batch, voids the line and gives the over back (turnover
 * amount, difference, open again, and the slip's cash received if it is still waiting). Prints the reports before and after.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-pending-bank-over-20261203.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-pending-bank-over-20261203.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const { runAsSystem } = await import("../lib/encoder-context");
const { inTransaction } = await import("../lib/db");
const { buildClerkReport } = await import("../lib/clerk-report");
const { nonCashVarianceIds } = await import("../lib/turnover-variance");
const { sql } = await import("drizzle-orm");
const rowsOf = <T,>(result: unknown) => (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as T[];
class DryRun extends Error {}
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  try {
    await inTransaction(async (tx) => {
      const taken = rowsOf<{ id: string; note: string; control: number; difference: number; status: string; remittance_id: string | null; clerk: string; clerk_id: string; branch: string; day: string }>(await tx.execute(sql`
        select variance_id as id, note, control_total::float8 as control, difference::float8 as difference, status, remittance_id, encoded_by_name as clerk, encoded_by_employee_id as clerk_id, branch, date_remitted::text as day
        from turnover_variances where note like '%Pending cash PND-%recorded: −₱%' for update`));
      const bank = await nonCashVarianceIds(tx, taken.map((row) => row.id));
      const fixes = taken.filter((row) => bank.has(row.id));
      if (!fixes.length) { console.log("No pending line was taken off a bank or e-wallet over."); return; }
      const show = async (label: string) => {
        for (const row of fixes) {
          const { cash } = await buildClerkReport("daily", row.day, { employeeId: row.clerk_id, name: row.clerk }, row.branch);
          console.log(`${label} ${row.clerk} ${row.branch} ${row.day}: pending ${cash.pendingCash} · over in cash ${cash.turnoverShortOver} · bank or e-wallet ${cash.nonCashNet} · ending ${cash.remainingCashOnHand}`);
        }
      };
      await show("before");
      for (const row of fixes) {
        for (const match of row.note.matchAll(/Pending cash (PND-[A-Z0-9-]+) recorded: −₱([\d.]+)/g)) {
          const [, pendingId, amountText] = match, amount = Number(amountText);
          const [line] = rowsOf<{ status: string; uses: number; closed: string | null }>(await tx.execute(sql`select status, closed_on::text as closed, (select count(*) from pending_cash_uses u where u.pending_id = p.pending_id)::int as uses from pending_cash p where pending_id = ${pendingId} for update`));
          if (!line || line.status === "Voided") continue;
          if (Number(line.uses) || line.closed) throw new Error(`${pendingId} is already encoded or closed; correct it by hand.`);
          await tx.execute(sql`update pending_cash set status = 'Voided', void_reason = ${`Owner fix December 3, 2026: the over of ${row.id} was paid by bank or e-wallet, not cash`} where pending_id = ${pendingId}`);
          await tx.execute(sql`update turnover_variances set control_total = control_total + ${amount}, difference = difference + ${amount}, status = 'Open', resolution = null, resolved_by_name = null, resolved_at = null, settlement = null, settled_cash = null, settled_on = null,
              note = left(concat_ws(' | ', note, ${`Pending cash ${pendingId} voided (owner fix): the over was paid by bank or e-wallet, back to ₱${amount.toFixed(2)} more`}::text), 2000) where variance_id = ${row.id}`);
          if (row.remittance_id) await tx.execute(sql`update remittances set total_remittance = total_remittance + ${amount}, difference = round((total_remittance + ${amount} - coalesce(gross_collection, 0))::numeric, 2),
              status = case when status = 'Pending Approval' and round((total_remittance + ${amount} - coalesce(gross_collection, 0))::numeric, 2) <> 0 then 'Discrepancy' else status end
            where remittance_id = ${row.remittance_id} and status in ('Pending Approval', 'Discrepancy')`);
          console.log(`${pendingId} voided; ${row.id} over back by ${amount} (${row.clerk}, ${row.branch}, ${row.day})`);
        }
      }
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
