/**
 * December 4, 2026 (owner: RUTCHELYN's report has DTO collections of employees whose programs are deducted from their
 * salary, so her report shows cash she never received). Switches the batches named to the remittance method Salary
 * deduction (lib/salary-deduction.ts, migration 0070): not cash, no reference, no Bank Deposits record; Finance approves
 * their slips. Her report then leaves them out of the cash on hand (and the cash carried after them).
 *
 * Without --batches it lists the clerk's DTO Collections batches so the owner can say which are salary deductions.
 * A batch in a report whose audit is approved and locked is skipped and listed (an Administrator allows editing first).
 * Run after migration 0070 (npm run prod -- npm run db:migrate).
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-salary-deduction-20261204.mts --clerk "RUTCHELYN"
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-salary-deduction-20261204.mts --clerk "RUTCHELYN" --batches CBT-1,CBT-2
 *   ... --batches CBT-1,CBT-2 --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const arg = (name: string) => { const index = process.argv.indexOf(name); return index >= 0 ? String(process.argv[index + 1] ?? "") : ""; };
const apply = process.argv.includes("--apply");
const clerkName = arg("--clerk").trim();
const batches = arg("--batches").split(",").map((item) => item.trim()).filter(Boolean);
if (!clerkName) throw new Error('Give the clerk: --clerk "NAME".');
const { runAsSystem } = await import("../lib/encoder-context");
const { getDb, inTransaction } = await import("../lib/db");
const { reportLockProblem } = await import("../lib/daily-audit");
const { buildClerkReport } = await import("../lib/clerk-report");
const { SALARY_DEDUCTION } = await import("../lib/salary-deduction");
const { sql } = await import("drizzle-orm");
const rowsOf = <T,>(result: unknown) => (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as T[];
class DryRun extends Error {}

await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  const [method] = rowsOf<{ name: string }>(await getDb().execute(sql`select method_name as name from remittance_methods where lower(trim(method_name)) = 'salary deduction' and coalesce(status, 'active') <> 'inactive'`));
  // Listing works before the migration; switching batches needs the method (migration 0070).
  if (!method && batches.length) throw new Error("Salary deduction is not an active remittance method yet: run npm run prod -- npm run db:migrate first.");
  const people = rowsOf<{ id: string; name: string; branch: string }>(await getDb().execute(sql`select employee_id as id, full_name as name, coalesce(primary_branch, '') as branch from employees where full_name ilike ${`%${clerkName}%`}`));
  if (people.length !== 1) throw new Error(`"${clerkName}" matches ${people.length} employees${people.length ? `: ${people.map((item) => item.name).join("; ")}` : ""}. Give more of the name.`);
  const clerk = people[0];
  const list = rowsOf<{ batch: string; day: string; branch: string; method: string; slip: string; status: string; entries: number; total: number; members: string }>(await getDb().execute(sql`
    select c.collection_batch_id as batch, to_char(min(c.encoded_at) at time zone 'Asia/Manila', 'YYYY-MM-DD') as day, min(c.branch) as branch,
      coalesce(min(c.remittance_method), 'Cash') as method, coalesce(min(c.linked_remittance_id), '') as slip, coalesce(min(c.remittance_status), '') as status,
      count(*)::int as entries, sum(coalesce(c.remittance_amount, c.amount_collected))::float8 as total,
      string_agg(distinct coalesce(nullif(trim(concat_ws(', ', m.surname, m.first_name)), ''), c.member_id), '; ') as members
    from collections c left join members m on m.member_id = c.member_id
    where c.encoded_by_employee_id = ${clerk.id} and upper(coalesce(c.collected_by_role, '')) = 'DTO' and lower(coalesce(c.status, '')) = 'posted'
    group by c.collection_batch_id order by min(c.encoded_at)`));
  console.log(`${clerk.name} (${clerk.id}): ${list.length} DTO Collections batch(es)`);
  for (const item of list) console.log(`  ${item.batch} · ${item.day} · ${item.branch} · ${item.method} · ${item.entries} entr${item.entries === 1 ? "y" : "ies"} ₱${item.total.toFixed(2)} · slip ${item.slip || "none"} ${item.status} · ${item.members}`);
  if (!batches.length) { console.log('Say which are salary deductions: --batches CBT-...,CBT-... (then --apply).'); return; }

  const chosen = list.filter((item) => batches.includes(item.batch));
  const unknown = batches.filter((id) => !list.some((item) => item.batch === id));
  if (unknown.length) throw new Error(`Not ${clerk.name}'s DTO batches: ${unknown.join(", ")}`);
  const ready: typeof chosen = [];
  for (const item of chosen) {
    if (item.method.toLowerCase() === SALARY_DEDUCTION.toLowerCase()) { console.log(`  ${item.batch}: already Salary deduction`); continue; }
    const lock = await reportLockProblem(clerk.id, item.day);
    if (lock) { console.log(`  ${item.batch}: SKIPPED, ${lock}`); continue; }
    ready.push(item);
  }
  if (!ready.length) { console.log("Nothing to change."); return; }
  const days = [...new Set(ready.map((item) => `${item.day}|${item.branch}`))];
  const show = async (label: string) => {
    for (const key of days) {
      const [day, branch] = key.split("|");
      const { cash } = await buildClerkReport("daily", day, { employeeId: clerk.id, name: clerk.name, branch: clerk.branch }, branch);
      console.log(`  ${label} ${day} ${branch}: collection net (cash) ${cash.collectionNet.toFixed(2)} · salary deduction ${(cash.salaryDeduction ?? 0).toFixed(2)} · ending cash ${cash.remainingCashOnHand.toFixed(2)}`);
    }
  };
  await show("before");
  try {
    await inTransaction(async () => {
      for (const item of ready) {
        await getDb().execute(sql`update collections set remittance_method = ${SALARY_DEDUCTION}, payment_reference = null where collection_batch_id = ${item.batch} and encoded_by_employee_id = ${clerk.id}`);
        // A bank or e-wallet batch had its own non-cash Bank Deposits record: a salary deduction has none.
        const voided = rowsOf<{ id: string }>(await getDb().execute(sql`update bank_deposits set status = 'Voided', void_reason = ${`Batch ${item.batch} is a salary deduction (owner, December 4, 2026)`}
          where employee_id = ${clerk.id} and non_cash = true and status <> 'Voided' and remarks like ${`%${item.batch}%`} returning deposit_id as id`));
        console.log(`  ${item.batch}: now ${SALARY_DEDUCTION}${voided.length ? `; Bank Deposits ${voided.map((row) => row.id).join(", ")} voided` : ""}${item.status === "Pending Remittance Approval" ? `; slip ${item.slip} waits for Finance` : ""}`);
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
