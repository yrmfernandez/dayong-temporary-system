/**
 * CABALLERO, JENNY (MINTAL), December 2, 2026: she encoded SUYMAN, NELSON's ₱2,078 collections (CBT-20261202053545-J0Z1,
 * Date Remitted Dec 1) at 13:35, then typed ₱2,078 as pending cash on the Dec 1 report (13:44) and recorded the same as a
 * pending cash line (15:38). The line was never linked, so Dec 1 counted ₱4,156 pending and Dec 2 counted the ₱2,078 twice.
 * Fix: link the line to that batch (encoded Dec 2) and set the typed pending cash of the Dec 1 report to 0.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-jenny-pending-20261202.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-jenny-pending-20261202.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const LINE = "PND-20261202073853-0E2A", BATCH = "CBT-20261202053545-J0Z1", NOTE = "MD-2026-0078|daily|2026-12-01|MINTAL", CLERK = "MD-2026-0078";
const { runAsSystem } = await import("../lib/encoder-context");
const { encodedBatchesFor, linkPendingToBatch } = await import("../lib/pending-cash");
const { inTransaction, currentDb } = await import("../lib/db");
const { buildClerkReport } = await import("../lib/clerk-report");
const { sql } = await import("drizzle-orm");
const admin = { employeeId: "SYSTEM", isAdmin: true };
const clerk = { employeeId: CLERK, name: "CABALLERO, JENNY", branch: "MINTAL" };
const show = async (label: string) => {
  for (const day of ["2026-12-01", "2026-12-02"]) {
    const { cash } = await buildClerkReport("daily", day, clerk, "MINTAL");
    console.log(`${label} ${day}: pending ${cash.pendingCash} (typed ${cash.pendingTyped}) · collection net ${cash.collectionNet} · remaining ${cash.remainingCashOnHand}`);
  }
};
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  const batches = await encodedBatchesFor(LINE, admin);
  console.log("batches:", batches.map((batch) => [batch.key, batch.kind, batch.encodedOn, batch.dateRemitted, batch.entryIds.length, batch.total, batch.free]));
  if (!batches.some((batch) => batch.key === BATCH)) throw new Error(`${BATCH} is not offered for ${LINE}.`);
  await show("before");
  if (!apply) return;
  await inTransaction(async () => {
    const linked = await linkPendingToBatch(LINE, { batchKey: BATCH }, admin);
    console.log("linked:", linked);
    await currentDb().execute(sql`update report_notes set pending_cash = 0, updated_at = now(), updated_by = 'System (pending cash recorded per MAS, PND-20261202073853-0E2A)' where note_key = ${NOTE} and pending_cash = 2078`);
  });
  await show("after");
});
process.exit(0);
