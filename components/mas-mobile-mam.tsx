"use client";

import { useState } from "react";
import { AlertTriangle, CheckCircle2, Circle, MapPin, Search, SlidersHorizontal, X } from "lucide-react";

import { mamStatusClass } from "@/components/mam-status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ACCOUNT_STATUSES } from "@/lib/account-rules";
import { formatDate as showDate, formatMonth } from "@/lib/date-format";
import { monthsLabel } from "@/lib/mas-collection";
import { masMonthList } from "@/lib/mas-month";
import { formatPeso } from "@/lib/money";

type Row = Parameters<typeof masMonthList>[0][number] & { programId: string; branch: string; address?: string };
type Filters = { branch: string; program: string; statuses: string[] };
const NO_FILTERS: Filters = { branch: "", program: "", statuses: [] };

const LINE = {
  paid: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  owing: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  urgent: "bg-rose-500/10 text-rose-700 dark:text-rose-400",
  none: "bg-muted text-muted-foreground",
  review: "bg-destructive/10 text-destructive",
} as const;
const EDGE = { paid: "border-l-emerald-500", owing: "border-l-amber-500", urgent: "border-l-rose-500", none: "border-l-border", review: "border-l-destructive" } as const;

/**
 * The MAS's MAM on a phone (owner, December 10, 2026, from the mobile mockup): one month at a time, filtered by branch,
 * month, program and status, with To collect / Collected / All tabs. Each member shows whether they were collected in
 * the month (amount, OR, date) or what is still to collect. Tapping a member opens their payment card.
 */
export function MasMobileMam<T extends Row>({ rows, today, month, busy, onMonth, onOpen }: {
  rows: T[]; today: string; month: string; busy: boolean; onMonth: (month: string) => void; onOpen: (row: T) => void;
}) {
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [draft, setDraft] = useState<Filters & { month: string }>({ ...NO_FILTERS, month });
  const [sheet, setSheet] = useState(false);
  const [tab, setTab] = useState<"owe" | "paid" | "all">("owe");
  const [search, setSearch] = useState("");

  const branches = [...new Set(rows.map((row) => row.branch).filter(Boolean))].sort();
  const programs = [...new Map(rows.map((row) => [row.programId, row.programName])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const query = search.trim().toLowerCase();
  const shown = rows.filter((row) => (!filters.branch || row.branch === filters.branch) && (!filters.program || row.programId === filters.program)
    && (!query || `${row.memberName} ${row.memberNumber} ${row.address ?? ""}`.toLowerCase().includes(query)));
  // Status is the member's status in the chosen month (today's for this month), so it filters after the month is worked out.
  const statusOk = (item: ReturnType<typeof masMonthList<T>>["items"][number]) => !filters.statuses.length || filters.statuses.includes(item.status);
  const matching = filters.statuses.length ? new Set(masMonthList(shown, month, today).items.filter(statusOk).map((item) => item.row.id)) : null;
  const list = masMonthList(matching ? shown.filter((row) => matching.has(row.id)) : shown, month, today);
  const { owing, collected } = list;
  const everyone = [...owing, ...collected.filter((item) => item.toCollect <= 0), ...list.items.filter((item) => item.toCollect <= 0 && !item.collected)];
  const items = tab === "owe" ? owing : tab === "paid" ? collected : everyone;
  const thisMonth = month === today.slice(0, 7), past = month < today.slice(0, 7);
  const filtered = Boolean(filters.branch || filters.program || filters.statuses.length);
  const pct = list.due ? Math.round(list.done / list.due * 100) : 0;
  const programName = programs.find(([id]) => id === filters.program)?.[1];

  function openSheet() { setDraft({ ...filters, month }); setSheet(true); }
  function apply() {
    setFilters({ branch: draft.branch, program: draft.program, statuses: draft.statuses });
    if (draft.month && draft.month !== month) onMonth(draft.month);
    setSheet(false);
  }

  return <div className="space-y-3">
    <div className="rounded-3xl bg-primary p-4 text-primary-foreground">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h1 className="text-xl font-black">My MAM</h1>
          <p className="text-xs opacity-85">{formatMonth(month)} · as of {showDate(today)}</p>
        </div>
        {busy && <span className="text-xs opacity-85">Loading…</span>}
      </div>
      <div className="mt-3 flex gap-2">
        <div className="relative flex-1">
          <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, PH#, address" className="bg-background pl-8 text-foreground" />
        </div>
        <Button type="button" variant="secondary" onClick={openSheet} className="relative shrink-0">
          <SlidersHorizontal className="mr-1 h-4 w-4" /> Filter
          {(filtered || !thisMonth) && <span className="absolute right-1 top-1 h-2 w-2 rounded-full bg-amber-400" />}
        </Button>
      </div>
    </div>

    <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1 text-xs">
      {[["Month", formatMonth(month)], ["Branch", filters.branch || "All"], ["Program", programName || "All"], ["Status", filters.statuses.join(", ") || "All"]].map(([label, value]) =>
        <button key={label} type="button" onClick={openSheet} className="shrink-0 rounded-full border bg-card px-2.5 py-1 text-muted-foreground">{label} <b className="text-foreground">{value}</b></button>)}
    </div>

    <div className="grid grid-cols-2 gap-2">
      <div className="rounded-2xl border border-amber-200 bg-amber-500/10 p-3">
        <p className="text-[11px] uppercase tracking-wide text-muted-foreground">{thisMonth ? "Still to collect" : past ? "Not collected" : "Due"}</p>
        <p className="text-xl font-bold text-amber-700 tabular-nums dark:text-amber-400">{formatPeso(list.toCollect)}</p>
        <p className="text-[11px] text-muted-foreground">{list.owing.length} member{list.owing.length === 1 ? "" : "s"}{list.closeToForfeit ? ` · ${list.closeToForfeit} forfeit soon` : ""}</p>
      </div>
      <div className="rounded-2xl border border-emerald-200 bg-emerald-500/10 p-3">
        <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Collected in {formatMonth(month).slice(0, 3)}</p>
        <p className="text-xl font-bold text-emerald-700 tabular-nums dark:text-emerald-400">{formatPeso(list.collectedTotal)}</p>
        <p className="text-[11px] text-muted-foreground">{list.collected.length} member{list.collected.length === 1 ? "" : "s"} paid</p>
      </div>
      <div className="col-span-2 rounded-2xl border bg-card p-3">
        <div className="flex justify-between text-xs"><span className="uppercase tracking-wide text-muted-foreground">{formatMonth(month)} progress</span><b>{list.done} of {list.due} members done ({pct}%)</b></div>
        <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted"><div className="h-full rounded-full bg-emerald-500" style={{ width: `${pct}%` }} /></div>
      </div>
    </div>

    <div className="flex rounded-2xl bg-muted p-1">
      {([["owe", "To collect", owing.length], ["paid", "Collected", collected.length], ["all", "All", everyone.length]] as const).map(([key, label, count]) =>
        <button key={key} type="button" onClick={() => setTab(key)} className={`flex-1 rounded-xl px-1 py-2 text-sm font-semibold ${tab === key ? "bg-card text-primary shadow-sm" : "text-muted-foreground"}`}>
          {label} <span className="ml-0.5 rounded-full bg-background/70 px-1.5 text-[11px]">{count}</span>
        </button>)}
    </div>

    {items.length ? <ul className="space-y-2">
      {items.map((item) => <li key={item.row.id}>
        <button type="button" onClick={() => onOpen(item.row)} className={`w-full rounded-2xl border border-l-4 bg-card p-3 text-left ${EDGE[tab === "paid" ? "paid" : item.kind]}`}>
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate font-semibold">{item.row.memberName}</p>
              <p className="truncate text-xs text-muted-foreground">{item.row.memberNumber} · {item.row.programName} · {item.row.branch}</p>
            </div>
            {item.status && <Badge className={`shrink-0 border font-mono text-[10px] ${mamStatusClass(item.status)}`}>{item.status}</Badge>}
          </div>
          {item.row.address && <p className="mt-1 flex items-start gap-1 text-xs text-muted-foreground"><MapPin className="mt-0.5 h-3 w-3 shrink-0" />{item.row.address}</p>}
          {item.receipts.map((receipt) => <div key={receipt.id} className={`mt-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm ${LINE.paid}`}>
            <span className="flex items-start gap-1.5"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /><span>Collected · OR {receipt.orNumber}<br /><small>{showDate(receipt.orDate)}</small></span></span>
            <b className="tabular-nums">{formatPeso(receipt.amount)}</b>
          </div>)}
          {item.error ? <p className={`mt-2 rounded-xl px-3 py-2 text-sm ${LINE.review}`}>Needs review: {item.error}</p>
            : item.toCollect > 0 ? <div className={`mt-2 flex items-center justify-between gap-2 rounded-xl px-3 py-2 text-sm ${LINE[item.kind === "urgent" ? "urgent" : "owing"]}`}>
              <span className="flex items-start gap-1.5">
                {item.kind === "urgent" ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> : <Circle className="mt-0.5 h-3 w-3 shrink-0 fill-current" />}
                <span>
                  {thisMonth ? (item.receipts.length ? "Still to collect" : "To collect") : past ? "Not collected" : "Due"}{item.months ? ` · ${item.months} month${item.months === 1 ? "" : "s"}` : ""}
                  <br /><small>{item.kind === "urgent" ? `Forfeits ${showDate(item.forfeitsOn)}${item.daysToForfeit > 0 ? ` (in ${item.daysToForfeit} day${item.daysToForfeit === 1 ? "" : "s"})` : ""}` : item.from ? monthsLabel(item.from, item.to) : formatMonth(month)}{item.waiverNeeded ? " · waiver needed" : ""}</small>
                </span>
              </span>
              <b className="tabular-nums">{formatPeso(item.toCollect)}</b>
            </div>
            : !item.receipts.length && <p className={`mt-2 rounded-xl px-3 py-2 text-sm ${LINE.none}`}>
              {item.status === "ADV" ? "Paid ahead, nothing due" : item.status === "Fully Paid" ? "Fully paid, nothing due" : item.status === "Forfeited" ? "Forfeited, needs reactivation" : "Nothing due this month"}
            </p>}
          <p className="mt-1.5 text-xs text-muted-foreground">Last paid: {item.lastPaid ? `${showDate(item.lastPaid)}${item.lastOr ? ` (OR ${item.lastOr})` : ""}` : "no payment yet"}</p>
        </button>
      </li>)}
    </ul> : <p className="rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">
      {busy ? "Loading…" : tab === "owe" ? `Nothing left to collect for ${formatMonth(month)}.` : tab === "paid" ? `No members collected in ${formatMonth(month)} yet.` : "No members match these filters."}
    </p>}

    {sheet && <div className="fixed inset-0 z-50 bg-black/45" onClick={() => setSheet(false)}>
      <div role="dialog" aria-modal="true" aria-label="Filter members" className="absolute inset-x-0 bottom-0 max-h-[85vh] overflow-y-auto rounded-t-3xl bg-background p-5 pb-8 animate-in slide-in-from-bottom duration-200" onClick={(e) => e.stopPropagation()}>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-lg font-bold">Filter members</h2>
          <Button type="button" size="icon" variant="ghost" onClick={() => setSheet(false)} aria-label="Close"><X className="h-4 w-4" /></Button>
        </div>
        <div className="space-y-4">
          <label className="block space-y-1"><span className="text-xs font-semibold text-muted-foreground">Branch</span>
            <select className="h-10 w-full rounded-xl border bg-background px-3 text-sm" value={draft.branch} onChange={(e) => setDraft({ ...draft, branch: e.target.value })}>
              <option value="">All my branches</option>
              {branches.map((branch) => <option key={branch}>{branch}</option>)}
            </select>
          </label>
          <label className="block space-y-1"><span className="text-xs font-semibold text-muted-foreground">Month</span>
            <Input type="month" className="h-10 rounded-xl" value={draft.month} onChange={(e) => setDraft({ ...draft, month: e.target.value })} />
          </label>
          <label className="block space-y-1"><span className="text-xs font-semibold text-muted-foreground">Program</span>
            <select className="h-10 w-full rounded-xl border bg-background px-3 text-sm" value={draft.program} onChange={(e) => setDraft({ ...draft, program: e.target.value })}>
              <option value="">All programs</option>
              {programs.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <div className="space-y-1"><span className="text-xs font-semibold text-muted-foreground">Status (tap one or more)</span>
            <div className="flex flex-wrap gap-1.5">
              {ACCOUNT_STATUSES.map((status) => { const on = draft.statuses.includes(status); return <button key={status} type="button"
                onClick={() => setDraft({ ...draft, statuses: on ? draft.statuses.filter((item) => item !== status) : [...draft.statuses, status] })}
                className={`rounded-full border px-3 py-1.5 text-xs font-semibold ${on ? "border-primary bg-primary text-primary-foreground" : "bg-background text-muted-foreground"}`}>{status}</button>; })}
            </div>
          </div>
          <div className="flex gap-2 pt-1">
            <Button type="button" variant="outline" className="flex-1" onClick={() => setDraft({ ...NO_FILTERS, month: today.slice(0, 7) })}>Reset</Button>
            <Button type="button" className="flex-1" onClick={apply}>Show members</Button>
          </div>
        </div>
      </div>
    </div>}
  </div>;
}
