/**
 * Saves the two System Updates for Incident Reports (December 4, 2026) as DRAFTS: one for Entry Clerks, one for the
 * handlers (Administrators, HR, Finance and IT). Nobody sees a draft; IT or an Administrator previews it in System
 * Updates and presses Announce once the code is pushed (migration 0067 on production). Run again, a draft with the same
 * title that is still a draft takes this text; an announced one is kept as it is.
 *
 *   node scripts/save-incident-updates.mjs                 (staging)
 *   npm run prod -- node scripts/save-incident-updates.mjs (production)
 */
import nextEnv from "@next/env";
import crypto from "node:crypto";
import postgres from "postgres";

nextEnv.loadEnvConfig(process.cwd());
const url = process.env.DIRECT_DATABASE_URL;
if (!url) throw new Error("Missing DIRECT_DATABASE_URL.");
const project = /postgres\.([a-z0-9]+)[:@]/.exec(url)?.[1] ?? "unknown";
const path = "/incident-reports";

const updates = [
  {
    title: "New: Incident Reports, report what happens in your office",
    summary: "Incident Reports is a new page under Incidents in your menu. When something happens in your branch office (something broken, a power, water or internet outage, a theft, an accident, a break-in, a complaint, a fire or flood), report it there with photos. Administrators, HR, Finance and IT see it right away, and you see when they start on it and when it is resolved.",
    audience: ["entry clerk"],
    steps: [
      { text: "Open Incident Reports under Incidents in your menu and press Report an incident.", path },
      { text: "Choose the kind of incident (for anything not listed, choose Other and type it) and give it a short title, for example: Aircon not cooling.", path },
      { text: "Choose how serious it is: Minor (can wait), Major (affects the work of the office) or Urgent (needs action today, such as danger or the office cannot open).", path },
      { text: "Enter the date it happened, the time if you know it, and where in the office. Then describe what happened, what is broken or lost, and how it affects the office.", path },
      { text: "If you can, add the people involved, what you did right away, and the estimated cost or loss.", path },
      { text: "Drop photos or files, press Choose files, or paste a copied photo: photos of the damage, a police or barangay report, receipts. Large photos are made smaller for you. Press Send report.", path },
      { text: "Your report is Open. When someone starts on it, it shows In progress; when it is fixed, Resolved with what was done. The number beside Incident Reports and a New update mark tell you when something changed; open the report to read it.", path },
      { text: "Open a report to add a note (still broken, fixed by the landlord...) or attach more files at any time. While it is still Open you can Edit it, or Remove it with the reason if it was sent by mistake.", path },
    ],
  },
  {
    title: "New: Incident Reports from the branch offices",
    summary: "Incident Reports is a new page under Incidents in your menu. Entry Clerks report what happens in their branch office (something broken, an outage, a theft, an accident, a complaint) with photos. You see every report: start on it, write to the clerk, and resolve it with what was done. The clerk sees each step.",
    audience: ["administrator", "hr officer", "hr", "finance", "finance-auditor", "it clerk", "it"],
    steps: [
      { text: "Open Incident Reports under Incidents in your menu. The number beside it is how many reports are still Open (nobody has started on them). The list shows reports not resolved yet, Urgent first.", path },
      { text: "Click a report to open it: the kind, how serious, when and where, what happened, the people involved, what the clerk did right away, the estimated cost, and the photos and files (click to open, or the download icon to save).", path },
      { text: "Press Start (In progress) when you or someone takes it on, with an optional note for the clerk, for example who is handling it and when.", path },
      { text: "Write a note or attach a file (a repair receipt, a photo of the fix) on the report at any time; the clerk sees it as a New update.", path },
      { text: "When it is done, press Resolve and say what was done. If it comes back (still not working), press Reopen with the reason: it goes back to In progress.", path },
      { text: "Use the tiles (Open, In progress, Urgent not resolved, Resolved this month) or the filters: progress, seriousness, kind, branch, clerk, the date range, or search. Tick Show removed to see reports a clerk withdrew, and press CSV to save what is shown.", path },
    ],
  },
];

// The limits of System Updates (lib/system-updates.ts).
for (const update of updates) {
  if (update.title.length > 120 || update.summary.length > 600 || update.steps.length > 12 || update.steps.some((step) => step.text.length > 400))
    throw new Error(`Too long for System Updates: ${update.title}`);
}

const sql = postgres(url, { max: 1, onnotice: () => {} });
try {
  console.log(`Supabase project: ${project}`);
  const now = new Date().toISOString();
  for (const update of updates) {
    const [existing] = await sql`select update_id, status from system_updates where title = ${update.title} limit 1`;
    if (existing?.status === "Draft") {
      await sql`update system_updates set summary = ${update.summary}, steps = ${sql.json(update.steps)}, audience = ${sql.json(update.audience)}, updated_at = ${now} where update_id = ${existing.update_id}`;
      console.log(`Updated draft: ${existing.update_id} ${update.title}`); continue;
    }
    if (existing) { console.log(`Kept: ${existing.update_id} (${existing.status}) ${update.title}`); continue; }
    const stamp = now.replace(/\D/g, "").slice(0, 14), id = `UPD-${stamp}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
    await sql`insert into system_updates (update_id, title, summary, steps, audience, status, created_at, updated_at, encoded_by_name, encoded_at)
      values (${id}, ${update.title}, ${update.summary}, ${sql.json(update.steps)}, ${sql.json(update.audience)}, 'Draft', ${now}, ${now}, 'System (script)', ${now})`;
    console.log(`Saved draft: ${id} for ${update.audience.join(", ")}: ${update.title}`);
  }
  console.log("Announce them in System Updates once the code is pushed (migration 0067 on production).");
} finally {
  await sql.end();
}
