"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, CircleDot, Download, Loader, MessageSquarePlus, Paperclip, Pencil, Play, Plus, RefreshCw, RotateCcw, Search, Siren, Trash2, Undo2, X } from "lucide-react";

import { confirmDialog, promptDialog } from "@/components/app-dialog";
import { acceptedFiles, FileDrop, FileIcon, shrinkIfPhoto, sizeLabel } from "@/components/file-drop";
import { MetricTile } from "@/components/metric-tile";
import { StatusBadge, type Tone } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { parseJsonResponse } from "@/lib/api-response";
import { formatDate } from "@/lib/date-format";
import {
  categoryLabel, INCIDENT_FILE_ACCEPT, INCIDENT_FILE_TYPES, INCIDENT_PROGRESS, INCIDENT_SEVERITY_HINTS, MAX_INCIDENT_FILE_BYTES,
  type IncidentFile, type IncidentProgress, type IncidentReport, type IncidentSeverity,
} from "@/lib/incident-reports-rules";
import { formatPeso } from "@/lib/money";
import { useLiveRefresh } from "@/lib/use-live-refresh";

type Data = {
  success: boolean; message?: string; view: "mine" | "all"; canHandle: boolean; me: string; today: string; reports: IncidentReport[];
  branches: string[]; primaryBranch: string; categories: string[]; severities: IncidentSeverity[];
};
type Draft = {
  branch: string; category: string; categoryOther: string; severity: string; title: string; occurredOn: string; occurredTime: string;
  location: string; description: string; peopleInvolved: string; actionTaken: string; estimatedCost: string;
};
type Say = (ok: boolean, text: string) => void;
type Result = { ok: boolean; message: string; report?: IncidentReport };

const field = "h-9 w-full rounded-md border bg-background px-3 text-sm";
const csvCell = (value: string | number) => { const text = String(value); return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text; };
const fileUrl = (id: string, download = false) => `/api/incident-reports/files?id=${encodeURIComponent(id)}${download ? "&download=1" : ""}`;
const progressTone: Record<IncidentProgress, Tone> = { Open: "info", "In progress": "warning", Resolved: "success" };
const severityTone: Record<IncidentSeverity, Tone> = { Minor: "neutral", Major: "orange", Urgent: "danger" };
const severityRank: Record<IncidentSeverity, number> = { Urgent: 0, Major: 1, Minor: 2 };
const progressRank: Record<IncidentProgress, number> = { Open: 0, "In progress": 1, Resolved: 2 };
const when = (report: Pick<IncidentReport, "occurredOn" | "occurredTime">) => `${formatDate(report.occurredOn)}${report.occurredTime ? `, ${report.occurredTime}` : ""}`;
const stamp = (iso: string) => iso ? new Date(iso).toLocaleString("en-US", { timeZone: "Asia/Manila", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) : "";

const emptyDraft = (branch: string, today: string): Draft => ({
  branch, category: "", categoryOther: "", severity: "", title: "", occurredOn: today, occurredTime: "", location: "", description: "", peopleInvolved: "", actionTaken: "", estimatedCost: "",
});
const draftOf = (report: IncidentReport): Draft => ({
  branch: report.branch, category: report.category, categoryOther: report.categoryOther, severity: report.severity, title: report.title,
  occurredOn: report.occurredOn, occurredTime: report.occurredTime, location: report.location, description: report.description,
  peopleInvolved: report.peopleInvolved, actionTaken: report.actionTaken, estimatedCost: report.estimatedCost === null ? "" : String(report.estimatedCost),
});

async function sendJson(method: "POST" | "PATCH", body: Record<string, unknown>): Promise<Result> {
  const response = await fetch("/api/incident-reports", { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const result = await parseJsonResponse<{ success: boolean; message?: string; report?: IncidentReport }>(response);
  return { ok: response.ok && result.success, message: result.message ?? (response.ok ? "Saved." : "Unable to save."), report: result.report };
}

/** Sends the files one at a time; returns the files that failed. */
async function uploadFiles(reportId: string, list: File[], onProgress: (done: number) => void) {
  const failed: string[] = [];
  for (const [index, original] of list.entries()) {
    const file = await shrinkIfPhoto(original);
    const form = new FormData(); form.append("reportId", reportId); form.append("file", file, file.name);
    try {
      const response = await fetch("/api/incident-reports/files", { method: "POST", body: form });
      const result = await parseJsonResponse<{ success: boolean; message?: string }>(response);
      if (!response.ok || !result.success) failed.push(result.message || `${original.name} was not attached.`);
    } catch { failed.push(`${original.name} was not attached: the connection dropped.`); }
    onProgress(index + 1);
  }
  return failed;
}

/**
 * Incident Reports (owner, December 4, 2026; lib/incident-reports.ts). Entry Clerks report what happened in their branch
 * office; Administrators, HR, Finance and IT see every report and move it Open, In progress, Resolved.
 */
export default function IncidentReportsPage() {
  const [data, setData] = useState<Data | null>(null);
  const [view, setView] = useState<"mine" | "all">("all");
  const [showRemoved, setShowRemoved] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const busyRef = useRef(0);

  const load = useCallback(async () => {
    if (busyRef.current > 0) return; // a save or upload is on its way; it reloads when done
    setLoading(true);
    try {
      const response = await fetch(`/api/incident-reports?view=${view}${showRemoved ? "&removed=1" : ""}`, { cache: "no-store" });
      const result = await parseJsonResponse<Data>(response);
      if (!response.ok || !result.success) { setNotice({ ok: false, text: result.message || "Unable to load Incident Reports." }); return; }
      setData(result);
    } finally { setLoading(false); }
  }, [view, showRemoved]);
  useEffect(() => { void load(); }, [load]);
  useLiveRefresh(["incident_reports", "incident_report_files", "incident_report_notes"], load);

  const say: Say = (ok, text) => setNotice({ ok, text });
  const mode = data?.view ?? view;
  const files = Boolean(data && (data.branches.length > 0 || !data.canHandle));

  return <section className="mx-auto max-w-7xl space-y-6">
    <header className="flex flex-col gap-3 rounded-3xl page-hero p-5 sm:flex-row sm:items-start sm:justify-between">
      <div className="flex items-start gap-3">
        <div className="rounded-xl bg-violet-95 p-3 text-violet-40"><Siren className="size-6" /></div>
        <div>
          <h1 className="text-2xl font-bold">Incident Reports</h1>
          <p className="text-sm text-violet-30/80">{mode === "all"
            ? "Every incident reported by the branch offices. Start on a report, add notes, and resolve it with what was done; the clerk sees each step."
            : "Report what happened in your branch office: something broken, an outage, a theft, an accident, a complaint. Attach photos; you will see here when it is worked on and resolved."}</p>
        </div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {data?.canHandle && files && <div className="inline-flex rounded-lg border bg-background p-0.5" role="tablist" aria-label="Whose reports">
          {(["all", "mine"] as const).map((option) => <button key={option} type="button" role="tab" aria-selected={view === option}
            className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${view === option ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}
            onClick={() => setView(option)}>{option === "all" ? "Every report" : "My reports"}</button>)}
        </div>}
        <Button type="button" variant="outline" onClick={() => void load()} disabled={loading}><RefreshCw className={`mr-2 size-4 ${loading ? "animate-spin" : ""}`} />Refresh</Button>
      </div>
    </header>

    {notice && <div className={`flex items-start justify-between gap-3 rounded-lg border px-3 py-2 text-sm ${notice.ok ? "border-emerald-300 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-200" : "border-red-300 bg-red-50 text-red-900 dark:border-red-800 dark:bg-red-950/40 dark:text-red-200"}`} role="status">
      <span className="whitespace-pre-line">{notice.text}</span>
      <button type="button" aria-label="Close" onClick={() => setNotice(null)}><X className="size-4" /></button>
    </div>}

    {!data ? <p className="p-6 text-sm text-muted-foreground">Loading Incident Reports...</p>
      : mode === "all"
        ? <Overview data={data} showRemoved={showRemoved} setShowRemoved={setShowRemoved} say={say} reload={load} busyRef={busyRef} />
        : <MyReports data={data} showRemoved={showRemoved} setShowRemoved={setShowRemoved} say={say} reload={load} busyRef={busyRef} />}
  </section>;
}

// ---------------------------------------------------------------- the clerk's reports

type ListProps = { data: Data; showRemoved: boolean; setShowRemoved: (value: boolean) => void; say: Say; reload: () => Promise<void>; busyRef: { current: number } };

function MyReports({ data, showRemoved, setShowRemoved, say, reload, busyRef }: ListProps) {
  const [editing, setEditing] = useState<IncidentReport | "new" | null>(null);
  const [search, setSearch] = useState("");
  const [progress, setProgress] = useState<"" | IncidentProgress>("");
  const query = search.trim().toLowerCase();
  const shown = data.reports.filter((report) => (!progress || report.progress === progress)
    && (!query || `${report.title} ${categoryLabel(report)} ${report.description} ${report.location} ${report.branch}`.toLowerCase().includes(query)));
  const formRef = useRef<HTMLDivElement>(null);
  const open = (target: IncidentReport | "new") => { setEditing(target); requestAnimationFrame(() => formRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })); };

  async function remove(report: IncidentReport) {
    const reason = await promptDialog(`Remove the report "${report.title}"? Say why (it is kept and can be restored).`, { placeholder: "Filed twice, wrong branch..." });
    if (reason === null) return;
    const result = await sendJson("PATCH", { action: "remove", id: report.id, reason });
    say(result.ok, result.message); if (result.ok) await reload();
  }
  async function restore(report: IncidentReport) {
    const result = await sendJson("PATCH", { action: "restore", id: report.id });
    say(result.ok, result.message); if (result.ok) await reload();
  }

  if (!data.branches.length) return <Card><CardContent className="py-6 text-sm text-muted-foreground">You have no branch yet, so you cannot file incident reports. Ask an administrator to set your branch in Employees.</CardContent></Card>;
  const openCount = data.reports.filter((report) => report.status === "Active" && report.progress !== "Resolved").length;

  return <div className="space-y-6">
    <div ref={formRef} className="scroll-mt-24">
      {editing
        ? <ReportForm key={editing === "new" ? "new" : editing.id} data={data} report={editing === "new" ? null : editing} say={say} busyRef={busyRef}
          onDone={async () => { setEditing(null); await reload(); }} onCancel={() => setEditing(null)} />
        : <Button type="button" onClick={() => open("new")}><Plus className="mr-2 size-4" />Report an incident</Button>}
    </div>

    <Card>
      <CardHeader className="gap-3 border-b">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>My reports <span className="font-normal text-muted-foreground">({shown.length}{openCount ? `, ${openCount} not resolved yet` : ""})</span></CardTitle>
          <label className="flex items-center gap-2 text-sm text-muted-foreground"><input type="checkbox" checked={showRemoved} onChange={(event) => setShowRemoved(event.target.checked)} />Show removed</label>
        </div>
        <div className="flex flex-wrap gap-2">
          <div className="relative min-w-56 flex-1"><Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input className="h-9 pl-8" placeholder="Search title, kind, what happened, place" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search reports" /></div>
          <select className={`${field} w-auto`} value={progress} onChange={(event) => setProgress(event.target.value as typeof progress)} aria-label="Progress"><option value="">Any progress</option>{INCIDENT_PROGRESS.map((value) => <option key={value}>{value}</option>)}</select>
        </div>
      </CardHeader>
      <CardContent className="space-y-2 pt-4">
        {!data.reports.length ? <p className="py-6 text-center text-sm text-muted-foreground">No incident reported yet. Use Report an incident above when something happens in your office.</p>
          : !shown.length ? <p className="py-6 text-center text-sm text-muted-foreground">No report matches the search.</p>
            : shown.map((report) => <ReportRow key={report.id} report={report} me={data.me} showBranch={data.branches.length > 1} say={say} reload={reload} busyRef={busyRef} markSeen
              actions={report.status === "Removed"
                ? <Button type="button" size="sm" variant="outline" onClick={() => void restore(report)}><RotateCcw className="mr-2 size-4" />Restore</Button>
                : report.progress === "Open" ? <>
                  <Button type="button" size="sm" variant="outline" onClick={() => open(report)}><Pencil className="mr-2 size-4" />Edit</Button>
                  <Button type="button" size="sm" variant="ghost" className="text-destructive" onClick={() => void remove(report)}><Trash2 className="mr-2 size-4" />Remove</Button>
                </> : undefined} />)}
      </CardContent>
    </Card>
  </div>;
}

// ---------------------------------------------------------------- the form

function ReportForm({ data, report, say, busyRef, onDone, onCancel }: {
  data: Data; report: IncidentReport | null; say: Say; busyRef: { current: number }; onDone: () => Promise<void>; onCancel: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => report ? draftOf(report) : emptyDraft(data.primaryBranch || data.branches[0] || "", data.today));
  const [queued, setQueued] = useState<File[]>([]);
  const [busy, setBusy] = useState("");
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((current) => ({ ...current, [key]: value }));

  function addFiles(list: FileList | File[] | null) {
    const { ok, problem } = acceptedFiles(list, INCIDENT_FILE_TYPES, MAX_INCIDENT_FILE_BYTES);
    setQueued((current) => [...current, ...ok]);
    if (problem) say(false, problem);
  }

  async function save(event: React.FormEvent) {
    event.preventDefault();
    busyRef.current += 1;
    setBusy(report ? "Saving..." : "Sending...");
    let saved = false;
    try {
      const result = report ? await sendJson("PATCH", { action: "update", id: report.id, ...draft }) : await sendJson("POST", { ...draft });
      if (!result.ok || !result.report) { say(false, result.message); return; }
      saved = true;
      const failed = queued.length ? await uploadFiles(result.report.id, queued, (done) => setBusy(`Attaching files... ${done} of ${queued.length}`)) : [];
      const attached = queued.length - failed.length;
      say(!failed.length, failed.length
        ? `${result.message} ${attached ? `${attached} file${attached === 1 ? "" : "s"} attached, but ` : ""}some files were not; open the report to attach them again:\n${failed.join("\n")}`
        : `${result.message}${attached ? ` ${attached} file${attached === 1 ? "" : "s"} attached.` : ""}`);
    } finally {
      busyRef.current = Math.max(0, busyRef.current - 1);
      setBusy("");
    }
    if (saved) await onDone();
  }

  return <Card className="duration-200 animate-in fade-in-0 slide-in-from-top-1">
    <CardHeader className="border-b"><div className="flex items-center justify-between gap-2">
      <CardTitle>{report ? `Edit: ${report.title}` : "Report an incident"}</CardTitle>
      <Button type="button" variant="ghost" size="sm" onClick={onCancel} disabled={Boolean(busy)}><X className="mr-1 size-4" />Close</Button>
    </div></CardHeader>
    <CardContent className="pt-4">
      <form onSubmit={(event) => void save(event)} className="space-y-6">
        <FormSection title="What happened">
          <div className="grid gap-3 md:grid-cols-12">
            <div className="space-y-1 md:col-span-3">
              <Label htmlFor="ir-branch">Branch</Label>
              {data.branches.length > 1
                ? <select id="ir-branch" className={field} value={draft.branch} onChange={(event) => set("branch", event.target.value)}>{data.branches.map((name) => <option key={name}>{name}</option>)}</select>
                : <Input id="ir-branch" value={draft.branch} readOnly className="h-9" />}
            </div>
            <div className="space-y-1 md:col-span-4">
              <Label htmlFor="ir-category">Kind of incident</Label>
              <select id="ir-category" className={field} value={draft.category} onChange={(event) => set("category", event.target.value)}>
                <option value="">Choose the kind</option>
                {data.categories.map((category) => <option key={category}>{category}</option>)}
              </select>
            </div>
            {draft.category === "Other" && <div className="space-y-1 md:col-span-5"><Label htmlFor="ir-category-other">Other kind</Label><Input id="ir-category-other" className="h-9" value={draft.categoryOther} onChange={(event) => set("categoryOther", event.target.value)} placeholder="Type the kind of incident" autoFocus /></div>}
            <div className={`space-y-1 ${draft.category === "Other" ? "md:col-span-12" : "md:col-span-5"}`}>
              <Label htmlFor="ir-title">Title</Label>
              <Input id="ir-title" className="h-9" maxLength={150} value={draft.title} onChange={(event) => set("title", event.target.value)} placeholder="Short summary, e.g. Aircon not cooling" />
            </div>
          </div>
          <div className="space-y-1">
            <span className="text-sm font-medium">How serious</span>
            <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="How serious">
              {data.severities.map((severity) => <label key={severity} className={`flex cursor-pointer items-start gap-2 rounded-lg border px-3 py-2 text-sm transition-colors ${draft.severity === severity ? "border-primary bg-primary/10" : "hover:bg-muted"}`}>
                <input type="radio" name="ir-severity" className="mt-1" checked={draft.severity === severity} onChange={() => set("severity", severity)} />
                <span><span className="font-semibold">{severity}</span><span className="block text-xs text-muted-foreground">{INCIDENT_SEVERITY_HINTS[severity]}</span></span>
              </label>)}
            </div>
          </div>
          <div className="grid gap-3 md:grid-cols-12">
            <div className="space-y-1 md:col-span-3"><Label htmlFor="ir-date">Date it happened</Label><Input id="ir-date" className="h-9" type="date" max={data.today} value={draft.occurredOn} onChange={(event) => set("occurredOn", event.target.value)} /></div>
            <div className="space-y-1 md:col-span-2"><Label htmlFor="ir-time">Time (if known)</Label><Input id="ir-time" className="h-9" type="time" value={draft.occurredTime} onChange={(event) => set("occurredTime", event.target.value)} /></div>
            <div className="space-y-1 md:col-span-7"><Label htmlFor="ir-location">Where in the office</Label><Input id="ir-location" className="h-9" maxLength={150} value={draft.location} onChange={(event) => set("location", event.target.value)} placeholder="Counter, storage room, comfort room, outside... (optional)" /></div>
          </div>
          <div className="space-y-1"><Label htmlFor="ir-description">What happened</Label><Textarea id="ir-description" rows={4} maxLength={4000} value={draft.description} onChange={(event) => set("description", event.target.value)} placeholder="Describe what happened, what is broken or lost, and how it affects the office." /></div>
        </FormSection>

        <FormSection title="More details" hint="Optional">
          <div className="grid gap-3 md:grid-cols-2">
            <div className="space-y-1"><Label htmlFor="ir-people">People involved</Label><Textarea id="ir-people" rows={2} maxLength={1000} value={draft.peopleInvolved} onChange={(event) => set("peopleInvolved", event.target.value)} placeholder="Names of staff, members or others involved or who saw it" /></div>
            <div className="space-y-1"><Label htmlFor="ir-action">What you did right away</Label><Textarea id="ir-action" rows={2} maxLength={2000} value={draft.actionTaken} onChange={(event) => set("actionTaken", event.target.value)} placeholder="Called the landlord, unplugged it, reported to the barangay..." /></div>
            <div className="space-y-1"><Label htmlFor="ir-cost">Estimated cost or loss (₱)</Label><Input id="ir-cost" className="h-9" inputMode="decimal" value={draft.estimatedCost} onChange={(event) => set("estimatedCost", event.target.value.replace(/[^\d.,]/g, ""))} placeholder="0.00" /></div>
          </div>
        </FormSection>

        {!report && <FormSection title="Photos and files" hint="Photos of the damage, a police or barangay report, receipts. Large photos are made smaller for you.">
          <FileDrop onFiles={addFiles} disabled={Boolean(busy)} accept={INCIDENT_FILE_ACCEPT} />
          {queued.length > 0 && <ul className="mt-3 divide-y rounded-lg border">
            {queued.map((file, index) => <li key={`${file.name}-${index}`} className="flex items-center gap-3 px-3 py-2 text-sm">
              <FileIcon type={file.type} /><span className="min-w-0 flex-1 truncate">{file.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{sizeLabel(file.size)} · attached when sent</span>
              <Button type="button" size="icon-sm" variant="ghost" aria-label={`Do not attach ${file.name}`} onClick={() => setQueued((current) => current.filter((_, at) => at !== index))} disabled={Boolean(busy)}><X className="size-4" /></Button>
            </li>)}
          </ul>}
        </FormSection>}
        {report && <p className="text-xs text-muted-foreground">Files are added or removed on the report itself (open it in the list).</p>}

        <div className="flex flex-wrap items-center gap-2 border-t pt-4">
          <Button type="submit" disabled={Boolean(busy)}>{busy || (report ? "Save changes" : "Send report")}</Button>
          <Button type="button" variant="outline" onClick={onCancel} disabled={Boolean(busy)}>Cancel</Button>
        </div>
      </form>
    </CardContent>
  </Card>;
}

function FormSection({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <fieldset className="space-y-3">
    <legend className="text-sm font-semibold text-foreground">{title}{hint && <span className="ml-2 font-normal text-muted-foreground">{hint}</span>}</legend>
    {children}
  </fieldset>;
}

// ---------------------------------------------------------------- one report

function ReportRow({ report, me, showBranch, showClerk, actions, say, reload, busyRef, markSeen }: {
  report: IncidentReport; me: string; showBranch?: boolean; showClerk?: boolean; actions?: ReactNode; say: Say; reload: () => Promise<void>; busyRef: { current: number }; markSeen?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState("");
  const removed = report.status === "Removed";
  const canWrite = !removed;

  function toggle() {
    const next = !open;
    setOpen(next);
    // The clerk opened a report with an update: it counts as seen (the sidebar number goes down).
    if (next && markSeen && report.unseenUpdate && report.employeeId === me) void sendJson("PATCH", { action: "seen", id: report.id });
  }
  async function addNote() {
    if (!note.trim()) return;
    setBusy("note");
    try {
      const result = await sendJson("PATCH", { action: "note", id: report.id, note });
      say(result.ok, result.message);
      if (result.ok) { setNote(""); await reload(); }
    } finally { setBusy(""); }
  }
  async function attach(list: FileList | File[] | null) {
    const { ok, problem } = acceptedFiles(list, INCIDENT_FILE_TYPES, MAX_INCIDENT_FILE_BYTES);
    if (problem) say(false, problem);
    if (!ok.length) return;
    busyRef.current += 1;
    try {
      const failed = await uploadFiles(report.id, ok, (done) => setBusy(`Attaching ${done} of ${ok.length}...`));
      say(!failed.length, failed.length ? failed.join("\n") : `${ok.length} file${ok.length === 1 ? "" : "s"} attached.`);
    } finally { busyRef.current = Math.max(0, busyRef.current - 1); setBusy(""); }
    await reload();
  }
  async function removeFile(file: IncidentFile) {
    if (!(await confirmDialog(`Remove ${file.name} from this report?`))) return;
    const response = await fetch("/api/incident-reports/files", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: file.id }) });
    const result = await parseJsonResponse<{ success: boolean; message?: string }>(response);
    say(response.ok && result.success, result.message || "Unable to remove the file.");
    await reload();
  }

  return <div className={`rounded-xl border transition-colors ${removed ? "opacity-70" : ""} ${open ? "bg-muted/30" : "hover:bg-muted/20"}`}>
    <button type="button" onClick={toggle} aria-expanded={open} className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left">
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 truncate font-semibold">{report.unseenUpdate && <span className="size-2 shrink-0 rounded-full bg-primary" aria-label="New update" title="New update" />}{report.title}</p>
        <p className="truncate text-xs text-muted-foreground">{[categoryLabel(report), showBranch ? report.branch : "", showClerk ? `by ${report.employeeName}` : "", report.id].filter(Boolean).join(" · ")}</p>
      </div>
      <span className="text-sm tabular-nums text-muted-foreground">{when(report)}</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {report.severity !== "Minor" && <StatusBadge status={report.severity} tone={severityTone[report.severity]} />}
        {removed ? <StatusBadge status="Removed" tone="neutral" /> : <StatusBadge status={report.progress} tone={progressTone[report.progress]} />}
        {report.unseenUpdate && <StatusBadge status="New update" tone="brand" />}
        {report.files.length > 0 && <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Paperclip className="size-3.5" />{report.files.length}</span>}
      </div>
      <ChevronDown className={`size-4 shrink-0 text-muted-foreground transition-transform duration-(--dur-base) ${open ? "rotate-180" : ""}`} />
    </button>
    {open && <div className="space-y-4 border-t px-4 py-4 text-sm duration-200 animate-in fade-in-0 slide-in-from-top-1">
      {report.progress === "Resolved" && !removed && <p className="tone-success tone-chip flex items-start gap-2 rounded-lg px-3 py-2"><CheckCircle2 className="mt-0.5 size-4 shrink-0" /><span>Resolved{report.handledBy ? ` by ${report.handledBy}` : ""}{report.resolvedAt ? ` on ${formatDate(report.resolvedAt)}` : ""}: {report.resolution}</span></p>}
      <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2 lg:grid-cols-4">
        <Detail label="Branch" value={report.branch} />
        <Detail label="Kind" value={categoryLabel(report)} />
        <Detail label="How serious" value={report.severity} />
        <Detail label="When" value={when(report)} />
        <Detail label="Where" value={report.location} />
        <Detail label="Estimated cost or loss" value={report.estimatedCost === null ? "" : formatPeso(report.estimatedCost)} />
        <Detail label="Reported" value={`${stamp(report.addedAt)}${report.employeeName ? ` by ${report.employeeName}` : ""}`} />
        {removed && <Detail label="Removed because" value={report.removedReason} />}
      </dl>
      <Block label="What happened" text={report.description} />
      {report.peopleInvolved && <Block label="People involved" text={report.peopleInvolved} />}
      {report.actionTaken && <Block label="What was done right away" text={report.actionTaken} />}

      <div>
        <p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Files ({report.files.length})</p>
        {report.files.length > 0 && <ul className="mb-2 flex flex-wrap gap-2">{report.files.map((file) => <li key={file.id} className="flex items-center gap-1 rounded-lg border bg-background pl-2.5">
          <FileIcon type={file.type} /><a href={fileUrl(file.id)} target="_blank" rel="noreferrer" className="max-w-56 truncate py-1.5 text-sm hover:underline" title={`${file.name} · ${sizeLabel(file.size)}${file.uploadedBy ? ` · ${file.uploadedBy}` : ""}`}>{file.name}</a>
          <a href={fileUrl(file.id, true)} className="p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground" aria-label={`Download ${file.name}`}><Download className="size-3.5" /></a>
          {canWrite && file.uploadedById === me && <button type="button" className="rounded-r-lg p-1.5 text-muted-foreground hover:bg-muted hover:text-destructive" aria-label={`Remove ${file.name}`} onClick={() => void removeFile(file)}><Trash2 className="size-3.5" /></button>}
        </li>)}</ul>}
        {canWrite && <AttachButton onFiles={(list) => void attach(list)} busy={busy.startsWith("Attaching") ? busy : ""} />}
      </div>

      <div>
        <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Updates</p>
        <Timeline report={report} />
        {canWrite && <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:items-start">
          <Textarea rows={2} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} placeholder={report.employeeId === me ? "Add a follow-up (still broken, fixed by the landlord...)" : "Write to the clerk or add what was done"} aria-label="Add a note" />
          <Button type="button" variant="outline" className="shrink-0" disabled={!note.trim() || busy === "note"} onClick={() => void addNote()}><MessageSquarePlus className="mr-2 size-4" />Add note</Button>
        </div>}
      </div>
      {actions && <div className="flex flex-wrap gap-2 border-t pt-3">{actions}</div>}
    </div>}
  </div>;
}

function AttachButton({ onFiles, busy }: { onFiles: (files: FileList | null) => void; busy: string }) {
  const input = useRef<HTMLInputElement>(null);
  return <>
    <Button type="button" size="sm" variant="outline" disabled={Boolean(busy)} onClick={() => input.current?.click()}><Paperclip className="mr-2 size-4" />{busy || "Attach files"}</Button>
    <input ref={input} type="file" multiple accept={INCIDENT_FILE_ACCEPT} className="hidden" onChange={(event) => { onFiles(event.target.files); event.target.value = ""; }} />
  </>;
}

/** The report's history: filed, each move and every note, oldest first. */
function Timeline({ report }: { report: IncidentReport }) {
  const items = [{ id: "filed", body: "", progressTo: "Open" as const, byHandler: false, by: report.employeeName, at: report.addedAt, filed: true }, ...report.notes.map((note) => ({ ...note, filed: false }))];
  return <ol className="space-y-2 border-l-2 border-muted pl-4">
    {items.map((item) => {
      const Icon = item.progressTo === "Resolved" ? CheckCircle2 : item.progressTo === "In progress" ? Loader : item.progressTo === "Open" ? CircleDot : MessageSquarePlus;
      const headline = item.filed ? "Reported" : item.progressTo ? `Moved to ${item.progressTo}` : "Note";
      return <li key={item.id} className="relative">
        <span className="absolute -left-[1.4rem] top-0.5 rounded-full bg-background"><Icon className={`size-4 ${item.progressTo === "Resolved" ? "text-emerald-600" : item.progressTo === "In progress" ? "text-amber-600" : "text-muted-foreground"}`} /></span>
        <p className="text-xs text-muted-foreground"><span className="font-semibold text-foreground">{headline}</span>{item.by ? ` · ${item.by}` : ""}{item.at ? ` · ${stamp(item.at)}` : ""}</p>
        {item.body && <p className="whitespace-pre-line">{item.body}</p>}
      </li>;
    })}
  </ol>;
}

const Detail = ({ label, value }: { label: string; value: string }) => <div><dt className="text-xs text-muted-foreground">{label}</dt><dd className="font-medium">{value || "—"}</dd></div>;
const Block = ({ label, text }: { label: string; text: string }) => <div><p className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{label}</p><p className="whitespace-pre-line">{text}</p></div>;

// ---------------------------------------------------------------- every report (Administrators, HR, Finance, IT)

function Overview({ data, showRemoved, setShowRemoved, say, reload, busyRef }: ListProps) {
  const [busyId, setBusyId] = useState("");
  const [search, setSearch] = useState("");
  const [branch, setBranch] = useState("");
  const [clerk, setClerk] = useState("");
  const [category, setCategory] = useState("");
  const [severity, setSeverity] = useState<"" | IncidentSeverity>("");
  const [progress, setProgress] = useState<"" | "unresolved" | IncidentProgress>("unresolved");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  async function move(report: IncidentReport, action: "start" | "resolve" | "reopen") {
    let note = "";
    if (action === "start") {
      const answer = await promptDialog(`Start on "${report.title}"? Add a note for the clerk if you like (who is handling it, when).`, { placeholder: "Optional: technician coming Friday..." });
      if (answer === null) return;
      note = answer;
    } else {
      const answer = await promptDialog(action === "resolve" ? `Resolve "${report.title}"? Say what was done.` : `Reopen "${report.title}"? Say why.`, { placeholder: action === "resolve" ? "Aircon repaired by the technician on Dec 5..." : "Still not working..." });
      if (answer === null) return;
      note = answer;
    }
    setBusyId(report.id);
    try {
      const result = await sendJson("PATCH", { action, id: report.id, note });
      say(result.ok, result.message); if (result.ok) await reload();
    } finally { setBusyId(""); }
  }
  const moveActions = (report: IncidentReport) => {
    if (report.status !== "Active") return undefined;
    const busy = busyId === report.id;
    if (report.progress === "Resolved") return <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void move(report, "reopen")}><Undo2 className="mr-2 size-4" />Reopen</Button>;
    return <>
      {report.progress === "Open" && <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void move(report, "start")}><Play className="mr-2 size-4" />Start (In progress)</Button>}
      <Button type="button" size="sm" disabled={busy} onClick={() => void move(report, "resolve")}><CheckCircle2 className="mr-2 size-4" />Resolve</Button>
    </>;
  };

  const query = search.trim().toLowerCase();
  const branches = [...new Set(data.reports.map((report) => report.branch))].sort();
  const clerks = [...new Map(data.reports.map((report) => [report.employeeId, report.employeeName || report.employeeId])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const matches = (report: IncidentReport) => (!query || `${report.title} ${categoryLabel(report)} ${report.description} ${report.location} ${report.employeeName} ${report.id}`.toLowerCase().includes(query))
    && (!branch || report.branch === branch) && (!clerk || report.employeeId === clerk) && (!category || report.category === category) && (!severity || report.severity === severity)
    && (!from || report.occurredOn >= from) && (!to || report.occurredOn <= to);
  const base = data.reports.filter(matches);
  const shown = base.filter((report) => !progress || (progress === "unresolved" ? report.status === "Active" && report.progress !== "Resolved" : report.status === "Active" && report.progress === progress))
    // Not resolved first, then the most serious, then the newest.
    .sort((a, b) => progressRank[a.progress] - progressRank[b.progress] || severityRank[a.severity] - severityRank[b.severity] || b.occurredOn.localeCompare(a.occurredOn) || b.addedAt.localeCompare(a.addedAt));
  const filtered = Boolean(query || branch || clerk || category || severity || from || to || progress !== "unresolved");
  const active = base.filter((report) => report.status === "Active");
  const count = (test: (report: IncidentReport) => boolean) => active.filter(test).length;
  const monthStart = `${data.today.slice(0, 7)}-01`;

  function downloadCsv() {
    const header = ["Report ID", "Branch", "Kind", "How serious", "Title", "Date", "Time", "Where", "What happened", "People involved", "Done right away", "Estimated cost", "Files", "Reported by", "Reported on", "Progress", "Handled by", "Resolution", "Resolved on", "Status", "Removed reason"];
    const lines = [header, ...shown.map((report) => [report.id, report.branch, categoryLabel(report), report.severity, report.title, report.occurredOn, report.occurredTime, report.location, report.description, report.peopleInvolved, report.actionTaken,
      report.estimatedCost ?? "", report.files.length, report.employeeName, report.addedAt.slice(0, 10), report.progress, report.handledBy, report.resolution, report.resolvedAt.slice(0, 10), report.status, report.removedReason])];
    const blob = new Blob([`﻿${lines.map((line) => line.map(csvCell).join(",")).join("\r\n")}`], { type: "text/csv;charset=utf-8" });
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob); link.download = `incident-reports-${data.today}.csv`; link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  return <div className="space-y-6">
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
      <MetricTile label="Open" value={count((report) => report.progress === "Open")} detail="nobody has started on them" icon={CircleDot} tone="info" onClick={() => setProgress("Open")} />
      <MetricTile label="In progress" value={count((report) => report.progress === "In progress")} detail="being worked on" icon={Loader} tone="warning" onClick={() => setProgress("In progress")} />
      <MetricTile label="Urgent, not resolved" value={count((report) => report.severity === "Urgent" && report.progress !== "Resolved")} detail="need action today" icon={AlertTriangle} tone="danger" onClick={() => { setSeverity("Urgent"); setProgress("unresolved"); }} />
      <MetricTile label="Resolved this month" value={count((report) => report.progress === "Resolved" && report.resolvedAt.slice(0, 10) >= monthStart)} detail={`${count((report) => report.progress === "Resolved")} resolved in all`} icon={CheckCircle2} tone="success" onClick={() => setProgress("Resolved")} />
    </div>
    <Card>
      <CardHeader className="gap-3 border-b">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>{progress === "unresolved" ? "Not resolved yet" : "Every report"} <span className="font-normal text-muted-foreground">({shown.length})</span></CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            {filtered && <Button type="button" size="sm" variant="ghost" onClick={() => { setSearch(""); setBranch(""); setClerk(""); setCategory(""); setSeverity(""); setProgress("unresolved"); setFrom(""); setTo(""); }}>Clear filters</Button>}
            <label className="flex items-center gap-2 text-sm text-muted-foreground"><input type="checkbox" checked={showRemoved} onChange={(event) => setShowRemoved(event.target.checked)} />Show removed</label>
            <Button type="button" size="sm" variant="outline" onClick={downloadCsv} disabled={!shown.length}><Download className="mr-2 size-4" />CSV</Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <div className="relative min-w-56 flex-1"><Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" /><Input className="h-9 pl-8" placeholder="Search title, what happened, clerk, report ID" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search reports" /></div>
          <select className={`${field} w-auto`} value={progress} onChange={(event) => setProgress(event.target.value as typeof progress)} aria-label="Progress"><option value="unresolved">Not resolved yet</option><option value="">Any progress</option>{INCIDENT_PROGRESS.map((value) => <option key={value}>{value}</option>)}</select>
          <select className={`${field} w-auto`} value={severity} onChange={(event) => setSeverity(event.target.value as typeof severity)} aria-label="How serious"><option value="">Any seriousness</option>{data.severities.map((value) => <option key={value}>{value}</option>)}</select>
          <select className={`${field} w-auto`} value={category} onChange={(event) => setCategory(event.target.value)} aria-label="Kind"><option value="">Every kind</option>{data.categories.map((value) => <option key={value}>{value}</option>)}</select>
          <select className={`${field} w-auto`} value={branch} onChange={(event) => setBranch(event.target.value)} aria-label="Branch"><option value="">All branches</option>{branches.map((name) => <option key={name}>{name}</option>)}</select>
          <select className={`${field} w-auto`} value={clerk} onChange={(event) => setClerk(event.target.value)} aria-label="Clerk"><option value="">All clerks</option>{clerks.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>
          <div className="flex items-center gap-1 text-sm text-muted-foreground"><span>Happened</span><Input type="date" className="h-9 w-auto" value={from} onChange={(event) => setFrom(event.target.value)} aria-label="Happened from" /><span>to</span><Input type="date" className="h-9 w-auto" value={to} onChange={(event) => setTo(event.target.value)} aria-label="Happened to" /></div>
        </div>
      </CardHeader>
      <CardContent className="space-y-2 pt-4">
        {!data.reports.length ? <p className="py-6 text-center text-sm text-muted-foreground">No incident has been reported yet.</p>
          : !shown.length ? <p className="py-6 text-center text-sm text-muted-foreground">{progress === "unresolved" && !filtered ? "Every report is resolved." : "No report matches the filters."}</p>
            : shown.map((report) => <ReportRow key={report.id} report={report} me={data.me} showBranch showClerk say={say} reload={reload} busyRef={busyRef} actions={moveActions(report)} />)}
      </CardContent>
    </Card>
  </div>;
}
