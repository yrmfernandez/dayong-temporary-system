"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Minus, Plus, Search, Trash2, X } from "lucide-react";

import { confirmDialog } from "@/components/app-dialog";
import { mamStatusClass } from "@/components/mam-status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { formatDate, formatDateTime, formatMonth } from "@/lib/date-format";
import { monthlyPay } from "@/lib/program-payment-limit.mjs";
import { masCollectionQuote, MAX_SUBMISSION_ENTRIES, MAX_SUBMISSION_MONTHS } from "@/lib/mas-collection-quote";
import { formatDeadline, incentiveDeadline, manilaNow } from "@/lib/remittance-deadline";
import type { IncentiveTier } from "@/lib/remittance";
import { scrollPageToTop } from "@/lib/scroll-top";
import { useFormDraft } from "@/lib/use-form-draft";
import { useSeenRejections } from "@/lib/use-seen-rejections";
import { useLiveRefresh } from "@/lib/use-live-refresh";
import { useDeclaredNonWorkingDays } from "@/lib/use-work-calendar";
import { formatPeso, roundMoney } from "@/lib/money";

/**
 * Submit Collections (owner, October 31, 2026): a MAS, on their phone, picks the members who paid them and how many
 * months each paid. The OR date is the day the member is added; the months, NOP, amount, their incentive and what to
 * remit are worked out at once (lib/mas-collection-quote.ts). A suspended account needs Waiver ticked. Once submitted the
 * MAS cannot change or withdraw it (owner, October 31, 2026): the Entry Clerk of the branch corrects it, types the OR
 * numbers and saves it when the cash is received at Clearing, or rejects it (lib/collection-submissions.ts).
 * Members of all the MAS's branches can be added together (owner, November 2, 2026): the batch is shown per branch and
 * sent as one submission per branch. A member just added goes last, so the first added stays on top, and the page scrolls to it.
 * Collectors (owner, November 3, 2026): an employee with the Collector role picks Collected by MAS (their own members) or
 * Collector; as Collector the members assigned to them are listed (owner, November 6, 2026), or they choose whose members
 * (anyone with accounts in their branches, their own first), and ORC Yes or No, which sets the incentive (Collector tier,
 * or half of the MAS incentive with ORC). Assigned members of several MAS go as one batch per branch and MAS.
 * DTO Yes or No (owner, November 11, 2026): Yes earns no incentive, so the whole amount is remitted, and ORC is off.
 * Every Collector has the choice, being a virtual MAS too (owner, November 6, 2026); it starts on the workspace open.
 */
type Account = {
  id: string; memberId: string; memberNumber: string; memberName: string; programId: string; programName: string; mas: string; branchId: string; branch: string;
  basePay: number; flexible: boolean; maxMonthlyPayment: number | null; flexibleBasePay: number | null; tiers: IncentiveTier[]; pendingIn: string;
  status: string; temporarilySuspended: boolean; suspendedAt: string; forfeitedAt: string; nextMonth: string; nextNop: number;
  lastCoveredMonth: string; unpaidMonths: number; latestOrDate: string; blocked: string;
};
type Entry = { enrollmentId: string; memberName: string; programName: string; months: number; monthFrom: string; monthTo: string; nopFrom: number; nopTo: number; amount: number; incentive: number; remittance: number; orDate: string; waiver: boolean };
type Submission = {
  id: string; branchId: string; branch: string; status: "Submitted" | "Remitted" | "Rejected" | "Saved"; entries: Entry[]; entryCount: number; totalAmount: number; totalIncentive: number;
  submittedAt: string; returnReason: string; reviewedByName: string; incentiveDeadline: string; remittedAt: string; remittedByName: string;
  mas: string; collectedBy: CollectedBy; memberMas: string; orc: boolean; dto: boolean; autoSubmitted: boolean; rejectionSeen: boolean; fidelity: number;
};
type Profile = { employeeId: string; name: string; branches: Array<{ id: string; name: string }> };
type CollectedBy = "MAS" | "Collector";
/** What the server says the submitter may do (lib/collection-submissions.ts collectorContext). */
type CollectorInfo = { isCollector: boolean; masOptions: Array<{ employeeId: string; name: string; own: boolean; branchIds: string[] }>; collectedBy: CollectedBy; memberMasEmployeeId: string };
/** Who collected and whose members, as chosen; "" lets the server decide (it follows the workspace open). */
type Choice = { collectedBy: CollectedBy | ""; mas: string };
/** One member in the batch being filled: what the MAS chose. `amount`: typed on a flexible program; "" is its Base Pay, or the minimum if none. */
type BatchItem = { enrollmentId: string; months: number; amount: string; waiver: boolean };

const monthsText = (from: string, to: string) => from === to ? formatMonth(from) : `${formatMonth(from)} – ${formatMonth(to)}`;
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export default function MasCollectionsPage() {
  const [profile, setProfile] = useState<Profile | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [submissions, setSubmissions] = useState<Submission[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  // Which branch's members are listed ("" = every branch). The batch itself may mix branches.
  const [branchId, setBranchId] = useState("");
  const [batch, setBatch] = useState<BatchItem[]>([]);
  const [search, setSearch] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [justAdded, setJustAdded] = useState("");
  // The one member of the batch opened for editing (owner, November 9, 2026); the others are one-line rows, so a long
  // batch does not need much scrolling. The member just added opens.
  const [openId, setOpenId] = useState("");
  const [collector, setCollector] = useState<CollectorInfo | null>(null);
  const [choice, setChoice] = useState<Choice>({ collectedBy: "", mas: "" });
  const [orc, setOrc] = useState(false);
  // A Collector's batch marked DTO (owner, November 11, 2026): no incentive, the whole amount remitted; no ORC then.
  const [dto, setDto] = useState(false);
  // Two tabs (owner, November 4, 2026): with many members, My submissions was far below the list.
  const [view, setView] = useState<"collect" | "submissions">("collect");
  const offDays = useDeclaredNonWorkingDays();
  const today = manilaNow().date;
  // What the list shows: the server's answer for the current choice.
  const asCollector = collector?.collectedBy === "Collector";
  const memberMas = asCollector ? collector?.masOptions.find((item) => item.employeeId === collector.memberMasEmployeeId) : undefined;
  // As Collector with nobody chosen: the members assigned to them, who can be of several MAS.
  const assigned = asCollector && !memberMas;
  const perBatch = assigned ? "branch and MAS" : "branch";
  const quoteAs = { role: asCollector ? "Collector" as const : "MAS" as const, orc: asCollector && orc && !dto, dto: asCollector && dto };

  // The filters survive leaving the page (lib/use-form-draft.ts); the batch itself is kept on the server, below.
  useFormDraft("mas-collections", { branchId, choice, orc, dto, view }, (draft) => {
    setView(draft.view === "submissions" ? "submissions" : "collect");
    setBranchId(draft.branchId ?? "");
    if (draft.choice) setChoice({ collectedBy: draft.choice.collectedBy === "Collector" || draft.choice.collectedBy === "MAS" ? draft.choice.collectedBy : "", mas: String(draft.choice.mas ?? "") });
    setOrc(draft.orc === true);
    setDto(draft.dto === true);
  });

  // The batch is saved on the server as it changes, so what is forgotten is sent after midnight (lib/collection-submissions.ts).
  const [draftProblem, setDraftProblem] = useState("");
  const draftLoaded = useRef(false);
  const draftSaved = useRef(false);
  const unsavedDraft = useRef("");
  const saveDraft = useCallback(async () => {
    const body = unsavedDraft.current;
    if (!body) return;
    unsavedDraft.current = "";
    try {
      const response = await fetch("/api/collection-submissions", { method: "PUT", headers: { "Content-Type": "application/json" }, body, keepalive: true });
      const result = await response.json();
      setDraftProblem(response.ok && result.success ? "" : result.message || "Unable to save the batch.");
    } catch { setDraftProblem("This batch is not saved yet: check your connection, or it will not reach the clerk."); }
  }, []);
  const draftBody = JSON.stringify({ entries: batch, collectedBy: choice.collectedBy || collector?.collectedBy || "MAS", memberMasEmployeeId: choice.mas, orc: orc && !dto, dto });
  useEffect(() => {
    if (!draftLoaded.current || (!batch.length && !draftSaved.current)) return;
    draftSaved.current = batch.length > 0;
    unsavedDraft.current = draftBody;
    const timer = window.setTimeout(() => void saveDraft(), 600);
    return () => window.clearTimeout(timer);
  }, [draftBody, batch.length, saveDraft]);
  useEffect(() => () => void saveDraft(), [saveDraft]);

  useEffect(() => {
    const controller = new AbortController();
    fetch(`/api/collection-submissions?view=mine&collectedBy=${encodeURIComponent(choice.collectedBy)}&mas=${encodeURIComponent(choice.mas)}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || "Unable to load your members.");
        setProfile(result.profile); setCollector(result.collector ?? null); setAccounts(result.accounts ?? []); setSubmissions(result.submissions ?? []); setError("");
        // Members already waiting for the clerk (sent after midnight, say) leave the batch.
        const waiting = new Set(((result.accounts ?? []) as Account[]).filter((account) => account.pendingIn).map((account) => account.id));
        if (draftLoaded.current) { if (waiting.size) setBatch((current) => current.filter((pick) => !waiting.has(pick.enrollmentId))); return; }
        draftLoaded.current = true;
        if (!result.draft?.entries?.length) return;
        setBatch((result.draft.entries as BatchItem[]).filter((item) => !waiting.has(item.enrollmentId)).map(({ enrollmentId, months, amount, waiver }) => ({ enrollmentId, months, amount, waiver })));
        setChoice({ collectedBy: result.draft.collectedBy === "Collector" ? "Collector" : "MAS", mas: result.draft.memberMasEmployeeId ?? "" });
        setOrc(result.draft.orc === true);
        setDto(result.draft.dto === true);
      })
      .catch((failure) => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Unable to load your members."); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision, choice]);
  // A clerk saving or returning a batch shows here without reloading.
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useLiveRefresh(["collection_submissions", "collections"], reload, 3000);

  // The member just added: scrolled into view (its card, wherever its branch group is) and highlighted for a moment.
  useEffect(() => {
    if (!justAdded) return;
    document.getElementById(`batch-${justAdded}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
    const timer = window.setTimeout(() => setJustAdded(""), 2500);
    return () => window.clearTimeout(timer);
  }, [justAdded]);

  const branches = profile?.branches ?? [];
  const manyBranches = branches.length > 1;
  const filterBranch = branches.find((item) => item.id === branchId);
  const byId = useMemo(() => new Map(accounts.map((account) => [account.id, account])), [accounts]);
  const month = today.slice(0, 7);
  const branchAccounts = accounts.filter((account) => !filterBranch || account.branchId === filterBranch.id);
  const isDue = (account: Account) => !account.blocked && !account.pendingIn && Boolean(account.nextMonth) && account.nextMonth <= month;
  const dueCount = branchAccounts.filter(isDue).length;
  const query = search.trim().toLowerCase();
  const listed = branchAccounts
    .filter((account) => (showAll || query ? true : isDue(account)) && (!query || `${account.memberName} ${account.memberNumber} ${account.programName}`.toLowerCase().includes(query)))
    // Most urgent first: closest to forfeiting, then by name.
    .sort((a, b) => Number(Boolean(a.blocked)) - Number(Boolean(b.blocked)) || (a.forfeitedAt || "9999").localeCompare(b.forfeitedAt || "9999") || a.memberName.localeCompare(b.memberName));

  const rows = batch.map((pick) => {
    const account = byId.get(pick.enrollmentId);
    const orDate = today;
    if (!account) return { pick, account, orDate, quote: null, problem: assigned ? "Not assigned to you. Remove them." : asCollector ? `Not a member of ${memberMas?.name ?? "the MAS chosen"}. Remove them.` : "This member is no longer in your list. Remove them." };
    if (account.blocked) return { pick, account, orDate, quote: null, problem: account.blocked };
    try { return { pick, account, orDate, quote: masCollectionQuote(account, pick.months, quoteAs, account.flexible && pick.amount.trim() ? Number(pick.amount) : null), problem: "" }; }
    catch (failure) { return { pick, account, orDate, quote: null, problem: failure instanceof Error ? failure.message : "Cannot be collected." }; }
  });
  type Row = (typeof rows)[number];
  // One branch picked: only its members are shown, totalled and submitted; the others wait in the batch.
  const shownRows = filterBranch ? rows.filter((row) => row.account?.branchId === filterBranch.id) : rows;
  const hiddenCount = rows.length - shownRows.length;
  const needsWaiver = (account: Account | undefined, orDate: string) => Boolean(account?.suspendedAt && orDate >= account.suspendedAt);
  const sum = (list: Row[]) => list.reduce((total, row) => row.quote ? { amount: total.amount + row.quote.amount, incentive: total.incentive + row.quote.incentive, remittance: total.remittance + row.quote.remittance } : total, { amount: 0, incentive: 0, remittance: 0 });
  const totals = sum(shownRows);
  // Each branch is its own batch: its own clerk, its own remittance and deadline (lib/collection-submissions.ts).
  const groups = [...shownRows.reduce((map, row) => {
    const key = `${row.account?.branchId ?? ""}|${assigned ? row.account?.mas ?? "" : ""}`;
    map.set(key, [...(map.get(key) ?? []), row]);
    return map;
  }, new Map<string, Row[]>())].map(([id, list]) => {
    const branchName = list[0].account?.branch ?? "Unknown branch";
    const name = assigned && list[0].account ? `${branchName} · ${list[0].account.mas}` : branchName;
    const firstOrDate = list.map((row) => row.orDate).sort()[0] ?? today;
    return { id, name, rows: list, totals: sum(list), deadline: list[0].account ? incentiveDeadline(firstOrDate, { days: offDays, branch: branchName }) : "" };
  });
  const missingWaiver = shownRows.filter((row) => needsWaiver(row.account, row.orDate) && !row.pick.waiver);
  const problems = shownRows.filter((row) => row.problem);
  // The limit is per branch (owner, November 23, 2026): each branch is its own submission.
  const inBranch = (id: string) => rows.filter((row) => row.account?.branchId === id).length;
  const branchFull = (id: string) => inBranch(id) >= MAX_SUBMISSION_ENTRIES;
  const fullBranches = [...new Set(rows.map((row) => row.account?.branchId ?? ""))].filter((id) => id && branchFull(id) && (!filterBranch || filterBranch.id === id))
    .map((id) => branches.find((item) => item.id === id)?.name ?? rows.find((row) => row.account?.branchId === id)?.account?.branch ?? "A branch");

  const add = (account: Account) => {
    setMessage("");
    if (branchFull(account.branchId)) { setMessage(`A branch's batch holds at most ${MAX_SUBMISSION_ENTRIES} members. Submit ${account.branch} first.`); return; }
    // First added stays on top (owner, November 4, 2026); the effect above scrolls to the card so the MAS sees it and sets the months.
    setBatch((current) => current.some((pick) => pick.enrollmentId === account.id) ? current : [...current, { enrollmentId: account.id, months: Math.max(1, Math.min(account.unpaidMonths || 1, MAX_SUBMISSION_MONTHS)), amount: "", waiver: false }]);
    setJustAdded(account.id);
    setOpenId(account.id);
    setSearch("");
  };
  const change = (id: string, update: Partial<BatchItem>) => setBatch((current) => current.map((pick) => pick.enrollmentId === id ? { ...pick, ...update } : pick));
  const remove = (id: string) => setBatch((current) => current.filter((pick) => pick.enrollmentId !== id));
  // Clears the members shown (one branch, or all of them).
  const reset = () => { const shown = new Set(shownRows.map((row) => row.pick.enrollmentId)); setBatch((current) => current.filter((pick) => !shown.has(pick.enrollmentId))); };
  // Collected by and whose members apply to the whole batch: changing them starts a new batch.
  async function choose(next: Choice) {
    if (next.collectedBy === (collector?.collectedBy ?? choice.collectedBy) && next.mas === (collector?.memberMasEmployeeId ?? choice.mas)) return;
    if (batch.length && !await confirmDialog(`The batch has ${plural(batch.length, "member")}${asCollector && memberMas ? ` of ${memberMas.name}` : ""}. Start a new batch for this choice? They are removed from the batch.`)) return;
    setBatch([]); setMessage(""); setSearch(""); setShowAll(false);
    if (next.collectedBy !== "Collector") { setOrc(false); setDto(false); }
    setChoice(next);
  }

  async function submit() {
    if (!shownRows.length || busy) return;
    if (problems.length) { setOpenId(problems[0].pick.enrollmentId); setMessage(`${problems[0].account?.memberName ?? "A member"}: ${problems[0].problem}`); return; }
    if (missingWaiver.length) { setOpenId(missingWaiver[0].pick.enrollmentId); setMessage(`${missingWaiver[0].account?.memberName} is suspended. Have the member sign the Waiver, then tick Waiver.`); return; }
    const perBranch = groups.map((group) => `${group.name}: ${plural(group.rows.length, "member")}, collected ${formatPeso(roundMoney(group.totals.amount))}; ${quoteAs.dto ? `DTO, no incentive: remit the whole ${formatPeso(roundMoney(group.totals.remittance))}.` : `remit ${formatPeso(roundMoney(group.totals.remittance))} by ${formatDeadline(group.deadline)} to keep your ${formatPeso(roundMoney(group.totals.incentive))} incentive.`}`);
    const intro = groups.length > 1 ? `Submit ${plural(shownRows.length, "member")} as ${groups.length} batches, one per ${perBatch}?` : `Submit ${plural(shownRows.length, "member")} to the ${groups[0]?.name ?? ""} clerk?`;
    const whose = asCollector ? `\n\nCollected by you as Collector, for ${memberMas?.own ? "your own accounts" : memberMas ? `the members of ${memberMas.name}` : "your assigned members"} · ${quoteAs.dto ? "DTO: no incentive" : `ORC ${quoteAs.orc ? "Yes" : "No"}`}.`
      : collector?.isCollector ? "\n\nCollected by you as MAS: your own members, at the MAS incentive." : "";
    if (!await confirmDialog(`${intro} You cannot change it after this; the clerk checks it when you remit the cash. A batch you sent earlier today and not yet remitted is added to, so you remit one total.${whose}\n\n${perBranch.join("\n")}`)) return;
    setBusy(true); setMessage("");
    try {
      await saveDraft();
      const response = await fetch("/api/collection-submissions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        entries: shownRows.map(({ pick: { enrollmentId, months, amount, waiver }, account }) => ({ enrollmentId, months, amount: account?.flexible && amount.trim() ? Number(amount) : null, waiver })),
        collectedBy: asCollector ? "Collector" : "MAS", memberMasEmployeeId: asCollector ? memberMas?.employeeId ?? "" : "", orc: quoteAs.orc, dto: quoteAs.dto,
      }) });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to submit.");
      reset(); setMessage(result.message); reload();
      scrollPageToTop();
    } catch (failure) { setMessage(failure instanceof Error ? failure.message : "Unable to submit."); }
    finally { setBusy(false); }
  }

  if (loading) return <p role="status" className="p-4">Loading your members...</p>;
  if (error) return <p role="alert" className="p-4 text-destructive">{error}</p>;

  const waitingCount = submissions.filter((submission) => submission.status === "Submitted").length;
  const openCount = submissions.filter((submission) => submission.status === "Submitted" || submission.status === "Remitted").length;
  const unseenCount = submissions.filter((submission) => submission.status === "Rejected" && !submission.rejectionSeen).length;
  const showView = (next: typeof view) => { setView(next); scrollPageToTop(); };

  return <div className="mx-auto max-w-3xl space-y-4">
    <div>
      <h1 className="text-2xl font-bold tracking-tight">Submit Collections</h1>
      <p className="text-sm text-muted-foreground">Add each member who paid you and how many months. Today is the OR date. The clerk of each branch types the OR numbers and saves them.</p>
    </div>

    {/* Kept at the top of the screen, so My submissions is one tap away however long the member list is. */}
    <div role="tablist" aria-label="Submit Collections" className="sticky-below-topbar sticky z-20 grid grid-cols-2 gap-1 rounded-lg border bg-muted p-1">
      {([["collect", "Collect"], ["submissions", "My submissions"]] as const).map(([value, label]) => <button key={value} type="button" role="tab" aria-selected={view === value}
        className={`min-h-10 rounded-md px-3 text-sm font-medium ${view === value ? "bg-background shadow-sm" : "text-muted-foreground"}`} onClick={() => showView(value)}>
        {label}{value === "collect" && rows.length ? <Badge variant="secondary" className="ml-2">{rows.length}</Badge> : null}{value === "submissions" && openCount + unseenCount ? <Badge variant={unseenCount ? "destructive" : "default"} className="ml-2">{openCount + unseenCount}</Badge> : null}
      </button>)}
    </div>

    {message && <p role="status" className="flex items-start justify-between gap-2 rounded-lg border bg-muted/40 p-3 text-sm">
      <span>{message}</span>
      <button type="button" className="shrink-0 text-muted-foreground" aria-label="Dismiss" onClick={() => setMessage("")}><X className="h-4 w-4" /></button>
    </p>}

    {view === "submissions" && <MySubmissions submissions={submissions} />}

    {view === "collect" && <>
    {!rows.length && waitingCount > 0 && <p className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
      {plural(waitingCount, "submission")} not yet remitted. Hand the cash to the clerk; <button type="button" className="font-medium underline underline-offset-2" onClick={() => showView("submissions")}>see My submissions</button> for each deadline.
    </p>}

    {/* COLLECTED BY (Collector role): their own members as MAS, or a MAS's members as Collector, with DTO and ORC. */}
    {collector?.isCollector && <Card>
      <CardContent className="space-y-3 p-4">
        <div className="space-y-1">
          <p className="text-sm font-medium">Collected by</p>
          <div role="radiogroup" aria-label="Collected by" className="grid grid-cols-2 gap-1 rounded-lg border bg-muted/50 p-1 text-sm">
            {(["MAS", "Collector"] as const).map((value) => <button key={value} type="button" role="radio" aria-checked={collector.collectedBy === value} disabled={busy}
              onClick={() => void choose({ collectedBy: value, mas: value === "Collector" ? collector.memberMasEmployeeId : "" })}
              className={`min-h-10 rounded-md px-3 font-semibold ${collector.collectedBy === value ? "bg-card text-primary shadow-sm" : "text-muted-foreground"}`}>{value === "MAS" ? "MAS: my members" : "Collector"}</button>)}
          </div>
          {!asCollector && <p className="text-xs text-muted-foreground">Your own members with no Collector assigned, at the MAS incentive. Those with a Collector assigned go as Collector.</p>}
        </div>
        {asCollector && <>
          <label className="block space-y-1">
            <span className="text-sm font-medium">Whose members?</span>
            <select className="h-11 w-full rounded-md border bg-background px-3 text-base" value={collector.memberMasEmployeeId} disabled={busy}
              onChange={(event) => void choose({ collectedBy: "Collector", mas: event.target.value })}>
              <option value="">My assigned members</option>
              {collector.masOptions.map((item) => <option key={item.employeeId} value={item.employeeId}>{item.own ? "My own accounts" : item.name}{manyBranches ? ` · ${item.branchIds.map((id) => branches.find((branch) => branch.id === id)?.name).filter(Boolean).join(", ")}` : ""}</option>)}
            </select>
            <span className="block text-xs text-muted-foreground">{assigned ? "The members assigned to you, of any MAS. " : "Only their members are listed. "}You remit the cash; each payment stays with its MAS.</span>
          </label>
          <div className="space-y-1">
            <p className="text-sm font-medium">DTO (Direct to Office)</p>
            <div role="radiogroup" aria-label="DTO" className="grid grid-cols-2 gap-1 rounded-lg border bg-muted/50 p-1 text-sm">
              {([[false, "No"], [true, "Yes"]] as const).map(([value, label]) => <button key={label} type="button" role="radio" aria-checked={dto === value} disabled={busy} onClick={() => { setDto(value); if (value) setOrc(false); }}
                className={`min-h-10 rounded-md px-3 font-semibold ${dto === value ? "bg-card text-primary shadow-sm" : "text-muted-foreground"}`}>{label}</button>)}
            </div>
            <p className="text-xs text-muted-foreground">{dto ? "Yes: no incentive on this batch; you remit the whole amount collected." : "No: you earn the incentive below."} Applies to the whole batch.</p>
          </div>
          {!dto && <div className="space-y-1">
            <p className="text-sm font-medium">ORC (outright commission)</p>
            <div role="radiogroup" aria-label="ORC" className="grid grid-cols-2 gap-1 rounded-lg border bg-muted/50 p-1 text-sm">
              {([[false, "No"], [true, "Yes"]] as const).map(([value, label]) => <button key={label} type="button" role="radio" aria-checked={orc === value} disabled={busy} onClick={() => setOrc(value)}
                className={`min-h-10 rounded-md px-3 font-semibold ${orc === value ? "bg-card text-primary shadow-sm" : "text-muted-foreground"}`}>{label}</button>)}
            </div>
            <p className="text-xs text-muted-foreground">{orc ? "Yes: you earn half of the MAS incentive; the other half is remitted." : "No: you earn the Collector incentive."} Applies to the whole batch.</p>
          </div>}
        </>}
      </CardContent>
    </Card>}

    {/* BRANCH: one branch shows only its members, in the batch and in the list; All branches shows every branch. */}
    {manyBranches && <div role="radiogroup" aria-label="Branch" className="flex gap-2 overflow-x-auto pb-1">
      {[{ id: "", name: "All branches" }, ...branches].map((item) => {
        const count = item.id ? rows.filter((row) => row.account?.branchId === item.id).length : rows.length;
        return <Button key={item.id || "all"} type="button" size="sm" role="radio" aria-checked={branchId === item.id} variant={branchId === item.id ? "default" : "outline"} className="h-9 shrink-0" onClick={() => setBranchId(item.id)}>{item.name}{count ? ` (${count})` : ""}</Button>;
      })}
    </div>}
    {hiddenCount > 0 && <p className="-mt-2 text-xs text-muted-foreground">
      {plural(hiddenCount, "more member")} of other branches {hiddenCount === 1 ? "is" : "are"} in your batch. <button type="button" className="font-medium text-primary underline-offset-2 hover:underline" onClick={() => setBranchId("")}>Show all branches</button>
    </p>}

    {/* THE BATCH: grouped by branch, since each branch is submitted as its own batch. */}
    {shownRows.length > 0 && <section aria-label="This batch" className="space-y-4">
      <h2 className="text-lg font-semibold">{filterBranch ? `${filterBranch.name} batch` : "This batch"} · {plural(shownRows.length, "member")}{groups.length > 1 ? ` · ${groups.length} branches` : ""}</h2>
      <p className="-mt-2 text-xs text-muted-foreground">Not submitted yet. Members still here at midnight are sent to the clerk automatically: remove anyone who did not pay. Tap a member to change the months or remove them.</p>
      {draftProblem && <p role="alert" className="text-sm font-medium text-destructive">{draftProblem}</p>}
      {groups.length > 1 && <p className="-mt-2 text-xs text-muted-foreground">Each {perBatch} is sent as its own batch, to that branch&apos;s clerk, with its own remittance.</p>}
      {groups.map((group) => <div key={group.id} className="space-y-3">
        {(manyBranches || groups.length > 1) && <div className="flex flex-wrap items-baseline justify-between gap-x-3 border-b pb-1">
          <h3 className="font-semibold">{group.name} <span className="text-sm font-normal text-muted-foreground">· {plural(group.rows.length, "member")}</span></h3>
          <p className="text-xs text-muted-foreground">Remit <strong className="text-foreground">{formatPeso(roundMoney(group.totals.remittance))}</strong>{group.deadline ? ` by ${formatDeadline(group.deadline)}` : ""}</p>
        </div>}
        <div className="space-y-2">
        {group.rows.map(({ pick, account, orDate, quote, problem }) => openId !== pick.enrollmentId
          // Closed: one line with the months, the amount and what to remit; a problem or a missing Waiver shows in amber.
          ? <button key={pick.enrollmentId} id={`batch-${pick.enrollmentId}`} type="button" onClick={() => setOpenId(pick.enrollmentId)} aria-label={`Edit ${account?.memberName ?? "member"}`}
              className={`flex min-h-14 w-full scroll-mt-4 items-center gap-3 rounded-lg border bg-card px-3 py-2 text-left transition-shadow hover:bg-muted/40 ${justAdded === pick.enrollmentId ? "ring-2 ring-primary" : ""} ${problem || (needsWaiver(account, orDate) && !pick.waiver) ? "border-amber-400" : ""}`}>
              <span className="min-w-0 flex-1">
                <span className="block break-words text-sm font-semibold">{account?.memberName ?? "Unknown member"}</span>
                <span className="block break-words text-xs text-muted-foreground">{plural(pick.months, "month")}{quote ? ` · ${monthsText(quote.monthFrom, quote.monthTo)}` : ""}{account ? ` · ${account.programName}` : ""}</span>
                {problem ? <span className="block truncate text-xs font-medium text-destructive">{problem}</span>
                  : needsWaiver(account, orDate) && !pick.waiver ? <span className="flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400"><AlertTriangle className="h-3 w-3" /> Tick Waiver</span> : null}
              </span>
              {quote && <span className="shrink-0 text-right">
                <span className="block text-sm font-semibold tabular-nums">{formatPeso(quote.amount)}</span>
                <span className="block text-[11px] tabular-nums text-muted-foreground">remit {formatPeso(quote.remittance)}</span>
              </span>}
              <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" />
            </button>
          : <Card key={pick.enrollmentId} id={`batch-${pick.enrollmentId}`} className={`scroll-mt-4 transition-shadow ${justAdded === pick.enrollmentId ? "ring-2 ring-primary" : ""} ${problem || (needsWaiver(account, orDate) && !pick.waiver) ? "border-amber-400" : ""}`}>
          <CardContent className="space-y-3 p-4">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="flex items-start gap-2"><span className="min-w-0 break-words font-semibold">{account?.memberName ?? "Unknown member"}</span>{justAdded === pick.enrollmentId && <Badge className="shrink-0">Added</Badge>}</p>
                <p className="break-words text-xs text-muted-foreground">{account ? `${account.memberNumber} · ${account.programName}` : ""} · OR date {formatDate(orDate)}</p>
              </div>
              <div className="flex shrink-0 items-center">
                <Button type="button" variant="ghost" size="icon" className="h-10 w-10" aria-label={`Remove ${account?.memberName ?? "member"}`} onClick={() => remove(pick.enrollmentId)}><Trash2 className="h-5 w-5" /></Button>
                <Button type="button" variant="outline" size="sm" className="h-10" aria-label={`Close ${account?.memberName ?? "member"}`} onClick={() => setOpenId("")}><ChevronUp className="mr-1 h-4 w-4" />Done</Button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm font-medium">Months paid</span>
              <div className="flex items-center rounded-lg border">
                <Button type="button" variant="ghost" className="h-11 w-11 rounded-r-none" aria-label="One month less" disabled={pick.months <= 1} onClick={() => change(pick.enrollmentId, { months: pick.months - 1 })}><Minus className="h-5 w-5" /></Button>
                <Input type="number" inputMode="numeric" min={1} max={MAX_SUBMISSION_MONTHS} aria-label="Months paid" className="h-11 w-16 rounded-none border-0 border-x text-center text-lg font-semibold"
                  value={pick.months || ""} onChange={(event) => change(pick.enrollmentId, { months: Math.min(MAX_SUBMISSION_MONTHS, Math.max(0, Math.floor(Number(event.target.value) || 0))) })} />
                <Button type="button" variant="ghost" className="h-11 w-11 rounded-l-none" aria-label="One month more" disabled={pick.months >= MAX_SUBMISSION_MONTHS} onClick={() => change(pick.enrollmentId, { months: pick.months + 1 })}><Plus className="h-5 w-5" /></Button>
              </div>
              {account && account.unpaidMonths > 1 && pick.months !== Math.min(account.unpaidMonths, MAX_SUBMISSION_MONTHS) && <button type="button" className="text-xs font-medium text-primary underline-offset-2 hover:underline" onClick={() => change(pick.enrollmentId, { months: Math.min(account.unpaidMonths, MAX_SUBMISSION_MONTHS) })}>
                All {Math.min(account.unpaidMonths, MAX_SUBMISSION_MONTHS)} months behind
              </button>}
            </div>

            {/* Flexible program (owner, November 3, 2026): the member may pay more than the minimum, so the MAS types what was paid. */}
            {account?.flexible && <div className="space-y-1">
              <label className="flex flex-wrap items-center gap-3">
                <span className="text-sm font-medium">Amount paid</span>
                <Input type="number" inputMode="decimal" min={0} step="0.01" aria-label="Amount paid" className="h-11 w-36 text-right text-lg font-semibold tabular-nums"
                  placeholder={(monthlyPay(account) * Math.max(1, pick.months)).toFixed(2)} value={pick.amount} onChange={(event) => change(pick.enrollmentId, { amount: event.target.value })} />
              </label>
              <p className="text-xs text-muted-foreground">Flexible program: {monthlyPay(account) !== account.basePay ? `base pay ${formatPeso(monthlyPay(account))}, ` : ""}at least {formatPeso(account.basePay)} a month{account.maxMonthlyPayment != null ? `, at most ${formatPeso(account.maxMonthlyPayment)} a month` : ""}. Leave empty for the minimum.</p>
            </div>}

            {quote && <>
              <p className="text-sm text-muted-foreground">Covers <strong className="text-foreground">{monthsText(quote.monthFrom, quote.monthTo)}</strong> · NOP {quote.nopFrom === quote.nopTo ? quote.nopFrom : `${quote.nopFrom}–${quote.nopTo}`}</p>
              <dl className="grid grid-cols-3 gap-2 rounded-lg bg-muted/40 p-2 text-center">
                <div><dt className="text-[11px] text-muted-foreground">Collect</dt><dd className="font-semibold tabular-nums">{formatPeso(quote.amount)}</dd></div>
                <div><dt className="text-[11px] text-muted-foreground">Your incentive</dt><dd className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">{formatPeso(quote.incentive)}</dd></div>
                <div><dt className="text-[11px] text-muted-foreground">To remit</dt><dd className="font-semibold tabular-nums">{formatPeso(quote.remittance)}</dd></div>
              </dl>
            </>}
            {problem && <p className="text-sm font-medium text-destructive">{problem}</p>}

            {/* A suspended account takes a payment only with the member's signed Waiver (lib/account-rules.ts). */}
            {needsWaiver(account, orDate) && <label className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border p-3 text-sm ${pick.waiver ? "border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/30" : "border-amber-300 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/30"}`}>
              <input type="checkbox" className="h-5 w-5 shrink-0" checked={pick.waiver} onChange={(event) => change(pick.enrollmentId, { waiver: event.target.checked })} />
              <span><strong>Waiver *</strong> Suspended since {formatDate(account?.suspendedAt)}. Tick only after the member signs the Waiver; bring it with the cash.</span>
            </label>}
          </CardContent>
        </Card>)}
        </div>
      </div>)}
    </section>}

    {/* MEMBERS: the MAS's own accounts, in one branch or all of them; those still owing this month first. */}
    <Card>
      <CardHeader className="space-y-3 pb-3">
        <CardTitle className="text-lg">{asCollector && memberMas && !memberMas.own ? `Add a member of ${memberMas.name} who paid` : "Add a member who paid"}</CardTitle>
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <Input type="search" className="h-11 pl-9 text-base" placeholder="Search name, PH number or program" value={search} onChange={(event) => setSearch(event.target.value)} aria-label={asCollector ? "Search the members" : "Search your members"} />
        </div>
        {!query && <div role="radiogroup" aria-label="Which members" className="grid grid-cols-2 gap-1 rounded-lg border bg-muted/50 p-1 text-sm">
          {([[false, `To collect (${dueCount})`], [true, `All (${branchAccounts.length})`]] as const).map(([value, label]) => <button key={label} type="button" role="radio" aria-checked={showAll === value} onClick={() => setShowAll(value)}
            className={`min-h-10 rounded-md px-3 font-semibold ${showAll === value ? "bg-card text-primary shadow-sm" : "text-muted-foreground"}`}>{label}</button>)}
        </div>}
      </CardHeader>
      <CardContent>
        {listed.length ? <ul className="divide-y">
          {/* Names wrap, never cut off: on a phone a cut name hid JR. or SR. (owner, December 1, 2026). */}
          {listed.map((account) => {
            const inBatch = batch.some((pick) => pick.enrollmentId === account.id);
            const waiting = Boolean(account.pendingIn);
            return <li key={account.id} className={`flex items-center gap-3 py-3 ${inBatch || waiting ? "opacity-70" : ""}`}>
              <div className="min-w-0 flex-1">
                <p className="flex items-start gap-2"><span className="min-w-0 break-words font-semibold">{account.memberName}</span><Badge className={`shrink-0 border font-mono text-[10px] ${mamStatusClass(account.status)}`}>{account.status}</Badge></p>
                <p className="break-words text-xs text-muted-foreground">{account.memberNumber} · {account.programName} · {formatPeso(monthlyPay(account))}/month{manyBranches && !filterBranch ? ` · ${account.branch}` : ""}{assigned ? ` · ${account.mas}` : ""}</p>
                {account.blocked ? <p className="text-xs text-destructive">{account.blocked}</p> : <p className="text-xs text-muted-foreground">Next month due {formatMonth(account.nextMonth)}{account.unpaidMonths > 1 ? ` · ${account.unpaidMonths} months behind` : ""}</p>}
                {!account.blocked && account.temporarilySuspended && <p className="flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400"><AlertTriangle className="h-3 w-3" /> Suspended: Waiver needed · forfeits {formatDate(account.forfeitedAt)}</p>}
              </div>
              {inBatch ? <span className="flex shrink-0 items-center gap-1 text-sm font-medium text-emerald-700 dark:text-emerald-400"><CheckCircle2 className="h-4 w-4" /> Added</span>
                : waiting ? <span className="max-w-24 shrink-0 text-right text-xs text-muted-foreground">Already submitted, waiting for the clerk</span>
                : <Button type="button" className="h-11 shrink-0 px-4" disabled={Boolean(account.blocked) || branchFull(account.branchId)} onClick={() => add(account)}><Plus className="mr-1 h-4 w-4" />Add</Button>}
            </li>;
          })}
        </ul> : <p className="py-6 text-center text-sm text-muted-foreground">{assigned && !branchAccounts.length ? "No members are assigned to you. Choose whose members above, or ask HR." : query ? "No member matches your search." : showAll ? (filterBranch ? "You have no members in this branch." : "You have no members.") : "Everyone is paid through this month. Tap All to collect an advance."}</p>}
        {fullBranches.length > 0 && <p className="pt-2 text-center text-xs text-muted-foreground">{fullBranches.join(", ")}: the batch is full ({MAX_SUBMISSION_ENTRIES} members per branch). Submit it, then add the rest.</p>}
      </CardContent>
    </Card>

    {/* TOTALS AND SUBMIT: kept at the bottom of the screen while the batch is filled. */}
    {shownRows.length > 0 && <div className="sticky bottom-0 z-20 rounded-t-xl border bg-card p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_12px_rgba(0,0,0,0.08)]">
      <div className="mx-auto max-w-3xl space-y-2">
        <div className="grid grid-cols-3 gap-2 text-center">
          <div><p className="text-[11px] text-muted-foreground">Collected</p><p className="font-bold tabular-nums">{formatPeso(roundMoney(totals.amount))}</p></div>
          <div><p className="text-[11px] text-muted-foreground">Your incentive</p><p className="font-bold tabular-nums text-emerald-700 dark:text-emerald-400">{formatPeso(roundMoney(totals.incentive))}</p></div>
          <div><p className="text-[11px] text-muted-foreground">To remit</p><p className="font-bold tabular-nums">{formatPeso(roundMoney(totals.remittance))}</p></div>
        </div>
        {groups.length === 1 && groups[0].deadline && <p className="text-center text-xs text-muted-foreground">Remit at the office by <strong className="text-foreground">{formatDeadline(groups[0].deadline)}</strong> to keep the incentive. Later, the whole {formatPeso(roundMoney(totals.amount))} is remitted. Check before submitting: only the clerk can change it after.</p>}
        {groups.length > 1 && <p className="text-center text-xs text-muted-foreground">Sent as {groups.length} batches, one per {perBatch}: remit each at its branch by its deadline above to keep the incentive. Check before submitting: only the clerk can change it after.</p>}
        {(problems.length > 0 || missingWaiver.length > 0) && <p className="text-center text-xs font-medium text-destructive">{problems.length ? `${problems[0].account?.memberName ?? "A member"}: ${problems[0].problem}` : `${missingWaiver[0].account?.memberName}: tick Waiver after the member signs it.`}</p>}
        <div className="flex gap-2">
          <Button type="button" variant="outline" className="h-12" aria-label="Clear the batch" onClick={async () => { if (await confirmDialog(filterBranch ? `Remove every ${filterBranch.name} member from the batch?` : "Remove every member from this batch?")) reset(); }}><X className="h-5 w-5" /></Button>
          <Button type="button" className="h-12 flex-1 text-base" disabled={busy || Boolean(problems.length)} onClick={() => void submit()}>{busy ? "Submitting..." : `Submit ${plural(shownRows.length, "member")}${filterBranch ? ` of ${filterBranch.name}` : groups.length > 1 ? ` (${groups.length} batches)` : ""}`}</Button>
        </div>
      </div>
    </div>}
    </>}
  </div>;
}

/**
 * The MAS's or Collector's submissions, read only. Only the clerk changes one: the clerk marks it Remitted when the cash
 * is handed over (a MAS cannot mark it themselves; that time decides the incentive), then types the OR numbers and saves it.
 * Laid out around the money (owner, November 9, 2026): a summary of the cash still to hand over on top, and on each
 * submission Collected, Incentive and To remit (or Remitted) as figures, with the members and their amounts on request.
 */
type Figures = { remit: number; incentive: number; kept: boolean; late: boolean };

/** What a submission asks to hand over, or what was handed over: the whole amount once the deadline is missed. */
function figuresOf(submission: Submission, now: string): Figures {
  const deadline = submission.incentiveDeadline;
  const late = Boolean(deadline) && (submission.status === "Submitted" ? now > deadline
    : (submission.status === "Remitted" || submission.status === "Saved") && Boolean(submission.remittedAt) && submission.remittedAt > deadline);
  const kept = !late && submission.status !== "Rejected";
  return { remit: roundMoney(kept ? submission.totalAmount - submission.totalIncentive : submission.status === "Rejected" ? 0 : submission.totalAmount), incentive: submission.totalIncentive, kept, late };
}

function Figure({ label, value, tone = "", note = "" }: { label: string; value: string; tone?: string; note?: string }) {
  return <div className="min-w-0 rounded-md bg-muted/50 px-2 py-2 text-center">
    <p className="text-[11px] text-muted-foreground">{label}</p>
    <p className={`truncate text-base font-bold tabular-nums ${tone}`}>{value}</p>
    {note && <p className="text-[10px] text-muted-foreground">{note}</p>}
  </div>;
}

function MySubmissions({ submissions: all }: { submissions: Submission[] }) {
  const [expanded, setExpanded] = useState(false);
  const seenRef = useSeenRejections("/api/collection-submissions", all.filter((submission) => submission.status === "Rejected" && !submission.rejectionSeen).map((submission) => submission.id).join(","));
  if (!all.length) return <p className="p-4 text-center text-sm text-muted-foreground">No submissions yet.</p>;
  const clock = manilaNow();
  const now = `${clock.date} ${clock.time}`;
  // Those still waiting for the clerk always show; finished ones beyond the latest few on request.
  const open = all.filter((submission) => submission.status === "Submitted" || submission.status === "Remitted");
  const submissions = expanded ? all : all.filter((submission, index) => open.includes(submission) || index < 5);
  const hidden = all.length - submissions.length;
  // The cash still in hand: submitted, not yet received by the clerk.
  const waiting = all.filter((submission) => submission.status === "Submitted");
  const toHandOver = roundMoney(waiting.reduce((sum, submission) => sum + figuresOf(submission, now).remit, 0));
  const waitingCollected = roundMoney(waiting.reduce((sum, submission) => sum + submission.totalAmount, 0));
  const waitingIncentive = roundMoney(waiting.filter((submission) => figuresOf(submission, now).kept).reduce((sum, submission) => sum + submission.totalIncentive, 0));
  const nextDeadline = waiting.map((submission) => submission.incentiveDeadline).filter((deadline) => deadline && deadline >= now).sort()[0] ?? "";
  const anyLate = waiting.some((submission) => figuresOf(submission, now).late);
  const beingEncoded = all.filter((submission) => submission.status === "Remitted").length;
  const tone = { Submitted: "secondary", Remitted: "default", Rejected: "destructive", Saved: "default" } as const;
  const label = { Submitted: "Not yet remitted", Remitted: "Remitted: being encoded", Rejected: "Rejected", Saved: "Saved by the clerk" } as const;

  return <div ref={seenRef} className="space-y-3">
    {/* WHAT TO HAND OVER: the total of every submission not yet received by the clerk. */}
    {waiting.length > 0 ? <Card className={anyLate ? "border-amber-400 dark:border-amber-700" : "border-primary/40"}>
      <CardContent className="space-y-3 p-4">
        <div className="text-center">
          <p className="text-sm text-muted-foreground">Cash to hand over to the clerk</p>
          <p className="text-3xl font-bold tabular-nums">{formatPeso(toHandOver)}</p>
          <p className="text-xs text-muted-foreground">{plural(waiting.length, "submission")} not yet remitted</p>
        </div>
        <div className="grid grid-cols-2 gap-2">
          <Figure label="Collected" value={formatPeso(waitingCollected)} />
          <Figure label="Your incentive" value={formatPeso(waitingIncentive)} tone="text-emerald-700 dark:text-emerald-400" note="kept if remitted in time" />
        </div>
        {nextDeadline && <p className="text-center text-xs text-muted-foreground">Next deadline: <strong className="text-foreground">{formatDeadline(nextDeadline)}</strong></p>}
        {anyLate && <p className="text-center text-xs font-medium text-amber-700 dark:text-amber-400">A deadline has passed: for that submission the whole amount collected is remitted, with no incentive.</p>}
      </CardContent>
    </Card> : <p className="rounded-lg border bg-muted/40 p-3 text-center text-sm text-muted-foreground">Nothing to hand over: every submission has been received by the clerk.{beingEncoded ? ` ${plural(beingEncoded, "submission")} still being encoded.` : ""}</p>}

    <Card>
      <CardHeader className="pb-3"><CardTitle className="text-lg">My submissions</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        {submissions.map((submission) => {
          const figures = figuresOf(submission, now);
          const rejected = submission.status === "Rejected";
          const handedOver = submission.status === "Remitted" || submission.status === "Saved";
          return <div key={submission.id} className={`space-y-3 rounded-lg border p-3 text-sm ${submission.status === "Submitted" ? (figures.late ? "border-amber-400 dark:border-amber-700" : "border-primary/40") : ""}`}>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="font-semibold">{formatDateTime(submission.submittedAt)}</p>
                <p className="text-xs text-muted-foreground">{submission.branch} · {plural(submission.entryCount, "member")}{submission.collectedBy === "Collector" ? ` · as Collector for ${submission.memberMas === submission.mas ? "your own accounts" : submission.memberMas} · ${submission.dto ? "DTO" : `ORC ${submission.orc ? "Yes" : "No"}`}` : ""}</p>
              </div>
              <Badge variant={tone[submission.status]}>{label[submission.status]}</Badge>
            </div>

            <div className={`grid grid-cols-3 gap-2 ${rejected ? "opacity-60" : ""}`}>
              <Figure label="Collected" value={formatPeso(submission.totalAmount)} />
              <Figure label={figures.late ? "Incentive lost" : "Incentive"} value={formatPeso(figures.incentive)} tone={figures.late ? "text-amber-700 line-through dark:text-amber-400" : "text-emerald-700 dark:text-emerald-400"} />
              <Figure label={handedOver ? "Remitted" : "To remit"} value={rejected ? "—" : formatPeso(figures.remit)} tone={submission.status === "Submitted" ? "text-primary" : ""} />
            </div>

            {submission.status === "Submitted" && submission.incentiveDeadline && <p className={figures.late ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground"}>
              {figures.late ? `The ${formatDeadline(submission.incentiveDeadline)} deadline has passed: remit the whole ${formatPeso(submission.totalAmount)}.` : <>Remit by <strong className="text-foreground">{formatDeadline(submission.incentiveDeadline)}</strong> to keep the incentive.</>}
            </p>}
            {handedOver && submission.remittedAt && <p className={figures.late ? "font-medium text-amber-700 dark:text-amber-400" : "font-medium text-emerald-700 dark:text-emerald-400"}>
              Received by {submission.remittedByName || "the clerk"} on {formatDateTime(submission.remittedAt)}{submission.incentiveDeadline ? (figures.late ? ": after the deadline, the incentive is forfeited." : ": in time, you keep your incentive.") : "."}
            </p>}
            {submission.status === "Saved" && submission.reviewedByName && <p className="text-xs text-muted-foreground">Checked and saved by {submission.reviewedByName}</p>}
            {rejected && <p className="font-medium text-destructive">Rejected{submission.reviewedByName ? ` by ${submission.reviewedByName}` : ""}: {submission.returnReason}. Nothing to remit; these members can be added to a new batch.</p>}
            {submission.autoSubmitted && <p className="font-medium text-amber-700 dark:text-amber-400">Sent automatically after midnight: you did not press Submit.</p>}
            {submission.fidelity > 0 && <p className="font-medium text-emerald-700 dark:text-emerald-400">Fidelity {formatPeso(submission.fidelity)} added with this batch: your own savings.</p>}

            <details className="group rounded-md border">
              <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium">See the {plural(submission.entries.length, "member")}</summary>
              <ul className="divide-y border-t">
                {submission.entries.map((entry, index) => <li key={`${entry.enrollmentId}-${index}`} className="space-y-1 px-3 py-2">
                  <p className="flex items-baseline justify-between gap-2"><span className="min-w-0 break-words font-medium">{entry.memberName}</span><span className="shrink-0 font-semibold tabular-nums">{formatPeso(entry.amount)}</span></p>
                  <p className="text-xs text-muted-foreground">{entry.programName} · {plural(entry.months, "month")}{entry.monthFrom ? ` (${monthsText(entry.monthFrom, entry.monthTo)})` : ""}{entry.waiver ? " · Waiver" : ""}</p>
                  <p className="flex justify-between gap-2 text-xs tabular-nums"><span className="text-emerald-700 dark:text-emerald-400">Incentive {formatPeso(entry.incentive)}</span><span>To remit {formatPeso(entry.remittance)}</span></p>
                </li>)}
              </ul>
            </details>
          </div>;
        })}
        {(hidden > 0 || expanded) && <Button type="button" variant="outline" className="h-11 w-full" onClick={() => setExpanded((value) => !value)}>{expanded ? "Show fewer" : `Show ${plural(hidden, "older submission")}`}</Button>}
      </CardContent>
    </Card>
  </div>;
}
