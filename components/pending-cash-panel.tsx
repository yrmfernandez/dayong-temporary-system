"use client";

import { isSalaryDeduction } from "@/lib/salary-deduction";
import { useEffect, useState } from "react";

import { promptDialog } from "@/components/app-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { ClerkReport } from "@/lib/clerk-report";
import type { EncodedBatch } from "@/lib/pending-cash";
import { formatDate as showDate } from "@/lib/date-format";

type Line = ClerkReport["pending"][number];
const KINDS = ["Collections", "New Sales", "Both"] as const;
const CLOSE_KINDS = ["Returned to the MAS", "Typed wrong", "Encoded elsewhere"] as const;
const peso = (value: number) => value.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const field = "h-8 w-full rounded-md border bg-background px-2 text-sm";
const TONE: Record<Line["status"], string> = {
  "Not encoded": "bg-amber-100 text-amber-900 dark:bg-amber-950/50 dark:text-amber-200",
  "Partly encoded": "bg-violet-100 text-violet-900 dark:bg-violet-950/50 dark:text-violet-200",
  Encoded: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200",
  Closed: "bg-rose-100 text-rose-900 dark:bg-rose-950/50 dark:text-rose-200",
};

export function PendingStatus({ line }: { line: Line }) {
  return <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ${TONE[line.status]}`}>{line.status}</span>;
}

/**
 * Pending cash per MAS on the report's Notes tab (owner, December 2, 2026, approved mockup; lib/pending-cash.ts): record
 * the cash a MAS handed over that is encoded on a later day, and follow it: Edit or Void while nothing of it is encoded,
 * Close the rest that will not be encoded. The batch that encodes it takes it in its save bar (components/pending-cash-box.tsx).
 */
export function PendingCashPanel({ report, masChoices, act, saving }: { report: ClerkReport; masChoices: Array<{ id: string; name: string }>; act: (body: Record<string, unknown>) => Promise<boolean>; saving: boolean }) {
  const single = report.from === report.to;
  const blank = { masEmployeeId: "", amount: "", kind: "Collections" as string, note: "", date: single ? report.from : report.to, paidBy: "", reference: "" };
  // Paid by (owner, December 3, 2026): Cash, or a bank or e-wallet method (Master Data) with its reference no.
  const [methods, setMethods] = useState<Array<{ name: string; isCash: boolean; status: string }>>([]);
  useEffect(() => {
    let live = true;
    void fetch("/api/remittance-methods", { cache: "no-store" }).then((response) => response.json()).then((result) => { if (live && result.success) setMethods(result.methods ?? []); }).catch(() => {});
    return () => { live = false; };
  }, []);
  const bankMethods = methods.filter((method) => method.status === "active" && !method.isCash && !isSalaryDeduction(method.name));
  const [form, setForm] = useState(blank);
  const [editing, setEditing] = useState<Line | null>(null);
  const [closing, setClosing] = useState<{ id: string; kind: string; reason: string } | null>(null);
  // Already encoded (owner, December 2, 2026): a batch saved before the line was recorded is linked to it here.
  const [linking, setLinking] = useState<{ id: string; batches: EncodedBatch[] | null; message: string } | null>(null);
  async function openLinking(id: string) {
    setLinking({ id, batches: null, message: "" });
    try {
      const result = await (await fetch(`/api/pending-cash?line=${encodeURIComponent(id)}`, { cache: "no-store" })).json();
      setLinking({ id, batches: result.success ? result.batches : [], message: result.success ? "" : result.message ?? "Unable to read the batches." });
    } catch { setLinking({ id, batches: [], message: "Unable to read the batches." }); }
  }
  const open = report.pending.filter((line) => line.left > 0);
  async function save() {
    const body = { ...form, amount: Number(form.amount) };
    if (editing) { if (await act({ action: "edit-pending", id: editing.id, ...body })) { setEditing(null); setForm(blank); } return; }
    if (await act({ action: "add-pending", ...body })) setForm({ ...blank, kind: form.kind });
  }
  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div>
        <p className="font-semibold">Pending cash, to be encoded (per MAS)</p>
        <p className="text-xs text-muted-foreground">Money a MAS handed you that you will encode on another day. Cash: only cash you hold and have not encoded, not your whole cash on hand; it counts in your cash on hand until encoded. Paid by bank or e-wallet: money already in the bank, with your bank or e-wallet receipts, never cash. The batch that encodes it takes it in the save bar.</p>
      </div>
      <form className="grid gap-2 sm:grid-cols-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <label className="text-xs text-muted-foreground">MAS *<select className={`${field} mt-1`} value={form.masEmployeeId} onChange={(event) => setForm({ ...form, masEmployeeId: event.target.value })}>
          <option value="">Choose the MAS</option>{masChoices.map((mas) => <option key={mas.id} value={mas.id}>{mas.name}</option>)}</select></label>
        <label className="text-xs text-muted-foreground">Amount received *<Input className="mt-1 h-8" type="number" min="0" step="0.01" placeholder="0.00" value={form.amount} onChange={(event) => setForm({ ...form, amount: event.target.value })} /></label>
        <label className="text-xs text-muted-foreground">For<select className={`${field} mt-1`} value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value })}>{KINDS.map((kind) => <option key={kind}>{kind}</option>)}</select></label>
        <label className="text-xs text-muted-foreground">Paid by<select className={`${field} mt-1`} value={form.paidBy} onChange={(event) => setForm({ ...form, paidBy: event.target.value, reference: event.target.value ? form.reference : "" })}>
          <option value="">Cash</option>{bankMethods.map((method) => <option key={method.name} value={method.name}>{method.name}</option>)}</select></label>
        {form.paidBy && <label className="text-xs text-muted-foreground">{form.paidBy} reference no. *<Input className="mt-1 h-8" maxLength={100} value={form.reference} onChange={(event) => setForm({ ...form, reference: event.target.value })} /></label>}
        {single || editing
          ? <label className="text-xs text-muted-foreground">Note<Input className="mt-1 h-8" maxLength={300} value={form.note} placeholder="e.g. OR 12601–12610" onChange={(event) => setForm({ ...form, note: event.target.value })} /></label>
          : <label className="text-xs text-muted-foreground">Day received<Input className="mt-1 h-8" type="date" min={report.from} max={report.to} value={form.date} onChange={(event) => setForm({ ...form, date: event.target.value })} /></label>}
        {!single && !editing && <label className="text-xs text-muted-foreground sm:col-span-4">Note<Input className="mt-1 h-8" maxLength={300} value={form.note} placeholder="e.g. OR 12601–12610" onChange={(event) => setForm({ ...form, note: event.target.value })} /></label>}
        <div className="flex gap-2 sm:col-span-4">
          <Button type="submit" size="sm" disabled={saving || !form.masEmployeeId || !(Number(form.amount) > 0) || (Boolean(form.paidBy) && !form.reference.trim())}>{editing ? "Save changes" : form.paidBy ? `Save pending ${form.paidBy}` : "Save pending cash"}</Button>
          {editing && <Button type="button" size="sm" variant="outline" onClick={() => { setEditing(null); setForm(blank); }}>Cancel</Button>}
        </div>
      </form>
      {report.pending.length > 0 && <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead><tr className="border-b text-left text-muted-foreground"><th className="p-1">Received</th><th className="p-1">MAS</th><th className="p-1">For</th><th className="p-1 text-right">Amount</th><th className="p-1 text-right">Encoded</th><th className="p-1 text-right">Still pending</th><th className="p-1">Status</th><th className="p-1" /></tr></thead>
          <tbody>
            {report.pending.map((line) => {
              const untouched = line.encoded === 0 && line.closed === 0;
              return (
                <tr key={line.id} className="border-b align-top">
                  <td className="p-1">{showDate(line.receivedOn)}</td>
                  <td className="p-1">{line.masName}{line.note && <span className="block text-muted-foreground">{line.note}</span>}{line.closeKind && <span className="block text-muted-foreground">Closed {showDate(line.closedOn)}: {line.closeKind}, {line.closeReason}</span>}</td>
                  <td className="p-1">{line.kind}{line.paidBy ? <span className="block font-medium text-sky-700 dark:text-sky-400">{line.paidBy}{line.reference ? ` ref ${line.reference}` : ""}</span> : <span className="block text-muted-foreground">Cash</span>}</td>
                  <td className="p-1 text-right tabular-nums">{peso(line.amount)}</td>
                  <td className="p-1 text-right tabular-nums" title={line.uses.map((use) => `${showDate(use.appliedOn)} ${use.entryKind} ₱${peso(use.amount)} (${use.entryIds.length} entr${use.entryIds.length === 1 ? "y" : "ies"})`).join("\n")}>{peso(line.encoded)}</td>
                  <td className="p-1 text-right font-semibold tabular-nums">{peso(line.left)}</td>
                  <td className="p-1"><PendingStatus line={line} /></td>
                  <td className="p-1">
                    <span className="flex flex-wrap gap-2">
                      {untouched && <button type="button" className="text-primary underline" onClick={() => { setEditing(line); setForm({ masEmployeeId: line.masEmployeeId, amount: String(line.amount), kind: line.kind, note: line.note, date: line.receivedOn, paidBy: line.paidBy, reference: line.reference }); }}>Edit</button>}
                      {untouched && <button type="button" className="text-red-700 underline" onClick={async () => { const reason = await promptDialog("Why is this pending cash being voided?", { required: true }); if (reason) void act({ action: "void-pending", id: line.id, reason }); }}>Void</button>}
                      {line.left > 0 && !line.closeKind && <button type="button" className="text-primary underline" onClick={() => void openLinking(line.id)}>Already encoded</button>}
                      {line.left > 0 && !line.closeKind && <button type="button" className="text-red-700 underline" onClick={() => setClosing({ id: line.id, kind: CLOSE_KINDS[0], reason: "" })}>Close the rest</button>}
                    </span>
                    {linking?.id === line.id && <div className="mt-1 min-w-64 space-y-1 rounded border p-2">
                      <p className="font-medium">Batches of {line.masName} you encoded on or after {showDate(line.receivedOn)}</p>
                      {linking.batches === null && <p className="text-muted-foreground">Loading...</p>}
                      {linking.message && <p className="text-red-700 dark:text-red-400">{linking.message}</p>}
                      {linking.batches?.length === 0 && !linking.message && <p className="text-muted-foreground">None with cash not yet linked.</p>}
                      {linking.batches?.map((batch) => {
                        const amount = Math.min(line.left, batch.free);
                        return <div key={batch.key} className="flex flex-wrap items-center justify-between gap-2">
                          <span>{batch.kind} encoded {showDate(batch.encodedOn)} · Date Remitted {showDate(batch.dateRemitted)} · {batch.entryIds.length} entr{batch.entryIds.length === 1 ? "y" : "ies"} · ₱{peso(batch.free)}{batch.linked ? ` not linked (of ₱${peso(batch.total)})` : ""}</span>
                          <Button type="button" size="sm" variant="outline" disabled={saving} onClick={async () => { if (await act({ action: "link-pending", id: line.id, batchKey: batch.key, amount })) setLinking(null); else setLinking((current) => current && { ...current, message: "Not linked: the reason is in the message at the top of the report." }); }}>Encoded here ₱{peso(amount)}</Button>
                        </div>;
                      })}
                      <Button type="button" size="sm" variant="ghost" onClick={() => setLinking(null)}>Close</Button>
                    </div>}
                    {closing?.id === line.id && <form className="mt-1 grid min-w-56 gap-1" onSubmit={async (event) => { event.preventDefault(); if (await act({ action: "close-pending", id: line.id, closeKind: closing.kind, reason: closing.reason })) setClosing(null); }}>
                      <select className={field} value={closing.kind} onChange={(event) => setClosing({ ...closing, kind: event.target.value })}>{CLOSE_KINDS.map((kind) => <option key={kind}>{kind}</option>)}</select>
                      <Input className="h-8" placeholder="Reason *" value={closing.reason} onChange={(event) => setClosing({ ...closing, reason: event.target.value })} />
                      <span className="flex gap-1"><Button type="submit" size="sm" disabled={saving || closing.reason.trim().length < 3}>Close ₱{peso(line.left)}</Button><Button type="button" size="sm" variant="outline" onClick={() => setClosing(null)}>Cancel</Button></span>
                      <span className="text-muted-foreground">It leaves today&apos;s cash on hand.</span>
                    </form>}
                  </td>
                </tr>
              );
            })}
            <tr><td colSpan={5} className="p-1 text-right font-semibold">Cash still pending at the end of {single ? "the day" : "the period"}</td><td className="p-1 text-right font-bold tabular-nums">{peso(open.filter((line) => line.cash).reduce((total, line) => total + line.left, 0))}</td><td colSpan={2} /></tr>
            {open.some((line) => !line.cash) && <tr><td colSpan={5} className="p-1 text-right font-semibold">Bank or e-wallet still pending (not cash)</td><td className="p-1 text-right font-bold tabular-nums">{peso(open.filter((line) => !line.cash).reduce((total, line) => total + line.left, 0))}</td><td colSpan={2} /></tr>}
          </tbody>
        </table>
      </div>}
    </div>
  );
}
