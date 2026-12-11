"use client";

import { Fragment, useCallback, useEffect, useState } from "react";
import { Columns3, RefreshCw } from "lucide-react";

import { ExportButtons } from "@/components/export-buttons";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { parseJsonResponse } from "@/lib/api-response";
import type { ColumnarGroup, ColumnarKind } from "@/lib/columnar-rules";
import { formatDate as showDate } from "@/lib/date-format";
import type { ExportColumn, ExportSection, ExportTable } from "@/lib/export-table";
import { formatPeso } from "@/lib/money";
import { useLiveRefresh } from "@/lib/use-live-refresh";

type Totals = { accounts: number; amount: number; incentive: number; net: number; fidelity: number; remit: number };
type Data = {
  success: boolean; message?: string; everyBranch: boolean; today: string; kind: ColumnarKind; from: string; to: string; branch: string;
  branches: string[]; masNames: string[]; groups: ColumnarGroup[]; totals: Totals;
};

const field = "h-9 rounded-md border bg-background px-3 text-sm";
const money = (value: number) => value ? value.toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : "";
const percent = (value: number) => value ? `${Number.isInteger(value) ? value : value.toFixed(2)}%` : "";
const KIND_LABEL: Record<ColumnarKind, string> = { collections: "Collections", sales: "New Sales" };

/**
 * Columnar (owner, December 4, 2026; lib/columnar.ts): New Sales and Collections on their own tabs, by date encoded
 * (a range), grouped by MAS. Collections: member, OR no., date, program, month of, NOP, amount, %, incentive, net; after
 * each MAS its Fidelity and what it remitted. New Sales (owner, December 11, 2026): MAS, member, address, application no.,
 * claimant / beneficiary, program, amount, contact no., DOI, with each MAS's subtotal. Entry Clerks see their branches;
 * Administrators and Finance every branch.
 */
const SALES_COLUMNS = ["MAS", "Member", "Address", "Application #", "Claimant / Beneficiary", "Program", "Amount", "Contact #", "DOI"] as const;
export default function ColumnarPage() {
  const [kind, setKind] = useState<ColumnarKind>("collections");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [branch, setBranch] = useState("");
  const [mas, setMas] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const query = new URLSearchParams({ kind, ...(from ? { from } : {}), ...(to ? { to } : {}), ...(branch ? { branch } : {}), ...(mas ? { mas } : {}) });
      const response = await fetch(`/api/columnar?${query}`, { cache: "no-store" });
      const result = await parseJsonResponse<Data>(response);
      if (!response.ok || !result.success) { setError(result.message || "Unable to load the Columnar."); return; }
      setError(""); setData(result);
      if (!from) setFrom(result.from);
      if (!to) setTo(result.to);
    } finally { setLoading(false); }
  }, [kind, from, to, branch, mas]);
  // eslint-disable-next-line react-hooks/set-state-in-effect -- loads when the filters change; loading state is set inside
  useEffect(() => { void load(); }, [load]);
  useLiveRefresh(kind === "sales" ? ["sales", "remittances"] : ["collections", "remittances"], load);

  const period = data ? (data.from === data.to ? showDate(data.from) : `${showDate(data.from)} to ${showDate(data.to)}`) : "";
  const showBranch = Boolean(data && !data.branch && (data.everyBranch || data.branches.length > 1));

  function exportTable(): ExportTable {
    const report = data!;
    if (report.kind === "sales") return exportSales(report);
    const columns: ExportColumn[] = [
      { label: "#", format: "number", width: 0.4 }, { label: "Member", width: 2 }, { label: kind === "sales" ? "OR / App. no." : "OR no.", width: 0.9 }, { label: "Date", width: 0.9 },
      ...(showBranch ? [{ label: "Branch", width: 0.9 }] : []), { label: "Plan / Program", width: 1.6 }, { label: "Month of", width: 1 }, { label: "NOP", width: 0.6 },
      { label: "Amount", format: "money" }, { label: "%", width: 0.6, align: "right" }, { label: "Inc.", format: "money" }, { label: "Net", format: "money" },
    ];
    const blank = (count: number) => Array.from({ length: count }, () => "");
    const lead = showBranch ? 7 : 6;
    const sections: ExportSection[] = report.groups.map((group) => ({
      heading: `${group.mas} (${group.totals.accounts})`, columns,
      rows: [
        ...group.rows.map((row, index) => [index + 1, row.memberName, row.orNumber, row.date, ...(showBranch ? [row.branch] : []), row.program, row.monthOf, row.nop, row.amount, percent(row.percent), row.incentive, row.net]),
        ["", "Subtotal", ...blank(lead - 1), group.totals.amount, "", group.totals.incentive, group.totals.net],
        ["", "Fidelity", ...blank(lead - 1), "", "", "", group.fidelity],
      ],
      totals: ["", "Total remitted", ...blank(lead - 1), "", "", "", group.totals.remit],
    }));
    sections.push({
      heading: "Summary by MAS", empty: "Nothing remitted in this period.",
      columns: [{ label: "MAS", width: 2 }, { label: "Accounts", format: "number" }, { label: "Amount", format: "money" }, { label: "Inc.", format: "money" }, { label: "Net", format: "money" }, { label: "Fidelity", format: "money" }, { label: "Total remitted", format: "money" }],
      rows: report.groups.map((group) => [group.mas, group.totals.accounts, group.totals.amount, group.totals.incentive, group.totals.net, group.fidelity, group.totals.remit]),
      totals: ["TOTAL", report.totals.accounts, report.totals.amount, report.totals.incentive, report.totals.net, report.totals.fidelity, report.totals.remit],
    });
    return {
      title: `Columnar: ${KIND_LABEL[kind]}`, fileName: `columnar-${kind}-${report.from}-to-${report.to}${report.branch ? `-${report.branch.replace(/\W+/g, "-").toLowerCase()}` : ""}`, landscape: true,
      meta: [["Date encoded", period], ["Branch", report.branch || (report.everyBranch ? "All branches" : "All my branches")], ...(mas ? [["MAS", mas] as [string, string]] : [])],
      sections, signatures: ["Prepared by", "Checked by"],
    };
  }

  function exportSales(report: Data): ExportTable {
    const columns: ExportColumn[] = [
      { label: "MAS", width: 1.5 }, ...(showBranch ? [{ label: "Branch", width: 0.9 }] : []), { label: "Member", width: 1.6 }, { label: "Address", width: 2 }, { label: "Application #", width: 0.9 },
      { label: "Claimant / Beneficiary", width: 1.6 }, { label: "Program", width: 1.2 }, { label: "Amount", format: "money" }, { label: "Contact #", width: 1 }, { label: "DOI", width: 0.9 },
    ];
    const blank = (count: number) => Array.from({ length: count }, () => "");
    const lead = showBranch ? 7 : 6;
    return {
      title: "Columnar: New Sales", fileName: `columnar-sales-${report.from}-to-${report.to}${report.branch ? `-${report.branch.replace(/\W+/g, "-").toLowerCase()}` : ""}`, landscape: true,
      meta: [["Date encoded", period], ["Branch", report.branch || (report.everyBranch ? "All branches" : "All my branches")], ...(mas ? [["MAS", mas] as [string, string]] : [])],
      sections: [{
        heading: "New Sales", columns,
        rows: report.groups.flatMap((group) => [
          ...group.rows.map((row) => [row.mas ?? group.mas, ...(showBranch ? [row.branch] : []), row.memberName, row.address ?? "", row.applicationNumber ?? "", row.claimant ?? "", row.program, row.amount, row.contact ?? "", row.doi ? showDate(row.doi) : ""]),
          [`Subtotal ${group.mas} (${group.totals.accounts})`, ...blank(lead - 1), group.totals.amount, "", ""],
        ]),
        totals: [`TOTAL (${report.totals.accounts})`, ...blank(lead - 1), report.totals.amount, "", ""],
      }],
      signatures: ["Prepared by", "Checked by"],
    };
  }

  return <section className="mx-auto max-w-7xl space-y-6">
    <header className="flex flex-col gap-3 rounded-3xl page-hero p-5 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex items-start gap-3">
        <div className="rounded-xl bg-violet-95 p-3 text-violet-40"><Columns3 className="size-6" /></div>
        <div>
          <h1 className="text-2xl font-bold">Columnar</h1>
          <p className="text-sm text-violet-30/80">{KIND_LABEL[kind]} by date encoded, grouped by MAS, with each MAS&apos;s Fidelity and what it remitted.{data && !data.everyBranch ? " Every entry of your branches." : ""}</p>
        </div>
      </div>
      <Button type="button" variant="outline" onClick={() => void load()} disabled={loading}><RefreshCw className={`mr-2 size-4 ${loading ? "animate-spin" : ""}`} />Refresh</Button>
    </header>

    <div className="inline-flex rounded-lg border bg-background p-0.5" role="tablist" aria-label="Kind">
      {(["collections", "sales"] as const).map((option) => <button key={option} type="button" role="tab" aria-selected={kind === option}
        className={`rounded-md px-4 py-1.5 text-sm font-medium transition-colors ${kind === option ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
        onClick={() => { setKind(option); setMas(""); }}>{KIND_LABEL[option]}</button>)}
    </div>

    <Card>
      <CardHeader className="gap-3">
        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-1 text-sm">Encoded from<Input type="date" className="h-9" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} /></label>
          <label className="space-y-1 text-sm">to<Input type="date" className="h-9" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} /></label>
          {data && (data.everyBranch || data.branches.length > 1) && <label className="space-y-1 text-sm">Branch<select className={`${field} block w-full`} value={branch} onChange={(event) => { setBranch(event.target.value); setMas(""); }}>
            <option value="">{data.everyBranch ? "All branches" : "All my branches"}</option>{data.branches.map((name) => <option key={name}>{name}</option>)}</select></label>}
          {data && <label className="space-y-1 text-sm">MAS<select className={`${field} block w-full`} value={mas} onChange={(event) => setMas(event.target.value)}>
            <option value="">All MAS</option>{[...new Set([...data.masNames, ...(mas ? [mas] : [])])].map((name) => <option key={name}>{name}</option>)}</select></label>}
          <ExportButtons className="ml-auto" disabled={!data || !data.groups.length} build={exportTable} />
        </div>
        {error && <p role="alert" className="rounded-lg border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200">{error}</p>}
      </CardHeader>
      <CardContent>
        {!data ? <p className="py-6 text-sm text-muted-foreground">Loading...</p> : data.kind === "sales" ? <SalesTable data={data} showBranch={showBranch} period={period} /> : <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[1080px] text-sm">
            <thead className="bg-muted/50 text-left"><tr>
              {["#", "Member", kind === "sales" ? "OR / App. no." : "OR no.", "Date", ...(showBranch ? ["Branch"] : []), "Plan / Program", "Month of", "NOP"].map((label) => <th key={label} className="p-2.5">{label}</th>)}
              {["Amount", "%", "Inc.", "Net"].map((label) => <th key={label} className="p-2.5 text-right">{label}</th>)}
            </tr></thead>
            <tbody>
              {data.groups.map((group) => {
                const span = showBranch ? 8 : 7;
                return <Fragment key={group.mas}>
                  <tr className="border-t bg-primary/5"><td colSpan={span + 4} className="p-2.5 font-bold">{group.mas} <span className="font-normal text-muted-foreground">({group.totals.accounts} {group.totals.accounts === 1 ? "entry" : "entries"})</span></td></tr>
                  {group.rows.map((row, index) => <tr key={row.id} className="border-t">
                    <td className="p-2.5 text-muted-foreground">{index + 1}</td>
                    <td className="p-2.5"><span className="font-medium">{row.memberName}</span><span className="block text-xs text-muted-foreground">{row.memberNumber}{row.note ? ` · ${row.note}` : ""}</span></td>
                    <td className="p-2.5">{row.orNumber}</td>
                    <td className="p-2.5 whitespace-nowrap">{row.date ? showDate(row.date) : ""}</td>
                    {showBranch && <td className="p-2.5">{row.branch}</td>}
                    <td className="p-2.5">{row.program}</td>
                    <td className="p-2.5">{row.monthOf}</td>
                    <td className="p-2.5">{row.nop}</td>
                    <td className="p-2.5 text-right tabular-nums">{money(row.amount)}</td>
                    <td className="p-2.5 text-right tabular-nums">{percent(row.percent)}</td>
                    <td className="p-2.5 text-right tabular-nums">{money(row.incentive)}</td>
                    <td className="p-2.5 text-right tabular-nums">{money(row.net)}</td>
                  </tr>)}
                  <tr className="border-t font-semibold"><td colSpan={span} className="p-2.5 text-right">Subtotal</td><td className="p-2.5 text-right tabular-nums">{money(group.totals.amount)}</td><td /><td className="p-2.5 text-right tabular-nums">{money(group.totals.incentive)}</td><td className="p-2.5 text-right tabular-nums">{money(group.totals.net)}</td></tr>
                  <tr className="border-t"><td colSpan={span} className="p-2.5 text-right font-semibold">Fidelity</td><td colSpan={3} /><td className="p-2.5 text-right tabular-nums">{money(group.fidelity) || "0.00"}</td></tr>
                  <tr className="border-t bg-muted/40 font-bold"><td colSpan={span} className="p-2.5 text-right">Total remitted (net + Fidelity)</td><td colSpan={3} /><td className="p-2.5 text-right tabular-nums">{money(group.totals.remit)}</td></tr>
                </Fragment>;
              })}
              {!data.groups.length && <tr><td colSpan={showBranch ? 12 : 11} className="p-8 text-center text-muted-foreground">No {KIND_LABEL[kind].toLowerCase()} encoded {period ? `on ${period}` : "in this period"}.</td></tr>}
            </tbody>
            {data.groups.length > 0 && <tfoot><tr className="border-t-2 font-bold">
              <td colSpan={showBranch ? 8 : 7} className="p-2.5 text-right">GRAND TOTAL ({data.totals.accounts} entries · Fidelity {formatPeso(data.totals.fidelity)})</td>
              <td className="p-2.5 text-right tabular-nums">{money(data.totals.amount)}</td><td /><td className="p-2.5 text-right tabular-nums">{money(data.totals.incentive)}</td>
              <td className="p-2.5 text-right tabular-nums">{money(data.totals.remit)}</td>
            </tr></tfoot>}
          </table>
        </div>}
        {data && data.kind === "collections" && data.groups.length > 0 && <p className="mt-2 text-xs text-muted-foreground">Net = amount less the MAS&apos;s incentive (%). Fidelity is what each MAS handed in with these entries. The grand total&apos;s last column is net plus Fidelity.</p>}
      </CardContent>
    </Card>
  </section>;
}

/** New Sales (owner, December 11, 2026): one row per sale with its MAS, a subtotal after each MAS, and the grand total. */
function SalesTable({ data, showBranch, period }: { data: Data; showBranch: boolean; period: string }) {
  const lead = showBranch ? 7 : 6;
  return <div className="overflow-x-auto rounded-lg border">
    <table className="w-full min-w-[1080px] text-sm">
      <thead className="bg-muted/50 text-left"><tr>
        {SALES_COLUMNS.slice(0, 1).map((label) => <th key={label} className="p-2.5">{label}</th>)}
        {showBranch && <th className="p-2.5">Branch</th>}
        {SALES_COLUMNS.slice(1).map((label) => <th key={label} className={`p-2.5 ${label === "Amount" ? "text-right" : ""}`}>{label}</th>)}
      </tr></thead>
      <tbody>
        {data.groups.map((group) => <Fragment key={group.mas}>
          {group.rows.map((row) => <tr key={row.id} className="border-t align-top">
            <td className="p-2.5">{row.mas ?? group.mas}</td>
            {showBranch && <td className="p-2.5">{row.branch}</td>}
            <td className="p-2.5"><span className="font-medium">{row.memberName}</span><span className="block text-xs text-muted-foreground">{row.memberNumber}{row.note ? ` · ${row.note}` : ""}</span></td>
            <td className="p-2.5">{row.address}</td>
            <td className="p-2.5">{row.applicationNumber}</td>
            <td className="p-2.5">{row.claimant}</td>
            <td className="p-2.5">{row.program}</td>
            <td className="p-2.5 text-right tabular-nums">{money(row.amount)}</td>
            <td className="p-2.5 whitespace-nowrap">{row.contact}</td>
            <td className="p-2.5 whitespace-nowrap">{row.doi ? showDate(row.doi) : ""}</td>
          </tr>)}
          <tr className="border-t bg-muted/40 font-semibold"><td colSpan={lead} className="p-2.5 text-right">Subtotal {group.mas} ({group.totals.accounts} {group.totals.accounts === 1 ? "sale" : "sales"})</td><td className="p-2.5 text-right tabular-nums">{money(group.totals.amount)}</td><td colSpan={2} /></tr>
        </Fragment>)}
        {!data.groups.length && <tr><td colSpan={lead + 3} className="p-8 text-center text-muted-foreground">No new sales encoded {period ? `on ${period}` : "in this period"}.</td></tr>}
      </tbody>
      {data.groups.length > 0 && <tfoot><tr className="border-t-2 font-bold">
        <td colSpan={lead} className="p-2.5 text-right">GRAND TOTAL ({data.totals.accounts} sales)</td>
        <td className="p-2.5 text-right tabular-nums">{money(data.totals.amount)}</td><td colSpan={2} />
      </tr></tfoot>}
    </table>
  </div>;
}
