/**
 * December 4, 2026 (owner: the amount of full payment on Deceased Members should go to the Entry Clerk's report).
 * Records saved before migration 0068 have a full payment but no report day, so they are in no report. This gives each
 * active record converted to services with an amount the day it was encoded (Manila) as its report day, as cash (Paid
 * by can be changed on the record afterwards). A day whose audit is approved and locked is skipped and listed: an
 * Administrator allows editing it first, or it is left out. Each one also raises the carried cash on hand of every
 * later day of that clerk and branch.
 * Run after migration 0068 (npm run prod -- npm run db:migrate).
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/backfill-deceased-full-payments.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/backfill-deceased-full-payments.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const { runAsSystem } = await import("../lib/encoder-context");
const { getDb } = await import("../lib/db");
const { reportLockProblem } = await import("../lib/daily-audit");
const { sql } = await import("drizzle-orm");
const rowsOf = <T,>(result: unknown) => (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as T[];

await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  const rows = rowsOf<{ claim_id: string; employee_id: string; employee_name: string; branch: string; amount: number; day: string }>(await getDb().execute(sql`
    select claim_id, employee_id, employee_name, branch, full_payment_amount::float8 as amount,
      to_char(encoded_at at time zone 'Asia/Manila', 'YYYY-MM-DD') as day
    from deceased_claims
    where status = 'Active' and converted_to_services and full_payment_amount > 0 and full_payment_on is null and encoded_at is not null
    order by encoded_at`));
  if (!rows.length) { console.log("No record needs a report day."); return; }
  let set = 0, total = 0;
  for (const row of rows) {
    const lock = await reportLockProblem(row.employee_id, row.day);
    console.log(`${row.claim_id} · ${row.employee_name} · ${row.branch} · ₱${row.amount.toFixed(2)} · report ${row.day}${lock ? ` · SKIPPED: ${lock}` : ""}`);
    if (lock) continue;
    set += 1; total += row.amount;
    if (apply) await getDb().execute(sql`update deceased_claims set full_payment_on = ${row.day}::date where claim_id = ${row.claim_id} and full_payment_on is null`);
  }
  console.log(`${set} of ${rows.length} record(s), ₱${total.toFixed(2)} cash received, ${apply ? "given their report day." : "would be given their report day. Dry run: nothing saved. Add --apply to save."}`);
});
