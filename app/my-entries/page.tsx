"use client";

import { AlertTriangle, Ban, ChevronDown, ChevronRight, Eye, Pencil, RefreshCw, Send } from "lucide-react";
import { Fragment, useCallback, useEffect, useState } from "react";

import { promptDialog } from "@/components/app-dialog";
import { EntryDetails } from "@/components/entry-details";
import { MetricTile } from "@/components/metric-tile";
import { ReceiptPhotoUpload, ReceiptPhotoView } from "@/components/receipt-photo";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { parseJsonResponse } from "@/lib/api-response";
import { reportWeek } from "@/lib/report-week";
import type { RejectRequest } from "@/lib/entry-reject-requests";
import { batchOf } from "@/lib/reject-request-batch";
import type { DayEntry } from "@/lib/todays-entries";
import { useLiveRefresh } from "@/lib/use-live-refresh";
import { formatDate as showDate, formatDateTime } from "@/lib/date-format";
import { manilaToday } from "@/lib/manila-date";
import { formatPeso } from "@/lib/money";

type Totals = { count: number; amount: number };
type Result = { success: boolean; message?: string; from: string; to: string; today: string; employeeId: string; isAdmin: boolean; clerks: Array<{ employeeId: string; name: string }>; entries: DayEntry[]; sales: Totals; collections: Totals; withPhoto: number;
  /** Returned or not-yet-sent entries encoded before the period, listed too so they can be fixed and sent. */
  earlierUnfinished?: number;
  /** Each entry's latest reject request, by entry ID (lib/entry-reject-requests.ts). */
  rejectRequests?: Record<string, RejectRequest> };
type Period = "today" | "week" | "month" | "custom";

function rangeFor(period: Period, today: string): [string, string] {
  if (period === "week") { const { start, end } = reportWeek(today); return [start, end]; }
  if (period === "month") return [`${today.slice(0, 7)}-01`, new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).toISOString().slice(0, 10)];
  return [today, today];
}

export default function MyEntriesPage() {
  const [period, setPeriod] = useState<Period>("today");
  const [[from, to], setRange] = useState<[string, string]>(() => rangeFor("today", manilaToday()));
  const [employeeId, setEmployeeId] = useState("");
  const [data, setData] = useState<Result | null>(null);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState("");
  const [open, setOpen] = useState("");
  // Each batch is folded to its header until opened (owner, December 1, 2026: too much scrolling); the keys of open batches.
  const [unfolded, setUnfolded] = useState<Set<string>>(new Set());
  const fold = (key: string) => setUnfolded((current) => { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next; });
  // The returned batch being edited (its key).
  const [tab, setTab] = useState<BatchTab | "">("");
  const [kind, setKind] = useState<DayEntry["kind"] | "">("");

  const load = useCallback(async (nextFrom: string, nextTo: string, nextEmployee: string) => {
    setLoading(true);
    try {
      const params = new URLSearchParams({ from: nextFrom, to: nextTo, ...(nextEmployee ? { employeeId: nextEmployee } : {}) });
      const response = await fetch(`/api/my-entries?${params}`, { cache: "no-store" });
      const result = await parseJsonResponse<Result>(response);
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to load your entries.");
      setData(result);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Unable to load your entries.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads the chosen period
    void load(from, to, employeeId);
  }, [load, from, to, employeeId]);
  // Live updates: reload when another user saves (lib/use-live-refresh.ts).
  useLiveRefresh(["sales", "collections", "remittances", "entry_reject_requests"], () => load(from, to, employeeId));

  const choose = (next: Period) => { setPeriod(next); if (next !== "custom") setRange(rangeFor(next, manilaToday())); };
  const saved = (text: string) => { setMessage(text); void load(from, to, employeeId); };
  const entries = data?.entries ?? [];
  const batches = groupBatches(entries);
  const needPhoto = batches.filter((batch) => batch.needsPhoto);
  const returned = entries.filter((entry) => entry.remittanceStatus === "Returned");
  // Outstanding batches that are ready (cash, or every receipt attached) but were not sent: saved before cash went to approval on its own.
  const readyToSend = batches.filter((batch) => batch.readyToSend);
  /*
   * Tabs by status, like Clearing and Remittances (owner, October 14, 2026). A batch whose entries differ is under the one
   * needing attention first: Returned, waiting for its receipt photo, not sent, for approval, then approved (remitted).
   */
  const tabOf = (batch: Batch): BatchTab => batch.entries.some((entry) => entry.remittanceStatus === "Returned") ? "Returned"
    : batch.needsPhoto ? "Waiting for receipt"
    : batch.entries.some((entry) => entry.remittanceStatus === "Outstanding" || !entry.remittanceStatus) ? "Not yet sent"
    : batch.entries.some((entry) => entry.remittanceStatus === "Pending Remittance Approval") ? "For approval" : "Approved";
  const tabs = BATCH_TABS.map((id) => ({ id, items: batches.filter((batch) => tabOf(batch) === id) })).filter((item) => item.id !== "Not yet sent" || item.items.length);
  const shownTab = tabs.find((item) => item.id === tab) ?? tabs.find((item) => item.items.length) ?? tabs[0];
  // New Sales or Collections in the shown tab: the one chosen, else the first with batches.
  const kindGroups = (["New Sale", "Collection"] as const).map((item) => ({ kind: item, list: shownTab.items.filter((batch) => batch.kind === item) }));
  const shownKind = kind || (kindGroups.find((group) => group.list.length)?.kind ?? "New Sale");
  const post = async (body: Record<string, unknown>, fallback: string) => {
    setMessage("");
    const response = await fetch("/api/my-entries", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const result = await parseJsonResponse<{ success: boolean; message?: string }>(response);
    saved(result.message ?? (response.ok ? fallback : "Unable to save."));
  };
  const resubmit = (entryIds: string[]) => post({ entryIds }, "Resubmitted.");
  // A returned batch is corrected on the Collections or New Sales form itself (owner, November 6, 2026).
  const editOnForm = (batch: Batch) => window.location.assign(`/${batch.kind === "New Sale" ? "new-sales" : "collections"}?returned=${encodeURIComponent(batch.entries.filter((entry) => entry.remittanceStatus === "Returned").map((entry) => entry.id).join(","))}`);
  // What the form saved, shown on coming back from it.
  useEffect(() => {
    const text = window.sessionStorage.getItem("dayong:my-entries-message");
    if (!text) return;
    window.sessionStorage.removeItem("dayong:my-entries-message");
    // eslint-disable-next-line react-hooks/set-state-in-effect -- read once from the form that sent the clerk here
    setMessage(text);
  }, []);
  const send = (entryIds: string[]) => post({ entryIds, action: "submit" }, "Sent for approval.");
  // A mistake seen after the batch went to approval: ask the approver to reject the batch, with the reason (owner,
  // November 20, 2026; on the batch, not on each entry, since November 23). Accepted, the batch comes back Returned to
  // fix or remove the entry. Say in the reason which entry is wrong.
  const requestReject = async (batch: Batch) => {
    const waiting = batch.entries.filter((entry) => entry.remittanceStatus === "Pending Remittance Approval");
    const reason = await promptDialog(`Why should ${batchLabel(batch)} (${waiting.length} entr${waiting.length === 1 ? "y" : "ies"}, ${formatPeso(waiting.reduce((sum, entry) => sum + entry.amount, 0))}) be rejected? Say which entry is wrong and what to fix (e.g. OR 12545B: wrong member). The approver reads this reason. If they accept, the whole batch comes back to you as Returned, to fix or remove the entry and resubmit.`, { required: true, title: "Request reject", confirmLabel: "Send request" });
    if (!reason?.trim()) return;
    setMessage("");
    const response = await fetch("/api/entry-reject-requests", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ entryIds: waiting.map((entry) => entry.id), reason }) });
    const result = await parseJsonResponse<{ success: boolean; message?: string }>(response);
    saved(result.message ?? (response.ok ? "Reject request sent." : "Unable to send the reject request."));
  };
  const requests = data?.rejectRequests ?? {};

  return (
    <div className="mx-auto max-w-7xl space-y-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight">My Entries</h1>
        <p className="text-sm text-muted-foreground">The New Sales and Collections you encoded, by the date you encoded them, one card per saved batch. A batch paid in cash goes to Pending Approval as soon as it is saved (the cash was counted at Clearing). A batch paid by bank or e-wallet needs one receipt photo for the whole batch; it then goes to Pending Approval on its own. Batches the approver returns show the reason: press Edit batch to fix the batch and its entries (or remove an entry), then Resubmit batch. Found a mistake in a batch waiting for approval? Press Request reject on the batch and say which entry is wrong.</p>
      </div>

      <Card>
        <CardContent className="flex flex-col gap-4 p-4 lg:flex-row lg:items-end lg:justify-between">
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex flex-wrap gap-1 rounded-lg border p-1" role="group" aria-label="Period">
              {([["today", "Today"], ["week", "This week"], ["month", "This month"], ["custom", "Choose dates"]] as const).map(([value, label]) => (
                <Button key={value} type="button" size="sm" variant={period === value ? "default" : "ghost"} onClick={() => choose(value)}>{label}</Button>
              ))}
            </div>
            {period === "custom" && (
              <>
                <div className="space-y-1"><Label htmlFor="from">From</Label><Input id="from" type="date" value={from} max={to} onChange={(event) => event.target.value && setRange([event.target.value, to])} /></div>
                <div className="space-y-1"><Label htmlFor="to">To</Label><Input id="to" type="date" value={to} min={from} onChange={(event) => event.target.value && setRange([from, event.target.value])} /></div>
              </>
            )}
            {data?.isAdmin && (
              <div className="space-y-1">
                <Label htmlFor="clerk">Entry Clerk</Label>
                <select id="clerk" className="h-9 rounded-md border bg-background px-3 text-sm" value={employeeId || data.employeeId} onChange={(event) => setEmployeeId(event.target.value)}>
                  {!data.clerks.some((clerk) => clerk.employeeId === data.employeeId) && <option value={data.employeeId}>Me</option>}
                  {data.clerks.map((clerk) => <option key={clerk.employeeId} value={clerk.employeeId}>{clerk.name}</option>)}
                </select>
              </div>
            )}
          </div>
          <Button type="button" variant="outline" disabled={loading} onClick={() => void load(from, to, employeeId)}><RefreshCw className={`size-4 ${loading ? "animate-spin" : ""}`} />Refresh</Button>
        </CardContent>
      </Card>

      {message && <p className="rounded-lg border bg-muted/40 px-4 py-3 text-sm">{message}</p>}
      {Boolean(data?.earlierUnfinished) && <p className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
        Also listed: {data?.earlierUnfinished} entr{data?.earlierUnfinished === 1 ? "y" : "ies"} encoded before this period that {data?.earlierUnfinished === 1 ? "is" : "are"} still returned or not yet sent for approval. A returned batch stays Returned after Edit batch until you press <strong>Resubmit batch</strong>.</p>}

      {data && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <MetricTile tone="brand" label="New Sales" value={data.sales.count} detail={formatPeso(data.sales.amount)} />
          <MetricTile tone="info" label="Collections" value={data.collections.count} detail={formatPeso(data.collections.amount)} />
          <MetricTile tone={needPhoto.length ? "warning" : "success"} label="Batches needing a receipt" value={needPhoto.length} detail={needPhoto.length ? "Bank or e-wallet batches without their photo" : `${batches.length} batch${batches.length === 1 ? "" : "es"}; none waiting`} />
          <MetricTile tone="neutral" label="Period" value={from === to ? from : `${from} to ${to}`} detail="By date encoded" />
        </div>
      )}

      <Card>
        <CardHeader className="gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <CardTitle>Batches ({batches.length}) · {entries.length} entr{entries.length === 1 ? "y" : "ies"}</CardTitle>
            <p className="text-sm text-muted-foreground">Newest first. The receipt photo and the remittance slip are per batch, not per member.</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {readyToSend.length > 0 && <Button type="button" size="sm" onClick={() => void send(readyToSend.flatMap((batch) => batch.entries.map((entry) => entry.id)))}><Send className="size-3.5" />Send ready batches for approval ({readyToSend.length})</Button>}
            {returned.length > 0 && <Button type="button" size="sm" variant="outline" onClick={() => void resubmit(returned.map((entry) => entry.id))}>Resubmit all returned ({returned.length})</Button>}
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="overflow-x-auto border-b"><div className="flex min-w-max gap-1" role="tablist" aria-label="Batches by status">
            {tabs.map((item) => <button key={item.id} type="button" role="tab" aria-selected={shownTab.id === item.id} onClick={() => setTab(item.id)}
              className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm font-medium ${shownTab.id === item.id ? "border-primary text-foreground" : "border-transparent text-muted-foreground"}`}>
              {item.id}<span className={`rounded-full px-1.5 text-xs ${shownTab.id === item.id ? "bg-primary text-primary-foreground" : item.items.length && item.id !== "Approved" && item.id !== "For approval" ? "bg-amber-200 text-amber-950" : "bg-muted"}`}>{item.items.length}</span>
            </button>)}
          </div></div>
          {/*
            * New Sales or Collections, one at a time (owner, November 23, 2026): a switch under the status tabs, so the
            * Collections are one press away however many New Sales there are. Each button shows its batches and total.
            */}
          {shownTab.items.length > 0 && <div className="grid gap-2 sm:grid-cols-2" role="group" aria-label="New Sales or Collections">
            {kindGroups.map((group) => <button key={group.kind} type="button" aria-pressed={shownKind === group.kind} onClick={() => setKind(group.kind)}
              className={`flex items-center justify-between gap-3 rounded-lg border px-4 py-2.5 text-left text-sm ${shownKind === group.kind ? "border-primary bg-primary/10 font-semibold" : "hover:bg-muted/50"}`}>
              <span>{group.kind === "New Sale" ? "New Sales" : "Collections"} <span className={`ml-1 rounded-full px-1.5 text-xs ${shownKind === group.kind ? "bg-primary text-primary-foreground" : "bg-muted"}`}>{group.list.length}</span></span>
              <span className="text-xs font-normal text-muted-foreground">{group.list.reduce((sum, batch) => sum + batch.entries.length, 0)} entries · {formatPeso(group.list.reduce((sum, batch) => sum + batch.total, 0))}</span>
            </button>)}
          </div>}
          {kindGroups.filter((group) => group.kind === shownKind).map((group) => (
          <div key={group.kind} className="space-y-3">
          {group.list.length > 1 && <div className="flex justify-end">{group.list.every((batch) => unfolded.has(batch.key))
            ? <Button type="button" size="sm" variant="ghost" onClick={() => setUnfolded(new Set())}><ChevronDown className="size-3.5" />Collapse all</Button>
            : <Button type="button" size="sm" variant="ghost" onClick={() => setUnfolded(new Set(group.list.map((batch) => batch.key)))}><ChevronRight className="size-3.5" />Expand all ({group.list.length})</Button>}</div>}
          {!group.list.length && <p className="p-8 text-center text-muted-foreground">No {group.kind === "New Sale" ? "New Sales" : "Collections"} batches {shownTab.id === "Approved" ? "approved" : `in ${shownTab.id}`} in this period.</p>}
          {group.list.map((batch) => {
            const ids = batch.entries.map((entry) => entry.id);
            const first = batch.entries[0];
            const isReturned = batch.entries.some((entry) => entry.remittanceStatus === "Returned");
            // The batch's reject requests (one per batch since November 23, 2026; older ones were per entry).
            const batchRequests = [...new Map(ids.map((id) => requests[id]).filter(Boolean).map((request) => [request.id, request])).values()];
            const canRequestReject = batch.entries.some((entry) => entry.remittanceStatus === "Pending Remittance Approval") && !batchRequests.some((request) => request.status === "Pending");
            const slips = [...new Set(batch.entries.map((entry) => entry.remittanceId).filter(Boolean))];
            const isOpen = unfolded.has(batch.key);
            return (
              <section key={batch.key} className={`overflow-hidden rounded-lg border ${batch.needsPhoto ? "border-amber-300" : isReturned ? "border-red-300" : ""}`} aria-label={`${batch.kind} batch`}>
                <div className="flex flex-wrap items-start justify-between gap-3 bg-muted/40 p-3">
                  <div className="space-y-0.5">
                    <button type="button" className="flex items-center gap-1.5 text-left font-semibold hover:underline" aria-expanded={isOpen} onClick={() => fold(batch.key)}>
                      {isOpen ? <ChevronDown className="size-4 shrink-0" /> : <ChevronRight className="size-4 shrink-0" />}{batchLabel(batch)} · {batch.entries.length} entr{batch.entries.length === 1 ? "y" : "ies"} · {formatPeso(batch.total)}
                    </button>
                    <p className="text-xs text-muted-foreground">{first.person} · {first.branch}{first.dateRemitted ? ` · remitted ${first.dateRemitted}` : ""} · encoded {first.encodedAt}{batch.methods.length ? ` · ${batch.methods.join(", ")}` : ""}</p>
                    {slips.length > 0 && <p className="text-xs text-muted-foreground">Slip <span className="font-mono">{slips.join(", ")}</span></p>}
                    {!isOpen && batch.entries.some((entry) => entry.warnings.length) && <p className="inline-flex items-center gap-1 text-xs font-medium text-amber-800"><AlertTriangle className="size-3" />Check dates on {batch.entries.filter((entry) => entry.warnings.length).length} entr{batch.entries.filter((entry) => entry.warnings.length).length === 1 ? "y" : "ies"}: show entries</p>}
                    {first.returnReason && <p className="text-xs text-red-700">Returned: {first.returnReason}</p>}
                    {batchRequests.map((request) => <RejectRequestNote key={request.id} request={request} />)}
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge status={batch.status} tone={batch.needsPhoto ? "warning" : isReturned ? "danger" : batch.status === "Approved" ? "success" : "info"} />
                    {batch.allCash
                      ? <span className="text-xs text-muted-foreground">Cash · no receipt photo needed</span>
                      : <>
                        {batch.photoIds.map((photoId, index) => <ReceiptPhotoView key={photoId} photoId={photoId} label={batch.photoIds.length > 1 ? `Receipt ${index + 1}` : "View receipt"} />)}
                        {batch.canAttach && <ReceiptPhotoUpload entryIds={ids} label="Add receipt photo for this batch" replace={batch.photoIds.length > 0} onSaved={saved} />}
                      </>}
                    {batch.readyToSend && <Button type="button" size="sm" onClick={() => void send(ids)}><Send className="size-3.5" />Send for approval</Button>}
                    {isReturned && <Button type="button" size="sm" variant="outline" onClick={() => editOnForm(batch)}><Pencil className="size-3.5" />Edit batch</Button>}
                    {isReturned && <Button type="button" size="sm" variant="outline" onClick={() => void resubmit(ids)}>Resubmit batch</Button>}
                    {canRequestReject && <Button type="button" size="sm" variant="outline" className="text-red-700 dark:text-red-400" onClick={() => void requestReject(batch)}><Ban className="size-3.5" />Request reject</Button>}
                    <Button type="button" size="sm" variant="ghost" aria-expanded={isOpen} onClick={() => fold(batch.key)}>{isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}{isOpen ? "Hide entries" : "Show entries"}</Button>
                  </div>
                </div>
                {isOpen && <div className="overflow-x-auto">
                  <table className="w-full min-w-[760px] text-sm">
                    <thead className="text-left text-xs uppercase text-muted-foreground"><tr><th className="p-2 pl-3">Entry</th><th className="p-2">Member</th><th className="p-2">OR / Application</th><th className="p-2">Method</th><th className="p-2 text-right">Amount</th><th className="p-2" /></tr></thead>
                    <tbody>
                      {batch.entries.map((entry) => (
                        <Fragment key={entry.id}>
                          <tr className="border-t align-top">
                            <td className="p-2 pl-3"><span className="block font-mono text-xs">{entry.id}</span>{entry.warnings.length > 0 && <span className="mt-1 inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 text-xs font-medium text-amber-900"><AlertTriangle className="size-3" />Check dates ({entry.warnings.length})</span>}</td>
                            <td className="p-2"><span className="block">{entry.memberName || "—"}</span><span className="block text-xs text-muted-foreground">{entry.memberNumber}</span></td>
                            <td className="p-2"><span className="block">{entry.orNumber || (entry.applicationNumber ? `App ${entry.applicationNumber}` : "—")}</span><span className="block text-xs text-muted-foreground">{showDate(entry.orDate)}</span></td>
                            <td className="p-2 text-xs">{entry.paymentMethod}</td>
                            <td className="p-2 text-right font-medium">{formatPeso(entry.amount)}</td>
                            <td className="p-2 text-right"><div className="flex flex-wrap justify-end gap-1">
                              <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(open === entry.id ? "" : entry.id)}><Eye className="size-3.5" />View</Button>
                            </div></td>
                          </tr>
                          {open === entry.id && <tr className="border-t bg-muted/20"><td colSpan={6} className="p-3"><EntryDetails entry={entry} onClose={() => setOpen("")} /></td></tr>}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>}
              </section>
            );
          })}
          </div>
          ))}
          {!batches.length && <p className="p-8 text-center text-muted-foreground">{loading ? "Loading..." : "Nothing encoded in this period."}</p>}
          {batches.length > 0 && !shownTab.items.length && <p className="p-8 text-center text-muted-foreground">No batches {shownTab.id === "Approved" ? "approved" : `in ${shownTab.id}`} in this period.</p>}
        </CardContent>
      </Card>
    </div>
  );
}

type Batch = { key: string; kind: DayEntry["kind"]; entries: DayEntry[]; total: number; methods: string[]; allCash: boolean; photoIds: string[]; status: string; needsPhoto: boolean; readyToSend: boolean; canAttach: boolean };

/**
 * Entries by saved batch (DayEntry.batchId; an imported entry is its own batch), newest first. A batch needs a receipt
 * photo when any of its Outstanding entries is not cash and has none; it is ready to send when every Outstanding entry
 * is cash or has its photo (lib/remittance-workflow.ts submitReadyEntries).
 */
// The same names and order as Clearing (owner, October 14, 2026); Not yet sent shows only when there is such a batch.
const BATCH_TABS = ["Waiting for receipt", "Not yet sent", "For approval", "Returned", "Approved"] as const;
type BatchTab = (typeof BATCH_TABS)[number];

function groupBatches(entries: DayEntry[]): Batch[] {
  const groups = new Map<string, DayEntry[]>();
  for (const entry of entries) { const key = entry.batchId || entry.id; groups.set(key, [...(groups.get(key) ?? []), entry]); }
  return [...groups].map(([key, list]) => {
    const outstanding = list.filter((entry) => entry.remittanceStatus === "Outstanding");
    const statuses = [...new Set(list.map((entry) => entry.remittanceStatus || "Not set"))];
    const needsPhoto = outstanding.some((entry) => !entry.cash && !entry.photoId);
    // The same words as the tabs and Clearing (owner, October 14, 2026).
    const label = (status: string) => status === "Pending Remittance Approval" ? "For approval" : status === "Remitted" ? "Approved" : status === "Outstanding" ? "Not yet sent" : status;
    const allCash = list.every((entry) => entry.cash);
    return {
      key, kind: list[0].kind, entries: list, total: Math.round(list.reduce((sum, entry) => sum + entry.amount, 0) * 100) / 100,
      methods: [...new Set(list.map((entry) => entry.paymentMethod).filter(Boolean))], allCash,
      photoIds: [...new Set(list.flatMap((entry) => entry.photoIds?.length ? entry.photoIds : [entry.photoId]).filter(Boolean))],
      status: needsPhoto ? "Waiting for receipt" : statuses.length === 1 ? label(statuses[0]) : statuses.map(label).join(" / "),
      needsPhoto, readyToSend: outstanding.length > 0 && !needsPhoto,
      // A photo can be added or replaced until the batch is approved.
      canAttach: !allCash && list.some((entry) => entry.remittanceStatus !== "Remitted"),
    };
  });
}

/**
 * "Collections batch CBT-…" (owner, November 23, 2026: the batch ID was missing). New Sales keep no batch ID: their batch
 * is the sales saved together, and the header shows its slip instead.
 */
function batchLabel(batch: Batch) {
  const id = batch.kind === "Collection" ? batch.entries[0].batchId : "";
  return `${batch.kind === "New Sale" ? "New Sales" : "Collections"} batch${id ? ` ${id}` : ""}`;
}

/** The batch's reject request: waiting, accepted (the batch was returned) or declined with the approver's note. */
function RejectRequestNote({ request }: { request: RejectRequest }) {
  const tone = request.status === "Pending" ? "bg-amber-50 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200" : request.status === "Declined" ? "bg-muted/40 text-muted-foreground" : "bg-red-50 text-red-800 dark:bg-red-950/30 dark:text-red-300";
  return <p className={`mt-1 rounded px-2 py-1 text-xs ${tone}`}>
    <span className="font-semibold">{request.status === "Pending" ? "Reject requested, waiting for the approver" : request.status === "Accepted" ? `Reject accepted by ${request.reviewedBy || "the approver"}` : `Reject declined by ${request.reviewedBy || "the approver"}`}</span>
    {" "}({request.id}{batchOf(request) ? "" : ` on ${request.entryId}`}{request.requestedAt ? `, sent ${formatDateTime(request.requestedAt)}` : ""}): {request.reason}
    {request.status === "Declined" && request.reviewNote && <span className="block">Approver&apos;s note: {request.reviewNote}</span>}
  </p>;
}
