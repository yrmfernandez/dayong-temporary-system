/**
 * ESCALE, GUILLERMA (PH-13642966, D-190 account ENR-LEG-A69F0F98CC, MINTAL), December 9, 2026 (owner: "fix it"; chose:
 * OR 29566 C of November 30 is November / NOP 75 and OR 30423 C of December 8 is December / NOP 76; the cash for 29566 C is
 * handed in now with CABALLERO, JENNY's Collections form). Jenny saved SUYMAN, ROLAND's batch first, so 30423 C
 * (COL-20261209063526-GHH7) took November / NOP 75, and 29566 C was refused (older OR date, NOP already used).
 *
 * Two steps, so Jenny's own save records 29566 C with its cash, slip and report:
 *   hide     30423 C is set aside (status Held): the account's history ends at NOP 74 (October 9), so November / NOP 75
 *            with OR date November 30 is accepted. Jenny then saves her form with all 8 entries.
 *   restore  30423 C goes back to Posted as December / NOP 76 in one step, then the account's receipts are numbered again
 *            in OR-date order (lib/member-corrections.ts fixCoverage), which stores its status and incentives.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-escale-receipts-20261209.mts hide            dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-escale-receipts-20261209.mts hide --apply
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-escale-receipts-20261209.mts restore         dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-escale-receipts-20261209.mts restore --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const step = process.argv[2], apply = process.argv.includes("--apply");
if (step !== "hide" && step !== "restore") { console.error("Say hide or restore."); process.exit(1); }
const ACCOUNT = "ENR-LEG-A69F0F98CC", HELD = "COL-20261209063526-GHH7", NEWER_OR = "29566 C";
const REASON = "Owner, December 9, 2026: OR 29566 C (November 30) is November / NOP 75 and OR 30423 C (December 8) December / NOP 76.";
const { runAsSystem } = await import("../lib/encoder-context");
const { inTransaction } = await import("../lib/db");
const { fixCoverage } = await import("../lib/member-corrections");
const schema = await import("../db/schema");
const { and, eq, desc } = await import("drizzle-orm");
const c = schema.collections;
const show = async (label: string) => {
  const { getDb } = await import("../lib/db");
  const rows = await getDb().select({ id: c.collection_id, or: c.or_number, date: c.or_date, from: c.month_from, nop: c.nop_from, status: c.status, amount: c.amount_collected, remit: c.remittance_amount, slip: c.linked_remittance_id, rs: c.remittance_status })
    .from(c).where(eq(c.enrollment_id, ACCOUNT)).orderBy(desc(c.or_date)).limit(4);
  for (const r of rows) console.log(`${label} ${r.or} ${r.date} ${r.from} NOP ${r.nop} · ${r.status} · ₱${r.amount} net ₱${r.remit} · ${r.rs} ${r.slip ?? ""} (${r.id})`);
};
class DryRun extends Error {}
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]} · ${step}${apply ? " · APPLY" : " · dry run"}`);
  await show("before");
  if (step === "hide") {
    try {
      await inTransaction(async (tx) => {
        const [row] = await tx.select().from(c).where(eq(c.collection_id, HELD)).for("update");
        if (!row || row.status !== "Posted" || row.or_number !== "30423 C" || row.nop_from !== 75) throw new Error(`Unexpected row: ${JSON.stringify(row)}`);
        await tx.update(c).set({ status: "Held" }).where(eq(c.collection_id, HELD));
        if (!apply) throw new DryRun();
      });
      console.log("Held. Jenny saves her form now (all 8 entries, ESCALE as November / NOP 75, OR 29566 C, OR date November 30), then run restore.");
    } catch (error) {
      if (error instanceof DryRun) console.log("Dry run: nothing saved. Add --apply to set 30423 C aside.");
      else throw error;
    }
  } else {
    const { getDb } = await import("../lib/db");
    const [saved] = await getDb().select({ id: c.collection_id, nop: c.nop_from }).from(c).where(and(eq(c.enrollment_id, ACCOUNT), eq(c.or_number, NEWER_OR), eq(c.status, "Posted")));
    if (!saved) throw new Error(`OR ${NEWER_OR} is not saved yet: Jenny saves her form first.`);
    if (saved.nop !== 75) throw new Error(`OR ${NEWER_OR} is NOP ${saved.nop}, not 75: check before restoring.`);
    if (!apply) { console.log(`Dry run: ${NEWER_OR} is saved (${saved.id}). Restore would put 30423 C back as December 2026 / NOP 76 and renumber the account. Add --apply.`); return; }
    await inTransaction(async (tx) => {
      const [row] = await tx.select().from(c).where(eq(c.collection_id, HELD)).for("update");
      if (!row || row.status !== "Held") throw new Error(`Unexpected row: ${JSON.stringify(row)}`);
      await tx.update(c).set({ status: "Posted", month_from: "2026-12", month_to: "2026-12", nop_from: 76, nop_to: 76 }).where(eq(c.collection_id, HELD));
    });
    const result = await fixCoverage({ enrollmentId: ACCOUNT }, REASON, true);
    console.log(result.summary, result.notes.join(" "));
    await show("after ");
  }
});
process.exit(0);
