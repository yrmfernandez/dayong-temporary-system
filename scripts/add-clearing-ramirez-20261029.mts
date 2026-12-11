/**
 * A clearing for RAMIREZ, FE, MINTAL, Collections, dated 2026-10-29 (owner, December 11, 2026: "add a clearing that is
 * dated the supposed date remitted, because the situation is it is remitted in oct 29, but not encoded because there is
 * no waiver, the waiver just came in today").
 *
 * Her collections were remitted on October 29 but could not be encoded until the waiver came in on December 11. Saving
 * them with Date Remitted 2026-10-29 is refused: her only MINTAL clearings are December 11's (lib/clearing.ts
 * clearingProblem). This adds one Open, Collections-only clearing dated October 29, at the start of that day (the time
 * is not known; lib/remittance-workflow.ts receivedAtOf uses the same for a moved Date Remitted), under the Entry Clerk
 * who cleared her in MINTAL on December 11, so it is in that clerk's From Clearing list. It is marked Encoded as usual
 * when the batch goes for approval. No report figure changes (clerk reports do not read clearings).
 *
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/add-clearing-ramirez-20261029.mts                 dry run
 *   npm run prod -- npx tsx --tsconfig tsconfig.json scripts/add-clearing-ramirez-20261029.mts --apply
 *   add --clerk=DPE-xxxx when more than one clerk cleared her on December 11
 */
import nextEnv from "@next/env";
nextEnv.loadEnvConfig(process.cwd());
const apply = process.argv.includes("--apply");
const clerkArg = process.argv.find((arg) => arg.startsWith("--clerk="))?.slice(8) ?? "";
const NAME = "RAMIREZ, FE", BRANCH = "MINTAL", DAY = "2026-10-29", SEEN_ON = "2026-12-11", KIND = "Collections";
// 00:00 Manila on October 29.
const CLEARED_AT = "2026-10-28T16:00:00.000Z";
const NOTE = "Added by the system (owner, December 11, 2026): remitted on October 29, 2026, not encoded then because the waiver came in only on December 11, 2026. Time not known: start of the day.";

const { and, eq, ne, sql } = await import("drizzle-orm");
const { runAsSystem } = await import("../lib/encoder-context");
const { currentDb, inTransaction } = await import("../lib/db");
const { clearingProblem } = await import("../lib/clearing");
const { createReadableId } = await import("../lib/readable-id");
const schema = await import("../db/schema");
const { clearings, employees } = schema;
const norm = (value: unknown) => String(value ?? "").trim().toLowerCase();

class DryRun extends Error {}
await runAsSystem(async () => {
  console.log(`Supabase project: ${/postgres\.([a-z0-9]+)[:@]/.exec(process.env.DIRECT_DATABASE_URL ?? "")?.[1]}${apply ? " · APPLY" : " · dry run"}`);
  const people = (await currentDb().select({ id: employees.employee_id, name: employees.full_name }).from(employees))
    .filter((row) => norm(row.name).replace(/\s+/g, " ").startsWith(norm(NAME)));
  console.log("employees named like", NAME, people);
  // The one cleared in MINTAL on December 11 (the message the clerk saw).
  const seen = await currentDb().select().from(clearings).where(and(eq(clearings.cleared_date, SEEN_ON), ne(clearings.status, "Removed"), sql`lower(trim(${clearings.branch})) = ${norm(BRANCH)}`));
  const hers = seen.filter((row) => people.some((person) => person.id === row.employee_id));
  for (const row of hers) console.log(`seen  ${row.clearing_id} · ${row.employee_name} · ${row.branch} · ${row.cleared_date} · ${row.covers} · ${row.status} · by ${row.encoded_by_name} (${row.encoded_by_employee_id})`);
  const employeeIds = [...new Set(hers.map((row) => row.employee_id))];
  if (employeeIds.length !== 1) throw new Error(`Expected one ${NAME} cleared in ${BRANCH} on ${SEEN_ON}, found ${employeeIds.length}.`);
  const clerks = [...new Set(hers.map((row) => String(row.encoded_by_employee_id ?? "")).filter(Boolean))];
  const clerkId = clerkArg || (clerks.length === 1 ? clerks[0] : "");
  if (!clerkId) throw new Error(`Cleared by ${clerks.length} clerks on ${SEEN_ON} (${clerks.join(", ")}): pass --clerk=<Employee ID> of the clerk who will encode.`);
  const sample = hers.find((row) => row.encoded_by_employee_id === clerkId);
  const [clerk] = await currentDb().select({ id: employees.employee_id, name: employees.full_name }).from(employees).where(eq(employees.employee_id, clerkId));
  if (!clerk) throw new Error(`No employee ${clerkId}.`);
  const employee = hers[0];
  const existing = (await currentDb().select().from(clearings).where(and(eq(clearings.employee_id, employee.employee_id), eq(clearings.cleared_date, DAY), ne(clearings.status, "Removed"))))
    .filter((row) => norm(row.branch) === norm(BRANCH) && ["Both", KIND].includes(String(row.covers)));
  if (existing.length) { console.log(`already there: ${existing.map((row) => `${row.clearing_id} (${row.status})`).join(", ")}; nothing to do.`); return; }

  console.log(`before: ${await clearingProblem(employee.employee_id, String(employee.employee_name), String(employee.branch), DAY, KIND) || "cleared"}`);
  try {
    await inTransaction(async (tx) => {
      const id = createReadableId("CLR");
      await tx.insert(clearings).values({
        clearing_id: id, branch: String(employee.branch), employee_id: employee.employee_id, employee_name: employee.employee_name, cleared_at: CLEARED_AT, cleared_date: DAY,
        amount: null, notes: NOTE, status: "Open", covers: KIND,
        encoded_by_user_id: sample?.encoded_by_user_id ?? null, encoded_by_employee_id: clerk.id, encoded_by_name: sample?.encoded_by_name ?? clerk.name, encoded_at: new Date().toISOString(),
      });
      console.log(`add   ${id} · ${employee.employee_name} · ${employee.branch} · ${DAY} 00:00 · ${KIND} · Open · under ${clerk.name} (${clerk.id})`);
      console.log(`after: ${await clearingProblem(employee.employee_id, String(employee.employee_name), String(employee.branch), DAY, KIND) || "cleared"}`);
      if (!apply) throw new DryRun();
    });
    console.log("Applied.");
  } catch (error) {
    if (error instanceof DryRun) console.log("Dry run: nothing saved. Run again with --apply.");
    else throw error;
  }
});
process.exit(0);
