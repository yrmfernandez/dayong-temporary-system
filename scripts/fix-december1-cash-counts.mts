/**
 * December 1 cash counts for every Entry Clerk (owner, December 5, 2026: "can you cash count all clerks reports in dec 1,
 * because audits cant be save without cashcount, and they can't cash count in dec 1 because it's already audited").
 * Saving an audit needs a cash count confirmed by Finance (lib/daily-audit.ts assertCashCountConfirmed), and a clerk can
 * only record a count for today (lib/cash-position.ts recordCashCount).
 *
 * Fix: for each active Entry Clerk branch with no confirmed count on or before December 1, add a Confirmed count dated
 * December 1. Its amount is the cash that branch's December 1 report already opens with (cashHeldAtStart: the Cash Beg
 * typed on December 1, or 0), so no report figure changes. The dry run checks this: every clerk's December 1 and
 * December 4 report (all branches and each branch) must open and end the same before and after.
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-december1-cash-counts.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-december1-cash-counts.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const DAY = "2026-12-01", CHECK_DAYS = ["2026-12-01", "2026-12-04"];
const NOTE = "Recorded by the system (owner, December 5, 2026): the December 1 opening cash of the report, so the audits can be saved. No count of bills and coins.";
const { runAsSystem, getEncoder } = await import("../lib/encoder-context");
const { inTransaction } = await import("../lib/db");
const { buildClerkReport, cashHeldAtStart } = await import("../lib/clerk-report");
const { confirmedCountsOn } = await import("../lib/cash-position");
const { auditedEmployees } = await import("../lib/daily-audit");
const { createReadableId } = await import("../lib/readable-id");
const schema = await import("../db/schema");

type Clerk = Awaited<ReturnType<typeof auditedEmployees>>[number];
const snapshot = async (clerks: Clerk[]) => {
  const out = new Map<string, string>();
  for (const clerk of clerks) for (const day of CHECK_DAYS) for (const branch of ["", ...clerk.branches]) {
    const { cash } = await buildClerkReport("daily", day, clerk, branch);
    out.set(`${clerk.name} ${day} ${branch || "(all)"}`, `opening ${cash.cashBeg} · ending ${cash.remainingCashOnHand}`);
  }
  return out;
};
class DryRun extends Error {}
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  const clerks = await auditedEmployees();
  const before = await snapshot(clerks);
  try {
    await inTransaction(async (tx) => {
      const actor = getEncoder();
      let added = 0;
      for (const clerk of clerks) {
        const counted = await confirmedCountsOn(clerk.employeeId, DAY);
        for (const branch of clerk.branches) {
          if (counted.has(branch.trim().toLowerCase())) { console.log(`skip  ${clerk.name} · ${branch}: already has a confirmed count on or before ${DAY}`); continue; }
          const held = await cashHeldAtStart(clerk.employeeId, branch, DAY);
          const amount = Math.round((held?.amount ?? 0) * 100) / 100;
          await tx.insert(schema.cash_counts).values({ count_id: createReadableId("CNT"), employee_id: clerk.employeeId, employee_name: clerk.name, branch, count_date: DAY, amount, denominations: null, note: NOTE, status: "Confirmed",
            decided_by_employee_id: null, decided_by_name: "System (owner fix)", decided_at: actor.encodedAt, decision_note: NOTE,
            encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: "System (owner fix)", encoded_at: actor.encodedAt });
          added++;
          console.log(`add   ${clerk.name} · ${branch}: ${amount}`);
        }
      }
      const after = await snapshot(clerks);
      const changed = [...before].filter(([key, value]) => after.get(key) !== value);
      for (const [key, value] of changed) console.log(`CHANGED ${key}: ${value} → ${after.get(key)}`);
      console.log(`${added} count(s) to add · ${changed.length} report figure(s) changed`);
      if (changed.length) throw new Error("Report figures would change; nothing saved.");
      if (!apply) throw new DryRun();
    });
    console.log("Applied.");
  } catch (error) {
    if (error instanceof DryRun) console.log("Dry run: nothing saved. Add --apply to save.");
    else throw error;
  }
});
process.exit(0);
