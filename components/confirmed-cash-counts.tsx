"use client";

import { Fragment, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, ClipboardCheck } from "lucide-react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { formatDate, formatDateTime } from "@/lib/date-format";
import { formatPeso } from "@/lib/money";

export type ConfirmedCount = { id: string; employeeName: string; branch: string; date: string; amount: number; decidedBy: string; decidedAt: string; decisionNote: string };

const manilaDay = (offset = 0) => {
  const day = new Date(Date.now() + offset * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(day);
};

/**
 * Cash counts confirmed by Finance (Remittances → Cash counts), summed by day, in Cash Transactions (owner, December 3,
 * 2026). A count is the cash a clerk held for a branch at the start of that day: a day's total is the cash held in the
 * branches that morning. It is a balance, so it is never added to the ledger's inflow, outflow or closing balance, and
 * days are not added together. Filtered by the page's branch and search, and by its own dates.
 */
export function ConfirmedCashCounts({ rows, branch, search }: { rows: ConfirmedCount[]; branch: string; search: string }) {
  const [from, setFrom] = useState(manilaDay(-30));
  const [to, setTo] = useState(manilaDay());
  const [open, setOpen] = useState<string[]>([]);
  const days = useMemo(() => {
    const term = search.trim().toLowerCase();
    const shown = rows.filter((row) => (!from || row.date >= from) && (!to || row.date <= to) && (!branch || row.branch === branch)
      && (!term || `${row.employeeName} ${row.branch} ${row.id} ${row.decidedBy} ${row.decisionNote}`.toLowerCase().includes(term)));
    const byDay = new Map<string, ConfirmedCount[]>();
    for (const row of shown) byDay.set(row.date, [...(byDay.get(row.date) ?? []), row]);
    return [...byDay.entries()].sort(([a], [b]) => b.localeCompare(a)).map(([date, items]) => ({ date, items, total: Math.round(items.reduce((sum, item) => sum + item.amount * 100, 0)) / 100 }));
  }, [rows, from, to, branch, search]);
  const toggle = (date: string) => setOpen((current) => current.includes(date) ? current.filter((item) => item !== date) : [...current, date]);

  return <Card className="rounded-3xl">
    <CardHeader>
      <CardTitle className="flex items-center gap-2"><ClipboardCheck className="size-5 text-violet-60" />Confirmed cash counts</CardTitle>
      <p className="text-sm text-muted-foreground">Cash each Entry Clerk counted at the start of a day and Finance confirmed in Remittances → Cash counts. A day&apos;s total is the cash held in the branches that morning. It is a balance, not money received, so it is not added to the ledger above or across days. The branch and search filters above apply here too.</p>
    </CardHeader>
    <CardContent className="space-y-4">
      <div className="flex flex-wrap items-end gap-3 text-sm">
        <label className="space-y-1"><span className="block text-xs text-muted-foreground">From</span><Input type="date" value={from} max={to || undefined} onChange={(event) => setFrom(event.target.value)} /></label>
        <label className="space-y-1"><span className="block text-xs text-muted-foreground">To</span><Input type="date" value={to} min={from || undefined} onChange={(event) => setTo(event.target.value)} /></label>
        {days.length > 0 && <p className="pb-2 text-muted-foreground">Latest day ({formatDate(days[0].date)}): <strong className="text-foreground">{formatPeso(days[0].total)}</strong> in {days[0].items.length} count{days[0].items.length === 1 ? "" : "s"}</p>}
      </div>
      <div className="overflow-x-auto rounded-xl border"><table className="w-full min-w-[640px] text-sm">
        <thead className="bg-violet-95/60 text-left text-xs uppercase text-violet-40"><tr>{["Start of", "Counts", "Total confirmed"].map((heading) => <th key={heading} className="p-3">{heading}</th>)}</tr></thead>
        <tbody>{days.map((day) => <Fragment key={day.date}>
          <tr className="cursor-pointer border-t hover:bg-muted/40" onClick={() => toggle(day.date)}>
            <td className="p-3 font-semibold"><span className="inline-flex items-center gap-1">{open.includes(day.date) ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}{formatDate(day.date)}</span></td>
            <td className="p-3">{day.items.length}</td>
            <td className="p-3 font-bold">{formatPeso(day.total)}</td>
          </tr>
          {open.includes(day.date) && day.items.map((item) => <tr key={item.id} className="border-t bg-muted/20 text-xs">
            <td className="p-3 pl-9">{item.employeeName}<span className="block font-mono text-muted-foreground">{item.id}</span></td>
            <td className="p-3">{item.branch}<span className="block text-muted-foreground">Confirmed by {item.decidedBy || "—"}{item.decidedAt ? ` · ${formatDateTime(item.decidedAt)}` : ""}</span>{item.decisionNote && <span className="block text-muted-foreground">Note: {item.decisionNote}</span>}</td>
            <td className="p-3 font-semibold">{formatPeso(item.amount)}</td>
          </tr>)}
        </Fragment>)}
        {!days.length && <tr><td colSpan={3} className="p-10 text-center text-muted-foreground">No confirmed cash count in these dates.</td></tr>}</tbody>
      </table></div>
    </CardContent>
  </Card>;
}
