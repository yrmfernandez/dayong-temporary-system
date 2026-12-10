"use client";

import { onlySalaryDeduction } from "@/lib/salary-deduction";
import { alertDialog, confirmDialog, promptDialog } from "@/components/app-dialog";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, Ban, BarChart3, Pencil, CheckCircle2, ChevronDown, ChevronRight, ChevronUp, Clock3, FileCheck2, LayoutDashboard, List, RefreshCw, Search, Wallet } from "lucide-react";

import { AdminDeletePanel } from "@/components/admin-delete";
import { EditRemittance } from "@/components/edit-remittance";
import { MetricTile } from "@/components/metric-tile";
import { ReceiptPhotoView } from "@/components/receipt-photo";
import { RejectRequests } from "@/components/reject-requests";
import { CashCounts } from "@/components/cash-counts";
import { FinanceRemittances } from "@/components/finance-remittances";
import { RemittanceDiscrepancy } from "@/components/remittance-discrepancy";
import { RemittanceEntries } from "@/components/remittance-entries";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchSelect } from "@/components/ui/search-select";
import { parseJsonResponse } from "@/lib/api-response";
import type { RejectRequest } from "@/lib/entry-reject-requests";
import { useLiveRefresh } from "@/lib/use-live-refresh";
import { formatDate as showDate } from "@/lib/date-format";
import { manilaToday } from "@/lib/manila-date";
import { formatPeso } from "@/lib/money";

type Kind = "Collections" | "New Sales";
type Item = { kind: Kind; id: string; memberNumber: string; branch: string; accountableName: string; accountableRole: string; orNumber: string; orDate: string; amount: number; remittanceAmount: number; remittanceStatus: string; daysOutstanding: number; photoId: string; cash: boolean; encodedByEmployeeId: string; encodedByName: string; encodedAt: string; linkedRemittanceId: string; dateRemitted?: string; dateRemittedReason?: string };
type Remittance = {
  type: Kind | "Fidelity"; id: string; branch: string; accountableName: string; accountableRole: string; remittanceDate: string; remittanceTime: string; cashCount: string; status: string;
  expectedAmount: number; actualAmount: number; difference: number; fidelityAmount: number; collectionCount: number; decisionByName: string; decisionAt: string; remarks: string; decisionReason: string;
  collectionIds: string[]; paymentMethods: string[]; paymentReferences: string[]; penaltyAmount: number; penaltyNotes: string[]; photoIds: string[]; missingPhotos: string[]; clerkIds: string[]; clerkNames: string[];
  /** Why the Date Remitted of its entries was changed ("date: reason"), when it was. */
  dateRemittedReasons?: string[];
  /** An open turnover sheet short or over on this slip (lib/turnover-variance.ts); difference − short, + over. */
  turnover?: { id: string; difference: number; note: string } | null;
};
type Dashboard = {
  summary: { outstandingAmount: number; outstandingCount: number; pendingAmount: number; pendingCount: number; approvedTodayAmount: number; approvedTodayCount: number; discrepancyAmount: number; historicalReviewCount: number };
  accountability: Array<{ employeeId: string; name: string; role: string; branch: string; collectionCount: number; outstandingAmount: number }>;
  outstanding: Item[];
  remittances: Remittance[];
  clerks: Array<{ employeeId: string; name: string }>;
  canApprove: boolean;
  /** Finance roles decide slips paid by salary deduction (December 4, 2026); approvers every slip. */
  canApproveSalary?: boolean;
  /** Sees every Entry Clerk's remittances: approvers and Finance (December 3, 2026). */
  canViewAll?: boolean;
  /** Finance or an Administrator: the Cash counts tab (cash counts and cash remitted to Finance). */
  canConfirmCash?: boolean;
  /** Administrators keep or forfeit an entry's incentive (lib/incentive-decision.ts). */
  canDecideIncentive?: boolean;
  /** Administrators can delete a remittance permanently; its entries become Outstanding again (lib/admin-delete.ts). */
  canDelete?: boolean;
  clerk: string;
};
type View = "dashboard" | "approval" | "rejects" | "counts" | "reports";

const views = [
  { id: "dashboard" as const, label: "Dashboard", icon: LayoutDashboard },
  { id: "approval" as const, label: "Pending Approval", icon: FileCheck2 },
  // Entry Clerks' requests to reject an entry, for the approvers (lib/entry-reject-requests.ts).
  { id: "rejects" as const, label: "Reject requests", icon: Ban },
  // Entry Clerks' cash counts, for Finance to confirm (lib/cash-position.ts, November 24, 2026).
  { id: "counts" as const, label: "Cash counts", icon: Wallet },
  { id: "reports" as const, label: "Reports", icon: BarChart3 },
];

/**
 * Remittances. Entries reach Pending Approval on their own once their receipt photos are attached (My Entries / Today's
 * Entries). An Entry Clerk sees only their own; approvers see everyone's, can filter by Entry Clerk and search, and
 * approve or reject slips one at a time, the selected ones, or all.
 */
export default function RemittancesPage() {
  const [view, setView] = useState<View>("dashboard");
  const [clerk, setClerk] = useState("");
  const [search, setSearch] = useState("");
  const [data, setData] = useState<Dashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [reportFrom, setReportFrom] = useState(() => `${manilaToday().slice(0, 7)}-01`);
  const [reportTo, setReportTo] = useState(() => manilaToday());
  const [reportBranch, setReportBranch] = useState("");
  const [rejectRequests, setRejectRequests] = useState<RejectRequest[]>([]);

  const load = useCallback(async (nextClerk: string) => {
    setLoading(true); setError("");
    try {
      const response = await fetch(`/api/remittances${nextClerk ? `?clerk=${encodeURIComponent(nextClerk)}` : ""}`, { cache: "no-store" });
      const result = await parseJsonResponse<Dashboard & { error?: string }>(response);
      if (!response.ok) throw new Error(result.error || "Unable to load Remittances.");
      setData(result);
      setSelected([]);
      // Reject requests are for the approvers only.
      if (result.canApprove) {
        const requestsResponse = await fetch("/api/entry-reject-requests", { cache: "no-store" });
        const requests = await parseJsonResponse<{ success: boolean; message?: string; requests?: RejectRequest[] }>(requestsResponse);
        setRejectRequests(requestsResponse.ok && requests.success ? requests.requests ?? [] : []);
      }
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Unable to load Remittances."); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads the chosen clerk's remittances
    void load(clerk);
  }, [load, clerk]);
  // Live updates: reload when another user saves (lib/use-live-refresh.ts).
  useLiveRefresh(["remittances", "remittance_collections", "collections", "sales", "bank_deposits", "receipt_photos", "entry_reject_requests"], () => load(clerk), 15000);

  // Search narrows every list: slip or entry ID, accountable person, branch, or Entry Clerk.
  const term = search.trim().toLowerCase();
  const matches = (...values: string[]) => !term || values.some((value) => value.toLowerCase().includes(term));
  // The Discrepancies tile opens Pending Approval showing only the slips that are short or over (owner, October 19, 2026).
  const [onlyDifferences, setOnlyDifferences] = useState(false);
  const pending = useMemo(() => (data?.remittances ?? []).filter((item) => ["Pending Approval", "Discrepancy"].includes(item.status) && (!onlyDifferences || item.difference !== 0) && matches(item.id, item.accountableName, item.branch, ...item.clerkNames)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- matches depends only on term
    [data, term, onlyDifferences]);
  // The slip whose difference is explained (Why the difference?).
  const [explainingId, setExplainingId] = useState("");
  const toggleExplain = (id: string) => setExplainingId((current) => current === id ? "" : id);
  const allRecords = (data?.remittances ?? []).filter((item) => ["Approved", "Rejected"].includes(item.status) && matches(item.id, item.accountableName, item.branch, ...item.clerkNames));
  // Remittance Records filters (owner, November 25, 2026): received date, branch, accountable person, slip, status, difference.
  const [recordFilter, setRecordFilter] = useState(EMPTY_RECORD_FILTER);
  const setFilter = (change: Partial<typeof EMPTY_RECORD_FILTER>) => setRecordFilter((current) => ({ ...current, ...change }));
  const records = allRecords.filter((item) => {
    const day = item.remittanceDate.slice(0, 10), f = recordFilter;
    return (!f.from || day >= f.from) && (!f.to || day <= f.to) && (!f.branch || item.branch === f.branch) && (!f.person || item.accountableName === f.person)
      && (!f.slip || item.type === f.slip) && (!f.status || item.status === f.status)
      && (!f.difference || (f.difference === "short" ? item.difference < 0 : f.difference === "over" ? item.difference > 0 : f.difference === "with" ? item.difference !== 0 : item.difference === 0));
  });
  const recordChoices = (pick: (item: (typeof allRecords)[number]) => string) => [...new Set(allRecords.map(pick))].filter(Boolean).sort().map((value) => ({ value, label: value }));
  const filtersOn = Object.values(recordFilter).some(Boolean);
  const waitingForPhotos = (data?.outstanding ?? []).filter((item) => item.remittanceStatus === "Outstanding" && !item.photoId && !item.cash && matches(item.id, item.accountableName, item.branch, item.encodedByName));
  const returned = (data?.outstanding ?? []).filter((item) => item.remittanceStatus === "Returned" && matches(item.id, item.accountableName, item.branch, item.encodedByName));
  const canApprove = Boolean(data?.canApprove);
  const canViewAll = canApprove || Boolean(data?.canViewAll);
  const canConfirmCash = Boolean(data?.canConfirmCash);
  const canDelete = Boolean(data?.canDelete);
  const [deletingId, setDeletingId] = useState("");
  // The remittance being edited (owner, December 1, 2026: the clerk corrects the cash received; components/edit-remittance.tsx).
  const [editingId, setEditingId] = useState("");
  // The remittance whose entries are shown (click its ID or View entries).
  const [viewingId, setViewingId] = useState("");
  const toggleView = (id: string) => setViewingId((current) => current === id ? "" : id);
  // Each pending remittance is folded to its essentials until opened (owner, December 1, 2026: too much scrolling).
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const fold = (id: string) => setUnfolded((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const deletePanel = (id: string) => deletingId === id && <div className="mt-3 rounded-lg border border-red-200 p-3 dark:border-red-900"><AdminDeletePanel kind="remittance" id={id} onCancel={() => setDeletingId("")} onDeleted={(text) => { setDeletingId(""); setMessage(text); void load(clerk); }} /></div>;
  const pendingRejects = rejectRequests.filter((item) => item.status === "Pending").length;
  // Who may decide this slip: approvers every slip; Finance those paid all by salary deduction (lib/salary-deduction.ts).
  const canDecide = (item: { type: string; paymentMethods: string[] }) => canApprove || (Boolean(data?.canApproveSalary) && item.type !== "Fidelity" && onlySalaryDeduction(item.paymentMethods));
  const decidable = pending.filter(canDecide);
  const approvable = decidable.filter((item) => !item.missingPhotos.length).map((item) => item.id);

  const decide = async (ids: string[], decision: "approve" | "reject") => {
    if (!ids.length) return;
    const discrepancy = decision === "approve" && pending.some((item) => ids.includes(item.id) && item.difference !== 0);
    // A turnover sheet short or over (lib/turnover-variance.ts) is approved one slip at a time, saying whether the cash
    // changed hands now; that cash goes in the Entry Clerk's report of today.
    const turnovers = decision === "approve" ? pending.filter((item) => ids.includes(item.id) && item.turnover) : [];
    if (turnovers.length && ids.length > 1) { await alertDialog(`${turnovers.map((item) => item.id).join(", ")} ${turnovers.length === 1 ? "has" : "have"} a turnover sheet short or over. Approve ${turnovers.length === 1 ? "it" : "them"} one at a time to say how each was settled.`); return; }
    let settleCash: boolean | "later" = false;
    const turnover = turnovers[0]?.turnover;
    if (turnover) {
      const amount = formatPeso(Math.abs(turnover.difference));
      const about = `${turnover.id}${turnover.note ? `: ${turnover.note}` : ""}`;
      settleCash = await confirmDialog(turnover.difference < 0
        ? `The turnover sheet was short by ${amount} (${about}). Did the MAS hand over the ${amount} now? Yes puts it in the Entry Clerk's report of today as Turnover settled; No cash means none came in (explain why next).`
        : `The turnover sheet was over by ${amount} (${about}). Was the ${amount} returned to the MAS now? Yes takes it out in the Entry Clerk's report of today as Turnover settled; No cash means none went out (explain why next).`,
        { title: "How was the turnover difference settled?", confirmLabel: turnover.difference < 0 ? `Yes, MAS paid ${amount}` : `Yes, returned ${amount}`, cancelLabel: turnover.difference < 0 ? "Not now" : "No cash", requireChoice: true });
      // A short not paid now (owner, December 10, 2026; lib/owed-shorts.ts): owed by the MAS, collected later at Mark
      // remitted or with MAS paid now on the clerk's report, without undoing this approval.
      if (!settleCash && turnover.difference < 0 && await confirmDialog(`Will the MAS pay the ${amount} later? MAS will pay later keeps it owed by the MAS: the Entry Clerk collects it at the next Mark remitted (it is added to what is expected) or with MAS paid now on their report, and it goes in that day's report. No cash means it is not owed (explain why next).`,
        { title: "Is the short still owed?", confirmLabel: "MAS will pay later", cancelLabel: "No cash", requireChoice: true })) settleCash = "later";
    }
    const reason = decision === "reject" ? await promptDialog(`Why ${ids.length === 1 ? "is this remittance" : `are these ${ids.length} remittances`} being rejected? The entries go back to the Entry Clerk with this reason.`, { required: true }) : discrepancy ? await promptDialog("Explain how the discrepancy was resolved (required):", { required: true }) : "";
    if ((decision === "reject" || discrepancy) && !reason?.trim()) return;
    if (decision === "approve" && ids.length > 1 && !await confirmDialog(`Approve ${ids.length} remittances?`)) return;
    setSaving(true); setError(""); setMessage("");
    try {
      const response = await fetch("/api/remittances", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ remittanceIds: ids, decision, reason, settleCash }) });
      const result = await parseJsonResponse<{ error?: string; done?: string[]; failed?: string[] }>(response);
      if (!response.ok) throw new Error(result.error || "Unable to update the remittances.");
      setMessage(`${result.done?.length ?? ids.length} ${decision === "approve" ? "approved" : "rejected"}.${result.failed?.length ? ` Not done: ${result.failed.join(" ")}` : ""}`);
      await load(clerk);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Unable to update the remittances."); }
    finally { setSaving(false); }
  };

  // An approval made by mistake: an Administrator puts the slip back in Pending Approval, to reject (or approve) it again.
  const canUndo = Boolean(data?.canDecideIncentive);
  const undoApproval = async (id: string) => {
    const reason = await promptDialog(`Undo the approval of ${id}? It goes back to Pending Approval and its entries to Pending Remittance Approval, so it can be rejected or approved again. Why is the approval being undone?`, { required: true });
    if (!reason?.trim()) return;
    setSaving(true); setError(""); setMessage("");
    try {
      const response = await fetch("/api/remittances", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ remittanceId: id, decision: "undo", reason }) });
      const result = await parseJsonResponse<{ error?: string; remittance?: { status: string } }>(response);
      if (!response.ok) throw new Error(result.error || "Unable to undo the approval.");
      setMessage(`Approval of ${id} undone: it is back in ${result.remittance?.status ?? "Pending Approval"}.`);
      await load(clerk);
    } catch (caught) { setError(caught instanceof Error ? caught.message : "Unable to undo the approval."); }
    finally { setSaving(false); }
  };

  if (loading && !data) return <p className="p-6 text-sm text-muted-foreground">Loading remittances...</p>;

  return (
    <section className="mx-auto max-w-7xl space-y-6">
      <div className="flex flex-col gap-3 rounded-3xl page-hero p-5 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <span className="rounded-md bg-violet-95 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-violet-30">Finance</span>
          <h1 className="mt-2 text-3xl font-black tracking-tight">Remittance</h1>
          <p className="text-sm text-violet-30/80">{canViewAll && !canApprove ? "Every Entry Clerk's remittances: pick an Entry Clerk to see only theirs. An Administrator approves or rejects them; you approve or reject those paid by salary deduction." : canApprove ? "Cash batches reach Pending Approval as soon as they are saved; bank and e-wallet batches once their receipt photo is attached. Click a remittance to see every entry on it, then approve or reject it here." : "Your cash batches go to Pending Approval as soon as they are saved; bank and e-wallet batches once their receipt photo is attached in My Entries."}</p>
        </div>
        <Button type="button" variant="outline" onClick={() => void load(clerk)} disabled={loading}><RefreshCw className={`mr-2 size-4 ${loading ? "animate-spin" : ""}`} />Refresh</Button>
      </div>

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {canViewAll && (
          <div className="space-y-1">
            <Label>Entry Clerk</Label>
            <SearchSelect aria-label="Entry Clerk" className="h-9" clearable placeholder="All Entry Clerks" value={clerk} onValueChange={setClerk} options={(data?.clerks ?? []).map((item) => ({ value: item.employeeId, label: item.name || item.employeeId, description: item.employeeId }))} />
          </div>
        )}
        <div className="space-y-1 lg:col-span-2">
          <Label htmlFor="remittance-search">Search</Label>
          <div className="relative"><Search className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" /><Input id="remittance-search" className="pl-8" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Slip or entry ID, Collector / MAS, branch, Entry Clerk" /></div>
        </div>
      </div>

      {error && <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">{error}</div>}
      {message && <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-800">{message}</div>}

      <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
        <MetricTile tone="warning" icon={Wallet} label="Not yet approved" value={formatPeso(data?.summary.outstandingAmount ?? 0)} detail={`${data?.summary.outstandingCount ?? 0} entries`} />
        <MetricTile tone="info" icon={Clock3} label="Pending Approval" value={formatPeso(data?.summary.pendingAmount ?? 0)} detail={`${data?.summary.pendingCount ?? 0} remittances`} />
        <MetricTile tone="success" icon={CheckCircle2} label="Approved Today" value={formatPeso(data?.summary.approvedTodayAmount ?? 0)} detail={`${data?.summary.approvedTodayCount ?? 0} remittances`} />
        <MetricTile tone={(data?.summary.discrepancyAmount ?? 0) ? "danger" : "teal"} icon={AlertTriangle} label="Discrepancies" value={formatPeso(data?.summary.discrepancyAmount ?? 0)} detail={(data?.summary.discrepancyAmount ?? 0) ? "Absolute shortage / overage · click to see why" : "Absolute shortage / overage"} onClick={(data?.summary.discrepancyAmount ?? 0) ? () => { setView("approval"); setOnlyDifferences(true); } : undefined} />
      </div>

      <div className="overflow-x-auto border-b"><div className="flex min-w-max gap-1" role="tablist">{views.filter((item) => item.id === "counts" ? canConfirmCash : item.id !== "rejects" || canApprove).map((item) => { const Icon = item.icon; return <button key={item.id} type="button" role="tab" aria-selected={view === item.id} onClick={() => setView(item.id)} className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm font-medium ${view === item.id ? "border-primary text-foreground" : "border-transparent text-muted-foreground"}`}><Icon className="size-4" />{item.label}{item.id === "approval" && pending.length ? <span className="rounded-full bg-primary px-1.5 text-xs text-primary-foreground">{pending.length}</span> : null}{item.id === "rejects" && pendingRejects ? <span className="rounded-full bg-amber-200 px-1.5 text-xs text-amber-950">{pendingRejects}</span> : null}</button>; })}</div></div>

      {view === "dashboard" && (
        <div className="space-y-6">
          <Card><CardHeader><CardTitle>Cash to account for, by Collector / MAS</CardTitle><p className="text-sm text-muted-foreground">Entries not yet approved: waiting for a receipt photo, pending approval, or returned.</p></CardHeader><CardContent><DataTable headers={["Accountable person", "Role", "Branch", "Entries", "Amount"]} rows={(data?.accountability ?? []).filter((row) => matches(row.name, row.branch)).map((row) => [row.name || row.employeeId || "Unassigned", row.role, row.branch, String(row.collectionCount), formatPeso(row.outstandingAmount)])} empty="Nothing to account for." /></CardContent></Card>
          <Card><CardHeader><CardTitle>Waiting for a receipt photo ({waitingForPhotos.length})</CardTitle><p className="text-sm text-muted-foreground">They go to Pending Approval on their own once the photo is attached in My Entries or Today&apos;s Entries.</p></CardHeader><CardContent><DataTable headers={["Entry", "Type", "Collector / MAS", "Branch", "OR · date", "Encoded by", "Amount"]} rows={waitingForPhotos.map((item) => [item.id, item.kind, item.accountableName, item.branch, `${item.orNumber || "—"} · ${showDate(item.orDate)}`, `${item.encodedByName || "—"}${item.encodedAt ? ` · ${item.encodedAt}` : ""}`, formatPeso(item.amount)])} empty="Every entry has its receipt photo." /></CardContent></Card>
          {returned.length > 0 && <Card><CardHeader><CardTitle>Returned to the Entry Clerk ({returned.length})</CardTitle><p className="text-sm text-muted-foreground">Rejected by an approver; the clerk fixes and resubmits them in My Entries.</p></CardHeader><CardContent><DataTable headers={["Entry", "Type", "Collector / MAS", "Branch", "Encoded by", "Amount"]} rows={returned.map((item) => [item.id, item.kind, item.accountableName, item.branch, item.encodedByName || "—", formatPeso(item.amount)])} empty="" /></CardContent></Card>}
          {(data?.summary.historicalReviewCount ?? 0) > 0 && canApprove && <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">{data?.summary.historicalReviewCount} historical entries predate this approval workflow and are not part of it.</p>}
        </div>
      )}

      {view === "approval" && (
        <Card>
          <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div><CardTitle>Pending Approval ({pending.length})</CardTitle><p className="text-sm text-muted-foreground">Open View entries to check each remittance entry by entry (cash against the count at Clearing, bank and e-wallet against the receipt photo). Rejected entries go back to the Entry Clerk with the reason.</p></div>
            {decidable.length > 0 && (
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" disabled={saving || !selected.length} onClick={() => void decide(selected.filter((id) => approvable.includes(id)), "approve")}>Approve selected ({selected.filter((id) => approvable.includes(id)).length})</Button>
                <Button type="button" size="sm" variant="outline" disabled={saving || !selected.length} onClick={() => void decide(selected, "reject")}>Reject selected ({selected.length})</Button>
                <Button type="button" size="sm" variant="outline" disabled={saving || !approvable.length} onClick={() => void decide(approvable, "approve")}>Approve all ({approvable.length})</Button>
                <Button type="button" size="sm" variant="outline" className="text-destructive" disabled={saving} onClick={() => void decide(decidable.map((item) => item.id), "reject")}>Reject all ({decidable.length})</Button>
              </div>
            )}
          </CardHeader>
          <CardContent className="space-y-3">
            {onlyDifferences && <p className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-500/10 dark:text-amber-200">Showing only slips that are short or over. Open <strong>Why the difference?</strong> on each.<Button type="button" size="sm" variant="ghost" className="ml-auto" onClick={() => setOnlyDifferences(false)}>Show all</Button></p>}
            {decidable.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={selected.length === decidable.length} onChange={(event) => setSelected(event.target.checked ? decidable.map((item) => item.id) : [])} />Select all shown{decidable.length < pending.length ? " that you can decide" : ""}</label>
                {pending.length > 1 && (pending.every((item) => unfolded.has(item.id))
                  ? <Button type="button" size="sm" variant="ghost" onClick={() => setUnfolded(new Set())}><ChevronDown className="size-3.5" />Collapse all</Button>
                  : <Button type="button" size="sm" variant="ghost" onClick={() => setUnfolded(new Set(pending.map((item) => item.id)))}><ChevronRight className="size-3.5" />Expand all ({pending.length})</Button>)}
              </div>
            )}
            {pending.map((item) => {
              // Opened by the fold button, or by opening its entries, its difference or its delete panel.
              const isOpen = unfolded.has(item.id) || viewingId === item.id || explainingId === item.id || deletingId === item.id || editingId === item.id;
              // The clerk's own remittances (an approver's list is everyone's; an Administrator may edit any). The server checks.
              const canEdit = item.type !== "Fidelity" && (!canViewAll || Boolean(data?.canDecideIncentive));
              return (
              <div key={item.id} className="rounded-lg border p-4">
                <div className="flex gap-3">
                  {canDecide(item) && <input type="checkbox" className="mt-1" aria-label={`Select ${item.id}`} checked={selected.includes(item.id)} onChange={(event) => setSelected((current) => event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id))} />}
                  <div className="flex-1 space-y-1">
                    <div className="flex flex-col gap-2 md:flex-row md:items-start md:justify-between">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <button type="button" className="rounded p-0.5 hover:bg-muted" aria-label={isOpen ? `Fold ${item.id}` : `Open ${item.id}`} aria-expanded={isOpen} onClick={() => { if (isOpen) { setUnfolded((current) => { const next = new Set(current); next.delete(item.id); return next; }); if (viewingId === item.id) setViewingId(""); if (explainingId === item.id) setExplainingId(""); if (deletingId === item.id) setDeletingId(""); if (editingId === item.id) setEditingId(""); } else fold(item.id); }}>
                            {isOpen ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}</button>
                          <button type="button" className="font-mono text-sm font-semibold hover:underline" aria-expanded={viewingId === item.id} onClick={() => toggleView(item.id)}>{item.id}</button>
                        </div>
                        <p className="text-sm">{item.accountableName} · {item.branch} · {item.type === "Fidelity" ? "Fidelity only (handed in after encoding)" : `${item.collectionCount} ${item.type === "New Sales" ? "New Sale(s)" : "Collection(s)"}`}</p>
                        {isOpen && <p className="text-xs text-muted-foreground">Encoded by {item.clerkNames.join(", ") || "—"} · received {item.remittanceDate}{item.remittanceTime ? ` ${item.remittanceTime}` : ""}</p>}
                        <p className="text-xs text-muted-foreground">Expected {formatPeso(item.expectedAmount)} · Actual {formatPeso(item.actualAmount)} · {item.difference !== 0 ? <button type="button" className="font-semibold text-red-700 underline-offset-2 hover:underline dark:text-red-400" aria-expanded={explainingId === item.id} onClick={() => toggleExplain(item.id)}>Difference {formatPeso(item.difference)}: why?</button> : <>Difference {formatPeso(item.difference)}</>}</p>
                      </div>
                      {canDecide(item) && <div className="flex gap-2"><Button type="button" size="sm" disabled={saving || item.missingPhotos.length > 0} title={item.missingPhotos.length ? "Every item needs a receipt photo" : undefined} onClick={() => void decide([item.id], "approve")}>Approve</Button><Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => void decide([item.id], "reject")}>Reject</Button>{canDelete && <Button type="button" size="sm" variant="outline" className="text-red-700 dark:text-red-400" onClick={() => setDeletingId(deletingId === item.id ? "" : item.id)}>Delete</Button>}</div>}
                    </div>
                    {!isOpen && (item.missingPhotos.length > 0 || item.penaltyAmount > 0 || item.turnover || Boolean(item.dateRemittedReasons?.length)) && <div className="flex flex-wrap gap-1.5 pt-1 text-xs font-semibold">
                      {item.missingPhotos.length > 0 && <span className="rounded bg-amber-100 px-1.5 text-amber-900">Receipt photos missing</span>}
                      {item.penaltyAmount > 0 && <span className="rounded bg-red-100 px-1.5 text-red-800">Penalty {formatPeso(item.penaltyAmount)}</span>}
                      {item.turnover && <span className="rounded bg-amber-100 px-1.5 text-amber-900">Turnover {item.turnover.difference < 0 ? "short" : "over"}</span>}
                      {Boolean(item.dateRemittedReasons?.length) && <span className="rounded bg-amber-100 px-1.5 text-amber-900">Date Remitted changed</span>}
                    </div>}
                    {isOpen && <>
                    {item.penaltyAmount > 0 && <p className="text-xs font-semibold text-red-700">Penalty {formatPeso(item.penaltyAmount)} (separate from remittance): <span className="font-normal">{item.penaltyNotes.join("; ")}</span></p>}
                    {item.turnover && <p className="text-xs font-semibold text-amber-800">Turnover sheet {item.turnover.difference < 0 ? "short" : "over"} by {formatPeso(Math.abs(item.turnover.difference))} ({item.turnover.id}){item.turnover.note && <span className="font-normal">: {item.turnover.note}</span>}</p>}
                    {Boolean(item.dateRemittedReasons?.length) && <p className="text-xs font-semibold text-amber-800">Date Remitted changed: <span className="font-normal">{item.dateRemittedReasons!.join("; ")}</span></p>}
                    {item.fidelityAmount > 0 && <p className="text-xs font-semibold text-emerald-700">Fidelity {formatPeso(item.fidelityAmount)} included in the expected amount</p>}
                    {item.remarks && <p className="text-xs text-muted-foreground">{item.remarks}</p>}
                    <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                      <StatusBadge status={item.status} /><StatusBadge status={`${item.type} slip`} tone={item.type === "New Sales" ? "info" : item.type === "Fidelity" ? "success" : "neutral"} />
                      {item.missingPhotos.length ? <span className="font-semibold text-amber-800">Receipt photos missing for {item.missingPhotos.join(", ")}.</span> : null}
                      {item.photoIds.map((photoId, index) => <ReceiptPhotoView key={photoId} photoId={photoId} label={`Receipt ${index + 1}`} />)}
                      {item.difference !== 0 && <Button type="button" size="sm" variant={explainingId === item.id ? "default" : "outline"} aria-expanded={explainingId === item.id} onClick={() => toggleExplain(item.id)}><AlertTriangle className="size-3.5" />Why the difference?</Button>}
                      {canEdit && <Button type="button" size="sm" variant={editingId === item.id ? "default" : "outline"} aria-expanded={editingId === item.id} onClick={() => setEditingId(editingId === item.id ? "" : item.id)}><Pencil className="size-3.5" />Edit remittance</Button>}
                      {item.type !== "Fidelity" && <Button type="button" size="sm" variant={viewingId === item.id ? "default" : "outline"} aria-expanded={viewingId === item.id} onClick={() => toggleView(item.id)}><List className="size-3.5" />{viewingId === item.id ? "Hide entries" : `View entries (${item.collectionIds.length})`}{viewingId === item.id ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}</Button>}
                    </div>
                    {editingId === item.id && <div className="pt-2"><EditRemittance remittance={item} onCancel={() => setEditingId("")} onSaved={(text) => { setEditingId(""); setMessage(text); void load(clerk); }} /></div>}
                    {explainingId === item.id && <div className="pt-2"><RemittanceDiscrepancy remittanceId={item.id} /></div>}
                    {viewingId === item.id && <div className="pt-2"><RemittanceEntries remittanceId={item.id} canDecideIncentive={Boolean(data?.canDecideIncentive)} onChanged={() => void load(clerk)} /></div>}
                    {deletePanel(item.id)}
                    </>}
                  </div>
                </div>
              </div>
              );
            })}
            {!pending.length && <p className="py-8 text-center text-sm text-muted-foreground">No remittances are waiting for approval.</p>}
          </CardContent>
        </Card>
      )}

      {view === "rejects" && canApprove && <RejectRequests requests={rejectRequests.filter((item) => matches(item.id, item.entryId, item.remittanceId, item.memberName, item.memberNumber, item.requestedBy, item.branch))}
        onViewSlip={(id) => { setView("approval"); setOnlyDifferences(false); setSearch(id); setViewingId(id); }}
        onChanged={(text) => { setMessage(text); void load(clerk); }} />}

      {view === "counts" && canConfirmCash && <div className="space-y-6"><FinanceRemittances /><CashCounts /></div>}
      {view === "reports" && (
        <div className="space-y-6">
          <Card><CardHeader><CardTitle>Outstanding Cash Aging</CardTitle><p className="text-sm text-muted-foreground">Entries not yet approved, by how long since the OR date.</p></CardHeader><CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-3"><Field label="From OR date"><Input type="date" value={reportFrom} onChange={(event) => setReportFrom(event.target.value)} /></Field><Field label="To OR date"><Input type="date" value={reportTo} onChange={(event) => setReportTo(event.target.value)} /></Field><Field label="Branch"><SearchSelect aria-label="Branch" className="h-9" clearable placeholder="All branches" value={reportBranch} onValueChange={setReportBranch} options={[...new Set((data?.outstanding ?? []).map((item) => item.branch))].filter(Boolean).sort().map((branch) => ({ value: branch, label: branch }))} /></Field></div>
            <DataTable headers={["Entry", "Collector / MAS", "Branch", "OR date", "Age", "Status", "Remittance due"]} rows={(data?.outstanding ?? []).filter((item) => (!reportFrom || item.orDate >= reportFrom) && (!reportTo || item.orDate <= reportTo) && (!reportBranch || item.branch === reportBranch) && matches(item.id, item.accountableName, item.branch, item.encodedByName)).map((item) => [item.id, item.accountableName, item.branch, showDate(item.orDate), `${item.daysOutstanding} days`, <span key="status">{item.remittanceStatus === "Outstanding" && !item.photoId && !item.cash ? "Needs receipt photo" : item.remittanceStatus}{item.dateRemittedReason && <span className="block text-xs text-amber-800">Date Remitted changed{item.dateRemitted ? ` to ${showDate(item.dateRemitted)}` : ""}: {item.dateRemittedReason}</span>}</span>, formatPeso(item.remittanceAmount)])} empty="No outstanding cash matches these filters." />
          </CardContent></Card>
          <Card><CardHeader><CardTitle>Remittance Records</CardTitle><p className="text-sm text-muted-foreground">Approved and rejected remittances.</p></CardHeader><CardContent className="space-y-4">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field label="Received from"><Input type="date" value={recordFilter.from} max={recordFilter.to || undefined} onChange={(event) => setFilter({ from: event.target.value })} /></Field>
              <Field label="Received to"><Input type="date" value={recordFilter.to} min={recordFilter.from || undefined} onChange={(event) => setFilter({ to: event.target.value })} /></Field>
              <Field label="Branch"><SearchSelect aria-label="Branch" className="h-9" clearable placeholder="All branches" value={recordFilter.branch} onValueChange={(branch) => setFilter({ branch })} options={recordChoices((item) => item.branch)} /></Field>
              <Field label="Accountable person"><SearchSelect aria-label="Accountable person" className="h-9" clearable placeholder="Everyone" value={recordFilter.person} onValueChange={(person) => setFilter({ person })} options={recordChoices((item) => item.accountableName)} /></Field>
              <Field label="Slip"><SearchSelect aria-label="Slip" className="h-9" clearable placeholder="All slips" value={recordFilter.slip} onValueChange={(slip) => setFilter({ slip })} options={recordChoices((item) => item.type)} /></Field>
              <Field label="Status"><SearchSelect aria-label="Status" className="h-9" clearable placeholder="Approved and rejected" value={recordFilter.status} onValueChange={(status) => setFilter({ status })} options={[{ value: "Approved", label: "Approved" }, { value: "Rejected", label: "Rejected" }]} /></Field>
              <Field label="Difference"><SearchSelect aria-label="Difference" className="h-9" clearable placeholder="Any" value={recordFilter.difference} onValueChange={(difference) => setFilter({ difference })} options={[{ value: "with", label: "Short or over" }, { value: "short", label: "Short" }, { value: "over", label: "Over" }, { value: "none", label: "No difference" }]} /></Field>
              <div className="flex items-end"><Button type="button" variant="outline" size="sm" className="h-9" disabled={!filtersOn} onClick={() => setRecordFilter(EMPTY_RECORD_FILTER)}>Clear filters</Button></div>
            </div>
            <p className="text-sm text-muted-foreground">{records.length} of {allRecords.length} remittance{allRecords.length === 1 ? "" : "s"} · expected {formatPeso(records.reduce((total, item) => total + item.expectedAmount, 0))} · actual {formatPeso(records.reduce((total, item) => total + item.actualAmount, 0))} · difference {formatPeso(records.reduce((total, item) => total + item.difference, 0))}</p>
            {deletingId && records.some((item) => item.id === deletingId) && <div className="mb-3">{deletePanel(deletingId)}</div>}
            {explainingId && records.some((item) => item.id === explainingId) && <div className="mb-3 space-y-2 rounded-lg border p-3"><div className="flex items-center justify-between"><p className="font-mono text-sm font-semibold">Why {explainingId} is {(records.find((item) => item.id === explainingId)?.difference ?? 0) < 0 ? "short" : "over"}</p><Button type="button" size="sm" variant="ghost" onClick={() => setExplainingId("")}>Close</Button></div><RemittanceDiscrepancy remittanceId={explainingId} /></div>}
            {viewingId && records.some((item) => item.id === viewingId) && <div className="mb-3 space-y-2 rounded-lg border p-3"><div className="flex items-center justify-between"><p className="font-mono text-sm font-semibold">Entries on {viewingId}</p><Button type="button" size="sm" variant="ghost" onClick={() => setViewingId("")}>Close</Button></div><RemittanceEntries remittanceId={viewingId} canDecideIncentive={Boolean(data?.canDecideIncentive)} onChanged={() => void load(clerk)} /></div>}
            <DataTable headers={["Remittance", "Slip", "Received", "Accountable person", "Encoded by", "Expected", "Actual", "Difference", "Status", "Remarks / Reason", "Decision by", ...(canDelete || canUndo ? [""] : [])]} rows={records.map((item) => [<button key="id" type="button" className="font-mono text-left hover:underline" title="View the entries on this remittance" aria-expanded={viewingId === item.id} onClick={() => toggleView(item.id)}>{item.id}</button>, item.type, item.remittanceTime ? `${item.remittanceDate} ${item.remittanceTime}` : item.remittanceDate, item.accountableName, item.clerkNames.join(", ") || "—", formatPeso(item.expectedAmount), formatPeso(item.actualAmount), item.difference !== 0 ? <button key="difference" type="button" className="font-semibold text-red-700 underline-offset-2 hover:underline dark:text-red-400" title="See why" aria-expanded={explainingId === item.id} onClick={() => toggleExplain(item.id)}>{formatPeso(item.difference)}</button> : formatPeso(item.difference), <StatusBadge key="status" status={item.status} />, <span key="reason">{item.decisionReason || item.remarks || "—"}{Boolean(item.dateRemittedReasons?.length) && <span className="block text-xs text-amber-800">Date Remitted changed: {item.dateRemittedReasons!.join("; ")}</span>}</span>, item.decisionByName,
              ...(canDelete || canUndo ? [<div key="actions" className="flex flex-wrap gap-1">
                {canUndo && item.status === "Approved" && <Button type="button" size="sm" variant="outline" disabled={saving} title="Approved by mistake? Put it back in Pending Approval." onClick={() => void undoApproval(item.id)}>Undo approval</Button>}
                {canDelete && <Button type="button" size="sm" variant="outline" className="text-red-700 dark:text-red-400" onClick={() => setDeletingId(deletingId === item.id ? "" : item.id)}>Delete</Button>}
              </div>] : [])])} empty={filtersOn ? "No remittance matches these filters." : "No approved or rejected remittances."} />
          </CardContent></Card>
        </div>
      )}
    </section>
  );
}

const EMPTY_RECORD_FILTER = { from: "", to: "", branch: "", person: "", slip: "", status: "", difference: "" };
function Field({ label, children }: { label: string; children: ReactNode }) { return <div className="space-y-2"><Label>{label}</Label>{children}</div>; }
function DataTable({ headers, rows, empty }: { headers: string[]; rows: ReactNode[][]; empty: string }) { return <div className="overflow-x-auto rounded-lg border"><table className="w-full min-w-[720px] text-sm"><thead className="bg-muted/50 text-left"><tr>{headers.map((header) => <th key={header} className="p-3">{header}</th>)}</tr></thead><tbody>{rows.map((row, index) => <tr key={`${String(row[0])}-${index}`} className="border-t">{row.map((value, cellIndex) => <td key={cellIndex} className="p-3">{value}</td>)}</tr>)}{!rows.length && empty && <tr><td colSpan={headers.length} className="p-8 text-center text-muted-foreground">{empty}</td></tr>}</tbody></table></div>; }
