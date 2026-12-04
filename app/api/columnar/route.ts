import { canAccessPath, columnarEveryBranch } from "@/lib/access-control";
import { getSessionUser } from "@/lib/auth-server";
import { columnarBranches, columnarReport } from "@/lib/columnar";
import { manilaToday } from "@/lib/manila-date";

const noStore = { "Cache-Control": "private, no-store" };

/**
 * Columnar (lib/columnar.ts). GET ?kind=collections|sales&from=&to=&branch=&mas=: the entries remitted in the range,
 * grouped by MAS with each MAS's Fidelity. Entry Clerks: their branches; Administrators and Finance: every branch.
 * Without dates: today. ?options=1: only the branches to choose from.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !canAccessPath(user, "/columnar")) return Response.json({ success: false, message: "You do not have access to the Columnar." }, { status: 403 });
  try {
    const params = new URL(request.url).searchParams;
    const viewer = { employeeId: user.employeeId, everyBranch: columnarEveryBranch(user) };
    if (params.get("options") === "1") return Response.json({ success: true, branches: await columnarBranches(viewer), everyBranch: viewer.everyBranch, today: manilaToday() }, { headers: noStore });
    const today = manilaToday();
    const report = await columnarReport(viewer, {
      kind: params.get("kind") === "sales" ? "sales" : "collections", from: params.get("from") || today, to: params.get("to") || today,
      branch: params.get("branch") ?? "", mas: params.get("mas") ?? "",
    });
    return Response.json({ success: true, everyBranch: viewer.everyBranch, today, ...report }, { headers: noStore });
  } catch (error) {
    return Response.json({ success: false, message: error instanceof Error ? error.message : "Unable to load the Columnar." }, { status: 400 });
  }
}
