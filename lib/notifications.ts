import { sql, type SQL } from "drizzle-orm";

import { canAccessPath, canCorrectEntriesFor, canHandleIncidents, canOverseeDeceased, hasRole, hrRoles } from "@/lib/access-control";

import type { SessionUser } from "@/lib/auth";
import { systemAbsencesWaiting } from "@/lib/auto-absence";
import { getDb } from "@/lib/db";
import { countOpenClearings } from "@/lib/clearing";
import { listForReview } from "@/lib/sale-submissions";
import { listCollectionsForReview } from "@/lib/collection-submissions";
import { manilaToday } from "@/lib/manila-date";

/**
 * Numbers shown beside sidebar pages (October 8, 2026): how many things wait for this user there. Only pages the user
 * may open are counted; a page with nothing waiting is left out.
 *   /leave-approvals    leave requests not yet approved, rejected or cancelled
 *   /remittances        approvers (manage users): remittances Pending Approval or with a Discrepancy, plus reject requests waiting;
 *                       everyone else: their own New Sales and collections returned to them (slip rejected)
 *   /my-entries         their own entries still Outstanding without a receipt photo (a photo sends them for approval)
 *   /new-sales          New Sales submitted by MAS waiting to be saved (submitted or marked remitted), in the clerk's branches
 *   /mas-sales          the MAS's own submissions rejected in the last 2 days and not yet seen, or returned to them before November 3, 2026
 *   /collections        Collections submitted by MAS waiting to be saved (submitted or marked remitted), in the clerk's branches
 *   /mas-collections    the MAS's own collection submissions the clerk rejected in the last 2 days and not yet seen
 *   /attendance-reviews absences the system recorded in the last 7 days for employees still listed there, not yet marked
 *   /clearing           MAS and employees the user cleared (administrators: anyone's) whose entries are not yet sent for approval
 *   /my-notices         the user's own Notices to Explain in force that they have not confirmed or not yet explained
 *   /dropouts           approvers (Administrators, HR, IT): dropout requests waiting; clerks: their branches' requests rejected in the last 2 days
 *   /employees          administrators: employees' explanations on Notices to Explain not yet marked reviewed
 *   /deceased-members   Administrators and Finance: records waiting for confirmation (not their own); clerks: their own records rejected
 *   /incident-reports   Administrators, HR, Finance and IT: reports still Open (nobody started on them); clerks: their own reports a
 *                       handler changed or wrote on since they last opened them
 */
export type NotificationCounts = Record<string, number>;

const rowsOf = <T,>(result: unknown): T[] => (Array.isArray(result) ? result : (result as { rows?: T[] })?.rows ?? []) as T[];
const countOf = async (query: SQL) => Number(rowsOf<{ count: number }>(await getDb().execute(query))[0]?.count ?? 0);
const isApprover = (user: SessionUser) => Boolean(user.permissions.manageUsers) || user.roleNames.some((role) => ["administrator", "admin"].includes(role.trim().toLowerCase()));

export async function getNotificationCounts(user: SessionUser): Promise<NotificationCounts> {
  const can = (path: string) => canAccessPath(user, path);
  const me = user.employeeId;
  const tasks: Array<[string, Promise<number>]> = [];
  // An entry with a receipt photo lists its ID in receipt_photos.entry_ids (comma-separated).
  const noPhoto = (id: SQL) => sql`not exists (select 1 from receipt_photos p where ${id} = any(string_to_array(replace(coalesce(p.entry_ids, ''), ' ', ''), ',')))`;

  if (can("/leave-approvals")) tasks.push(["/leave-approvals", countOf(sql`select count(*)::int as count from leave_requests
    where lower(trim(coalesce(approval_status, ''))) not in ('approved', 'rejected', 'cancelled')`)]);
  if (can("/remittances")) tasks.push(["/remittances", isApprover(user)
    ? countOf(sql`select (select count(*) from remittances where status in ('Pending Approval', 'Discrepancy'))
        + (select count(*) from entry_reject_requests where status = 'Pending') as count`)
    : countOf(sql`select (select count(*) from collections where encoded_by_employee_id = ${me} and remittance_status = 'Returned' and lower(coalesce(status, '')) = 'posted')
        + (select count(*) from sales where encoded_by_employee_id = ${me} and remittance_status = 'Returned') as count`)]);
  if (can("/my-entries") && me) tasks.push(["/my-entries", countOf(sql`select
      (select count(*) from collections c where c.encoded_by_employee_id = ${me} and c.remittance_status = 'Outstanding' and lower(coalesce(c.status, '')) = 'posted' and ${noPhoto(sql`c.collection_id`)})
    + (select count(*) from sales s where s.encoded_by_employee_id = ${me} and s.remittance_status = 'Outstanding' and ${noPhoto(sql`s.sale_id`)}) as count`)]);
  if (can("/new-sales")) tasks.push(["/new-sales", listForReview(user).then((list) => list.length).catch(() => 0)]);
  if (can("/mas-sales") && me) tasks.push(["/mas-sales", countOf(sql`select count(*)::int as count from sale_submissions where mas_employee_id = ${me} and (status = 'Returned' or (status = 'Rejected' and rejection_seen_at is null and reviewed_at > now() - interval '2 days'))`)]);
  if (can("/collections")) tasks.push(["/collections", listCollectionsForReview(user).then((list) => list.length).catch(() => 0)]);
  if (can("/mas-collections") && me) tasks.push(["/mas-collections", countOf(sql`select count(*)::int as count from collection_submissions where mas_employee_id = ${me} and status = 'Rejected' and rejection_seen_at is null and reviewed_at > now() - interval '2 days'`)]);
  if (can("/dropouts")) {
    const approves = isApprover(user) || hasRole(user, hrRoles) || canCorrectEntriesFor(user);
    tasks.push(["/dropouts", approves ? countOf(sql`select count(*)::int as count from dropout_requests where status = 'Pending'`)
      : countOf(sql`select count(*)::int as count from dropout_requests where requested_by_employee_id = ${me} and status = 'Rejected' and reviewed_at > now() - interval '2 days'`)]);
  }
  if (can("/clearing")) tasks.push(["/clearing", countOpenClearings(isApprover(user) ? "" : me)]);
  const today = manilaToday();
  if (me) tasks.push(["/my-notices", countOf(sql`select count(*)::int as count from notices_to_explain
    where employee_id = ${me} and status = 'Active' and expires_on >= ${today}::date and (acknowledged_at is null or explanation is null)`)]);
  if (can("/employees") && isApprover(user)) tasks.push(["/employees", countOf(sql`select count(*)::int as count from notices_to_explain
    where status <> 'Withdrawn' and explanation is not null and reviewed_at is null`)]);
  // The same people and days Attendance Review lists as still waiting (lib/auto-absence.ts), so marking them clears it.
  if (can("/attendance-reviews")) tasks.push(["/attendance-reviews", systemAbsencesWaiting(manilaToday()).then((days) => days.reduce((sum, day) => sum + day.count, 0))]);

  // Deceased Members (November 26, 2026): waiting for confirmation for Administrators and Finance; clerks: their records rejected.
  if (can("/deceased-members") && me) tasks.push(["/deceased-members", canOverseeDeceased(user)
    ? countOf(sql`select count(*)::int as count from deceased_claims where status = 'Active' and review_status = 'Pending' and employee_id <> ${me}`)
    : countOf(sql`select count(*)::int as count from deceased_claims where status = 'Active' and review_status = 'Rejected' and employee_id = ${me}`)]);

  // Incident Reports (December 4, 2026): Open reports for handlers; for clerks, their reports updated since they opened them.
  if (can("/incident-reports") && me) tasks.push(["/incident-reports", canHandleIncidents(user)
    ? countOf(sql`select count(*)::int as count from incident_reports where status = 'Active' and progress = 'Open' and employee_id <> ${me}`)
    : countOf(sql`select count(*)::int as count from incident_reports where status = 'Active' and employee_id = ${me}
        and handler_updated_at is not null and (clerk_seen_at is null or handler_updated_at > clerk_seen_at)`)]);

  const counts: NotificationCounts = {};
  const results = await Promise.allSettled(tasks.map(([, task]) => task));
  // A failing count leaves that page without a number (logged for IT), never the sidebar without its links.
  results.forEach((result, index) => {
    if (result.status === "fulfilled") { if (result.value > 0) counts[tasks[index][0]] = result.value; }
    else console.error(`Notification count for ${tasks[index][0]} failed:`, result.reason);
  });
  return counts;
}
