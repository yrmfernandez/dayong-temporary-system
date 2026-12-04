"use client";

import { confirmDialog, promptDialog } from "@/components/app-dialog";
import { FormEvent, Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { Banknote, CalendarRange, Calculator, Download, FileText, Link2, MinusCircle, PlusCircle, Printer, Users, Wallet, X } from "lucide-react";

import { ExportButtons } from "@/components/export-buttons";
import { InlineRow } from "@/components/inline-panel";
import { MetricTile } from "@/components/metric-tile";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { isMasFamilyRole } from "@/lib/access-control";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchSelect } from "@/components/ui/search-select";
import { type FilterPerson, usePeopleFilter } from "@/components/people-filter";
import { COMPANY_PROGRAM_CATEGORY, dailyRateOf, defaultPayrollSettings, lineTotals, type Adjustment, type PayProfile, type PayrollLine, type PayrollSettings } from "@/lib/payroll-calc";
import { buildPayslip, PAYSLIP_COMPANY, payslipFileName, payslipPdf, type PayslipRow } from "@/lib/payslip";
import { useLiveRefresh } from "@/lib/use-live-refresh";
import { formatDate as showDate } from "@/lib/date-format";
import { manilaToday } from "@/lib/manila-date";
import { formatPeso } from "@/lib/money";
import type { ExportTable } from "@/lib/export-table";

type Run = { id: string; periodFrom: string; periodTo: string; payDate: string; status: string; settings: PayrollSettings; employeeCount: number; grossTotal: number; deductionsTotal: number; netTotal: number; preparedByUserId: string; preparedByName: string; approvedByName: string; approvedAt: string; paidAt: string; cashAccount: string; paymentReference: string; cashTransactionId: string; branch: string; voidReason: string; remarks: string };
type SalaryCollection = { collectionId: string; orNumber: string; orDate: string; encodedOn: string; amount: number; programId: string; program: string; memberName: string; branch: string; encodedBy: string; remittanceStatus: string };
type ProgramDeduction = { id: string; runId: string; periodFrom: string; periodTo: string; paidAt: string; employeeId: string; employeeName: string; programId: string; program: string; amount: number; reason: string; collectionId: string; orNumber: string; linkedAt: string; linkedBy: string; suggestions?: SalaryCollection[] };
type Overview = { policy: PayrollSettings | null; programDeductions: ProgramDeduction[]; salaryCollections?: SalaryCollection[]; canManage: boolean; runs: Run[]; profiles: PayProfile[]; employees: Array<{ id: string; name: string; branch: string; roles: string[] }>; employeeBranches: Record<string, string>; cashAccounts: string[]; branches: string[]; adjustmentCategories: Record<Adjustment["kind"], string[]>; programs: Array<{ id: string; code: string; name: string; basePay: number }> };
type Detail = { canManage: boolean; isAdministrator: boolean; currentUserId: string; run: Run; lines: PayrollLine[]; adjustments: Array<Adjustment & { status: string }>; totals: { gross: number; deductions: number; net: number };
  /** Each Company program deduction's linked Collection (December 4, 2026). */
  deductionLinks?: Record<string, { orNumber: string; linkedBy: string; linkedAt: string }> };

function currentHalfMonth() {
  const date = manilaToday(), [year, month, day] = date.split("-").map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const pad = (value: number) => String(value).padStart(2, "0");
  return Number(day) <= 15 ? { from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-15` } : { from: `${year}-${pad(month)}-16`, to: `${year}-${pad(month)}-${pad(last)}` };
}

const settingOptions: Array<{ key: keyof PayrollSettings; label: string; hint: string }> = [
  { key: "includeOvertime", label: "Pay overtime", hint: "Overtime hours × hourly rate × multiplier" },
  { key: "deductLate", label: "Deduct late", hint: "Late minutes × per-minute rate" },
  { key: "deductUndertime", label: "Deduct undertime", hint: "Undertime minutes × per-minute rate" },
  { key: "payApprovedLeave", label: "Pay approved leave", hint: "Approved leave days count as paid days" },
  { key: "deductAbsences", label: "Deduct absences", hint: "Scheduled method: recorded Absent/AWOL and unpaid leave" },
  { key: "includeCommissions", label: "Include commissions", hint: "Pending Commissions records (net of Fidelity)" },
];

async function api<T>(body?: Record<string, unknown>, runId?: string): Promise<T> {
  const response = body
    ? await fetch("/api/payroll", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    : await fetch(`/api/payroll${runId ? `?runId=${encodeURIComponent(runId)}` : ""}`, { cache: "no-store" });
  const result = await response.json();
  if (!response.ok || !result.success) throw new Error(result.message || "Payroll request failed.");
  return result;
}

export default function PayrollPage() {
  const [tab, setTab] = useState<"runs" | "rates">("runs");
  const [overview, setOverview] = useState<Overview | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const loadOverview = useCallback(async () => setOverview(await api<Overview>()), []);
  const openRun = useCallback(async (runId: string) => { setDetail(await api<Detail>(undefined, runId)); }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadOverview().catch((failure) => setError(failure instanceof Error ? failure.message : "Unable to load payroll."));
  }, [loadOverview]);
  // Live updates: reload when another user saves (lib/use-live-refresh.ts).
  useLiveRefresh(["payroll_runs", "payroll_lines", "payroll_adjustments", "pay_profiles", "commissions"], () => { void loadOverview().catch(() => undefined); if (detail) void openRun(detail.run.id).catch(() => undefined); });

  async function act(body: Record<string, unknown>, success: string, after?: (result: Record<string, unknown>) => Promise<void>) {
    setBusy(true); setError(""); setMessage("");
    try {
      const result = await api<Record<string, unknown>>(body);
      const missing = Array.isArray(result.missingProfiles) && result.missingProfiles.length ? ` Not included (no pay setup): ${(result.missingProfiles as string[]).join(", ")}.` : "";
      setMessage(success + missing);
      await loadOverview();
      if (after) await after(result);
      return true;
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Payroll request failed."); return false; }
    finally { setBusy(false); }
  }

  return <section className="space-y-6">
    <header className="page-hero">
      <div className="flex flex-wrap items-center gap-4">
        <div className="tone-soft tone-brand rounded-2xl p-3"><Banknote className="size-8" /></div>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold uppercase tracking-[.2em] text-muted-foreground">Finance</p>
          <h1 className="text-2xl font-bold">Payroll</h1>
          <p className="mt-1 text-sm text-muted-foreground">Pay employees from their base rate, attendance, commissions, and approved adjustments. Draft → Approved → Paid, with every change recorded.</p>
        </div>
      </div>
    </header>

    {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    {message && <p role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700">{message}</p>}

    <div className="flex gap-1 border-b" role="tablist">
      {([["runs", "Payroll runs", CalendarRange], ["rates", "Pay rates", Users]] as const).map(([value, label, Icon]) => (
        <button key={value} type="button" role="tab" aria-selected={tab === value} onClick={() => { setTab(value); setDetail(null); }}
          className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-sm font-medium ${tab === value ? "border-primary text-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>
          <Icon className="size-4" />{label}
        </button>
      ))}
    </div>

    {!overview && !error && <p className="text-sm text-muted-foreground">Loading payroll...</p>}
    {overview && tab === "runs" && !detail && <ProgramDeductions overview={overview} busy={busy} onLink={(adjustmentId, orNumber) => act({ action: "linkDeduction", adjustmentId, orNumber }, orNumber ? `OR ${orNumber} linked; the deduction is settled.` : "Link removed; the deduction is waiting again.")} />}
    {overview && tab === "runs" && !detail && <SalaryCollections collections={overview.salaryCollections ?? []} />}
    {overview && tab === "runs" && !detail && <RunsList overview={overview} busy={busy} onSavePolicy={(settings) => act({ action: "savePolicy", settings }, "Payroll policy saved.")} onOpen={(id) => void openRun(id).catch((failure) => setError(failure.message))}
      onCreate={(body) => act({ action: "create", ...body }, "Payroll draft created.", async (result) => { await openRun(String(result.id)); })} />}
    {overview && tab === "runs" && detail && <RunDetail overview={overview} detail={detail} busy={busy} error={error} onBack={() => setDetail(null)}
      act={(body, success) => act({ runId: detail.run.id, ...body }, success, async () => { if (body.action === "delete") setDetail(null); else await openRun(detail.run.id); })} />}
    {overview && tab === "rates" && <PayRates overview={overview} busy={busy} onSave={(body) => act({ action: "saveProfile", ...body }, "Pay setup saved.")} />}
  </section>;
}

/**
 * Company program deductions on paid payrolls waiting for a Collection (owner, October 24, 2026): the deducted money is
 * the employee's payment for their own membership; the Entry Clerk encodes it as a Collection the usual way, and Finance
 * links its OR number here (same program and amount). Linked ones can be shown and unlinked.
 */
function ProgramDeductions({ overview, busy, onLink }: { overview: Overview; busy: boolean; onLink: (adjustmentId: string, orNumber: string) => Promise<boolean> }) {
  const [showLinked, setShowLinked] = useState(false);
  const [typed, setTyped] = useState<Record<string, string>>({});
  const waiting = overview.programDeductions.filter((item) => !item.collectionId);
  const linked = overview.programDeductions.filter((item) => item.collectionId);
  if (!overview.programDeductions.length) return null;
  const list = showLinked ? overview.programDeductions : waiting;
  return <Card>
    <CardHeader className="pb-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2 text-base"><Link2 className="size-4 text-primary" />Company program deductions waiting for a Collection ({waiting.length})</CardTitle>
        {linked.length > 0 && <Button type="button" size="sm" variant="outline" onClick={() => setShowLinked((value) => !value)}>{showLinked ? "Waiting only" : `Show linked too (${linked.length})`}</Button>}
      </div>
      <p className="text-xs text-muted-foreground">Money deducted from pay for the employee&apos;s own membership. Have the Entry Clerk encode it as a Collection on the employee&apos;s member account (same program and amount), then link its OR number here. A deduction stays on this list until it is linked.</p>
    </CardHeader>
    <CardContent>
      {!list.length ? <p className="text-sm text-muted-foreground">Every deduction has its Collection.</p> : <div className="overflow-x-auto rounded-lg border"><table className="w-full min-w-[820px] text-sm">
        <thead className="bg-muted/50 text-left"><tr>{["Employee", "Program", "Amount", "Payroll", "Collection"].map((header) => <th key={header} className="p-2.5">{header}</th>)}</tr></thead>
        <tbody>{list.map((item) => <tr key={item.id} className="border-t align-top">
          <td className="p-2.5"><strong>{item.employeeName}</strong><div className="text-xs text-muted-foreground">{item.employeeId}</div></td>
          <td className="p-2.5">{item.program || <span className="text-amber-700">Program not recorded</span>}<div className="max-w-72 text-xs text-muted-foreground">{item.reason}</div></td>
          <td className="p-2.5 tabular-nums">{formatPeso(item.amount)}</td>
          <td className="p-2.5 text-xs">{showDate(item.periodFrom)} to {showDate(item.periodTo)}<div className="text-muted-foreground">Paid {showDate(item.paidAt)}</div></td>
          <td className="p-2.5">{item.collectionId
            ? <div className="space-y-1"><span className="font-medium text-emerald-700">OR {item.orNumber}</span><div className="text-xs text-muted-foreground">Linked by {item.linkedBy} {showDate(item.linkedAt)}</div>{overview.canManage && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void confirmDialog(`Remove the link to OR ${item.orNumber}? The deduction goes back on the waiting list.`).then((ok) => ok && onLink(item.id, ""))}>Unlink</Button>}</div>
            : overview.canManage ? <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); const or = (typed[item.id] ?? "").trim(); if (or) void onLink(item.id, or).then((ok) => { if (ok) setTyped((current) => ({ ...current, [item.id]: "" })); }); }}>
                <Input aria-label={`OR number for ${item.employeeName}`} className="h-8 w-32" placeholder="OR number" value={typed[item.id] ?? ""} onChange={(event) => setTyped((current) => ({ ...current, [item.id]: event.target.value }))} />
                <Button type="submit" size="sm" disabled={busy || !(typed[item.id] ?? "").trim()}>Link</Button>
              </form>
            : <span className="text-xs text-amber-700">Waiting</span>}
            {/* Suggested (December 4, 2026): an unlinked Salary deduction Collection of the same program, amount and person. */}
            {!item.collectionId && overview.canManage && (item.suggestions ?? []).map((match) => <div key={match.collectionId} className="mt-1.5 flex flex-wrap items-center gap-2 rounded-md border border-dashed border-primary/40 bg-primary/5 px-2 py-1 text-xs">
              <span>Suggested: <strong>OR {match.orNumber}</strong> · {match.memberName} · {showDate(match.orDate || match.encodedOn)}</span>
              <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-xs" disabled={busy} onClick={() => void onLink(item.id, match.orNumber)}>Link</Button>
            </div>)}</td>
        </tr>)}</tbody>
      </table></div>}
    </CardContent>
  </Card>;
}

function SettingsFields({ settings, onChange, disabled }: { settings: PayrollSettings; onChange: (next: PayrollSettings) => void; disabled?: boolean }) {
  return <div className="space-y-3">
    <div className="space-y-2">
      <Label>Base pay method</Label>
      <div role="radiogroup" aria-label="Base pay method" className="grid gap-1 rounded-lg border bg-muted/50 p-1 sm:grid-cols-2">
        {([["attendance", "Days present × daily rate"], ["scheduled", "Scheduled working days (Mon–Sat)"]] as const).map(([value, label]) => (
          <button key={value} type="button" role="radio" aria-checked={settings.baseMethod === value} disabled={disabled} onClick={() => onChange({ ...settings, baseMethod: value })}
            className={`rounded-md px-3 py-2 text-sm font-semibold ${settings.baseMethod === value ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"}`}>{label}</button>
        ))}
      </div>
    </div>
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
      {settingOptions.map((option) => {
        const inactive = option.key === "deductAbsences" && settings.baseMethod !== "scheduled";
        return <label key={option.key} className={`flex items-start gap-2 rounded-lg border p-3 text-sm ${inactive ? "opacity-50" : ""}`}>
          <input type="checkbox" className="mt-0.5" disabled={disabled || inactive} checked={Boolean(settings[option.key])} onChange={(event) => onChange({ ...settings, [option.key]: event.target.checked })} />
          <span><strong>{option.label}</strong><span className="block text-xs text-muted-foreground">{option.hint}</span></span>
        </label>;
      })}
    </div>
  </div>;
}

/** What a new payroll starts from and what the Attendance sheet counts (lib/payroll.ts); a payroll can still differ for its own period. */
function PayrollPolicy({ overview, busy, onSave }: { overview: Overview; busy: boolean; onSave: (settings: PayrollSettings) => Promise<unknown> }) {
  const [settings, setSettings] = useState<PayrollSettings>(overview.policy ?? defaultPayrollSettings);
  return <Card>
    <CardHeader><CardTitle>Payroll policy</CardTitle></CardHeader>
    <CardContent className="space-y-4">
      <p className={overview.policy ? "text-xs text-muted-foreground" : "rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"}>
        {overview.policy ? "New payrolls start from this, and the Attendance sheet counts leave by it. A payroll can still be changed for its own period." : "No policy saved yet. Until one is saved, approved leave is not paid on the Attendance sheet. Tick what applies and save."}
      </p>
      <SettingsFields settings={settings} onChange={setSettings} disabled={!overview.canManage} />
      {overview.canManage && <Button type="button" disabled={busy} onClick={() => void onSave(settings)}>Save payroll policy</Button>}
    </CardContent>
  </Card>;
}

function RunsList({ overview, busy, onOpen, onCreate, onSavePolicy }: { overview: Overview; busy: boolean; onOpen: (id: string) => void; onCreate: (body: Record<string, unknown>) => Promise<unknown>; onSavePolicy: (settings: PayrollSettings) => Promise<unknown> }) {
  const half = currentHalfMonth();
  const [form, setForm] = useState({ periodFrom: half.from, periodTo: half.to, payDate: "", remarks: "" });
  const [settings, setSettings] = useState<PayrollSettings>(overview.policy ?? defaultPayrollSettings);
  const [showForm, setShowForm] = useState(false);
  const unpaid = overview.runs.filter((run) => run.status === "Approved");
  const setupCount = overview.profiles.filter((profile) => profile.status === "active").length;

  async function submit(event: FormEvent) { event.preventDefault(); await onCreate({ ...form, settings }); setShowForm(false); }

  return <div className="space-y-6">
    <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
      <MetricTile tone="brand" icon={Users} label="Employees with pay setup" value={`${setupCount} / ${overview.employees.length}`} detail="Active employees" />
      <MetricTile tone="warning" icon={FileText} label="Drafts" value={String(overview.runs.filter((run) => run.status === "Draft").length)} detail="Awaiting approval" />
      <MetricTile tone="info" icon={Wallet} label="Approved, unpaid" value={formatPeso(unpaid.reduce((sum, run) => sum + run.netTotal, 0))} detail={`${unpaid.length} payroll run(s)`} />
      <MetricTile tone="success" icon={Banknote} label="Paid this year" value={formatPeso(overview.runs.filter((run) => run.status === "Paid" && run.payDate.startsWith(manilaToday().slice(0, 4))).reduce((sum, run) => sum + run.netTotal, 0))} detail="Net pay released" />
    </div>

    <PayrollPolicy overview={overview} busy={busy} onSave={onSavePolicy} />

    {overview.canManage && <Card>
      <CardHeader><div className="flex flex-wrap items-center justify-between gap-3"><CardTitle>New payroll</CardTitle>{!showForm && <Button type="button" onClick={() => { setSettings(overview.policy ?? defaultPayrollSettings); setShowForm(true); }}><PlusCircle className="size-4" />Prepare payroll</Button>}</div></CardHeader>
      {showForm && <CardContent>
        <form onSubmit={(event) => void submit(event)} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-2"><Label htmlFor="pay-from">Period from *</Label><Input id="pay-from" type="date" required value={form.periodFrom} onChange={(event) => setForm({ ...form, periodFrom: event.target.value })} /></div>
            <div className="space-y-2"><Label htmlFor="pay-to">Period to *</Label><Input id="pay-to" type="date" required min={form.periodFrom} value={form.periodTo} onChange={(event) => setForm({ ...form, periodTo: event.target.value })} /></div>
            <div className="space-y-2"><Label htmlFor="pay-date">Planned pay date</Label><Input id="pay-date" type="date" value={form.payDate} onChange={(event) => setForm({ ...form, payDate: event.target.value })} /></div>
          </div>
          <SettingsFields settings={settings} onChange={setSettings} />
          <div className="space-y-2"><Label htmlFor="pay-remarks">Remarks</Label><Input id="pay-remarks" maxLength={200} value={form.remarks} onChange={(event) => setForm({ ...form, remarks: event.target.value })} /></div>
          <div className="flex gap-2"><Button type="submit" disabled={busy}><Calculator className="size-4" />{busy ? "Calculating..." : "Calculate draft"}</Button><Button type="button" variant="ghost" onClick={() => setShowForm(false)}>Cancel</Button></div>
        </form>
      </CardContent>}
    </Card>}

    <Card>
      <CardHeader><CardTitle>Payroll runs</CardTitle></CardHeader>
      <CardContent>
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[760px] text-left text-sm">
            <thead><tr>{["Payroll", "Period", "Pay date", "Employees", "Net pay", "Status", ""].map((header) => <th key={header} className="p-3">{header}</th>)}</tr></thead>
            <tbody>
              {overview.runs.map((run) => <tr key={run.id} className="border-t">
                <td className="p-3 font-mono text-xs">{run.id}</td>
                <td className="p-3">{showDate(run.periodFrom)} to {showDate(run.periodTo)}</td>
                <td className="p-3">{showDate(run.payDate) || "—"}</td>
                <td className="p-3">{run.employeeCount}</td>
                <td className="p-3 font-semibold tabular-nums">{formatPeso(run.netTotal)}</td>
                <td className="p-3"><StatusBadge status={run.status} /></td>
                <td className="p-3 text-right"><Button type="button" size="sm" variant="outline" onClick={() => onOpen(run.id)}>Open</Button></td>
              </tr>)}
              {!overview.runs.length && <tr><td colSpan={7} className="p-8 text-center text-muted-foreground">No payroll yet. Set up pay rates, then prepare the first payroll.</td></tr>}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  </div>;
}

function RunDetail({ overview, detail, busy, error, onBack, act }: { overview: Overview; detail: Detail; busy: boolean; error: string; onBack: () => void; act: (body: Record<string, unknown>, success: string) => Promise<boolean> }) {
  const { run, lines, adjustments, totals } = detail;
  const draft = run.status === "Draft" && detail.canManage;
  const [settings, setSettings] = useState<PayrollSettings>(run.settings);
  const [adjusting, setAdjusting] = useState<string | null>(null);
  // Confirmation of the last entry, shown in the open Adjust panel beside the row.
  const [adjustNote, setAdjustNote] = useState("");
  const emptyAdjustment = (kind: Adjustment["kind"]) => ({ kind, category: overview.adjustmentCategories[kind][0] ?? "", programId: "", amount: "", reason: "" });
  const [adjustment, setAdjustment] = useState(emptyAdjustment("Addition"));
  const period = `${showDate(run.periodFrom)} to ${showDate(run.periodTo)}`;
  const suggestedReasons: Record<string, string> = {
    "SSS contribution": `SSS employee share, ${period}`,
    "PhilHealth contribution": `PhilHealth employee share, ${period}`,
    "Pag-IBIG (HDMF) contribution": `Pag-IBIG employee share, ${period}`,
    "Withholding tax": `Withholding tax on compensation, ${period}`,
    [COMPANY_PROGRAM_CATEGORY]: `Program contribution, ${period}`,
  };
  // Picking a category fills a standard reason, but never overwrites one the user typed.
  const chooseCategory = (category: string) => setAdjustment((current) => ({ ...current, category, programId: category === COMPANY_PROGRAM_CATEGORY ? current.programId : "", reason: !current.reason || Object.values(suggestedReasons).includes(current.reason) ? suggestedReasons[category] ?? "" : current.reason }));
  const adjustingLine = lines.find((line) => line.employeeId === adjusting);
  const pendingAmount = Number(adjustment.amount) || 0;
  const netBefore = adjustingLine ? lineTotals(adjustingLine, adjustments).net : 0;
  const netAfter = adjustingLine ? lineTotals(adjustingLine, [...adjustments, { id: "pending", employeeId: adjustingLine.employeeId, kind: adjustment.kind, category: adjustment.category, amount: pendingAmount, reason: "" }]).net : 0;
  const [payment, setPayment] = useState({ payDate: run.payDate || manilaToday(), cashAccount: overview.cashAccounts[0] ?? "", branch: overview.branches[0] ?? "", paymentReference: "" });
  const [payslip, setPayslip] = useState<PayrollLine | null>(null);
  const settingsChanged = JSON.stringify(settings) !== JSON.stringify(run.settings);
  // The attendance sheet's filters (owner, October 20, 2026); they only narrow what is shown, the payroll stays whole.
  const personOf = useCallback((line: PayrollLine): FilterPerson => ({ id: line.employeeId, name: line.employeeName, branch: overview.employeeBranches[line.employeeId] ?? "", roles: line.roles.split(",").map((role) => role.trim()).filter(Boolean) }), [overview.employeeBranches]);
  const { shown: shownLines, filtered, controls, picker } = usePeopleFilter(lines, personOf);
  const shownIds = new Set(shownLines.map((line) => line.employeeId));
  const shownAdjustments = adjustments.filter((item) => shownIds.has(item.employeeId));
  const selfApproval = run.preparedByUserId === detail.currentUserId && !detail.isAdministrator;

  return <div className="space-y-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div><Button type="button" variant="ghost" onClick={onBack}>← All payroll runs</Button></div>
      <div className="flex flex-wrap items-center gap-2"><span className="font-mono text-sm">{run.id}</span><StatusBadge status={run.status} />
        {/* The whole payroll register, PDF, CSV and Print (owner, December 4, 2026; lib/export-table.ts). */}
        <ExportButtons disabled={!lines.length} build={() => payrollRegister(run, lines, adjustments, detail.deductionLinks ?? {})} /></div>
    </div>

    <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
      <MetricTile tone="brand" icon={CalendarRange} label="Pay period" value={`${run.periodFrom.slice(5)} – ${run.periodTo.slice(5)}`} detail={`${run.periodFrom.slice(0, 4)} · ${lines.length} employees`} />
      <MetricTile tone="teal" icon={PlusCircle} label="Gross earnings" value={formatPeso(totals.gross)} detail="Base, overtime, commission, additions" />
      <MetricTile tone="danger" icon={MinusCircle} label="Deductions" value={formatPeso(totals.deductions)} detail="Late, undertime, absences, deductions" />
      <MetricTile tone="success" icon={Banknote} label="Net pay" value={formatPeso(totals.net)} detail={run.status === "Paid" ? `Paid ${showDate(run.payDate)} from ${run.cashAccount}` : "To be released"} />
    </div>

    <Card>
      <CardHeader><CardTitle>Calculation settings</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <SettingsFields settings={settings} onChange={setSettings} disabled={!draft} />
        {draft && <Button type="button" variant={settingsChanged ? "default" : "outline"} disabled={busy} onClick={() => void act({ action: "recalculate", settings }, "Payroll recalculated from the latest attendance, rates, and commissions.")}><Calculator className="size-4" />{settingsChanged ? "Apply and recalculate" : "Recalculate"}</Button>}
        {!draft && <p className="text-xs text-muted-foreground">Settings are locked once a payroll is approved.</p>}
      </CardContent>
    </Card>

    <Card>
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 space-y-0">
        <div><CardTitle>Employees</CardTitle>{filtered && <p className="mt-1 text-sm text-muted-foreground">Showing {shownLines.length} of {lines.length}. Totals, approval and payment are for the whole payroll.</p>}</div>
        <div className="flex flex-wrap gap-2">{controls}</div>
      </CardHeader>
      <CardContent>
        {picker}
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[1180px] text-left text-sm">
            <thead><tr>{["Employee", "Base pay", "Overtime", "Late / Undertime", "Absences", "Commission", "Adjustments", "Net pay", ""].map((header) => <th key={header} className="p-3">{header}</th>)}</tr></thead>
            <tbody>
              {shownLines.map((line) => {
                const lineTotal = lineTotals(line, adjustments);
                return <Fragment key={line.employeeId}><tr className="border-t align-top">
                  <td className="p-3"><strong>{line.employeeName}</strong><span className="block text-xs text-muted-foreground">{line.employeeId} · {line.roles || "—"}</span></td>
                  <td className="p-3 tabular-nums">{line.baseType === "none" ? <span className="text-muted-foreground">No base</span> : <>{formatPeso(line.basePay)}<span className="block text-xs text-muted-foreground">{line.daysPaid} day(s) × {formatPeso(line.dailyRate)}{line.leaveDays ? ` · ${line.leaveDays} leave` : ""}</span></>}</td>
                  <td className="p-3 tabular-nums">{formatPeso(line.overtimePay)}<span className="block text-xs text-muted-foreground">{line.overtimeHours} hr</span></td>
                  <td className="p-3 tabular-nums">−{formatPeso(line.lateDeduction + line.undertimeDeduction)}<span className="block text-xs text-muted-foreground">{line.lateMinutes} late · {line.undertimeMinutes} UT min</span></td>
                  <td className="p-3 tabular-nums">−{formatPeso(line.absenceDeduction)}<span className="block text-xs text-muted-foreground">{line.absentDays} day(s)</span></td>
                  <td className="p-3 tabular-nums">{formatPeso(line.commission)}{line.earnedIncentive > 0 && <span className="block text-xs text-muted-foreground" title="Incentive earned on remitted collections in this period, for reference">Earned ref. {formatPeso(line.earnedIncentive)}</span>}</td>
                  <td className="p-3 tabular-nums"><span className="text-brand-moss">+{formatPeso(lineTotal.additions)}</span><span className="block text-brand-red">−{formatPeso(lineTotal.adjustmentDeductions)}</span></td>
                  <td className="p-3 font-bold tabular-nums">{formatPeso(lineTotal.net)}{lineTotal.shortfall > 0 && <span className="block text-xs font-normal text-brand-red">Deductions exceed pay by {formatPeso(lineTotal.shortfall)}</span>}</td>
                  <td className="p-3"><div className="flex flex-col gap-1">
                    <Button type="button" size="sm" variant="outline" onClick={() => setPayslip(line)}><Printer className="size-3.5" />Payslip</Button>
                    {draft && <Button type="button" size="sm" variant={adjusting === line.employeeId ? "default" : "ghost"} aria-expanded={adjusting === line.employeeId} onClick={() => { setAdjustNote(""); setAdjustment(emptyAdjustment("Addition")); setAdjusting((current) => current === line.employeeId ? null : line.employeeId); }}>{adjusting === line.employeeId ? "Adjusting" : "Adjust"}</Button>}
                  </div></td>
                </tr>
                {adjusting === line.employeeId && draft && <InlineRow colSpan={9}>
                  <p className="text-sm font-semibold">Adjust pay: {line.employeeName}</p>
                  <p className="mb-3 text-xs text-muted-foreground">Add to or deduct from this employee&apos;s pay. Every entry needs a reason, which prints on the payslip.</p>
    <form className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" onSubmit={(event) => { event.preventDefault(); void act({ action: "addAdjustment", employeeId: adjusting, ...adjustment }, adjustment.kind === "Addition" ? "Addition added." : "Deduction added.").then((saved) => { if (saved) { setAdjustNote(`${adjustment.kind === "Addition" ? "Added" : "Deducted"} ${formatPeso(Number(adjustment.amount) || 0)} (${adjustment.category}).`); setAdjustment(emptyAdjustment(adjustment.kind)); } }); }}>
      <div className="grid grid-cols-2 gap-2 sm:col-span-2 lg:col-span-4" role="radiogroup" aria-label="Adjustment type">
        {(["Addition", "Deduction"] as const).map((kind) => {
          const active = adjustment.kind === kind;
          const Icon = kind === "Addition" ? PlusCircle : MinusCircle;
          return <button key={kind} type="button" role="radio" aria-checked={active} onClick={() => { if (!active) setAdjustment({ ...emptyAdjustment(kind), amount: adjustment.amount }); }}
            className={`flex items-center justify-center gap-2 rounded-lg border-2 p-3 text-sm font-semibold transition-colors ${active ? (kind === "Addition" ? "border-emerald-600 bg-emerald-50 text-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200" : "border-red-600 bg-red-50 text-red-800 dark:bg-red-950/40 dark:text-red-200") : "border-border text-muted-foreground hover:bg-muted"}`}>
            <Icon className="size-5" />{kind === "Addition" ? "Add to pay (+)" : "Deduct from pay (−)"}
            <span className="hidden text-xs font-normal sm:inline">{kind === "Addition" ? "bonus, allowance, 13th month…" : "SSS, PhilHealth, Pag-IBIG, program…"}</span>
          </button>;
        })}
      </div>
      <div className="space-y-2 sm:col-span-2"><Label htmlFor="adjustment-category">{adjustment.kind === "Addition" ? "Addition type *" : "Deduction type *"}</Label><SearchSelect id="adjustment-category" placeholder="Search category" value={adjustment.category} onValueChange={chooseCategory} options={overview.adjustmentCategories[adjustment.kind].map((category) => ({ value: category, label: category }))} /></div>
      {adjustment.category === COMPANY_PROGRAM_CATEGORY && <div className="space-y-2 sm:col-span-2"><Label htmlFor="adjustment-program">Company program *</Label><SearchSelect id="adjustment-program" placeholder="Search program code or name" value={adjustment.programId} emptyText="No active program matches." onValueChange={(programId) => { const program = overview.programs.find((item) => item.id === programId); setAdjustment((current) => ({ ...current, programId, amount: current.amount || (program?.basePay ? String(program.basePay) : "") })); }} options={overview.programs.map((program) => ({ value: program.id, label: `${program.code} - ${program.name}`, description: program.basePay ? `${formatPeso(program.basePay)} monthly` : undefined }))} /></div>}
      <div className="space-y-2"><Label htmlFor="adjustment-amount">Amount *</Label><Input id="adjustment-amount" type="number" min="0.01" step="0.01" required value={adjustment.amount} onWheel={(event) => event.currentTarget.blur()} onChange={(event) => setAdjustment({ ...adjustment, amount: event.target.value })} /></div>
      <div className="space-y-2 sm:col-span-2 lg:col-span-4"><Label htmlFor="adjustment-reason">Reason *</Label><Input id="adjustment-reason" required minLength={3} maxLength={300} placeholder={adjustment.kind === "Addition" ? "e.g. Sales target reached for September; approved by the owner" : "e.g. Cash advance of Sept 5, 2nd of 4 installments"} value={adjustment.reason} onChange={(event) => setAdjustment({ ...adjustment, reason: event.target.value })} /></div>
      <div className="flex flex-wrap items-center gap-2 sm:col-span-2 lg:col-span-4">
        <Button type="submit" disabled={busy || !adjustment.category || (adjustment.category === COMPANY_PROGRAM_CATEGORY && !adjustment.programId)}>{adjustment.kind === "Addition" ? <PlusCircle className="size-4" /> : <MinusCircle className="size-4" />}{adjustment.kind === "Addition" ? "Add to pay" : "Deduct from pay"}</Button>
        <Button type="button" variant="ghost" onClick={() => { setAdjusting(null); setAdjustment(emptyAdjustment("Addition")); }}>Done</Button>
        {pendingAmount > 0 && <span className="text-sm text-muted-foreground">Net pay {formatPeso(netBefore)} → <strong className="text-foreground">{formatPeso(netAfter)}</strong></span>}
        {adjustNote && !pendingAmount && <span role="status" className="text-sm text-emerald-700">{adjustNote}</span>}
        {error && <span role="alert" className="text-sm text-destructive">{error}</span>}
      </div>
    </form>
                </InlineRow>}
                </Fragment>;
              })}
              {!lines.length && <tr><td colSpan={9} className="p-8 text-center text-muted-foreground">No employees in this payroll.</td></tr>}
              {lines.length > 0 && !shownLines.length && <tr><td colSpan={9} className="p-8 text-center text-muted-foreground">No employees match.</td></tr>}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>

    <Card>
      <CardHeader><CardTitle>Adjustments</CardTitle></CardHeader>
      <CardContent>
        <div className="divide-y rounded-lg border">
          {shownAdjustments.map((item) => <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 p-3 text-sm">
            <span><StatusBadge status={item.kind} tone={item.kind === "Addition" ? "success" : "danger"} /> <strong className="ml-1">{lines.find((line) => line.employeeId === item.employeeId)?.employeeName ?? item.employeeId}</strong> · {item.category}<span className="block text-xs text-muted-foreground">{item.reason}</span>{item.category === COMPANY_PROGRAM_CATEGORY && <DeductionLink link={detail.deductionLinks?.[item.id]} paid={run.status === "Paid"} />}</span>
            <span className="flex items-center gap-3"><strong className="tabular-nums">{item.kind === "Addition" ? "+" : "−"}{formatPeso(item.amount)}</strong>{draft && <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => void act({ action: "removeAdjustment", adjustmentId: item.id }, "Adjustment removed.")}>Remove</Button>}</span>
          </div>)}
          {!adjustments.length && <p className="p-3 text-sm text-muted-foreground">No bonuses or deductions. Use Adjust on an employee to add one with a reason.</p>}
          {adjustments.length > 0 && !shownAdjustments.length && <p className="p-3 text-sm text-muted-foreground">None for the employees shown.</p>}
        </div>
      </CardContent>
    </Card>

    {detail.canManage && run.status !== "Paid" && run.status !== "Void" && <Card>
      <CardHeader><CardTitle>{run.status === "Draft" ? "Approve" : "Record payment"}</CardTitle></CardHeader>
      <CardContent className="space-y-4">
        {run.status === "Draft" && <>
          <p className="text-sm text-muted-foreground">Prepared by {run.preparedByName}. Approving locks the amounts. {selfApproval ? "Another Finance user or an Administrator must approve a payroll you prepared." : ""}</p>
          <Button type="button" disabled={busy || selfApproval || !lines.length} onClick={() => void act({ action: "approve" }, "Payroll approved.")}>Approve payroll ({formatPeso(totals.net)})</Button>
        </>}
        {run.status === "Approved" && <form className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4" onSubmit={async (event) => { event.preventDefault(); if (await confirmDialog(`Record ${formatPeso(totals.net)} paid from ${payment.cashAccount}? This posts one payroll outflow to Cash Transactions and marks included commissions Paid.`)) void act({ action: "pay", ...payment }, "Payroll paid and posted to the cash ledger."); }}>
          <p className="text-sm text-muted-foreground sm:col-span-2 lg:col-span-4">Approved by {run.approvedByName}. Recording payment posts one cash outflow and marks the included commissions Paid.</p>
          <div className="space-y-2"><Label>Pay date *</Label><Input type="date" required value={payment.payDate} onChange={(event) => setPayment({ ...payment, payDate: event.target.value })} /></div>
          <div className="space-y-2"><Label>Paid from *</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" required value={payment.cashAccount} onChange={(event) => setPayment({ ...payment, cashAccount: event.target.value })}>{overview.cashAccounts.map((account) => <option key={account}>{account}</option>)}</select></div>
          <div className="space-y-2"><Label>Branch charged *</Label><SearchSelect aria-label="Branch charged" className="h-10" placeholder="Search branch" value={payment.branch} onValueChange={(branch) => setPayment({ ...payment, branch })} options={overview.branches.map((branch) => ({ value: branch, label: branch }))} /></div>
          <div className="space-y-2"><Label>Reference</Label><Input maxLength={100} placeholder="Bank batch / voucher no." value={payment.paymentReference} onChange={(event) => setPayment({ ...payment, paymentReference: event.target.value })} /></div>
          <div className="sm:col-span-2 lg:col-span-4"><Button type="submit" disabled={busy}>Record payment ({formatPeso(totals.net)})</Button></div>
        </form>}
        <div className="flex flex-wrap items-center gap-3 border-t pt-4">
          <Button type="button" variant="ghost" className="text-destructive" disabled={busy} onClick={async () => { const reason = await promptDialog("Reason for voiding this payroll (required):", { required: true }); if (reason?.trim()) void act({ action: "void", reason }, "Payroll voided. Its commissions are available to a new payroll."); }}>Void payroll</Button>
          {run.status === "Draft" && <Button type="button" variant="destructive" disabled={busy} onClick={async () => { if (await confirmDialog(`Delete this Draft payroll (${showDate(run.periodFrom)} to ${showDate(run.periodTo)})? Its lines and adjustments are removed from the database. This cannot be undone.`)) void act({ action: "delete" }, "Draft payroll deleted."); }}>Delete draft</Button>}
          <p className="w-full text-xs text-muted-foreground">Void keeps the payroll on record with a reason. {run.status === "Draft" ? "Delete removes a Draft made by mistake from the database entirely." : "Only a Draft can be deleted."}</p>
        </div>
      </CardContent>
    </Card>}

    {run.status === "Void" && <p className="rounded-xl border border-red-200 bg-red-50 p-3 text-sm text-red-700">Voided: {run.voidReason}</p>}
    {run.status === "Paid" && <p className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-700">Paid on {showDate(run.payDate)} from {run.cashAccount}{run.paymentReference ? ` (ref ${run.paymentReference})` : ""}. Cash ledger entry {run.cashTransactionId || "—"}.</p>}

    {payslip && <Payslip run={run} line={lines.find((line) => line.employeeId === payslip.employeeId) ?? payslip} adjustments={adjustments} onClose={() => setPayslip(null)} />}
  </div>;
}

function Payslip({ run, line, adjustments, onClose }: { run: Run; line: PayrollLine; adjustments: Adjustment[]; onClose: () => void }) {
  const slip = useMemo(() => buildPayslip(run, line, adjustments), [run, line, adjustments]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    const cleanup = () => document.documentElement.classList.remove("print-payslip");
    window.addEventListener("keydown", onKey);
    window.addEventListener("afterprint", cleanup);
    return () => { window.removeEventListener("keydown", onKey); window.removeEventListener("afterprint", cleanup); cleanup(); };
  }, [onClose]);
  const print = () => { document.documentElement.classList.add("print-payslip"); window.print(); };
  const download = () => {
    const url = URL.createObjectURL(new Blob([payslipPdf(slip) as BlobPart], { type: "application/pdf" }));
    const link = Object.assign(document.createElement("a"), { href: url, download: payslipFileName(slip) });
    document.body.append(link); link.click(); link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // Rendered on <body>: the animated page wrapper would otherwise anchor this "fixed" overlay to the page instead of the screen.
  return createPortal(<div className="payslip-overlay fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto bg-black/50 p-3 sm:p-6" role="dialog" aria-modal="true" aria-label={`Payslip for ${line.employeeName}`} onClick={onClose}>
    <div className="w-full max-w-2xl" onClick={(event) => event.stopPropagation()}>
      <div className="payslip-actions sticky top-0 z-10 mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-card p-3 shadow-lg">
        <span className="text-sm font-semibold">Payslip · {line.employeeName}</span>
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={print}><Printer className="size-4" />Print</Button>
          <Button type="button" variant="outline" onClick={download}><Download className="size-4" />Download PDF</Button>
          <Button type="button" variant="ghost" onClick={onClose}><X className="size-4" />Close</Button>
        </div>
      </div>
      <article className="payslip rounded-2xl border bg-card p-6 text-card-foreground shadow-2xl sm:p-8">
        <header className="flex flex-wrap items-start justify-between gap-4 border-b-2 border-foreground pb-4">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[.2em] text-muted-foreground">{PAYSLIP_COMPANY}</p>
            <h2 className="text-2xl font-black tracking-tight">PAYSLIP</h2>
            <p className="text-sm text-muted-foreground">Pay period: {showDate(slip.periodFrom)} to {showDate(slip.periodTo)}</p>
            <p className="text-sm text-muted-foreground">Pay date: {showDate(slip.payDate) || "Not yet paid"} · Payroll {slip.runId} · {slip.status}</p>
          </div>
          <div className="sm:text-right">
            <p className="text-lg font-bold">{slip.employee.name}</p>
            <p className="text-sm text-muted-foreground">Employee ID: {slip.employee.id}</p>
            {slip.employee.roles && <p className="text-xs text-muted-foreground">{slip.employee.roles}</p>}
          </div>
        </header>
        <div className="mt-5 grid gap-6 sm:grid-cols-2">
          <PayslipSection title="Earnings" rows={slip.earnings} total={slip.gross} />
          <PayslipSection title="Deductions" rows={slip.deductions} total={slip.totalDeductions} negative />
        </div>
        <div className="mt-6 flex items-center justify-between rounded-xl border-2 border-foreground p-4"><span className="font-bold">NET PAY</span><span className="text-2xl font-black tabular-nums">{formatPeso(slip.net)}</span></div>
        {slip.shortfall > 0 && <p className="mt-2 text-xs text-destructive">Deductions exceed earnings by {formatPeso(slip.shortfall)}; net pay is shown as zero.</p>}
        <div className="mt-6 grid grid-cols-2 gap-8 pt-10 text-center text-xs text-muted-foreground"><div className="border-t border-border pt-2">Prepared by</div><div className="border-t border-border pt-2">Received by</div></div>
      </article>
    </div>
  </div>, document.body);
}

function PayslipSection({ title, rows, total, negative = false }: { title: string; rows: PayslipRow[]; total: number; negative?: boolean }) {
  return <section>
    <p className="mb-2 border-b border-border pb-1 text-sm font-bold uppercase tracking-wide">{title}</p>
    <div className="space-y-2 text-sm">
      {rows.map((row, index) => <div key={`${row.label}-${index}`} className="flex justify-between gap-3"><span className="min-w-0">{row.label}{row.note && <span className="block break-words text-xs text-muted-foreground">{row.note}</span>}</span><span className="shrink-0 tabular-nums">{negative ? "−" : ""}{formatPeso(row.amount)}</span></div>)}
      {!rows.length && <p className="text-muted-foreground">None</p>}
      <div className="flex justify-between border-t border-border pt-1.5 font-bold"><span>Total</span><span className="tabular-nums">{negative ? "−" : ""}{formatPeso(total)}</span></div>
    </div>
  </section>;
}

const personOfEmployee = (employee: Overview["employees"][number]): FilterPerson => employee;

function PayRates({ overview, busy, onSave }: { overview: Overview; busy: boolean; onSave: (body: Record<string, unknown>) => Promise<unknown> }) {
  const profiles = useMemo(() => new Map(overview.profiles.map((profile) => [profile.employeeId, profile])), [overview.profiles]);
  const [editing, setEditing] = useState<(PayProfile & { employeeName: string }) | null>(null);
  const [savedId, setSavedId] = useState("");
  // The attendance sheet's filters (owner, October 20, 2026).
  const { shown: employees, filtered, controls, picker } = usePeopleFilter(overview.employees, personOfEmployee);

  function edit(employee: Overview["employees"][number]) {
    setSavedId("");
    if (editing?.employeeId === employee.id) { setEditing(null); return; }
    const isMas = employee.roles.some(isMasFamilyRole);
    setEditing({ employeeName: employee.name, ...(profiles.get(employee.id) ?? { employeeId: employee.id, baseType: isMas ? "none" : "daily", baseRate: 0, commissionEligible: isMas, hoursPerDay: 8, overtimeMultiplier: 1.25, status: "active", notes: "" }) });
  }

  return <div className="space-y-6">
    <Card>
      <CardHeader><div className="flex flex-wrap items-start justify-between gap-3"><div><CardTitle>Employee pay rates</CardTitle>{filtered && <p className="mt-1 text-sm text-muted-foreground">Showing {employees.length} of {overview.employees.length}.</p>}</div><div className="flex flex-wrap gap-2">{controls}</div></div></CardHeader>
      <CardContent>
        {picker}
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[820px] text-left text-sm">
            <thead><tr>{["Employee", "Roles", "Base pay", "Commission", "Overtime", "Status", ""].map((header) => <th key={header} className="p-3">{header}</th>)}</tr></thead>
            <tbody>
              {employees.map((employee) => {
                const profile = profiles.get(employee.id);
                return <Fragment key={employee.id}><tr className="border-t">
                  <td className="p-3"><strong>{employee.name}</strong><span className="block text-xs text-muted-foreground">{employee.id}{employee.branch ? ` · ${employee.branch}` : ""}</span></td>
                  <td className="p-3">{employee.roles.join(", ") || "—"}</td>
                  <td className="p-3 tabular-nums">{!profile ? "—" : profile.baseType === "none" ? "No base" : `${formatPeso(profile.baseRate)} / ${profile.baseType === "monthly" ? "month" : "day"}`}</td>
                  <td className="p-3">{profile?.commissionEligible ? "Yes" : profile ? "No" : "—"}</td>
                  <td className="p-3">{profile ? `× ${profile.overtimeMultiplier}` : "—"}</td>
                  <td className="p-3">{profile ? <StatusBadge status={profile.status} /> : <StatusBadge status="Needs pay setup" tone="warning" />}</td>
                  <td className="p-3 text-right">{overview.canManage && <Button type="button" size="sm" variant={editing?.employeeId === employee.id ? "default" : "outline"} aria-expanded={editing?.employeeId === employee.id} onClick={() => edit(employee)}>{editing?.employeeId === employee.id ? "Editing" : profile ? "Edit" : "Set up"}</Button>}</td>
                </tr>
                {savedId === employee.id && !editing && <tr><td colSpan={7} className="px-3 pb-3"><p role="status" className="rounded-md border border-emerald-200 bg-emerald-50 p-2 text-sm text-emerald-700">Pay setup saved for {employee.name}.</p></td></tr>}
                {editing?.employeeId === employee.id && overview.canManage && <InlineRow colSpan={7}>
                  <p className="mb-3 text-sm font-semibold">Pay setup: {editing.employeeName}</p>
    <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); const employeeId = editing.employeeId; void onSave({ ...editing }).then((saved) => { if (saved !== false) { setSavedId(employeeId); setEditing(null); } }); }}>
      <div className="space-y-2">
        <Label>Base pay</Label>
        <div role="radiogroup" aria-label="Base pay" className="grid gap-1 rounded-lg border bg-muted/50 p-1 sm:grid-cols-3">
          {([["daily", "Daily rate"], ["monthly", "Monthly salary"], ["none", "No base (commission only)"]] as const).map(([value, label]) => (
            <button key={value} type="button" role="radio" aria-checked={editing.baseType === value} onClick={() => setEditing({ ...editing, baseType: value })}
              className={`rounded-md px-3 py-2 text-sm font-semibold ${editing.baseType === value ? "bg-card text-primary shadow-sm" : "text-muted-foreground hover:text-foreground"}`}>{label}</button>
          ))}
        </div>
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="space-y-2"><Label>{editing.baseType === "monthly" ? "Monthly salary *" : "Daily rate *"}</Label><Input type="number" min="0" step="0.01" disabled={editing.baseType === "none"} required={editing.baseType !== "none"} value={editing.baseType === "none" ? "" : editing.baseRate || ""} onWheel={(event) => event.currentTarget.blur()} onChange={(event) => setEditing({ ...editing, baseRate: Number(event.target.value) })} />
          {editing.baseType === "monthly" && editing.baseRate > 0 && <p className="text-xs text-muted-foreground">≈ {formatPeso(dailyRateOf(editing))} per day (× 12 ÷ 313 working days)</p>}</div>
        <div className="space-y-2"><Label>Hours per day</Label><Input type="number" min="1" max="24" step="0.5" value={editing.hoursPerDay} onWheel={(event) => event.currentTarget.blur()} onChange={(event) => setEditing({ ...editing, hoursPerDay: Number(event.target.value) })} /></div>
        <div className="space-y-2"><Label>Overtime multiplier</Label><Input type="number" min="1" max="5" step="0.05" value={editing.overtimeMultiplier} onWheel={(event) => event.currentTarget.blur()} onChange={(event) => setEditing({ ...editing, overtimeMultiplier: Number(event.target.value) })} /><p className="text-xs text-muted-foreground">1.25 = regular-day overtime</p></div>
        <div className="space-y-2"><Label>Status</Label><select className="h-10 w-full rounded-md border bg-background px-3 text-sm" value={editing.status} onChange={(event) => setEditing({ ...editing, status: event.target.value as PayProfile["status"] })}><option value="active">Active (include in payroll)</option><option value="inactive">Inactive</option></select></div>
      </div>
      <label className="flex items-start gap-2 rounded-lg border p-3 text-sm"><input type="checkbox" className="mt-0.5" checked={editing.commissionEligible} onChange={(event) => setEditing({ ...editing, commissionEligible: event.target.checked })} /><span><strong>Earns commissions</strong><span className="block text-xs text-muted-foreground">MAS and other sales roles: pending Commissions records (net of Fidelity) are added to their pay.</span></span></label>
      <div className="space-y-2"><Label>Notes</Label><Input maxLength={200} value={editing.notes} onChange={(event) => setEditing({ ...editing, notes: event.target.value })} /></div>
      <div className="flex gap-2"><Button type="submit" disabled={busy}>Save pay setup</Button><Button type="button" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button></div>
    </form>
                </InlineRow>}
                </Fragment>;
              })}
              {!employees.length && <tr><td colSpan={7} className="p-8 text-center text-muted-foreground">No active employees match.</td></tr>}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  </div>;
}

/** Where a Company program deduction stands with its Collection, on the payroll itself (owner, December 4, 2026). */
function DeductionLink({ link, paid }: { link?: { orNumber: string; linkedBy: string; linkedAt: string }; paid: boolean }) {
  if (link) return <span className="block text-xs font-medium text-emerald-700 dark:text-emerald-400">Linked to OR {link.orNumber}{link.linkedBy ? ` by ${link.linkedBy}` : ""}{link.linkedAt ? ` · ${showDate(link.linkedAt)}` : ""}</span>;
  return <span className="block text-xs text-amber-700 dark:text-amber-400">{paid ? "Waiting for a Collection: link its OR on the Payroll page" : "Linked to its Collection once this payroll is paid"}</span>;
}

/** The payroll register of a run, every employee and every adjustment, for PDF, CSV and Print (lib/export-table.ts). */
function payrollRegister(run: Run, lines: PayrollLine[], adjustments: Adjustment[], links: Record<string, { orNumber: string }>): ExportTable {
  const rows = lines.map((line) => ({ line, total: lineTotals(line, adjustments) }));
  const sum = (pick: (row: (typeof rows)[number]) => number) => Math.round(rows.reduce((total, row) => total + pick(row), 0) * 100) / 100;
  const nameOf = (id: string) => lines.find((line) => line.employeeId === id)?.employeeName ?? id;
  return {
    title: "Payroll Register", fileName: `payroll-${run.periodFrom}-to-${run.periodTo}`,
    meta: [["Pay period", `${showDate(run.periodFrom)} to ${showDate(run.periodTo)}`], ["Payroll", run.id], ["Pay date", run.payDate ? showDate(run.payDate) : "-"], ["Status", run.status],
      ["Prepared by", run.preparedByName || "-"], ["Approved by", run.approvedByName || "-"], ...(run.status === "Paid" ? [["Paid from", `${run.cashAccount}${run.paymentReference ? ` (ref ${run.paymentReference})` : ""}`] as [string, string]] : [])],
    sections: [{
      heading: `Employees (${lines.length})`,
      columns: [{ label: "Employee", width: 2.2 }, { label: "Days", format: "number", width: 0.6 }, { label: "Base pay", format: "money" }, { label: "Overtime", format: "money" }, { label: "Late / UT", format: "money" },
        { label: "Absences", format: "money" }, { label: "Commission", format: "money" }, { label: "Additions", format: "money" }, { label: "Deductions", format: "money" }, { label: "Net pay", format: "money", width: 1.2 }],
      rows: rows.map(({ line, total }) => [line.employeeName, line.daysPaid, line.basePay, line.overtimePay, -(line.lateDeduction + line.undertimeDeduction), -line.absenceDeduction, line.commission, total.additions, -total.adjustmentDeductions, total.net]),
      totals: ["TOTAL", "", sum((row) => row.line.basePay), sum((row) => row.line.overtimePay), -sum((row) => row.line.lateDeduction + row.line.undertimeDeduction), -sum((row) => row.line.absenceDeduction), sum((row) => row.line.commission), sum((row) => row.total.additions), -sum((row) => row.total.adjustmentDeductions), sum((row) => row.total.net)],
    }, {
      heading: `Adjustments (${adjustments.length})`, empty: "No additions or deductions.",
      columns: [{ label: "Employee", width: 1.8 }, { label: "Type", width: 0.8 }, { label: "Category", width: 1.4 }, { label: "Reason", width: 2.6 }, { label: "Amount", format: "money" }],
      rows: adjustments.map((item) => [nameOf(item.employeeId), item.kind, item.category, `${item.reason}${item.category === COMPANY_PROGRAM_CATEGORY && links[item.id] ? ` (OR ${links[item.id].orNumber})` : ""}`, item.kind === "Addition" ? item.amount : -item.amount]),
    }],
    signatures: ["Prepared by", "Checked by", "Approved by"],
  };
}

/**
 * Collections paid by Salary deduction that no Company program deduction is linked to (owner, December 4, 2026): encoded
 * but not yet matched to a paid payroll, or deducted outside the payroll. Filter by the date encoded; PDF, CSV, Print.
 */
function SalaryCollections({ collections }: { collections: SalaryCollection[] }) {
  const [from, setFrom] = useState(""), [to, setTo] = useState(""), [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const shown = collections.filter((item) => (!from || item.encodedOn >= from) && (!to || item.encodedOn <= to) && (!query || `${item.memberName} ${item.orNumber} ${item.program} ${item.branch}`.toLowerCase().includes(query)));
  const total = Math.round(shown.reduce((sum, item) => sum + item.amount, 0) * 100) / 100;
  if (!collections.length) return null;
  return <Card>
    <CardHeader className="pb-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle className="flex items-center gap-2 text-base"><Wallet className="size-4 text-primary" />Salary deduction Collections without a payroll deduction ({shown.length})</CardTitle>
        <ExportButtons disabled={!shown.length} build={() => ({
          title: "Salary deduction Collections without a payroll deduction", fileName: `salary-deduction-collections-${manilaToday()}`,
          meta: [["Encoded", from || to ? `${from ? showDate(from) : "start"} to ${to ? showDate(to) : "today"}` : "All dates"], ["Total", formatPeso(total)]],
          sections: [{ columns: [{ label: "Member (employee)", width: 2 }, { label: "Program", width: 1.6 }, { label: "OR", width: 0.9 }, { label: "OR date" }, { label: "Encoded" }, { label: "Branch" }, { label: "Encoded by", width: 1.3 }, { label: "Slip", width: 1.1 }, { label: "Amount", format: "money" }],
            rows: shown.map((item) => [item.memberName, item.program, item.orNumber, item.orDate, item.encodedOn, item.branch, item.encodedBy, item.remittanceStatus, item.amount]),
            totals: ["TOTAL", "", "", "", "", "", "", "", total] }],
        })} />
      </div>
      <p className="text-xs text-muted-foreground">Paid by Salary deduction on Collections, but no Company program deduction on a paid payroll is linked to them yet. Add the deduction to the payroll and link the OR above, or check them against a payroll done outside the system.</p>
    </CardHeader>
    <CardContent className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <Input className="h-9 min-w-56 flex-1" placeholder="Search member, OR, program, branch" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search" />
        <label className="flex items-center gap-1 text-sm text-muted-foreground">Encoded<Input type="date" className="h-9 w-auto" value={from} onChange={(event) => setFrom(event.target.value)} aria-label="Encoded from" />to<Input type="date" className="h-9 w-auto" value={to} onChange={(event) => setTo(event.target.value)} aria-label="Encoded to" /></label>
      </div>
      <div className="overflow-x-auto rounded-lg border"><table className="w-full min-w-[860px] text-sm">
        <thead className="bg-muted/50 text-left"><tr>{["Member (employee)", "Program", "OR", "Encoded", "Encoded by", "Slip", "Amount"].map((header) => <th key={header} className="p-2.5">{header}</th>)}</tr></thead>
        <tbody>{shown.map((item) => <tr key={item.collectionId} className="border-t">
          <td className="p-2.5 font-medium">{item.memberName}<div className="text-xs text-muted-foreground">{item.branch}</div></td>
          <td className="p-2.5">{item.program}</td>
          <td className="p-2.5">{item.orNumber}<div className="text-xs text-muted-foreground">{item.orDate ? showDate(item.orDate) : ""}</div></td>
          <td className="p-2.5">{showDate(item.encodedOn)}</td>
          <td className="p-2.5">{item.encodedBy}</td>
          <td className="p-2.5"><StatusBadge status={item.remittanceStatus || "—"} /></td>
          <td className="p-2.5 tabular-nums">{formatPeso(item.amount)}</td>
        </tr>)}
          {!shown.length && <tr><td colSpan={7} className="p-6 text-center text-muted-foreground">None match.</td></tr>}</tbody>
        {shown.length > 0 && <tfoot><tr className="border-t font-semibold"><td className="p-2.5" colSpan={6}>Total</td><td className="p-2.5 tabular-nums">{formatPeso(total)}</td></tr></tfoot>}
      </table></div>
    </CardContent>
  </Card>;
}
