/**
 * Shorts hidden by a forfeited incentive (owner, December 10, 2026: "toril, barrera, december 2. check it"; chose
 * "Owed short"). An automatic slip assumed the full amount came in after the late forfeit, while the MAS remitted with
 * the incentive, so the bank or e-wallet record was short of the slip by exactly the forfeited incentive:
 *
 *   REM-20261201085503-KXMI  MONKAYO    MALAZARTE, SHERLY   slip 1,820.00  record 1,176.00  forfeited 644.00
 *   REM-20261202035449-P3Y6  TORIL      BARRERA, MACRINE      slip   640.00  record   440.00  forfeited 200.00
 *   REM-20261202051517-BCVZ  MARAGUSAN  BANSAGAN, SOLIDAD     slip 7,091.50  record 6,280.60  forfeited 810.90
 *
 * For each (only when the gap is exactly the forfeited incentive and no short is recorded on the slip yet): a turnover
 * short of the clerk who encoded the batch, on the day encoded, settled as Owed by MAS (collected at Mark remitted or
 * with MAS paid now, lib/owed-shorts.ts); the slip's cash received becomes the record's amount, its difference the short,
 * with a remark. The slip stays Approved. Only non-cash figures of the reports move (the records already hold the money).
 *
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-forfeit-shorts-20261210.mts           dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fix-forfeit-shorts-20261210.mts --apply   apply
 */
import nextEnv from "@next/env";
import postgres from "postgres";

nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const sql = postgres(process.env.DIRECT_DATABASE_URL!, { max: 1, onnotice: () => {} });
const SLIPS = ["REM-20261201085503-KXMI", "REM-20261202035449-P3Y6", "REM-20261202051517-BCVZ"];
const cents = (value: unknown) => Math.round(Number(value) * 100);
const peso = (c: number) => (c / 100).toLocaleString("en-PH", { style: "currency", currency: "PHP" });
const stamp = () => { const d = new Date(Date.now() + 8 * 3600000).toISOString(); return `${d.slice(0, 10).replace(/-/g, "")}${d.slice(11, 19).replace(/:/g, "")}`; };

console.log(`${process.env.DIRECT_DATABASE_URL?.match(/postgres\.(\w+)/)?.[1] ?? "?"} · ${apply ? "APPLY" : "dry run"}`);
try {
  for (const id of SLIPS) {
    await sql.begin(async (tx) => {
      const [slip] = await tx`select remittance_id, remittance_type, branch, mas, accountable_employee_id, date_remitted::text, status, gross_collection, total_remittance, difference, remarks from remittances where remittance_id = ${id} for update`;
      if (!slip) { console.log(`${id}: not found, skipped`); return; }
      const forfeited = /Incentive forfeited on \d+ items? \(₱([\d,.]+)\)/.exec(slip.remarks ?? "")?.[1];
      const entries = await tx`select collection_id as id, collection_batch_id as batch, encoded_by_employee_id as by, encoded_by_name as name, encoded_at from collections where linked_remittance_id = ${id}
        union all select sale_id, sale_id, encoded_by_employee_id, encoded_by_name, encoded_at from sales where linked_remittance_id = ${id}`;
      const keys = [...new Set(entries.map((entry) => entry.batch as string))];
      const records = await tx`select deposit_id, amount from bank_deposits where non_cash and status <> 'Voided' and (${tx.unsafe(keys.map((key) => `remarks like '%${key.replace(/'/g, "")}%'`).join(" or ") || "false")})`;
      const recorded = records.reduce((total, row) => total + cents(row.amount), 0);
      const gap = cents(slip.gross_collection) - recorded;
      const [already] = await tx`select variance_id from turnover_variances where remittance_id = ${id} or entry_ids ?| ${entries.map((entry) => entry.id as string)}::text[]`;
      const [clerk] = entries;
      const audit = await tx`select status from daily_audits where employee_id = ${clerk?.by ?? ""} and report_date = (${clerk?.encoded_at ?? null}::timestamptz at time zone 'Asia/Manila')::date`.catch(() => []);
      const line = `${id} ${slip.branch} ${slip.mas}: slip ${peso(cents(slip.gross_collection))}, record ${peso(recorded)} (${records.map((row) => row.deposit_id).join(", ")}), forfeited ${forfeited ?? "?"}, clerk ${clerk?.name}, audit ${audit[0]?.status ?? "none"}`;
      if (!forfeited || gap <= 0 || gap !== cents(forfeited.replace(/,/g, ""))) { console.log(`${line} → SKIPPED: the gap ${peso(gap)} is not the forfeited incentive`); return; }
      if (already) { console.log(`${line} → SKIPPED: short already recorded (${already.variance_id})`); return; }
      const varianceId = `TOV-${stamp()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      console.log(`${line} → short ${peso(gap)} owed by MAS (${varianceId}); slip received ${peso(recorded)}, difference −${peso(gap)}`);
      if (!apply) return;
      const note = `Incentive forfeited ${peso(gap)} (received after the deadline): the MAS remitted with the incentive (fix-forfeit-shorts-20261210)`;
      await tx`insert into turnover_variances (variance_id, kind, entry_ids, branch, mas, accountable_employee_id, date_remitted, control_total, system_total, difference, note, status, remittance_id, resolution, resolved_by_name, resolved_at, settlement, settled_cash,
          encoded_by_user_id, encoded_by_employee_id, encoded_by_name, encoded_at)
        values (${varianceId}, ${slip.remittance_type}, ${tx.json(entries.map((entry) => entry.id as string))}, ${slip.branch}, ${slip.mas}, ${slip.accountable_employee_id}, ${slip.date_remitted}, ${recorded / 100}, ${cents(slip.gross_collection) / 100}, ${-gap / 100}, ${note}, 'Resolved', ${id},
          ${"Owed by MAS: the forfeited incentive was kept (owner, December 10, 2026)"}, 'Owner fix', now(), 'Owed by MAS', 0, 'system', ${clerk.by}, ${clerk.name}, ${clerk.encoded_at})`;
      await tx`update remittances set total_remittance = ${recorded / 100}, difference = ${-gap / 100},
          remarks = left(concat_ws(' | ', remarks, ${`Owner fix 2026-12-10: ${peso(recorded)} came in (the MAS remitted with the incentive); the forfeited ${peso(gap)} is a short owed by the MAS (${varianceId})`}::text), 2000)
        where remittance_id = ${id}`;
    });
  }
} finally { await sql.end(); }
