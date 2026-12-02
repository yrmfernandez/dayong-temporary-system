import { canAccessPath } from "@/lib/access-control";
import { getSessionUser } from "@/lib/auth-server";
import { openPendingFor } from "@/lib/pending-cash";

/**
 * The signed-in clerk's pending cash still open for a MAS and branch (owner, December 2, 2026; lib/pending-cash.ts),
 * oldest first, for the Pending cash box in the New Sales and Collections save bar. A few small rows; read when the MAS
 * or branch changes, never on live refresh.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !(canAccessPath(user, "/collections") || canAccessPath(user, "/new-sales"))) return Response.json({ success: false, message: "You do not have access." }, { status: 403 });
  const url = new URL(request.url);
  const batch = url.searchParams.get("kind") === "New Sales" ? "New Sales" : "Collections";
  try {
    const open = await openPendingFor(user.employeeId, url.searchParams.get("branch") ?? "", url.searchParams.get("mas") ?? "", batch);
    return Response.json({ success: true, lines: open.map((line) => ({ id: line.id, receivedOn: line.receivedOn, amount: line.amount, encoded: line.encoded, left: line.left, kind: line.kind, note: line.note })) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return Response.json({ success: false, message: error instanceof Error ? error.message : "Unable to read the pending cash." }, { status: 400 });
  }
}
