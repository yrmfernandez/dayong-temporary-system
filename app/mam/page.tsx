"use client";

import { columnsOf, type ExportCell, type ExportTable } from "@/lib/export-table";
import { ExportButtons } from "@/components/export-buttons";
import { useEffect, useRef, useState } from "react";
import { paidInMonth } from "@/lib/mam-format";
import { mamQuotaTotals, type buildMamReport } from "@/lib/mam-report";

import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { SearchSelect } from "@/components/ui/search-select";
import {
  Printer,
  RefreshCw,
  Search,
  Filter,
  Users,
  Wallet,
  Target,
  TrendingUp,
  AlertTriangle,
  X,
  Calendar,
  Building2,
  FileText,
} from "lucide-react";
import { useLiveRefresh } from "@/lib/use-live-refresh";
import { formatDate as showDate } from "@/lib/date-format";
import { MamPrint } from "@/components/mam-print";
import { MamMemberCard } from "@/components/mam-member-card";
import { mamStatusClass } from "@/components/mam-status";
import { MasCollectionList } from "@/components/mas-collection-list";
import { formatMonth } from "@/lib/date-format";
import { monthlyPay } from "@/lib/program-payment-limit.mjs";
import { manilaToday } from "@/lib/manila-date";
import { formatPeso } from "@/lib/money";

type Report = ReturnType<typeof buildMamReport>;
type Row = Report["rows"][number];

const statuses = ["NS", "U", "ADV", "60D", "90D", "120D", "150D", "Fully Paid", "Forfeited"];

/** Sort choices; status and balance are the range's last month. */
const SORTS = {
  member: { label: "Member name", value: (r: Row) => r.memberName },
  number: { label: "PH#", value: (r: Row) => r.memberNumber },
  program: { label: "Program", value: (r: Row) => r.programName },
  doi: { label: "DOI", value: (r: Row) => r.doi },
  status: { label: "Status", value: (r: Row) => { const index = statuses.indexOf(r.periods.at(-1)?.state?.status ?? ""); return index < 0 ? statuses.length : index; } },
  balance: { label: "Balance", value: (r: Row) => r.periods.at(-1)?.state?.balance ?? 0 },
  collected: { label: "Collected in range", value: (r: Row) => r.periods.reduce((sum, period) => sum + period.collected, 0) },
} satisfies Record<string, { label: string; value: (r: Row) => string | number }>;
type SortKey = keyof typeof SORTS | "";

const monthLabel = (value: string) =>
  new Intl.DateTimeFormat("en-PH", { month: "short", year: "numeric", timeZone: "UTC" }).format(
    new Date(`${value}-01T00:00:00Z`)
  );


export default function MamPage() {
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [from, setFrom] = useState(() => manilaToday().slice(0, 7));
  const [to, setTo] = useState(() => manilaToday().slice(0, 7));
  const [branch, setBranch] = useState("");
  const [mas, setMas] = useState("");
  const [program, setProgram] = useState("");
  // Status range (owner, October 23, 2026): From and To in the order of `statuses`; either may be left open.
  const [statusFrom, setStatusFrom] = useState("");
  const [statusTo, setStatusTo] = useState("");
  // Sort by (owner, October 23, 2026): accounts within each MAS group, and the CSV, follow it.
  const [sortBy, setSortBy] = useState<SortKey>("");
  const [sortDescending, setSortDescending] = useState(false);
  const [search, setSearch] = useState("");
  // Branch first, then a MAS or employee assigned to it, then a member; only that slice is loaded.
  const [member, setMember] = useState("");
  const [choices, setChoices] = useState<{ branches: Array<{ id: string; name: string }>; staff: Array<{ employeeId: string; fullName: string; branchIds: string[] }>; ownMembersOnly: boolean } | null>(null);
  const [memberOptions, setMemberOptions] = useState<Array<{ id: string; number: string; name: string }>>([]);
  const [selected, setSelected] = useState<Row | null>(null);
  // Printed on the MAM sheet ("Printed … by").
  const [printedBy, setPrintedBy] = useState("");
  useEffect(() => {
    void fetch("/api/auth/session", { cache: "no-store" }).then((response) => response.json()).then((result) => { if (result?.success) setPrintedBy(result.user?.name ?? ""); }).catch(() => {});
  }, []);
  const pending = useRef<AbortController | null>(null);

  /** `live`: a live update; the open member detail stays open and shows the reloaded row. */
  async function load(sync = false, live = false) {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    if (!live) setSelected(null);
    try {
      if (!from || !to || from > to) throw new Error("Choose a valid From / To month range.");
      if (!branch && !choices?.ownMembersOnly) { setReport(null); return; }
      if (sync) {
        const response = await fetch("/api/mam", { method: "POST", signal: controller.signal });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || "Unable to sync statuses.");
      }
      const query = new URLSearchParams({ from, to, branch, mas, member });
      const response = await fetch(`/api/mam?${query}`, { cache: "no-store", signal: controller.signal });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to load MAM.");
      if (!controller.signal.aborted) { setReport(result); setProgram((current) => current && !result.rows.some((row: Row) => row.programId === current) ? "" : current); if (live) setSelected((current) => current && (result.rows.find((row: Row) => row.id === current.id) ?? current)); }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Unable to load MAM.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  // The branches and employees for the filters.
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/mam?options=1", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || "Unable to load MAM.");
        setChoices(result);
      })
      .catch((failure) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Unable to load MAM."); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, []);

  // The members of the chosen branch (and MAS) for the member dropdown.
  useEffect(() => {
    if (!branch) return;
    const controller = new AbortController();
    void fetch(`/api/mam?${new URLSearchParams({ members: "1", branch, mas })}`, { cache: "no-store", signal: controller.signal })
      .then((response) => response.json())
      .then((result) => { if (result.success) setMemberOptions(result.members ?? []); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [branch, mas]);

  // Each choice loads its own slice: the report waits for a branch (a MAS sees their own members without one).
  useEffect(() => {
    if (!choices) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- loads the report for the chosen branch, MAS and member
    void load();
    return () => pending.current?.abort();
    // load reads from/to as of this choice; changing the month range waits for Apply Range.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choices, branch, mas, member]);
  // Live updates: reload when another user saves (lib/use-live-refresh.ts).
  // At most once a minute: a branch's MAM reads about 2 MB from the database (Supabase egress; October 31, 2026).
  useLiveRefresh(["collections", "sales", "member_programs"], () => { if (choices) void load(false, true); }, 60000);

  // A MAS sees only their own members (owner, October 30, 2026): the collection list, plain wording, phone cards,
  // and no branch / MAS pickers or company-wide Sync.
  const masView = Boolean(choices?.ownMembersOnly);
  const branchId = choices?.branches.find((item) => item.name === branch)?.id ?? "";
  const masChoices = (choices?.staff ?? []).filter((staff) => branchId && staff.branchIds.includes(branchId)).map((staff) => staff.fullName);

  useEffect(() => {
    if (!selected) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelected(null);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [selected]);

  const lowest = statusFrom ? statuses.indexOf(statusFrom) : 0;
  const highest = statusTo ? statuses.indexOf(statusTo) : statuses.length - 1;
  const inStatusRange = (value?: string) => { const index = statuses.indexOf(value ?? ""); return index >= Math.min(lowest, highest) && index <= Math.max(lowest, highest); };
  // The status filter reads the range's last month, as the status counters and Sort do (owner, November 16, 2026): it
  // used to match a status in any month, so 60D listed accounts the 60D counter did not count.
  const statusOk = (status?: string) => (!statusFrom && !statusTo) || inStatusRange(status);
  const searchOk = (r: Row) => `${r.memberName} ${r.memberNumber} ${r.applicationNumber} ${r.address ?? ""}`.toLowerCase().includes(search.trim().toLowerCase());
  const rows = report?.rows.filter((r) => (!program || r.programId === program) && statusOk(r.periods.at(-1)?.state?.status) && searchOk(r)) ?? [];
  if (sortBy) {
    const sorter = SORTS[sortBy].value;
    rows.sort((a, b) => {
      const x = sorter(a), y = sorter(b);
      const order = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return (sortDescending ? -order : order) || a.memberName.localeCompare(b.memberName);
    });
  }

  // A dropped (deactivated) account is not collected any more: off the collection list, still in the months it counted.
  // A MAS's collection list follows the same Program, Status and Search filters (it ignored Status before); its
  // status is the member's status today, as the list shows it.
  const listRows = report?.rows.filter((r) => !r.deactivatedOn && (!program || r.programId === program) && statusOk(r.current?.status) && searchOk(r)) ?? [];

  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const key = `${row.branch}\u0000${row.mas}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }

  const totalCollected = rows.reduce(
    (sum, row) => sum + row.periods.reduce((subtotal, period) => subtotal + period.collected, 0),
    0
  );
  const quotas = mamQuotaTotals(rows);
  const lastMonth = quotas.last;
  const oneMonth = report?.from === report?.to;
  const activeCount = rows.filter((row) => {
    const p = row.periods.at(-1);
    return p?.state && p.state.status !== "Forfeited" && !p.state.temporarilySuspended;
  }).length;


  function exportTable(): ExportTable {
    const table: unknown[][] = [
      [
        "Branch",
        "MAS",
        "Member",
        "Member Number",
        "Address",
        "Program",
        "Month",
        "Status",
        "Amount Received",
        "Covered Amount",
        "NOP",
        "Month Of",
        "TMD",
        "Balance",
        "Quota",
        "Paid Toward Quota",
        "Quota Remaining",
        "Suspended",
        "Error",
      ],
    ];
    for (const row of rows)
      for (const period of row.periods)
        table.push([
          row.branch,
          row.mas,
          row.memberName,
          row.memberNumber,
          row.address ?? "",
          row.programName,
          period.month,
          period.state?.status,
          period.collected,
          period.coveredAmount,
          period.state?.nop,
          paidInMonth(period.receipts).monthOf,
          period.state?.tmd,
          period.state?.balance,
          period.quota,
          period.quotaCollected,
          Math.round((period.quota - period.quotaCollected) * 100) / 100,
          period.state?.temporarilySuspended ? "Yes" : "No",
          period.error,
        ]);
    // PDF and CSV from the same rows (owner, December 4, 2026; lib/export-table.ts); Print keeps the MAM print layout.
    const [header, ...body] = table as ExportCell[][];
    return { title: "MAM", fileName: `MAM-${report?.from}-${report?.to}`, landscape: true, meta: [["Period", `${report?.from ?? ""} to ${report?.to ?? ""}`], ["Rows", String(body.length)]], sections: [{ columns: columnsOf(header.map(String), { money: ["Amount Received", "Covered Amount", "TMD", "Balance", "Quota", "Paid Toward Quota", "Quota Remaining"], numbers: ["NOP"], wide: ["Member", "Address", "Program"] }), rows: body }] };
  }

  return (
    <>
    {report && <MamPrint report={report} groups={[...groups.values()]} printedBy={printedBy} />}
    <section className="mam-report mx-auto max-w-[1600px] space-y-6 text-foreground print:hidden">
      {/* Header Bar */}
      <div className="flex flex-wrap items-end justify-between gap-4 border-b border-violet-90 pb-5">
        <div>
          <span className="rounded-md bg-purple-95 px-2 py-1 text-[11px] font-bold uppercase tracking-wider text-purple-60">Account Monitoring</span>
          <h1 className="mt-2 text-3xl font-black tracking-tight text-violet-10">{masView ? "My Members' Accounts" : "Member Account Monitoring"}</h1>
          <p className="mt-1 text-sm text-violet-40">
            {masView ? "Who to collect from this month, and each member's payments month by month." : "Track account coverage, payment histories, and overall balances across branches."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 print:hidden">
          {/* Sync rewrites every account in the company: not for a MAS (the server refuses it too). */}
          {!masView && <Button disabled={busy} variant="outline" size="sm" onClick={() => void load(true)}>
            <RefreshCw className={`mr-2 h-4 w-4 ${busy ? "animate-spin" : ""}`} />
            Sync Statuses
          </Button>}
          <Button disabled={!report} variant="outline" size="sm" onClick={() => window.print()}>
            <Printer className="mr-2 h-4 w-4" />
            Print
          </Button>
          <ExportButtons build={exportTable} disabled={!report} formats={["pdf", "csv"]} />
        </div>
      </div>

      {/* Filter Panel */}
      <Card className="rounded-3xl border-violet-90 shadow-[0_4px_20px_-2px_rgb(45_28_89_/_0.05)] print:hidden">
        <CardHeader className="pb-3 pt-4">
          <CardTitle className="text-sm font-medium flex items-center gap-2 text-muted-foreground">
            <Filter className="h-4 w-4" /> {masView ? "Months and filters" : "Filter Monitoring Scope"}
          </CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">From Month</label>
            <Input type="month" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">To Month</label>
            <Input type="month" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
          </div>
          {!masView && <>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">Branch</label>
            <SearchSelect
              aria-label="Branch"
              className="h-9"
              clearable
              placeholder={choices?.ownMembersOnly ? "All your branches" : "Choose a branch"}
              value={branch}
              onValueChange={(value) => { setBranch(value); setMas(""); setMember(""); setMemberOptions([]); }}
              options={(choices?.branches ?? []).map((item) => ({ value: item.name, label: item.name, keywords: item.id }))}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">MAS / Employee</label>
            <SearchSelect
              aria-label="MAS"
              className="h-9"
              clearable
              disabled={!branch || Boolean(choices?.ownMembersOnly)}
              placeholder={choices?.ownMembersOnly ? "Your own members" : branch ? "All in this branch" : "Choose a branch first"}
              value={mas}
              onValueChange={(value) => { setMas(value); setMember(""); }}
              options={masChoices.map((name) => ({ value: name, label: name }))}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">Member</label>
            <SearchSelect
              aria-label="Member"
              className="h-9"
              clearable
              limit={1000}
              disabled={!branch}
              placeholder={branch ? "All members" : "Choose a branch first"}
              value={member}
              onValueChange={setMember}
              options={memberOptions.map((item) => ({ value: item.id, label: item.name, description: item.number }))}
            />
          </div>
          </>}
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">Program</label>
            <SearchSelect
              aria-label="Program"
              className="h-9"
              clearable
              placeholder="All programs"
              value={program}
              onValueChange={setProgram}
              options={[...new Map(report?.rows.map((r) => [r.programId, r.programName])).entries()].map(([id, name]) => ({ value: id, label: name, keywords: id }))}
            />
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">Status (from – to)</label>
            <div className="flex items-center gap-1">
              {([["From", statusFrom, setStatusFrom, "From any"], ["To", statusTo, setStatusTo, "To any"]] as const).map(([label, value, set, blank]) => (
                <select
                  key={label}
                  aria-label={`Status ${label.toLowerCase()}`}
                  className="flex h-9 w-full rounded-md border border-input bg-transparent px-2 py-1 text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  value={value}
                  onChange={(e) => set(e.target.value)}
                >
                  <option value="">{blank}</option>
                  {statuses.map((s) => (
                    <option key={s}>{s}</option>
                  ))}
                </select>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">Search</label>
            <div className="relative">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-muted-foreground" />
              <Input
                className="pl-8"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Member, PH#, APP#"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-semibold text-muted-foreground">Sort by</label>
            <div className="flex items-center gap-1">
              <select
                aria-label="Sort by"
                className="flex h-9 w-full rounded-md border border-input bg-transparent px-2 py-1 text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as SortKey)}
              >
                <option value="">As loaded</option>
                {Object.entries(SORTS).map(([key, item]) => (
                  <option key={key} value={key}>{item.label}</option>
                ))}
              </select>
              <select
                aria-label="Sort order"
                className="flex h-9 w-28 shrink-0 rounded-md border border-input bg-transparent px-2 py-1 text-sm shadow-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                disabled={!sortBy}
                value={sortDescending ? "desc" : "asc"}
                onChange={(e) => setSortDescending(e.target.value === "desc")}
              >
                <option value="asc">Ascending</option>
                <option value="desc">Descending</option>
              </select>
            </div>
          </div>
          <div className="flex items-end gap-2 pt-1">
            <Button className="w-full" disabled={busy} onClick={() => void load()}>
              {busy ? "Loading..." : "Apply Range"}
            </Button>
            <Button
              variant="ghost"
              onClick={() => {
                setBranch("");
                setMas("");
                setMember("");
                setMemberOptions([]);
                setProgram("");
                setStatusFrom("");
                setStatusTo("");
                setSortBy("");
                setSortDescending(false);
                setSearch("");
              }}
            >
              Reset
            </Button>
          </div>
        </CardContent>
      </Card>

      {error && (
        <div className="rounded-lg bg-destructive/15 border border-destructive/30 p-4 text-sm text-destructive flex items-center gap-2">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {report && (
        <div className="flex items-center gap-2 text-xs text-muted-foreground bg-muted/40 px-3 py-2 rounded-md">
          <Calendar className="h-3.5 w-3.5" />
          <span>
            Showing <strong>{monthLabel(report.from)}</strong> – <strong>{monthLabel(report.to)}</strong> · As of {report.today}. Scroll horizontally to view monthly details.
          </span>
        </div>
      )}

      {masView && report && <MasCollectionList rows={listRows} today={report.today} onOpen={setSelected} />}

      {/* Overview Stat Cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
        <Card className="rounded-2xl border-violet-90 shadow-[0_4px_20px_-2px_rgb(45_28_89_/_0.05)]">
          <CardHeader className="flex flex-row items-center justify-between pb-2 space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">Active Accounts</CardTitle>
            <Users className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{activeCount}</div>
            <p className="text-xs text-muted-foreground mt-1">Range end snapshot</p>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-violet-90 shadow-[0_4px_20px_-2px_rgb(45_28_89_/_0.05)]">
          <CardHeader className="flex flex-row items-center justify-between pb-2 space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">{masView ? "Total Due" : "Total Quota"}</CardTitle>
            <Target className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatPeso(quotas.quota)}</div>
            <p className="text-xs text-muted-foreground mt-1">{oneMonth ? `Fixed for ${report ? formatMonth(report.to) : "the month"}: last month's closing total` : `Whole range · ${report ? formatMonth(report.to) : "last month"} ${formatPeso(lastMonth?.quota ?? 0)}`}</p>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-violet-90 shadow-[0_4px_20px_-2px_rgb(45_28_89_/_0.05)]">
          <CardHeader className="flex flex-row items-center justify-between pb-2 space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">{masView ? "Collected" : "Collections Received"}</CardTitle>
            <Wallet className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatPeso(totalCollected)}</div>
            <p className="text-xs text-muted-foreground mt-1">{formatPeso(quotas.counted)} toward quota + {formatPeso(quotas.aboveQuota)} above quota (advances, extra months)</p>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-violet-90 shadow-[0_4px_20px_-2px_rgb(45_28_89_/_0.05)]">
          <CardHeader className="flex flex-row items-center justify-between pb-2 space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">{masView ? "Amount Due" : "Quota Remaining"}</CardTitle>
            <FileText className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatPeso(quotas.remaining)}</div>
            <p className="text-xs text-muted-foreground mt-1">{masView ? `As of ${report ? formatMonth(report.to) : "the last month"}` : `${formatPeso(quotas.quota)} quota − ${formatPeso(quotas.counted)} toward quota`}</p>
          </CardContent>
        </Card>

        <Card className="rounded-2xl border-violet-90 shadow-[0_4px_20px_-2px_rgb(45_28_89_/_0.05)]">
          <CardHeader className="flex flex-row items-center justify-between pb-2 space-y-0">
            <CardTitle className="text-xs font-medium text-muted-foreground">{masView ? "Collected vs Due" : "Final Month Collection Rate"}</CardTitle>
            <TrendingUp className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">
              {lastMonth?.quota ? `${((lastMonth.counted / lastMonth.quota) * 100).toFixed(1)}%` : "—"}
            </div>
            <p className="text-xs text-muted-foreground mt-1">{lastMonth ? `${formatPeso(lastMonth.counted)} of ${formatPeso(lastMonth.quota)}${report ? ` in ${formatMonth(report.to)}` : ""}; advances not counted` : "No month chosen"}</p>
          </CardContent>
        </Card>
      </div>

      {/* Status Counters */}
      <div className="flex flex-wrap gap-2">
        {statuses.map((s) => {
          const count = rows.filter((r) => r.periods.at(-1)?.state?.status === s).length;
          return (
            <Badge key={s} variant="outline" className={`px-2.5 py-1 text-xs font-medium ${mamStatusClass(s)}`}>
              {s}: {count}
            </Badge>
          );
        })}
      </div>

      {/* Main Monitoring Section */}
      {[...groups].map(([key, group]) => (
        <Card key={key} className="overflow-hidden rounded-3xl border-violet-90 shadow-[0_4px_20px_-2px_rgb(45_28_89_/_0.05)]">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-5 py-3">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Building2 className="h-4 w-4 text-muted-foreground" />
              <span>MAS: {group[0].mas}</span>
              <span className="font-normal text-muted-foreground">· {group[0].branch}</span>
            </div>
            <Badge variant="secondary" className="font-normal">
              {group.length} {group.length === 1 ? "account" : "accounts"}
            </Badge>
          </div>

          {masView && <ul className="divide-y md:hidden">
            {group.map((row) => {
              const now = row.current;
              return <li key={row.id}>
                <button type="button" onClick={() => setSelected(row)} className="w-full space-y-2 p-4 text-left hover:bg-muted/30">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate font-semibold text-primary">{row.memberName}</p>
                      <p className="truncate text-xs text-muted-foreground">{row.memberNumber} · {row.programName}</p>
                      {row.address && <p className="text-xs text-muted-foreground">{row.address}</p>}
                    </div>
                    {row.deactivatedOn ? <Badge variant="outline" className="shrink-0 text-[10px]">Dropped</Badge> : now ? <Badge className={`shrink-0 border font-mono text-[10px] ${mamStatusClass(now.status)}`}>{now.status}</Badge> : <Badge variant="outline" className="shrink-0 text-[10px] text-destructive">Needs review</Badge>}
                  </div>
                  {now && <dl className="grid grid-cols-2 gap-x-2 gap-y-0.5 text-xs">
                    <dt className="text-muted-foreground">Amount due</dt><dd className="text-right font-semibold">{now.balance === null ? "—" : formatPeso(now.balance)}</dd>
                    <dt className="text-muted-foreground">Paid up to</dt><dd className="text-right">{now.lastCoveredMonth ? formatMonth(now.lastCoveredMonth) : "New Sale only"}</dd>
                    <dt className="text-muted-foreground">Months behind</dt><dd className="text-right">{now.unpaidMonths || "None"}</dd>
                    <dt className="text-muted-foreground">Last payment</dt><dd className="text-right">{now.latestOrDate ? showDate(now.latestOrDate) : "None yet"}</dd>
                  </dl>}
                </button>
              </li>;
            })}
          </ul>}
          <div className={`mam-scroll overflow-x-auto ${masView ? "hidden md:block" : ""}`} tabIndex={0} role="region" aria-label={`Monthly monitoring for ${group[0].mas}`}>
            <table className="w-max min-w-full border-collapse text-xs">
              <thead>
                <tr className="border-b bg-muted/20 text-left">
                  <th className="sticky left-0 z-20 w-72 min-w-72 bg-background p-4 shadow-[1px_0_0_0_rgba(0,0,0,0.1)] dark:shadow-[1px_0_0_0_rgba(255,255,255,0.1)]">
                    Member / Program Details
                  </th>
                  {report?.months.map((month) => (
                    <th key={month} className="min-w-[20rem] border-l p-4">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-sm">{monthLabel(month)}</span>
                        {month > report.today.slice(0, 7) && (
                          <Badge variant="outline" className="text-[10px] font-normal py-0">
                            Projected
                          </Badge>
                        )}
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y">
                {group.map((row) => (
                  <tr key={row.id} className="align-top hover:bg-muted/10 transition-colors">
                    <td className="sticky left-0 z-10 max-w-72 bg-background p-4 shadow-[1px_0_0_0_rgba(0,0,0,0.1)] dark:shadow-[1px_0_0_0_rgba(255,255,255,0.1)]">
                      <button
                        className="text-left font-semibold text-primary underline-offset-4 hover:underline text-sm print:hidden"
                        onClick={() => setSelected(row)}
                      >
                        {row.memberName}
                      </button>
                      <p className="text-muted-foreground font-mono text-[11px] print:hidden">{row.memberNumber}</p>
                      <p className="font-medium mt-0.5 text-foreground print:hidden">{row.programName}</p>
                      {row.address && <p className="mt-0.5 text-[11px] text-muted-foreground print:hidden">{row.address}</p>}
                      <div className="mt-3 space-y-1 text-muted-foreground text-[11px] bg-muted/30 p-2 rounded border print:hidden">
                        <div>
                          APP: <span className="font-mono text-foreground">{row.applicationNumber || "—"}</span>
                        </div>
                        <div>DOI: {showDate(row.doi)}</div>
                        <div>Monthly: {formatPeso(monthlyPay(row))}</div>
                        <div>Reg Fee: {formatPeso(row.registrationFee)}</div>
                      </div>
                    </td>

                    {row.periods.map((period) => (
                      <td key={period.month} className="min-w-[20rem] max-w-96 border-l p-4">
                        <div>
                        {period.error ? (
                          <div className="rounded border border-destructive/20 bg-destructive/10 p-2 text-destructive">
                            <span className="font-semibold">Needs review:</span> {period.error}
                          </div>
                        ) : !period.state ? (
                          <span className="italic text-muted-foreground">{period.ended ? `Dropped (deactivated ${showDate(row.deactivatedOn ?? "")}): not counted` : "Not enrolled yet"}</span>
                        ) : (
                          <div className="space-y-3">
                            <div className="flex items-center justify-between gap-2 border-b pb-2">
                              <Badge className={`border font-mono text-[10px] ${mamStatusClass(period.state.status)}`}>
                                {period.state.status}
                              </Badge>
                              <span className="font-bold text-sm">{formatPeso(period.collected)}</span>
                            </div>

                            {period.state.temporarilySuspended && (
                              <p className="text-[11px] text-amber-600 dark:text-amber-400 bg-amber-500/10 p-1.5 rounded border border-amber-500/20">
                                Temporarily suspended · Waiver required
                              </p>
                            )}

                            <div className="space-y-1.5">
                              {period.receipts.length ? (
                                period.receipts.map((p) => (
                                  <div key={p.id} className="rounded border bg-muted/20 p-2 text-[11px]">
                                    <div className="flex justify-between font-semibold">
                                      <span>OR #{p.orNumber}</span>
                                      <span>{formatPeso(p.amount)}</span>
                                    </div>
                                    <div className="text-muted-foreground mt-0.5">
                                      OR Date: {showDate(p.orDate)}
                                    </div>
                                    <div className="text-muted-foreground">
                                      Covers: {p.monthFrom} – {p.monthTo} (NOP {p.nopFrom}-{p.nopTo})
                                    </div>
                                  </div>
                                ))
                              ) : (
                                <p className="italic text-muted-foreground text-[11px]">No payment recorded.</p>
                              )}
                            </div>

                            <div className="grid grid-cols-2 gap-x-2 gap-y-1 border-t pt-2 text-[11px]">
                              <span className="text-muted-foreground">Covered:</span>
                              <span className="text-right font-medium">{formatPeso(period.coveredAmount)}</span>
                              <span className="text-muted-foreground">NOP / TMD:</span>
                              <span className="text-right font-medium">
                                {period.state.nop} / {formatPeso(period.state.tmd)}
                              </span>
                              <span className="text-muted-foreground">Month of:</span>
                              <span className="text-right font-medium">{paidInMonth(period.receipts).monthOf || "—"}</span>
                              <span className="font-semibold">Balance:</span>
                              <span className="text-right font-bold">
                                {period.state.balance === null ? "—" : formatPeso(period.state.balance)}
                              </span>
                            </div>
                          </div>
                        )}
                        </div>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
              <tfoot>
                <tr className="bg-muted/40 font-semibold border-t">
                  <td className="sticky left-0 bg-background p-4 shadow-[1px_0_0_0_rgba(0,0,0,0.1)]">
                    {masView ? "Totals" : "MAS Totals"}
                  </td>
                  {report?.months.map((month, i) => (
                    <td key={month} className="border-l p-4 text-[11px] space-y-0.5">
                      <div>Collected: {formatPeso(group.reduce((sum, row) => sum + row.periods[i].collected, 0))}</div>
                      <div className="text-muted-foreground">
                        {masView ? "Due" : "Quota"}: {formatPeso(mamQuotaTotals(group).months[i]?.quota ?? 0)}
                      </div>
                      <div className="text-muted-foreground">
                        Toward quota: {formatPeso(mamQuotaTotals(group).months[i]?.counted ?? 0)}
                      </div>
                      <div className="text-muted-foreground">
                        Remaining: {formatPeso(mamQuotaTotals(group).months[i]?.remaining ?? 0)}
                      </div>
                    </td>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>
        </Card>
      ))}

      {!busy && !rows.length && (
        <div className="rounded-xl border border-dashed p-12 text-center text-muted-foreground">
          {!branch && !choices?.ownMembersOnly ? "Choose a branch to load MAM. Then narrow it by MAS / employee or member." : "No account entries match your applied filters."}
        </div>
      )}

      {/* Account Details Slide-over Drawer */}
      {selected && (
        <div
          className="fixed inset-0 z-50 bg-black/40 backdrop-blur-xs transition-opacity print:hidden"
          onClick={() => setSelected(null)}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Payment card"
            className="ml-auto flex h-full w-full max-w-md flex-col bg-background shadow-2xl animate-in slide-in-from-right duration-200"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b px-6 py-4">
              <h2 className="text-lg font-bold">Payment Card</h2>
              <Button size="icon" variant="ghost" autoFocus onClick={() => setSelected(null)}>
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="flex-1 overflow-y-auto p-6">
              <MamMemberCard row={selected} />
            </div>
          </aside>
        </div>
      )}
    </section>
    </>
  );
}
