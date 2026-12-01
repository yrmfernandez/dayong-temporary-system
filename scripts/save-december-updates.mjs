/**
 * Saves the two System Updates for December 1, 2026 as DRAFTS: one for Entry Clerks, one for Finance, Finance-Auditor
 * and Administrators. They cover what starts that day: Mark remitted counts the whole handover (method first, then the
 * cash count; migration 0062), the cash on hand carried from confirmed cash counts, bank and e-wallet left out of cash,
 * and the cash position statement on reports. Nobody sees a draft; IT or an Administrator previews it in System Updates
 * and presses Announce on December 1, 2026. Run again, it refreshes a draft never announced with the text below and keeps an announced one as it is.
 *
 *   node scripts/save-december-updates.mjs                 (staging)
 *   npm run prod -- node scripts/save-december-updates.mjs (production)
 */
import nextEnv from "@next/env";
import crypto from "node:crypto";
import postgres from "postgres";

nextEnv.loadEnvConfig(process.cwd());
const url = process.env.DIRECT_DATABASE_URL;
if (!url) throw new Error("Missing DIRECT_DATABASE_URL.");
const project = /postgres\.([a-z0-9]+)[:@]/.exec(url)?.[1] ?? "unknown";

const updates = [
  {
    title: "December 1: count your cash, carried cash, Remitted to Finance, and one Mark remitted per MAS handover",
    oldTitles: ["December 1: Mark remitted counts the whole handover, and your cash on hand is carried"],
    summary: "From today your report shows the real cash you hold. What changed: 1) no more typing Cash Beg: count your cash once today, Finance confirms it, then each report starts from the cash left the day before. 2) Cash you hand to Finance is recorded with Remitted to Finance, and Finance confirms it. 3) GCash and bank payments are not cash. 4) Mark remitted is pressed once for everything a MAS hands over, New Sales and Collections together: method first, then the cash count. Press Go to updates for each step.",
    audience: ["entry clerk"],
    steps: [
      { text: "TODAY, BEFORE YOU ENCODE: open Reports, your daily report and branch, then the Cash count tab. Type how many pieces of each bill and coin you hold for the branch (coins down to 0.01) and save. Finance checks it and presses Confirm. If Finance rejects it, read their note and count again.", path: "/reports/daily" },
      { text: "WHAT CHANGED, no more Cash Beg: once Finance confirms your count, every report opens with the Opening cash balance, the cash left at the end of the day before. Until your count is confirmed, the report shows a warning and still uses the Cash Beg you type.", path: "/reports/daily" },
      { text: "WHAT CHANGED, new names on the report (same figures): Opening cash balance + Cash receipts - Cash disbursements = Ending cash on hand (was Remaining Cash on Hand). Reports of November keep the old names.", path: "/reports/daily" },
      { text: "WHAT CHANGED, Give to Finance is now Remitted to Finance: when you hand cash to Finance, press Remitted to Finance under Ending cash on hand. The amount is filled with all your cash: change it to what you gave (you have 500 and give 300: type 300), type who in Finance received it, then Save cash to Finance. The 200 you keep starts tomorrow's report.", path: "/reports/daily" },
      { text: "NEW, Finance confirms what you remit: until Finance confirms the amount, the record says Waiting for Finance to confirm and the audit of that day cannot be saved. If Finance marks it Not correct, read their note and edit the record; it goes back to Finance to confirm.", path: "/reports/daily" },
      { text: "NEW, centavos: if your cash has centavos (13,420.53) and you hand over the whole peso (13,421), the button shows Remitted whole amount (+0.47) in place of Save. Press it: the 0.47 you added counts as cash in and your cash ends at zero, not -0.47. If you remit more than your cash by 1 peso or more, you are warned: check the amount first.", path: "/reports/daily" },
      { text: "WHAT CHANGED, GCash and bank are not cash: they show as Bank / e-wallet (not cash, not counted) and are not in your cash on hand. A batch paid by GCash or bank needs its reference no.; it is added to your Bank Deposits by itself with the MAS.", path: "/reports/daily" },
      { text: "WHAT CHANGED, Mark remitted ONCE per handover: when a MAS hands over money, press Mark remitted on New Sales or Collections, Submitted by MAS. One window lists all that MAS's waiting batches in the branch, New Sales and Collections together, all ticked. Untick a batch they did not pay yet.", path: "/collections" },
      { text: "Choose how they remitted: Cash, GCash or bank. Part cash and the rest GCash or bank? Press Add another method and type the GCash or bank amount and its reference no.", path: "/collections" },
      { text: "Count the cash in the same window: the pieces of each bill and coin. It shows Total received against Expected. Short or over? Write a note (e.g. MAS to pay Monday); you can still save. The short or over is recorded once for the whole handover, not per batch.", path: "/collections" },
      { text: "Same MAS hands over again later today? Choose New handover now (counted by itself; its time decides the incentive). Choose Part of the earlier handover only if you forgot to mark it then; it keeps the earlier time.", path: "/collections" },
      { text: "Then type the OR numbers and details and save each batch as usual. WHAT CHANGED: the method is already set and there is no Cash counted on the save bar any more. The GCash or bank part of a cash handover is listed in your Bank Deposits by itself.", path: "/new-sales" },
    ],
  },
  {
    title: "December 1: cash counts to confirm, and reports show the cash position",
    summary: "From today each Entry Clerk's report starts from the cash they counted and you confirmed, so Remaining Cash on Hand is the real cash held. Confirm their cash counts in Remittances → Cash counts. Reports from December 1 use the cash position statement wording, and GCash and bank payments are left out of cash. A MAS handover is now counted once at Mark remitted, so its short or over comes to Discrepancy once, for New Sales and Collections together.",
    audience: ["finance", "finance-auditor", "administrator"],
    steps: [
      { text: "Open Remittances → Cash counts. For each clerk's cash count, compare it with what the system expected and press Confirm, or reject it so it is counted again. A difference needs a note. Not your own count.", path: "/remittances" },
      { text: "Until a clerk's first count is confirmed, their report says so and uses the typed Cash Beg. Once confirmed, every report from December 1 opens with the cash carried from it.", path: "/remittances" },
      { text: "Clerk reports for periods from December 1 show the cash position statement (Opening cash balance, Cash receipts, and so on). Same figures as before; earlier reports keep the old names.", path: "/reports/daily" },
      { text: "GCash and bank payments are shown as Bank / e-wallet (not cash, not counted) and are left out of cash on hand.", path: "/reports/daily" },
      { text: "Mark remitted now records one handover per MAS for New Sales and Collections, with how it was paid and the cash counted. A short or over shows once in Remittances → Discrepancy, labelled Handover count with the lines received; settle it at approval as before.", path: "/remittances" },
      { text: "The GCash or bank part of a MAS's cash handover appears in the clerk's Bank Deposits as Paid by MAS with handover, with its reference, so cash on hand is the cash counted.", path: "/reports/daily" },
    ],
  },
];

// The limits of the System Updates form (lib/system-updates.ts).
for (const update of updates) {
  if (update.title.length > 120 || update.summary.length > 600 || update.steps.length > 12 || update.steps.some((step) => step.text.length > 400)) throw new Error(`Too long for System Updates: ${update.title}`);
}

const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  console.log(`Supabase project: ${project}`);
  const now = new Date().toISOString();
  for (const update of updates) {
    const titles = [update.title, ...(update.oldTitles ?? [])];
    const [existing] = await sql`select update_id, status, announced_at from system_updates where title in ${sql(titles)} order by created_at limit 1`;
    if (existing && existing.status === "Draft" && !existing.announced_at) {
      // A draft never announced is refreshed with the text above, keeping its ID.
      await sql`update system_updates set title = ${update.title}, summary = ${update.summary}, steps = ${sql.json(update.steps)}, audience = ${sql.json(update.audience)}, updated_at = ${now} where update_id = ${existing.update_id}`;
      console.log(`Refreshed draft: ${existing.update_id} ${update.title}`); continue;
    }
    if (existing) { console.log(`Kept: ${existing.update_id} (${existing.status}, announced before) ${update.title}`); continue; }
    const stamp = now.replace(/\D/g, "").slice(0, 14), id = `UPD-${stamp}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    await sql`insert into system_updates (update_id, title, summary, steps, audience, status, created_at, updated_at, encoded_by_name, encoded_at)
      values (${id}, ${update.title}, ${update.summary}, ${sql.json(update.steps)}, ${sql.json(update.audience)}, 'Draft', ${now}, ${now}, 'System (script)', ${now})`;
    console.log(`Saved draft: ${id} for ${update.audience.join(", ")}: ${update.title}`);
  }
  console.log("Announce them in System Updates on December 1, 2026, after the code is pushed.");
} finally {
  await sql.end();
}
