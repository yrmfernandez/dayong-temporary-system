import { canAccessPath } from "@/lib/access-control";
import { canManageUsers, getSessionUser } from "@/lib/auth-server";
import { encodedBatchesFor, openPendingFor } from "@/lib/pending-cash";

/**
 * The signed-in clerk's pending cash still open for a MAS and branch (owner, December 2, 2026; lib/pending-cash.ts),
 * oldest first, for the Pending cash box in the New Sales and Collections save bar. A few small rows; read when the MAS
 * or branch changes, never on live refresh.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !(canAccessPath(user, "/collections") || canAccessPath(user, "/new-sales") || canAccessPath(user, "/reports"))) return Response.json({ success: false, message: "You do not have access." }, { status: 403 });
  const url = new URL(request.url);
  // ?line=PND-…: batches already encoded that may hold that line's cash (Already encoded on the report's Notes tab).
  if (url.searchParams.get("line")) {
    try {
      const batches = await encodedBatchesFor(url.searchParams.get("line") ?? "", { employeeId: user.employeeId, isAdmin: await canManageUsers() });
      return Response.json({ success: true, batches }, { headers: { "Cache-Control": "private, no-store" } });
    } catch (error) {
      return Response.json({ success: false, message: error instanceof Error ? error.message : "Unable to read the batches." }, { status: 400 });
    }
  }
  const batch = url.searchParams.get("kind") === "New Sales" ? "New Sales" : "Collections";
  try {
    // ?cash=0: the bank or e-wallet lines, for a bank or e-wallet batch (owner, December 3, 2026).
    const open = await openPendingFor(user.employeeId, url.searchParams.get("branch") ?? "", url.searchParams.get("mas") ?? "", batch, url.searchParams.get("cash") !== "0");
    return Response.json({ success: true, lines: open.map((line) => ({ id: line.id, receivedOn: line.receivedOn, amount: line.amount, encoded: line.encoded, left: line.left, kind: line.kind, note: line.note, paidBy: line.paidBy, reference: line.reference })) }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return Response.json({ success: false, message: error instanceof Error ? error.message : "Unable to read the pending cash." }, { status: 400 });
  }
}
