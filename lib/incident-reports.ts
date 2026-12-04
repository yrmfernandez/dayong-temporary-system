import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { getDb, inTransaction, schema } from "@/lib/db";
import { getEncoder } from "@/lib/encoder-context";
import {
  INCIDENT_CATEGORIES, INCIDENT_FILE_TYPES, INCIDENT_PROGRESS, INCIDENT_SEVERITIES, MAX_INCIDENT_FILE_BYTES, MAX_INCIDENT_FILES,
  type IncidentFile, type IncidentNote, type IncidentProgress, type IncidentReport, type IncidentSeverity,
} from "@/lib/incident-reports-rules";
import { inventoryBranches } from "@/lib/inventory";
import { manilaToday } from "@/lib/manila-date";
import { readStoredFile, storePhoto } from "@/lib/photo-storage";
import { createReadableId } from "@/lib/readable-id";

/**
 * Incident Reports (owner, December 4, 2026: "incident report (IR) sections for entry clerks ... they submit a report
 * about incident in their branches/offices like things are broken, something happened").
 *
 * - An Entry Clerk files a report for one of their branches (primary branch and the branches they clerk, as Inventory):
 *   category, severity, title, when and where it happened, what happened, who was involved, what they did right away,
 *   the estimated cost, and photos or documents.
 * - Administrators, HR, Finance and IT (canHandleIncidents) see every report and move it (owner chose): Open, then In
 *   progress, then Resolved with what was done; a resolved report can be reopened with the reason. Each move and every
 *   follow-up note, from the clerk or a handler, goes on the report's timeline (incident_report_notes).
 * - The clerk changes the details only while it is Open; once a handler starts on it they add notes and files instead.
 *   They withdraw (remove) an Open report with the reason; it is kept and can be restored.
 * - The clerk's sidebar number counts their reports a handler changed or wrote on since they last opened them.
 * - Removed reports and files keep their rows; the Audit Log has every change (migration 0067).
 */
export * from "@/lib/incident-reports-rules";

const { incident_reports: reports, incident_report_files: files, incident_report_notes: notes } = schema;
type Row = typeof reports.$inferSelect;
const text = (value: unknown) => String(value ?? "").trim();
const oneLine = (value: unknown, max: number) => text(value).replace(/\s+/g, " ").slice(0, max);
const same = (a: unknown, b: unknown) => text(a).toLowerCase() === text(b).toLowerCase();
const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));
/** Newest reports first; the list for handlers stops here to keep reads small (Supabase egress). */
const LIST_LIMIT = 1000;

const toFile = (row: typeof files.$inferSelect): IncidentFile => ({ id: row.file_id, name: row.file_name, type: row.mime_type, size: row.size_bytes, uploadedAt: text(row.encoded_at), uploadedBy: text(row.encoded_by_name), uploadedById: text(row.encoded_by_employee_id) });
const toNote = (row: typeof notes.$inferSelect): IncidentNote => ({
  id: row.note_id, body: row.body, progressTo: (INCIDENT_PROGRESS as readonly string[]).includes(text(row.progress_to)) ? row.progress_to as IncidentProgress : "",
  byHandler: row.by_handler, by: text(row.encoded_by_name), at: text(row.encoded_at),
});

const toReport = (row: Row, viewerId: string, attached: IncidentFile[] = [], timeline: IncidentNote[] = []): IncidentReport => ({
  id: row.report_id, employeeId: row.employee_id, employeeName: text(row.employee_name), branch: row.branch,
  category: row.category, categoryOther: text(row.category_other),
  severity: ((INCIDENT_SEVERITIES as readonly string[]).includes(row.severity) ? row.severity : "Minor") as IncidentSeverity,
  title: row.title, occurredOn: text(row.occurred_on), occurredTime: text(row.occurred_time), location: text(row.location),
  description: row.description, peopleInvolved: text(row.people_involved), actionTaken: text(row.action_taken),
  estimatedCost: row.estimated_cost === null ? null : Number(row.estimated_cost),
  progress: ((INCIDENT_PROGRESS as readonly string[]).includes(row.progress) ? row.progress : "Open") as IncidentProgress,
  resolution: text(row.resolution), handledBy: text(row.handled_by_name), handledAt: text(row.handled_at), resolvedAt: text(row.resolved_at),
  unseenUpdate: row.employee_id === viewerId && Boolean(row.handler_updated_at) && (!row.clerk_seen_at || Date.parse(row.handler_updated_at!) > Date.parse(row.clerk_seen_at)),
  status: row.status === "Removed" ? "Removed" : "Active", removedReason: text(row.removed_reason), removedAt: text(row.removed_at),
  addedAt: text(row.encoded_at), updatedAt: text(row.updated_at), files: attached, notes: timeline,
});

function amount(value: unknown, label: string) {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return null;
  const number = Math.round(Number(raw) * 100) / 100;
  if (!Number.isFinite(number) || number < 0 || number > 99_999_999) throw new Error(`${label} must be an amount from 0.`);
  return number;
}

/** The branches a clerk reports for (same as Inventory: primary branch and the branches they clerk). */
export const incidentBranches = inventoryBranches;

/** The fields of a report, checked. `own` gives the clerk's branches. */
export function incidentFields(input: Record<string, unknown>, own: { names: string[]; primary: string }) {
  const branch = own.names.find((name) => same(name, input.branch)) ?? (text(input.branch) ? "" : own.primary);
  if (!branch) throw new Error(own.names.length ? "Choose one of your branches." : "You have no branch yet. Ask an administrator to set your branch in Employees.");

  const category = INCIDENT_CATEGORIES.find((item) => same(item, input.category));
  if (!category) throw new Error("Choose what kind of incident it is.");
  const categoryOther = category === "Other" ? oneLine(input.categoryOther, 120) : "";
  if (category === "Other" && !categoryOther) throw new Error("Type what kind of incident it is.");

  const severity = INCIDENT_SEVERITIES.find((item) => same(item, input.severity));
  if (!severity) throw new Error("Choose how serious it is: Minor, Major or Urgent.");

  const title = oneLine(input.title, 150);
  if (title.length < 5) throw new Error("Give the report a short title (for example: Aircon in the office not cooling).");

  const occurredOn = text(input.occurredOn);
  if (!isDate(occurredOn)) throw new Error("Enter the date it happened.");
  if (occurredOn > manilaToday()) throw new Error("The date it happened cannot be after today.");
  const occurredTime = text(input.occurredTime);
  if (occurredTime && !/^([01]\d|2[0-3]):[0-5]\d$/.test(occurredTime)) throw new Error("The time it happened is not a valid time.");

  const description = text(input.description).slice(0, 4000);
  if (description.length < 10) throw new Error("Say what happened (at least a sentence).");

  return {
    branch, category, category_other: categoryOther || null, severity, title, occurred_on: occurredOn, occurred_time: occurredTime || null,
    location: oneLine(input.location, 150) || null, description,
    people_involved: text(input.peopleInvolved).slice(0, 1000) || null, action_taken: text(input.actionTaken).slice(0, 2000) || null,
    estimated_cost: amount(input.estimatedCost, "Estimated cost"),
  } satisfies Partial<typeof reports.$inferInsert>;
}

async function attachmentsFor(ids: string[]) {
  const fileMap = new Map<string, IncidentFile[]>(), noteMap = new Map<string, IncidentNote[]>();
  if (!ids.length) return { fileMap, noteMap };
  const [fileRows, noteRows] = await Promise.all([
    getDb().select().from(files).where(and(inArray(files.report_id, ids), isNull(files.removed_at))).orderBy(asc(files.row_seq)),
    getDb().select().from(notes).where(inArray(notes.report_id, ids)).orderBy(asc(notes.row_seq)),
  ]);
  for (const row of fileRows) fileMap.set(row.report_id, [...(fileMap.get(row.report_id) ?? []), toFile(row)]);
  for (const row of noteRows) noteMap.set(row.report_id, [...(noteMap.get(row.report_id) ?? []), toNote(row)]);
  return { fileMap, noteMap };
}

/** One clerk's reports (`employeeId`) or everyone's, newest first; removed ones only when asked. */
export async function listIncidents(viewerId: string, options: { employeeId?: string; includeRemoved?: boolean } = {}): Promise<IncidentReport[]> {
  const where = and(options.employeeId ? eq(reports.employee_id, options.employeeId) : undefined, options.includeRemoved ? undefined : eq(reports.status, "Active"));
  const rows = await getDb().select().from(reports).where(where).orderBy(desc(reports.occurred_on), desc(reports.row_seq)).limit(LIST_LIMIT);
  const { fileMap, noteMap } = await attachmentsFor(rows.map((row) => row.report_id));
  return rows.map((row) => toReport(row, viewerId, fileMap.get(row.report_id) ?? [], noteMap.get(row.report_id) ?? []));
}

async function findReport(id: string) {
  const [row] = await getDb().select().from(reports).where(eq(reports.report_id, text(id)));
  if (!row) throw new Error("Report not found. Refresh the list.");
  return row;
}

async function ownReport(id: string, employeeId: string) {
  const row = await findReport(id);
  if (row.employee_id !== employeeId) throw new Error("Only the clerk who filed this report changes it.");
  return row;
}

async function fullReport(id: string, viewerId: string) {
  const row = await findReport(id);
  const { fileMap, noteMap } = await attachmentsFor([id]);
  return toReport(row, viewerId, fileMap.get(id) ?? [], noteMap.get(id) ?? []);
}

export async function addIncident(clerk: { employeeId: string; name: string }, input: Record<string, unknown>) {
  const fields = incidentFields(input, await incidentBranches(clerk.employeeId));
  const actor = getEncoder();
  const id = createReadableId("IR");
  await getDb().insert(reports).values({
    ...fields, report_id: id, employee_id: clerk.employeeId, employee_name: clerk.name, progress: "Open", status: "Active",
    updated_at: actor.encodedAt, clerk_seen_at: actor.encodedAt,
    encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: actor.encodedAt,
  });
  return fullReport(id, clerk.employeeId);
}

/** The clerk changes the details while the report is Open; after a handler starts on it, notes and files only. */
export async function updateIncident(employeeId: string, id: string, input: Record<string, unknown>) {
  const row = await ownReport(id, employeeId);
  if (row.status !== "Active") throw new Error("This report was removed. Restore it first.");
  if (row.progress !== "Open") throw new Error(`This report is already ${row.progress.toLowerCase()}, so its details stay. Add a note instead.`);
  const fields = incidentFields(input, await incidentBranches(employeeId));
  await getDb().update(reports).set({ ...fields, updated_at: getEncoder().encodedAt }).where(eq(reports.report_id, row.report_id));
  return fullReport(row.report_id, employeeId);
}

/** Withdraws an Open report, with the reason (kept), or restores it (Open again). */
export async function setIncidentRemoved(employeeId: string, id: string, removed: boolean, reason = "") {
  const row = await ownReport(id, employeeId);
  const actor = getEncoder();
  if (removed) {
    if (row.status === "Removed") throw new Error("This report is already removed.");
    if (row.progress !== "Open") throw new Error(`This report is already ${row.progress.toLowerCase()}, so it stays. Add a note if it was a mistake.`);
    if (text(reason).length < 3) throw new Error("Say why the report is removed (filed twice, wrong branch...).");
    await getDb().update(reports).set({ status: "Removed", removed_reason: oneLine(reason, 200), removed_at: actor.encodedAt, updated_at: actor.encodedAt }).where(eq(reports.report_id, row.report_id));
  } else {
    if (row.status === "Active") throw new Error("This report is not removed.");
    await getDb().update(reports).set({ status: "Active", removed_reason: null, removed_at: null, updated_at: actor.encodedAt }).where(eq(reports.report_id, row.report_id));
  }
  return fullReport(row.report_id, employeeId);
}

/**
 * A follow-up note on the timeline: the clerk on their own report, or a handler on any report. A handler's note counts
 * as an update for the clerk's sidebar number.
 */
export async function addIncidentNote(author: { employeeId: string; handler: boolean }, id: string, body: string) {
  const row = author.handler ? await findReport(id) : await ownReport(id, author.employeeId);
  if (row.status !== "Active") throw new Error("This report was removed.");
  const note = text(body).slice(0, 2000);
  if (note.length < 2) throw new Error("Type the note first.");
  const actor = getEncoder();
  const byHandler = author.handler && row.employee_id !== author.employeeId;
  await inTransaction(async (tx) => {
    await tx.insert(notes).values({
      note_id: createReadableId("IRN"), report_id: row.report_id, body: note, by_handler: byHandler,
      encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: actor.encodedAt,
    });
    await tx.update(reports).set({ updated_at: actor.encodedAt, ...(byHandler ? { handler_updated_at: actor.encodedAt } : { clerk_seen_at: actor.encodedAt }) }).where(eq(reports.report_id, row.report_id));
  });
  return fullReport(row.report_id, author.employeeId);
}

/**
 * Administrators, HR, Finance and IT move a report (the route checks the role):
 * - start: Open to In progress (note optional);
 * - resolve: Open or In progress to Resolved, with what was done (required);
 * - reopen: Resolved back to In progress, with the reason (required).
 * Each move goes on the timeline with its note.
 */
export async function moveIncident(handler: { employeeId: string; name: string }, id: string, action: "start" | "resolve" | "reopen", note = "") {
  const reportId = await inTransaction(async (tx) => {
    const [row] = await tx.select().from(reports).where(eq(reports.report_id, text(id))).for("update");
    if (!row) throw new Error("Report not found. Refresh the list.");
    if (row.status !== "Active") throw new Error("This report was removed by the clerk.");
    const written = text(note).slice(0, 2000);
    let to: IncidentProgress;
    if (action === "start") {
      if (row.progress !== "Open") throw new Error(`This report is already ${row.progress.toLowerCase()}.`);
      to = "In progress";
    } else if (action === "resolve") {
      if (row.progress === "Resolved") throw new Error("This report is already resolved.");
      if (written.length < 3) throw new Error("Say what was done to resolve it, so the clerk knows.");
      to = "Resolved";
    } else {
      if (row.progress !== "Resolved") throw new Error("Only a resolved report is reopened.");
      if (written.length < 3) throw new Error("Give the reason for reopening it.");
      to = "In progress";
    }
    const actor = getEncoder();
    const byHandler = row.employee_id !== handler.employeeId;
    await tx.insert(notes).values({
      note_id: createReadableId("IRN"), report_id: row.report_id, body: written || (to === "In progress" ? "Started working on it." : ""), progress_to: to, by_handler: byHandler,
      encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: actor.encodedAt,
    });
    await tx.update(reports).set({
      progress: to, handled_by_employee_id: handler.employeeId, handled_by_name: handler.name, handled_at: actor.encodedAt, updated_at: actor.encodedAt,
      ...(byHandler ? { handler_updated_at: actor.encodedAt } : {}),
      ...(to === "Resolved" ? { resolution: written, resolved_at: actor.encodedAt } : action === "reopen" ? { resolution: null, resolved_at: null } : {}),
    }).where(eq(reports.report_id, row.report_id));
    return row.report_id;
  });
  return fullReport(reportId, handler.employeeId);
}

/** The clerk opened their report: its updates are seen, and the sidebar number goes down. */
export async function markIncidentSeen(employeeId: string, id: string) {
  const row = await ownReport(id, employeeId);
  await getDb().update(reports).set({ clerk_seen_at: getEncoder().encodedAt }).where(eq(reports.report_id, row.report_id));
}

/** Attaches one file: the clerk to their own report, or a handler to any (a repair receipt, a photo of the fix). */
export async function attachIncidentFile(viewer: { employeeId: string; handler: boolean }, reportId: string, file: { name: string; type: string; bytes: Uint8Array }) {
  const row = viewer.handler ? await findReport(reportId) : await ownReport(reportId, viewer.employeeId);
  if (row.status !== "Active") throw new Error("This report was removed. Restore it first.");
  const extension = INCIDENT_FILE_TYPES[text(file.type).toLowerCase()];
  if (!extension) throw new Error(`${file.name || "This file"} cannot be attached: use a photo, PDF, Word or Excel file.`);
  if (!file.bytes.length) throw new Error(`${file.name || "This file"} is empty.`);
  if (file.bytes.length > MAX_INCIDENT_FILE_BYTES) throw new Error(`${file.name || "This file"} is over 4 MB. Attach a smaller copy (or a photo, which is shrunk for you).`);
  const [{ count }] = await getDb().select({ count: sql<number>`count(*)::int` }).from(files).where(and(eq(files.report_id, row.report_id), isNull(files.removed_at)));
  if (count >= MAX_INCIDENT_FILES) throw new Error(`A report holds up to ${MAX_INCIDENT_FILES} files. Remove one first.`);
  const actor = getEncoder();
  const id = createReadableId("IRF");
  const path = `incidents/${row.report_id}/${id}.${extension}`;
  await storePhoto(path, file.bytes, file.type);
  const name = text(file.name).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 160) || `file.${extension}`;
  await getDb().insert(files).values({
    file_id: id, report_id: row.report_id, file_name: name, mime_type: file.type, size_bytes: file.bytes.length, storage_path: path,
    encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: actor.encodedAt,
  });
  if (viewer.handler && row.employee_id !== viewer.employeeId) await getDb().update(reports).set({ handler_updated_at: actor.encodedAt }).where(eq(reports.report_id, row.report_id));
  return fullReport(row.report_id, viewer.employeeId);
}

/** Takes a file off a report: only whoever attached it. The stored file and its row stay. */
export async function removeIncidentFile(employeeId: string, fileId: string) {
  const [file] = await getDb().select().from(files).where(eq(files.file_id, text(fileId)));
  if (!file || file.removed_at) throw new Error("File not found. Refresh the list.");
  if (file.encoded_by_employee_id !== employeeId) throw new Error("Only whoever attached this file removes it.");
  await getDb().update(files).set({ removed_at: getEncoder().encodedAt }).where(eq(files.file_id, file.file_id));
  return fullReport(file.report_id, employeeId);
}

/** A file's bytes for the clerk who filed the report, or for a handler. */
export async function readIncidentFile(viewer: { employeeId: string; handler: boolean }, fileId: string) {
  const [file] = await getDb().select().from(files).where(eq(files.file_id, text(fileId)));
  if (!file || file.removed_at) throw new Error("File not found.");
  if (!viewer.handler) await ownReport(file.report_id, viewer.employeeId);
  return { name: file.file_name, type: file.mime_type, bytes: await readStoredFile(file.storage_path) };
}
