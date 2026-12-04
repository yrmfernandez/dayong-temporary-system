"use client";

import { FormEvent, Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Ban } from "lucide-react";

import { promptDialog } from "@/components/app-dialog";
import { ExportButtons } from "@/components/export-buttons";
import { InlineRow } from "@/components/inline-panel";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchSelect } from "@/components/ui/search-select";
import { formatDate as showDate } from "@/lib/date-format";
import { useLiveRefresh } from "@/lib/use-live-refresh";

type Payable = {
  id: string; invoiceDate: string; dueDate: string; vendor: string; category: string; description: string; amount: number; amountPaid: number; balance: number;
  branch: string; status: string; referenceNumber: string; remarks: string; paymentAccount: string; voidReason?: string; voidedAt?: string; voidedBy?: string;
};
type Options = { branches: Array<{ id: string; name: string; territory: string }>; accounts: Array<{ id: string; name: string; status: string }> };
type View = "open" | "paid" | "closed" | "all";

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date());
const money = (value: number) => new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(value);
const CATEGORIES = ["Casket Purchases", "Embalming Supplies", "Hearse Fuel", "Flowers", "Cemetery Fees", "Funeral Services", "Other"];
/** Cancelled (no payment) and Voided (with its payments) bills are kept but owe nothing (owner, December 4, 2026). */
const isClosed = (row: Payable) => row.status === "Cancelled" || row.status === "Voided";
const statusTone = (status: string) => status === "Paid" ? "success" : status === "Partially Paid" ? "warning" : isClosed({ status } as Payable) ? "neutral" : "info";

/**
 * Vendor Payables: funeral suppliers and larger vendor bills, apart from operating expenses (lib/finance-operations.ts).
 * Record payments (each one a cash outflow), cancel or void a bill with the reason, and export the register as PDF, CSV
 * or Print (owner, December 4, 2026; lib/export-table.ts).
 */
export default function VendorPayablesPage() {
  const [rows, setRows] = useState<Payable[]>([]);
  const [options, setOptions] = useState<Options>({ branches: [], accounts: [] });
  const [canVoidPayments, setCanVoidPayments] = useState(false);
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(true);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [paying, setPaying] = useState<Payable | null>(null);
  const [payment, setPayment] = useState("");
  const [account, setAccount] = useState("");
  const [paidOn, setPaidOn] = useState(today());
  const [paidId, setPaidId] = useState("");
  const [form, setForm] = useState({ invoiceDate: today(), dueDate: today(), vendor: "", category: "", description: "", amount: "", branch: "", referenceNumber: "", remarks: "" });
  const [view, setView] = useState<View>("open");
  const [search, setSearch] = useState("");
  const [branch, setBranch] = useState("");

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const [a, b] = await Promise.all([fetch("/api/vendor-payables", { cache: "no-store" }), fetch("/api/finance-options", { cache: "no-store" })]);
      const [x, y] = await Promise.all([a.json(), b.json()]);
      if (!a.ok) throw new Error(x.message);
      if (!b.ok) throw new Error(y.message);
      setRows(x.payables ?? []); setCanVoidPayments(Boolean(x.canVoidPayments)); setOptions(y);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to load payables."); } finally { setBusy(false); }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- initial data load; loading state is already set
  useEffect(() => { void load(); }, [load]);
  useLiveRefresh(["vendor_payables"], load);

  const active = rows.filter((row) => !isClosed(row));
  const totals = useMemo(() => ({
    outstanding: active.filter((x) => x.status !== "Paid").reduce((s, x) => s + x.balance, 0),
    overdue: active.filter((x) => x.status !== "Paid" && x.dueDate < today()).reduce((s, x) => s + x.balance, 0),
  }), [active]);
  const query = search.trim().toLowerCase();
  const shown = rows.filter((row) => (view === "all" || (view === "open" ? !isClosed(row) && row.status !== "Paid" : view === "paid" ? row.status === "Paid" : isClosed(row)))
    && (!branch || row.branch === branch) && (!query || `${row.vendor} ${row.description} ${row.category} ${row.referenceNumber} ${row.id}`.toLowerCase().includes(query)));
  const branches = [...new Set(rows.map((row) => row.branch).filter(Boolean))].sort();
  const sum = (pick: (row: Payable) => number) => Math.round(shown.reduce((total, row) => total + pick(row), 0) * 100) / 100;
  const viewLabel: Record<View, string> = { open: "Open (not fully paid)", paid: "Paid", closed: "Cancelled or voided", all: "All bills" };

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy(true);
    try {
      const r = await fetch("/api/vendor-payables", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...form, amount: Number(form.amount) }) }), j = await r.json();
      if (!r.ok) throw new Error(j.message);
      setShow(false); setMessage(`Payable ${j.id} created.`); await load();
    } catch (x) { setError(x instanceof Error ? x.message : "Unable to save payable."); } finally { setBusy(false); }
  }
  async function recordPayment() {
    if (!paying) return;
    setBusy(true);
    try {
      const r = await fetch("/api/vendor-payables", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: paying.id, amount: Number(payment), account, date: paidOn }) }), j = await r.json();
      if (!r.ok) throw new Error(j.message);
      setPaidId(paying.id); setPaying(null); setPayment(""); setAccount(""); setError("");
      setMessage(`Vendor payment recorded; cash outflow ${j.cashTransactionId} added to the cash ledger.`); await load();
    } catch (x) { setError(x instanceof Error ? x.message : "Unable to record payment."); } finally { setBusy(false); }
  }
  /** No payment yet: Cancelled. With payments: Voided, and its payments' cash outflows are voided too. */
  async function cancel(row: Payable) {
    const paid = row.amountPaid > 0;
    const reason = await promptDialog(paid
      ? `Void the bill of ${row.vendor} (${money(row.amount)})? ${money(row.amountPaid)} was already paid: those payments are voided in Cash Transactions too, so the money is back in the ledger. Say why.`
      : `Cancel the bill of ${row.vendor} (${money(row.amount)})? Nothing was paid on it. Say why.`, { placeholder: "Entered twice, wrong vendor, bill withdrawn...", required: true });
    if (!reason?.trim()) return;
    setBusy(true);
    try {
      const r = await fetch("/api/vendor-payables", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "cancel", id: row.id, reason }) }), j = await r.json();
      if (!r.ok) throw new Error(j.message);
      setPaidId(""); setError("");
      setMessage(j.status === "Voided" ? `${row.vendor}: bill voided; ${j.voidedPayments} payment${j.voidedPayments === 1 ? "" : "s"} voided in Cash Transactions.` : `${row.vendor}: bill cancelled.`);
      await load();
    } catch (x) { setError(x instanceof Error ? x.message : "Unable to cancel the bill."); } finally { setBusy(false); }
  }

  return <section className="mx-auto max-w-7xl space-y-6">
    <header className="flex flex-wrap items-end justify-between gap-3 rounded-3xl page-hero p-5">
      <div><span className="text-xs font-bold uppercase">Finance</span><h1 className="text-3xl font-black">Vendor Payables</h1><p className="text-sm text-violet-30/80">Track funeral suppliers and larger vendor obligations separately from operating expenses.</p></div>
      <Button type="button" onClick={() => setShow((v) => !v)}>Add Payable</Button>
    </header>
    {error && !paying && <Notice value={error} />} {message && !paidId && <Notice value={message} />}
    <div className="grid gap-4 sm:grid-cols-3">
      <Metric label="Outstanding" value={money(totals.outstanding)} /><Metric label="Overdue" value={money(totals.overdue)} />
      <Metric label="Open vendors" value={String(new Set(active.filter((x) => x.balance > 0).map((x) => x.vendor)).size)} />
    </div>

    {show && <Card><CardHeader><CardTitle>New Vendor Payable</CardTitle></CardHeader><CardContent>
      <form onSubmit={save} className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <Field label="Invoice date"><Input type="date" value={form.invoiceDate} onChange={(e) => setForm({ ...form, invoiceDate: e.target.value })} /></Field>
        <Field label="Due date"><Input type="date" value={form.dueDate} onChange={(e) => setForm({ ...form, dueDate: e.target.value })} /></Field>
        <Field label="Vendor"><Input value={form.vendor} onChange={(e) => setForm({ ...form, vendor: e.target.value })} /></Field>
        <Field label="Category"><select className="h-9 w-full rounded-md border bg-background px-3" value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}><option value="">Select</option>{CATEGORIES.map((x) => <option key={x}>{x}</option>)}</select></Field>
        <Field label="Amount"><Input type="number" min="0.01" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></Field>
        <Field label="Branch"><SearchSelect aria-label="Branch" className="h-9" placeholder="Search branch" value={form.branch} onValueChange={(value) => setForm({ ...form, branch: value })} options={options.branches.map((x) => ({ value: x.name, label: x.name, description: x.territory }))} /></Field>
        <Field label="Reference"><Input value={form.referenceNumber} onChange={(e) => setForm({ ...form, referenceNumber: e.target.value })} /></Field>
        <Field label="Description"><Input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
        <div className="lg:col-span-4"><Button type="submit" disabled={busy}>Save Payable</Button></div>
      </form>
    </CardContent></Card>}

    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Payables Register <span className="font-normal text-muted-foreground">({shown.length})</span></CardTitle>
          {/* PDF, CSV and Print of the bills shown (owner, December 4, 2026; lib/export-table.ts). */}
          <ExportButtons disabled={!shown.length} build={() => ({
            title: "Vendor Payables Register", fileName: `vendor-payables-${today()}`,
            meta: [["Showing", viewLabel[view]], ["Branch", branch || "All branches"], ["Outstanding", money(totals.outstanding)], ["Overdue", money(totals.overdue)], ...(query ? [["Search", search.trim()] as [string, string]] : [])],
            sections: [{
              columns: [{ label: "Invoice" }, { label: "Due" }, { label: "Vendor", width: 1.6 }, { label: "Description", width: 2 }, { label: "Category", width: 1.2 }, { label: "Branch" }, { label: "Reference" },
                { label: "Total", format: "money" }, { label: "Paid", format: "money" }, { label: "Balance", format: "money" }, { label: "Status", width: 1.2 }],
              rows: shown.map((row) => [row.invoiceDate, row.dueDate, row.vendor, `${row.description}${row.voidReason ? ` (${row.status}: ${row.voidReason})` : ""}`, row.category, row.branch, row.referenceNumber, row.amount, row.amountPaid, isClosed(row) ? 0 : row.balance, row.status]),
              totals: ["TOTAL", "", "", "", "", "", "", sum((row) => row.amount), sum((row) => row.amountPaid), sum((row) => isClosed(row) ? 0 : row.balance), ""],
            }],
            signatures: ["Prepared by", "Checked by", "Approved by"],
          })} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Input className="h-9 min-w-56 flex-1" placeholder="Search vendor, description, reference" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search bills" />
          <select className="h-9 rounded-md border bg-background px-3 text-sm" value={view} onChange={(e) => setView(e.target.value as View)} aria-label="Status">{(Object.keys(viewLabel) as View[]).map((key) => <option key={key} value={key}>{viewLabel[key]}</option>)}</select>
          <select className="h-9 rounded-md border bg-background px-3 text-sm" value={branch} onChange={(e) => setBranch(e.target.value)} aria-label="Branch"><option value="">All branches</option>{branches.map((name) => <option key={name}>{name}</option>)}</select>
        </div>
      </CardHeader>
      <CardContent><div className="overflow-x-auto"><table className="w-full min-w-[1000px] text-sm">
        <thead><tr>{["Due", "Vendor", "Category", "Branch", "Total", "Paid", "Balance", "Status", "Action"].map((x) => <th className="border-b p-3 text-left" key={x}>{x}</th>)}</tr></thead>
        <tbody>{shown.map((x) => <Fragment key={x.id}>
          <tr className={isClosed(x) ? "opacity-70" : ""}>
            <td className="border-b p-3">{showDate(x.dueDate)}</td>
            <td className="border-b p-3"><b>{x.vendor}</b><br /><span className="text-xs">{x.description}</span>{x.voidReason && <span className="block text-xs text-muted-foreground">{x.status} by {x.voidedBy || "—"}{x.voidedAt ? ` on ${showDate(x.voidedAt)}` : ""}: {x.voidReason}</span>}</td>
            <td className="border-b p-3">{x.category}</td><td className="border-b p-3">{x.branch}</td>
            <td className="border-b p-3">{money(x.amount)}</td><td className="border-b p-3">{money(x.amountPaid)}</td>
            <td className="border-b p-3 font-bold">{money(isClosed(x) ? 0 : x.balance)}</td>
            <td className="border-b p-3"><StatusBadge status={x.status} tone={statusTone(x.status)} /></td>
            <td className="border-b p-3"><div className="flex flex-wrap gap-1.5">
              {!isClosed(x) && x.balance > 0 && <Button type="button" size="sm" variant={paying?.id === x.id ? "default" : "outline"} aria-expanded={paying?.id === x.id} onClick={() => { setError(""); setPaidId(""); setPayment(""); setAccount(""); setPaidOn(today()); setPaying((p) => p?.id === x.id ? null : x); }}>{paying?.id === x.id ? "Recording…" : "Record payment"}</Button>}
              {!isClosed(x) && (x.amountPaid === 0 || canVoidPayments) && <Button type="button" size="sm" variant="ghost" className="text-destructive" disabled={busy} title={x.amountPaid > 0 ? "Also voids its payments in Cash Transactions" : "Nothing paid yet"} onClick={() => void cancel(x)}><Ban className="mr-1 size-3.5" />{x.amountPaid > 0 ? "Void" : "Cancel"}</Button>}
              {!isClosed(x) && x.amountPaid > 0 && !canVoidPayments && <span className="text-xs text-muted-foreground">Paid in part or full: an Administrator voids it</span>}
            </div></td>
          </tr>
          {paidId === x.id && !paying && message && <tr><td colSpan={9} className="border-b px-3 pb-3"><p role="status" className="rounded-md border border-emerald-200 bg-emerald-50 p-2 text-sm text-emerald-700">{message}</p></td></tr>}
          {paying?.id === x.id && <InlineRow colSpan={9}>
            <p className="mb-3 text-sm font-semibold">Pay {x.vendor}</p>
            <div className="grid gap-4 sm:grid-cols-4">
              <Field label={`Amount (balance ${money(x.balance)})`}><Input type="number" max={x.balance} step="0.01" value={payment} onChange={(e) => setPayment(e.target.value)} /></Field>
              <Field label="Cash account"><select className="h-9 w-full rounded-md border bg-background px-3" value={account} onChange={(e) => setAccount(e.target.value)}><option value="">Select account</option>{options.accounts.filter((a) => a.status === "active").map((a) => <option key={a.id}>{a.name}</option>)}</select></Field>
              <Field label="Date paid"><Input type="date" max={today()} value={paidOn} onChange={(e) => setPaidOn(e.target.value)} /></Field>
              <div className="flex items-end gap-2"><Button type="button" disabled={!payment || !account || busy} onClick={() => void recordPayment()}>Confirm Payment</Button><Button type="button" variant="outline" onClick={() => setPaying(null)}>Cancel</Button></div>
            </div>
            <p className="mt-2 text-xs text-muted-foreground">The payment is also recorded as a cash outflow from this account, charged to {x.branch}, in the cash ledger.</p>
            {error && <p className="mt-3 text-sm text-destructive" role="alert">{error}</p>}
          </InlineRow>}
        </Fragment>)}
          {!shown.length && <tr><td colSpan={9} className="p-6 text-center text-muted-foreground">{rows.length ? "No bill matches." : "No vendor bill yet."}</td></tr>}
        </tbody>
      </table></div></CardContent>
    </Card>
  </section>;
}

function Metric({ label, value }: { label: string; value: string }) { return <Card><CardContent className="pt-5"><p className="text-xs text-muted-foreground">{label}</p><p className="text-2xl font-bold">{value}</p></CardContent></Card>; }
function Field({ label, children }: { label: string; children: React.ReactNode }) { return <div className="space-y-2"><Label>{label}</Label>{children}</div>; }
function Notice({ value }: { value: string }) { return <p className="rounded-xl border bg-muted/30 p-3 text-sm">{value}</p>; }
