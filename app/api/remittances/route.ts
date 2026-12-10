import { refuseOnDayOff } from "@/lib/day-off";
import { canDeleteRecords } from "@/lib/admin-delete";
import { canManageUsers, getSessionUser } from "@/lib/auth-server";
import { withEncoder } from "@/lib/encoder-context";
import { createCashRemittance, decideCashRemittance, editRemittance, getRemittanceDashboard, undoRemittanceApproval } from "@/lib/remittance-workflow";
import { canAccessPath, isAdministratorRole, isFinanceFamilyRole } from "@/lib/access-control";

/**
 * Remittances for the signed-in user: an approver, or Finance (owner, December 3, 2026: "finance role, their remittances
 * section they are treated as entry clerk, means they can't see all remittances"), sees everyone's (optionally one Entry
 * Clerk's, ?clerk=); anyone else only what they encoded. Finance sees without approving (canApprove stays the approvers').
 */
export async function GET(request?: Request) {
  const user=await getSessionUser();
  if (!user) return Response.json({ error: "Please sign in." }, { status: 401 });
  if(!canAccessPath(user,"/remittances"))return Response.json({error:"You do not have access to Remittances."},{status:403});
  try {
    const canApprove = await canManageUsers();
    const canViewAll = canApprove || user.roleNames.some(isFinanceFamilyRole);
    const clerk = canViewAll ? (request ? new URL(request.url).searchParams.get("clerk")?.trim() ?? "" : "") : user.employeeId;
    // Cash counts and cash remitted to Finance are confirmed by Finance or an Administrator (app/api/cash-counts,
    // app/api/finance-remittances), approvers or not (owner, December 1, 2026: Finance had no Cash counts tab).
    const canConfirmCash = user.roleNames.some((role) => isAdministratorRole(role) || isFinanceFamilyRole(role));
    return Response.json({ ...(await getRemittanceDashboard(clerk)), canApprove, canApproveSalary: canApprove || user.roleNames.some(isFinanceFamilyRole), canViewAll, canConfirmCash, canDelete: canDeleteRecords(user), canDecideIncentive: user.roleNames.some(isAdministratorRole), clerk });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Unable to load Remittances." }, { status: 500 });
  }
}

export const POST = withEncoder(async (request: Request) => {
  // Day Off locks the day's entries (lib/day-off.ts).
  const dayOff = await refuseOnDayOff();
  if (dayOff) return dayOff;
  try {
    const user=await getSessionUser();
    if(!user||!canAccessPath(user,"/remittances"))return Response.json({error:"You do not have access to Remittances."},{status:403});
    const body = await request.json();
    // Entries reach approval on their own once their receipt photos are attached; approving cash at once is for approvers.
    if (body.cashConfirmed === true && !(await canManageUsers())) return Response.json({ error: "Only an approver can approve a remittance." }, { status: 403 });
    const result = await createCashRemittance({
      collectionIds: Array.isArray(body.collectionIds) ? body.collectionIds : [],
      actualAmount: Number(body.actualAmount), fidelityAmount: Number(body.fidelityAmount ?? 0), remittanceDate: String(body.remittanceDate ?? ""), remittanceTime: String(body.remittanceTime ?? ""), cashCount: String(body.cashCount ?? ""),
      remarks: String(body.remarks ?? ""), cashConfirmed: body.cashConfirmed === true,
    });
    return Response.json({ success: true, remittance: result }, { status: 201 });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Unable to create Remittance." }, { status: 400 });
  }
});

/**
 * The Entry Clerk edits a remittance waiting for approval (owner, December 1, 2026): { remittanceId, actualAmount, reason }.
 * The clerk who encoded its entries, or an Administrator (lib/remittance-workflow.ts editRemittance).
 */
export const PUT = withEncoder(async (request: Request) => {
  const dayOff = await refuseOnDayOff();
  if (dayOff) return dayOff;
  const user = await getSessionUser();
  if (!user || !canAccessPath(user, "/remittances")) return Response.json({ error: "You do not have access to Remittances." }, { status: 403 });
  try {
    const body = await request.json();
    const result = await editRemittance(String(body.remittanceId ?? "").trim(), { actualAmount: body.actualAmount, reason: body.reason }, { employeeId: user.employeeId, isAdmin: user.roleNames.some(isAdministratorRole) });
    return Response.json({ success: true, remittance: result });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Unable to edit the remittance." }, { status: 400 });
  }
});

/** Approve or reject one or several slips (remittanceIds), with one reason for all where a reason is needed. */
export const PATCH = withEncoder(async (request: Request) => {
  // Day Off locks the day's entries (lib/day-off.ts).
  const dayOff = await refuseOnDayOff();
  if (dayOff) return dayOff;
  const user = await getSessionUser();
  // Finance roles decide the slips paid by salary deduction (owner, December 4, 2026); approvers decide every slip.
  const approver = Boolean(user) && await canManageUsers();
  if (!user || !(approver || user.roleNames.some(isFinanceFamilyRole))) return Response.json({ error: "You are not allowed to approve Remittances." }, { status: 403 });
  try {
    const body = await request.json();
    // An approval made by mistake is undone by an Administrator, one slip at a time.
    if (body.decision === "undo") {
      if (!approver) return Response.json({ error: "Only an Administrator can undo an approval." }, { status: 403 });
      if (!user.roleNames.some(isAdministratorRole)) return Response.json({ error: "Only an Administrator can undo an approval." }, { status: 403 });
      const result = await undoRemittanceApproval(String(body.remittanceId ?? "").trim(), String(body.reason ?? ""));
      return Response.json({ success: true, remittance: result });
    }
    if (!['approve', 'reject'].includes(body.decision)) throw new Error("Choose approve or reject.");
    const normalizedRoles = user.roleNames.map((role) => role.trim().toLowerCase());
    const allowOwnDecision = normalizedRoles.some((role) => role === "administrator" || role === "admin") && normalizedRoles.includes("entry clerk");
    const ids: string[] = Array.isArray(body.remittanceIds) ? body.remittanceIds.map((id: unknown) => String(id ?? "").trim()).filter(Boolean) : [String(body.remittanceId ?? "").trim()].filter(Boolean);
    if (!ids.length) throw new Error("Choose the remittances to decide.");
    const done: string[] = [], failed: string[] = [];
    for (const id of ids) {
      // settleCash: a turnover short or over on the slip was settled in cash now, or "later": the MAS owes the short (lib/owed-shorts.ts).
      try { await decideCashRemittance(id, body.decision, String(body.reason ?? ""), allowOwnDecision, body.settleCash === true ? true : body.settleCash === "later" ? "later" : false, !approver); done.push(id); }
      catch (error) { failed.push(`${id}: ${error instanceof Error ? error.message : "failed"}`); }
    }
    if (!done.length) throw new Error(failed.join(" "));
    return Response.json({ success: true, remittance: ids.length === 1 ? { id: done[0], status: body.decision === "approve" ? "Approved" : "Rejected" } : undefined, done, failed });
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "Unable to decide Remittance." }, { status: 400 });
  }
});
