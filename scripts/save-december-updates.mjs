/**
 * Saves the three System Updates for December 1, 2026 as DRAFTS: two for Entry Clerks (cash on hand and reports; Mark
 * remitted), one for Finance, Finance-Auditor and Administrators. They cover what starts that day: Mark remitted counts the whole handover (method first, then the
 * cash count; migration 0062), the cash on hand carried from confirmed cash counts, bank and e-wallet left out of cash,
 * and the cash position statement on reports. Nobody sees a draft; IT or an Administrator previews it in System Updates
 * and presses Announce on December 1, 2026. Run again, it refreshes a draft (also one taken back) with the text below and keeps an announced one as it is.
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
    title: "REMITTED TO FINANCE AND CARRIED CASH ON HAND (FROM DECEMBER 1)",
    // Production: the Nov 25 update, announced and taken back on December 1 with the old names; rewritten in place.
    ids: ["UPD-20261125020305-XPBU"],
    oldTitles: ["CASH TO FINANCE AND CARRIED CASH ON HAND", "December 1: count your cash, carried cash on hand, and Remitted to Finance", "December 1: count your cash, carried cash, Remitted to Finance, and one Mark remitted per MAS handover", "December 1: Mark remitted counts the whole handover, and your cash on hand is carried"],
    summary: "From December 1 your daily report shows the real cash you hold. 1) No more Cash Beg: count your cash once on the Cash count tab and Finance confirms it; each report then opens with the cash left the day before. 2) Give to Finance is now Remitted to Finance, and Finance confirms each amount. 3) GCash and bank payments are not cash. 4) The report uses new names, with the same figures. Press Go to updates: each step says WHAT CHANGED or NEW and opens the page.",
    audience: ["entry clerk"],
    steps: [
      { text: "TODAY, BEFORE YOU ENCODE: open Reports, choose your daily report and your branch, then the Cash count tab. Start of day: today. Cash counted: the total cash you hold for the branch. By denomination (optional): e.g. 1000x3, 500x1, 20x2, 0.50x1. Note: e.g. counted with the branch head. Press Record cash count.", path: "/reports/daily" },
      { text: "NEW, Finance confirms your count: the list under the form shows it as Waiting for Finance. Finance checks it in Remittances, Cash counts, and confirms it or rejects it with a note. Rejected: read the note, count again and record it again. Record a count again whenever the cash is counted; the latest confirmed count becomes the start.", path: "/reports/daily" },
      { text: "WHAT CHANGED, no more Cash Beg: once your count is confirmed, every report opens with the Opening cash balance carried from it, by itself. Until then the report warns No cash count confirmed yet for this branch, and uses the opening balance you type on the Opening balance tab.", path: "/reports/daily" },
      { text: "WHAT CHANGED, new names in the cash summary (same figures): Opening cash balance + Cash receipts (New membership sales, Collections on accounts, Fidelity, Penalties) - Cash disbursements (Operating expenses, Bank deposits, Cash remitted to Finance) = Ending cash on hand (was Remaining Cash on Hand). November reports keep the old names.", path: "/reports/daily" },
      { text: "WHAT CHANGED, new tab names: Expense is now Expenses, Cash to bank is now Bank deposit, Cash to Finance (the Give to Finance button) is now Remitted to Finance, Cash Beg is now Opening balance. Fidelity, Cash count and Notes stay the same.", path: "/reports/daily" },
      { text: "HOW TO REMIT TO FINANCE: when you hand cash to Finance at the office, press Remitted to Finance under Ending cash on hand. The Remitted to Finance tab opens with the amount filled in with all your Ending cash on hand. Record each handover on the day you gave it.", path: "/reports/daily" },
      { text: "Change the amount to what you actually gave: you have 500 and give 300, type 300 (Use Ending cash on hand puts the whole amount back). Received by (Finance) is required: who in Finance took the cash; your browser remembers the last name. MAS and Remarks (e.g. acknowledgement no.) are optional. Press Save cash to Finance.", path: "/reports/daily" },
      { text: "WHAT CHANGED, what you keep is carried: the 200 you keep stays as your Ending cash on hand and becomes the Opening cash balance of tomorrow's report. You do not type it anywhere.", path: "/reports/daily" },
      { text: "NEW, Finance confirms each amount you remit: until then the record says Waiting for Finance to confirm, and the audit of that day cannot be saved. Confirmed by shows who confirmed it. Not correct: read Finance's note, then edit the amount or void it; an edited record goes back to Finance to confirm.", path: "/reports/daily" },
      { text: "NEW, centavos: you have 13,420.53 and hand over the whole 13,421? The form shows Remitted whole amount (+0.47) in place of Save. Press it: the 0.47 is recorded as Added to remit the whole amount, and your cash ends at 0.00, not -0.47. Over by 1 peso or more: a red warning; check the amount, your entries, expenses and deposits first.", path: "/reports/daily" },
      { text: "WHAT CHANGED, GCash and bank are not cash: New Sales and Collections paid by GCash or bank show a label on the row, are left out of cash and are listed under Memo: not counted in cash. A GCash or bank batch needs its reference no. and goes to Bank deposit by itself. Recording one by hand on Bank deposit? Tick Bank / e-wallet payment (not cash).", path: "/reports/daily" },
      { text: "UNCHANGED: expenses and cash you deposit to the bank are recorded as before, on Expenses and Bank deposit. Mark remitted also changed from today: read the update December 1: Mark remitted, one handover per MAS.", path: "/reports/daily" },
    ],
  },
  {
    title: "December 1: Mark remitted, one handover per MAS, method first, then the cash count",
    summary: "BEFORE: you marked New Sales and Collections remitted separately, and typed Cash counted on each batch when you saved it. NOW: when a MAS hands over money, press Mark remitted ONCE. One window shows all their waiting batches (New Sales and Collections together); you choose how they paid (Cash, GCash, bank, or part cash and the rest GCash or bank) and count the cash there, by bill and coin. Saving the batches no longer asks for Cash counted. Press Go to updates for each step.",
    audience: ["entry clerk"],
    steps: [
      { text: "WHEN: press Mark remitted only when the money is in your hands. The time you press it decides the MAS's incentive. Open Collections or New Sales, Submitted by MAS, and press Mark remitted on any batch of that MAS: both pages open the same window.", path: "/collections" },
      { text: "1. WHAT IS THE MAS HANDING OVER? The window lists every batch of this MAS waiting to be remitted in this branch, New Sales and Collections, all ticked. Each shows the sales or members, when it was submitted and To remit (collected - incentive).", path: "/collections" },
      { text: "Untick a batch the MAS did not pay yet: it stays waiting for their next handover. A batch marked Deadline passed has no incentive: the whole amount is due. To remit is an estimate; the save works it out again with Fidelity and any penalty.", path: "/collections" },
      { text: "2. HOW DID THEY REMIT? Press the method the MAS used: Cash, GCash, a bank and so on. All in cash: press Cash only.", path: "/collections" },
      { text: "PART CASH, PART GCASH OR BANK: press Add another method, pick GCash or the bank, and type its amount and reference no. (the transaction or deposit slip number). Every GCash or bank line needs its reference no. Press X to remove a wrong line. One cash line only: count all the cash together.", path: "/collections" },
      { text: "3. COUNT THE CASH: type how many pieces of each bill and coin, from 1,000 down to 0.01. You do not type the cash total: it is added up from the pieces. Clear starts the count over.", path: "/collections" },
      { text: "CHECK THE TOTAL: Total received (cash counted + GCash and bank lines) is shown against Expected: Matches the expected amount, Short by or Over by. Short or over: write a note of at least 5 characters (e.g. MAS to pay Monday). You can still save; Finance sees it in Discrepancy.", path: "/collections" },
      { text: "PRESS MARK REMITTED: all the ticked batches are marked remitted at the same time, as one handover. If someone else changed a batch meanwhile, nothing is saved: close the window and open it again.", path: "/collections" },
      { text: "SAME MAS, AGAIN TODAY: the window asks. New handover now: the money came separately; counted by itself, and now decides the incentive. Part of the earlier handover: only if you forgot to mark that money then; it keeps the earlier time, and you count only the money you are adding.", path: "/collections" },
      { text: "THEN SAVE EACH BATCH: open it, type the OR numbers and details as usual and save. The method is already set, and the save bar says Counted at Mark remitted: there is no Cash counted to fill in any more.", path: "/new-sales" },
      { text: "THE SHORT OR OVER is worked out once for the whole handover (New Sales and Collections), when its last batch is saved, from the entries as saved. The handover is then closed: more money from the MAS after that is marked remitted as a new handover.", path: "/collections" },
      { text: "ON YOUR REPORT: the GCash or bank part of a cash handover goes to your Bank Deposits by itself with its reference no., so your cash on hand is only the cash you counted.", path: "/reports/daily" },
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
    const titles = [update.title, ...(update.oldTitles ?? [])], ids = update.ids ?? [""];
    const [existing] = await sql`select update_id, status from system_updates where update_id in ${sql(ids)} or title in ${sql(titles)} order by (update_id in ${sql(ids)}) desc, created_at limit 1`;
    if (existing && existing.status === "Draft") {
      // A draft (never announced, or announced and taken back) is refreshed with the text above, keeping its ID.
      await sql`update system_updates set title = ${update.title}, summary = ${update.summary}, steps = ${sql.json(update.steps)}, audience = ${sql.json(update.audience)}, updated_at = ${now} where update_id = ${existing.update_id}`;
      console.log(`Refreshed draft: ${existing.update_id} ${update.title}`); continue;
    }
    if (existing) { console.log(`Kept: ${existing.update_id} (${existing.status}) ${update.title}`); continue; }
    const stamp = now.replace(/\D/g, "").slice(0, 14), id = `UPD-${stamp}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    await sql`insert into system_updates (update_id, title, summary, steps, audience, status, created_at, updated_at, encoded_by_name, encoded_at)
      values (${id}, ${update.title}, ${update.summary}, ${sql.json(update.steps)}, ${sql.json(update.audience)}, 'Draft', ${now}, ${now}, 'System (script)', ${now})`;
    console.log(`Saved draft: ${id} for ${update.audience.join(", ")}: ${update.title}`);
  }
  console.log("Announce them in System Updates on December 1, 2026, after the code is pushed.");
} finally {
  await sql.end();
}
