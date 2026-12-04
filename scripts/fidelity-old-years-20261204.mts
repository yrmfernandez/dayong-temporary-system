/**
 * December 4, 2026 (owner: a Fidelity section in the old Fidelity Bond sheet's format, by year). The old-system opening
 * balances were imported as one 2022-2026 total (scripts/import-fidelity-opening-20261023.mts); their notes keep the
 * sheet row. This reads that row of the same file again and saves its 2022-2023, 2024, 2025 and 2026 amounts on the
 * opening balance (fidelity.year_amounts, migration 0069), only when they add up to the amount saved. Nothing else
 * changes: no balance, payout or cash moves. Rows already filled are skipped, so it can run again.
 * Run after migration 0069 (npm run prod -- npm run db:migrate).
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fidelity-old-years-20261204.mts          dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/fidelity-old-years-20261204.mts --apply
 */
import nextEnv from "@next/env";
import ExcelJS from "exceljs";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const FILE = process.argv.find((arg) => arg.endsWith(".xlsx")) ?? "legacy-data/old-data/Sales + Fidelity Bond Record 2025.xlsx";
const YEARS = ["2022-2023", "2024", "2025", "2026"];
const { getDb } = await import("../lib/db");
const { OPENING_TYPE } = await import("../lib/fidelity");
const { sql } = await import("drizzle-orm");
const rowsOf = <T,>(result: unknown) => (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as T[];
const round = (value: number) => Math.round(value * 100) / 100;
const cellValue = (value: ExcelJS.CellValue) => value && typeof value === "object" ? ("result" in value ? value.result : "richText" in value ? value.richText.map((part) => part.text).join("") : null) : value;
const num = (value: ExcelJS.CellValue) => { const raw = cellValue(value); const parsed = Number(String(raw ?? "").replace(/,/g, "")); return raw === null || raw === undefined || raw === "" ? 0 : Number.isFinite(parsed) ? round(parsed) : NaN; };

console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
const book = new ExcelJS.Workbook();
await book.xlsx.readFile(FILE);
const sheet = book.getWorksheet("Fidelity Bond");
if (!sheet) throw new Error(`${FILE} has no "Fidelity Bond" tab.`);

const openings = rowsOf<{ id: string; name: string; amount: number; notes: string }>(await getDb().execute(sql`
  select fidelity_id as id, mas_name as name, fidelity_amount::float8 as amount, coalesce(notes, '') as notes
  from fidelity where transaction_type = ${OPENING_TYPE} and year_amounts is null order by mas_name`));
let filled = 0;
const problems: string[] = [];
for (const opening of openings) {
  const rowNumber = Number(/sheet row (\d+)/.exec(opening.notes)?.[1]);
  if (!rowNumber) { problems.push(`${opening.id} ${opening.name}: no sheet row in its notes`); continue; }
  const row = sheet.getRow(rowNumber);
  const years: Record<string, number> = {};
  YEARS.forEach((label, index) => { const value = num(row.getCell(index + 2).value); if (Number.isFinite(value) && value) years[label] = value; });
  const sum = round(Object.values(years).reduce((total, value) => total + value, 0));
  if (Math.abs(sum - opening.amount) > 0.005) { problems.push(`${opening.id} ${opening.name}: sheet row ${rowNumber} years add up to ${sum.toFixed(2)}, the opening balance is ${opening.amount.toFixed(2)}`); continue; }
  console.log(`${opening.id} · ${opening.name} · row ${rowNumber} · ${YEARS.map((label) => `${label} ${(years[label] ?? 0).toFixed(2)}`).join(" · ")} = ${opening.amount.toFixed(2)}`);
  filled += 1;
  if (apply) await getDb().execute(sql`update fidelity set year_amounts = ${JSON.stringify(years)}::jsonb where fidelity_id = ${opening.id} and year_amounts is null`);
}
if (problems.length) console.log(`Left as they are (shown as "Old system (years not kept)"):\n  ${problems.join("\n  ")}`);
console.log(`${filled} of ${openings.length} opening balance(s) ${apply ? "given their years." : "would be given their years. Dry run: nothing saved. Add --apply to save."}`);
process.exit(0);
