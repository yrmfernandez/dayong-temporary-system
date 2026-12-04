import { canAccessPath, canHandleIncidents } from "@/lib/access-control";
import { getSessionUser } from "@/lib/auth-server";
import { withEncoder } from "@/lib/encoder-context";
import {
  addIncident, addIncidentNote, INCIDENT_CATEGORIES, INCIDENT_SEVERITIES, incidentBranches, listIncidents, markIncidentSeen, moveIncident,
  setIncidentRemoved, updateIncident,
} from "@/lib/incident-reports";
import { manilaToday } from "@/lib/manila-date";

const noStore = { "Cache-Control": "private, no-store" };
const failure = (error: unknown, fallback: string, status = 400) => Response.json({ success: false, message: error instanceof Error ? error.message : fallback }, { status });
const denied = () => failure(null, "You do not have access to Incident Reports.", 403);

/**
 * Incident Reports (lib/incident-reports.ts).
 * GET ?view=mine|all&removed=1: the signed-in clerk's own reports with their branches, or, for Administrators, HR,
 * Finance and IT (canHandleIncidents), every report.
 * POST files a report. PATCH { action: "update" | "remove" | "restore" | "seen", id, ... } on one's own reports;
 * PATCH { action: "note", id, note } by the clerk on their own report or by a handler on any;
 * PATCH { action: "start" | "resolve" | "reopen", id, note } by handlers only.
 * Files: app/api/incident-reports/files/route.ts.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !canAccessPath(user, "/incident-reports")) return denied();
  try {
    const params = new URL(request.url).searchParams;
    const canHandle = canHandleIncidents(user);
    const view = canHandle && params.get("view") !== "mine" ? "all" : "mine";
    const [reports, own] = await Promise.all([
      listIncidents(user.employeeId, { employeeId: view === "all" ? "" : user.employeeId, includeRemoved: params.get("removed") === "1" }),
      incidentBranches(user.employeeId),
    ]);
    return Response.json({
      success: true, view, canHandle, me: user.employeeId, today: manilaToday(), reports,
      branches: own.names, primaryBranch: own.primary, categories: INCIDENT_CATEGORIES, severities: INCIDENT_SEVERITIES,
    }, { headers: noStore });
  } catch (error) { return failure(error, "Unable to load Incident Reports.", 500); }
}

export const POST = withEncoder(async (request: Request) => {
  const user = await getSessionUser();
  if (!user || !canAccessPath(user, "/incident-reports")) return denied();
  try {
    const body = await request.json() as Record<string, unknown>;
    const own = await incidentBranches(user.employeeId);
    const report = await addIncident({ employeeId: user.employeeId, name: own.name || user.name }, body);
    return Response.json({ success: true, report, message: `Incident report ${report.id} sent. Administrators, HR, Finance and IT see it now; you will see here when someone works on it.` });
  } catch (error) { return failure(error, "Unable to send the report."); }
});

export const PATCH = withEncoder(async (request: Request) => {
  const user = await getSessionUser();
  if (!user || !canAccessPath(user, "/incident-reports")) return denied();
  try {
    const body = await request.json() as Record<string, unknown>;
    const id = String(body.id ?? "");
    const canHandle = canHandleIncidents(user);
    switch (body.action) {
      case "update": {
        const report = await updateIncident(user.employeeId, id, body);
        return Response.json({ success: true, report, message: `${report.title}: saved.` });
      }
      case "remove": {
        const report = await setIncidentRemoved(user.employeeId, id, true, String(body.reason ?? ""));
        return Response.json({ success: true, report, message: `${report.title}: removed. Show removed reports to restore it.` });
      }
      case "restore": {
        const report = await setIncidentRemoved(user.employeeId, id, false);
        return Response.json({ success: true, report, message: `${report.title}: back on the list.` });
      }
      case "seen": {
        await markIncidentSeen(user.employeeId, id);
        return Response.json({ success: true });
      }
      case "note": {
        const report = await addIncidentNote({ employeeId: user.employeeId, handler: canHandle }, id, String(body.note ?? ""));
        return Response.json({ success: true, report, message: "Note added." });
      }
      // Administrators, HR, Finance and IT: Open, In progress, Resolved; a resolved report reopened.
      case "start": case "resolve": case "reopen": {
        if (!canHandle) return failure(null, "Only Administrators, HR, Finance and IT move a report.", 403);
        const own = await incidentBranches(user.employeeId);
        const report = await moveIncident({ employeeId: user.employeeId, name: own.name || user.name }, id, body.action, String(body.note ?? ""));
        return Response.json({ success: true, report, message: `${report.title}: now ${report.progress.toLowerCase()}.` });
      }
      default: throw new Error("Unknown action.");
    }
  } catch (error) { return failure(error, "Unable to save the change."); }
});
