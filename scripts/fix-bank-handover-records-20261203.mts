/**
 * December 3, 2026 (owner: "why some bank transfer remittance method is not recorded in bank deposits and cash remitted to
 * finance section"): batches saved under a Mark remitted handover make no Bank Deposits record of their own; the handover
 * recorded its bank lines only when it was a cash handover with GCash or bank lines, so a handover paid all by bank or
 * GCash left no record (fixed in lib/mas-handover.ts settleHandover). Also BARRIENTOS, RUTCHELYN's ALACRE, ANNIE batch
 * CBT-20261203062239-ZZK3 left its handover when its Date Remitted was changed (fixed in lib/batch-edit.ts).
 *
 * Records each line of the closed bank-only handovers below as the batches' non-cash record (no handover link, as the
 * entries are already non-cash), dated the handover's day, for the clerk who saved the batches; and ZZK3's 210. Skips a
 * handover or batch a record already names. Not here: AMBASING, CHARNNY's PUYA, JIRAMAY 722.40 (DEP-20261203051455-RBW0
 * is that record) and the two BARRIENTOS voided as WRONG INPUT (DEP-20261201100300-02MS, DEP-20261202025550-SG39).
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-bank-handover-records-20261203.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-bank-handover-records-20261203.mts --apply
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const HANDOVERS = ["CLR-20261203014400-IEG2", "CLR-20261203014422-MYJH", "CLR-20261203022401-6HWA", "CLR-20261203023759-2L6S", "CLR-20261203033125-OH9E", "CLR-20261203054532-MJ4Z", "CLR-20261203054547-SUIF", "CLR-20261203065742-WJY9"];
const LEFT_HANDOVER = "CBT-20261203062239-ZZK3";
const { runAsSystem } = await import("../lib/encoder-context");
const { inTransaction } = await import("../lib/db");
const { addDeposit } = await import("../lib/clerk-cash");
const { storedHandoverLines } = await import("../lib/handover-rules");
const { sql } = await import("drizzle-orm");
const rowsOf = <T,>(result: unknown) => (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as T[];
class DryRun extends Error {}
type Plan = { date: string; amount: number; method: string; mas: string; remarks: string; clerk: { employeeId: string; name: string; branch: string } };
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  try {
    await inTransaction(async (tx) => {
      const plans: Plan[] = [];
      for (const id of HANDOVERS) {
        const [row] = rowsOf<{ cleared_date: string; handover_lines: unknown; closed: boolean; mas: string }>(await tx.execute(sql`select cleared_date::text, handover_lines, handover_closed_at is not null as closed, employee_name as mas from clearings where clearing_id = ${id}`));
        const lines = storedHandoverLines(row?.handover_lines);
        if (!row || !row.closed || !lines.length || lines.some((line) => line.cash)) throw new Error(`${id}: not a closed bank-only handover.`);
        const batches = rowsOf<{ batch: string; kind: string; employee_id: string; employee_name: string; branch: string; mas: string }>(await tx.execute(sql`
          select distinct collection_batch_id as batch, 'Collections' as kind, encoded_by_employee_id as employee_id, encoded_by_name as employee_name, branch, coalesce(accountable_name, mas) as mas from collections where clearing_id = ${id} and lower(coalesce(status, '')) = 'posted'
          union all select sale_id, 'New Sales', encoded_by_employee_id, encoded_by_name, branch, mas from sales where clearing_id = ${id} order by 1`));
        if (!batches.length) throw new Error(`${id}: no batch saved under it.`);
        const named = rowsOf<{ n: number }>(await tx.execute(sql`select count(*)::int as n from bank_deposits where coalesce(status, '') <> 'Voided' and (handover_clearing_id = ${id} or ${sql.join(batches.map((item) => sql`remarks like ${`%${item.batch}%`}`), sql` or `)})`))[0];
        if (Number(named?.n)) { console.log(`${id}: already recorded, skipped.`); continue; }
        const [first] = batches, ids = batches.map((item) => item.batch);
        for (const line of lines) plans.push({ date: row.cleared_date, amount: line.amount, method: line.method, mas: first.mas, clerk: { employeeId: first.employee_id, name: first.employee_name, branch: first.branch },
          remarks: `Ref ${line.reference} · ${first.kind} ${ids[0]}${ids.length > 1 ? ` +${ids.length - 1}` : ""} · handover ${id}` });
      }
      const [left] = rowsOf<{ employee_id: string; employee_name: string; branch: string; mas: string; method: string; reference: string; day: string; amount: number; still: number }>(await tx.execute(sql`
        select min(encoded_by_employee_id) as employee_id, min(encoded_by_name) as employee_name, min(branch) as branch, min(coalesce(accountable_name, mas)) as mas, min(remittance_method) as method, min(coalesce(payment_reference, '')) as reference,
          min((encoded_at at time zone 'Asia/Manila')::date)::text as day, sum(coalesce(remittance_amount, 0) + coalesce(fidelity_amount, 0) + coalesce(penalty_amount, 0))::float8 as amount, count(clearing_id)::int as still
        from collections where collection_batch_id = ${LEFT_HANDOVER} and lower(coalesce(status, '')) = 'posted'`));
      const leftNamed = rowsOf<{ n: number }>(await tx.execute(sql`select count(*)::int as n from bank_deposits where coalesce(status, '') <> 'Voided' and remarks like ${`%${LEFT_HANDOVER}%`}`))[0];
      if (left && !Number(left.still) && !Number(leftNamed?.n) && left.amount > 0) plans.push({ date: left.day, amount: left.amount, method: left.method, mas: left.mas, clerk: { employeeId: left.employee_id, name: left.employee_name, branch: left.branch }, remarks: `Ref ${left.reference || "(none typed)"} · Collections ${LEFT_HANDOVER}` });
      else console.log(`${LEFT_HANDOVER}: already recorded or still on a handover, skipped.`);
      for (const plan of plans) {
        const saved = await addDeposit({ date: plan.date, amount: plan.amount, bankAccount: plan.method, transferType: plan.method, mas: plan.mas, remarks: plan.remarks, nonCash: true }, plan.clerk);
        console.log(`${saved.id} ${plan.date} ${plan.clerk.name} ${plan.clerk.branch} · ${plan.mas} · ${plan.method} ${plan.amount} · ${plan.remarks}`);
      }
      console.log(`${plans.length} record(s).`);
      if (!apply) throw new DryRun();
    });
    console.log("Applied.");
  } catch (error) {
    if (error instanceof DryRun) console.log("Dry run: nothing saved. Add --apply to save.");
    else throw error;
  }
});
process.exit(0);
