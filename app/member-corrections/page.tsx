"use client";

import { OrNoLetterCheck } from "@/components/or-no-letter-check";
import { useCallback, useEffect, useMemo, useState } from "react";
import { UserPlus, UserRoundCog } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDate as showDate } from "@/lib/date-format";
import { manilaToday } from "@/lib/manila-date";
import { formatPeso } from "@/lib/money";

type Found = { id: string; number: string; name: string; birthdate: string };
/** Details a merge can take from either member (lib/member-corrections.ts MERGE_FIELDS). */
const MERGE_FIELDS: Array<[string, string]> = [["surname", "Surname"], ["first_name", "First name"], ["middle_name", "Middle name"], ["name_extension", "Extension"], ["birthdate", "Birthdate"], ["birthplace", "Birthplace"],
  ["gender", "Sex"], ["civil_status", "Civil status"], ["member_contact", "Contact"], ["address", "Address"], ["claimant_name", "Claimant"], ["claimant_contact", "Claimant contact"], ["claimant_address", "Claimant address"]];
type MoveTo = "mine" | "new" | "other";
type Receipt = { id: string; orNumber: string; orDate: string; amount: number; months: number; nopFrom: number; nopTo: number; monthFrom: string; monthTo: string; remittance: string };
type Account = { id: string; programId: string; program: string; branch: string; mas: string; doi: string; rate: number; flexible: boolean; status: string; firstNop: number; start: { nop: number; month: string }; receipts: Receipt[];
  newSale: { id: string; applicationNo: string } | null; saleAmount: number | null };
type Member = { member: { id: string; number: string; surname: string; firstName: string; middleName: string; nameExtension: string; birthdate: string }; details?: Record<string, string>; accounts: Account[] };
type Result = { applied: boolean; summary: string; receipts: Array<{ id: string; orNumber: string; orDate: string; amount: number; account: string; program: string; before: string; after: string }>; statuses: Array<{ account: string; program: string; before: string; after: string }>; notes: string[] };
type Tool = "coverage" | "move" | "insert" | "remove" | "sale" | "merge" | "split";

const TOOLS: Array<[Tool, string, string]> = [
  ["coverage", "Fix coverage", "Set where an account's numbering starts (NOP and Month of) and each receipt's months; the receipts are numbered again in OR-date order."],
  ["move", "Move receipts", "Move several receipts to another account of this member; both accounts are numbered again."],
  ["insert", "Insert missing receipt", "Add a receipt that was never encoded. It is saved as already remitted (no slip), so it does not enter Clearing or Remittances."],
  ["remove", "Remove receipts", "Remove receipts that should not be on record, for example one encoded twice or inserted by mistake. The receipts left are numbered again from where the account started. A receipt that is part of a remittance cannot be removed here."],
  ["sale", "Insert New Sale", "Add a New Sale that was never encoded: on an account with no New Sale record (still NS, or already with receipts), or with a new account in another program, whatever accounts the member has. It is saved as already remitted (no slip), like the New Sales from the old system, so it does not enter Clearing, Remittances or a clerk's report. The receipts and NOPs stay as they are."],
  ["merge", "Merge members", "Another member is the same person: everything of theirs moves to this member and the duplicate is removed."],
  ["split", "Split member", "Some receipts, or a whole account (even an NS one with no receipts), belong to a different person: a new member or another existing member takes them."],
];
const nop = (receipt: Receipt) => `NOP ${receipt.nopFrom}${receipt.nopTo > receipt.nopFrom ? `-${receipt.nopTo}` : ""} (${receipt.monthFrom}${receipt.monthTo !== receipt.monthFrom ? ` to ${receipt.monthTo}` : ""})`;
const field = "h-9 w-full rounded-md border bg-background px-3 text-sm";

/**
 * Member Corrections (owner, October 24, 2026; upgrade #4): fix coverage, move receipts, insert a missing receipt, merge
 * and split members (lib/member-corrections.ts). Each tool previews the exact result first; saving needs a reason.
 */
export default function MemberCorrectionsPage() {
  const [member, setMember] = useState<Member | null>(null);
  const [tool, setTool] = useState<Tool>("coverage");
  // Correct a member already in the system, or add one who is missing but has a record (owner, December 1, 2026).
  const [mode, setMode] = useState<"correct" | "add">("correct");
  const [error, setError] = useState("");
  const load = useCallback(async (id: string) => {
    setError("");
    try {
      const response = await fetch(`/api/member-corrections?member=${encodeURIComponent(id)}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to load the member.");
      setMember(result);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Unable to load the member."); }
  }, []);

  return <section className="mx-auto max-w-6xl space-y-6">
    <header className="rounded-2xl page-hero p-5">
      <div className="flex items-center gap-3"><div className="rounded-xl bg-violet-95 p-3 text-violet-40"><UserRoundCog className="size-6" /></div>
        <div><h1 className="text-2xl font-bold">Member Corrections</h1><p className="text-sm text-violet-30/80">Repair a member&apos;s records: coverage and NOPs, receipts on the wrong account, a missing receipt or New Sale, a duplicate member, or two people under one member. Every tool shows the exact result before anything is saved; saving needs a reason and is kept in the Audit Log and Record Corrections.</p></div></div>
    </header>
    <div role="tablist" aria-label="Correct or add a member" className="flex flex-wrap gap-2">
      {([["correct", "Correct member"], ["add", "Add member"]] as const).map(([id, label]) => <Button key={id} type="button" role="tab" aria-selected={mode === id} variant={mode === id ? "default" : "outline"} onClick={() => setMode(id)}>
        {id === "add" ? <UserPlus className="size-4" /> : <UserRoundCog className="size-4" />}{label}</Button>)}
    </div>
    {mode === "add" && <>
      <p className="text-sm text-muted-foreground">Add a member who is not in the system but already has a record (on paper or in the old system): their details, their first program with its New Sale, saved as already remitted so nothing enters Clearing, Remittances or a clerk&apos;s report. After saving, the member opens under Correct member to add their receipts with Insert missing receipt.</p>
      <AddMemberPanel onAdded={(id) => { setMode("correct"); setTool("insert"); void load(id); }} />
    </>}
    {mode === "correct" && <Card><CardContent className="space-y-3 pt-5">
      <MemberPicker label="Member" onPick={(found) => void load(found.id)} />
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    </CardContent></Card>}
    {mode === "correct" && member && <>
      <MemberSummary member={member} />
      <div role="tablist" className="flex flex-wrap gap-1 border-b">{TOOLS.map(([id, label]) => <button key={id} type="button" role="tab" aria-selected={tool === id} onClick={() => setTool(id)} className={`border-b-2 px-3 py-2.5 text-sm font-medium ${tool === id ? "border-primary text-foreground" : "border-transparent text-muted-foreground"}`}>{label}</button>)}</div>
      <p className="text-sm text-muted-foreground">{TOOLS.find(([id]) => id === tool)?.[2]}</p>
      <ToolPanel key={`${tool}-${member.member.id}`} tool={tool} member={member} onSaved={(nextId) => void load(nextId ?? member.member.id)} />
    </>}
  </section>;
}

function MemberPicker({ label, onPick, exclude }: { label: string; onPick: (found: Found) => void; exclude?: string }) {
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<Found[]>([]);
  useEffect(() => {
    if (query.trim().length < 2) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetch(`/api/member-corrections?q=${encodeURIComponent(query.trim())}`, { cache: "no-store", signal: controller.signal })
        .then((response) => response.json()).then((result) => setFound((result.members ?? []).filter((item: Found) => item.id !== exclude))).catch(() => undefined);
    }, 300);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [query, exclude]);
  return <div className="space-y-2">
    <Label htmlFor={`pick-${label}`}>{label}</Label>
    <Input id={`pick-${label}`} placeholder="PH number or name (at least 2 letters)" value={query} onChange={(event) => { setQuery(event.target.value); if (event.target.value.trim().length < 2) setFound([]); }} />
    {query.trim().length >= 2 && found.length > 0 && <ul className="max-h-64 divide-y overflow-y-auto rounded-md border">{found.map((item) => <li key={item.id}>
      <button type="button" className="w-full px-3 py-2 text-left text-sm hover:bg-muted" onClick={() => { onPick(item); setQuery(""); setFound([]); }}><strong>{item.name}</strong> <span className="text-muted-foreground">{item.number}{item.birthdate ? ` · born ${showDate(item.birthdate)}` : ""}</span></button>
    </li>)}</ul>}
  </div>;
}

function MemberSummary({ member }: { member: Member }) {
  const m = member.member;
  return <Card><CardHeader className="pb-2"><CardTitle className="text-base">{m.surname}, {[m.firstName, m.middleName, m.nameExtension].filter(Boolean).join(" ")} · {m.number}{m.birthdate ? ` · born ${showDate(m.birthdate)}` : ""}</CardTitle></CardHeader>
    <CardContent className="space-y-4">{member.accounts.length ? member.accounts.map((account) => <div key={account.id} className="space-y-1">
      <p className="text-sm font-semibold">{account.program} · {account.id} <span className="font-normal text-muted-foreground">· {formatPeso(account.rate)}{account.flexible ? " minimum" : ""}/month · DOI {showDate(account.doi)} · {account.branch} · {account.mas} · {account.status || "—"} · {account.newSale ? `New Sale ${account.newSale.applicationNo ? `app ${account.newSale.applicationNo}` : account.newSale.id}` : "no New Sale record"}</span></p>
      <ReceiptTable receipts={account.receipts} />
    </div>) : <p className="text-sm text-muted-foreground">No accounts.</p>}</CardContent></Card>;
}

function ReceiptTable({ receipts, tick }: { receipts: Receipt[]; tick?: { chosen: Set<string>; toggle: (id: string) => void } }) {
  if (!receipts.length) return <p className="text-xs text-muted-foreground">No posted receipts.</p>;
  return <div className="overflow-x-auto rounded-md border"><table className="w-full min-w-[620px] text-sm"><thead className="bg-muted/50 text-left"><tr>{tick && <th className="w-8 p-2" />}<th className="p-2">OR</th><th className="p-2">OR date</th><th className="p-2 text-right">Amount</th><th className="p-2">Coverage</th><th className="p-2">Remittance</th></tr></thead>
    <tbody>{receipts.map((receipt) => <tr key={receipt.id} className="border-t">{tick && <td className="p-2"><input type="checkbox" aria-label={`Select OR ${receipt.orNumber}`} checked={tick.chosen.has(receipt.id)} onChange={() => tick.toggle(receipt.id)} /></td>}
      <td className="p-2 font-medium">{receipt.orNumber || receipt.id}</td><td className="p-2 tabular-nums">{showDate(receipt.orDate)}</td><td className="p-2 text-right tabular-nums">{formatPeso(receipt.amount)}</td><td className="p-2">{nop(receipt)}</td><td className="p-2 text-xs text-muted-foreground">{receipt.remittance}</td></tr>)}</tbody></table></div>;
}

/** One tool's form, its preview and the save with a reason. The preview is cleared whenever the form changes. */
function ToolPanel({ tool, member, onSaved }: { tool: Tool; member: Member; onSaved: (memberId?: string) => void }) {
  const accounts = member.accounts;
  // Insert New Sale: any account without a New Sale record, NS or with receipts (one New Sale per account), or a new
  // account in another program (owner, November 9, 2026: the member may have NS or any program already).
  const saleless = accounts.filter((item) => !item.newSale);
  const [accountId, setAccountId] = useState((tool === "sale" ? saleless[0]?.id : accounts[0]?.id) ?? "");
  const [branchChoices, setBranchChoices] = useState<string[]>([]);
  const account = accounts.find((item) => item.id === accountId);
  const [form, setForm] = useState<Record<string, string>>({});
  const [months, setMonths] = useState<Record<string, string>>({});
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [other, setOther] = useState<Found | null>(null);
  const [shared, setShared] = useState<string[]>([]);
  // Move receipts (owner, October 27, 2026): to this member's other account, a new account in another program, or another member's account.
  const [moveTo, setMoveTo] = useState<MoveTo>(accounts.length > 1 ? "mine" : "new");
  const [programChoices, setProgramChoices] = useState<Array<{ id: string; name: string; rate: number }>>([]);
  const [moveMember, setMoveMember] = useState<Member | null>(null);
  // A moved receipt's corrected amount (owner, October 28, 2026: a ₱190 receipt that belongs to a ₱180 account).
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  // Merge (owner, October 27, 2026): which member number stays, and whose value of each detail.
  const [keepOther, setKeepOther] = useState(false);
  const [otherFull, setOtherFull] = useState<Member | null>(null);
  const [picks, setPicks] = useState<Record<string, "this" | "duplicate">>({});
  const [preview, setPreview] = useState<Result | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const set = (key: string, value: string) => { setForm((current) => ({ ...current, [key]: value })); setPreview(null); };
  const toggle = (id: string) => { setChosen((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; }); setPreview(null); };
  const number = (value: string | undefined) => (value === undefined || value === "" ? undefined : Number(value));
  // Split: the whole account goes to the other person; always so for an account with no receipts (e.g. NS).
  const splitWhole = form.splitWhole === "yes" || Boolean(account && !account.receipts.length);
  const splitToExisting = splitWhole && form.splitTo === "other";
  const saleToNew = form.saleTarget === "new" || !saleless.length;
  useEffect(() => {
    if (tool !== "sale" || branchChoices.length) return;
    fetch("/api/member-corrections?branches=1", { cache: "no-store" }).then((response) => response.json()).then((result) => setBranchChoices(result.branches ?? [])).catch(() => setBranchChoices([]));
  }, [tool, branchChoices.length]);

  useEffect(() => {
    if ((tool !== "move" && tool !== "sale") || programChoices.length) return;
    fetch("/api/member-corrections?programs=1", { cache: "no-store" }).then((response) => response.json()).then((result) => setProgramChoices(result.programs ?? [])).catch(() => setProgramChoices([]));
  }, [tool, programChoices.length]);
  const loadMember = (id: string) => fetch(`/api/member-corrections?member=${encodeURIComponent(id)}`, { cache: "no-store" }).then((response) => response.json()).then((result) => (result.success ? result as Member : null)).catch(() => null);
  useEffect(() => {
    if (!other) return;
    void loadMember(other.id).then(setOtherFull);
  }, [other]);
  useEffect(() => {
    if (!other) return;
    fetch(`/api/member-corrections?keep=${encodeURIComponent(member.member.id)}&other=${encodeURIComponent(other.id)}`, { cache: "no-store" })
      .then((response) => response.json()).then((result) => setShared(result.shared ?? [])).catch(() => setShared([]));
  }, [other, member.member.id]);

  const input = useMemo(() => {
    if (tool === "coverage") return { enrollmentId: accountId, startNop: number(form.startNop), startMonth: form.startMonth || undefined, doi: form.doi || undefined,
      months: Object.fromEntries(Object.entries(months).filter(([, value]) => value !== "").map(([id, value]) => [id, Number(value)])) };
    if (tool === "move") {
      const corrected = Object.fromEntries(Object.entries(amounts).filter(([id, value]) => chosen.has(id) && value !== "").map(([id, value]) => [id, Number(value)]));
      return moveTo === "new" ? { collectionIds: [...chosen], newProgramId: form.newProgram ?? "", newDoi: form.newDoi ?? "", amounts: corrected }
        : { collectionIds: [...chosen], targetEnrollmentId: (moveTo === "other" ? form.otherTarget : form.target) ?? "", amounts: corrected };
    }
    if (tool === "insert") return { enrollmentId: accountId, orNumber: form.orNumber ?? "", orDate: form.orDate ?? "", amount: number(form.amount), months: number(form.months ?? "1"), collectedByRole: form.role || "MAS",
      mas: form.mas || account?.mas, dateRemitted: form.dateRemitted || undefined, startNop: number(form.startNop), startMonth: form.startMonth || undefined, orNoLetter: form.orNoLetter === "yes" };
    if (tool === "remove") return { collectionIds: [...chosen] };
    if (tool === "sale") {
      const shared = { applicationNo: form.applicationNo ?? "", amountPaid: number(form.saleAmount), dateRemitted: form.saleRemitted || undefined };
      return saleToNew
        ? { ...shared, memberId: member.member.id, newProgramId: form.saleProgram ?? "", doi: form.saleDoi ?? "", doiTime: form.saleDoiTime || undefined, branch: form.saleBranch ?? accounts[0]?.branch ?? "", mas: form.saleMas || accounts[0]?.mas || "" }
        : { ...shared, enrollmentId: accountId, mas: form.saleMas || undefined };
    }
    if (tool === "merge") {
      // Picks are per member ("this" page's member or the duplicate); the API wants them relative to the kept one.
      const kept = keepOther ? "duplicate" : "this";
      const fields = Object.fromEntries(Object.entries(picks).map(([field, pick]) => [field, pick === kept ? "keep" : "other"]));
      return keepOther ? { keepMemberId: other?.id ?? "", otherMemberId: member.member.id, fields } : { keepMemberId: member.member.id, otherMemberId: other?.id ?? "", fields };
    }
    // Whole account (owner, October 31, 2026): a member's second program is another person's, e.g. still NS with no receipts.
    if (splitWhole) return { enrollmentId: accountId, wholeAccount: true, collectionIds: [], newDoi: "", targetMemberId: form.splitTo === "other" ? other?.id ?? "" : undefined, keepFirstName: form.keepFirstName || undefined,
      newMember: { surname: form.surname ?? "", firstName: form.firstName ?? "", middleName: form.middleName, nameExtension: form.nameExtension, birthdate: form.birthdate } };
    return { enrollmentId: accountId, collectionIds: [...chosen].filter((id) => account?.receipts.some((receipt) => receipt.id === id)), newDoi: form.newDoi ?? "", newStartNop: number(form.startNop), newStartMonth: form.startMonth || undefined,
      keepFirstName: form.keepFirstName || undefined, newMember: { surname: form.surname ?? "", firstName: form.firstName ?? "", middleName: form.middleName, nameExtension: form.nameExtension, birthdate: form.birthdate } };
  }, [tool, accountId, account, form, months, chosen, amounts, other, moveTo, keepOther, picks, member.member.id, splitWhole, saleToNew, accounts]);

  async function send(apply: boolean) {
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/member-corrections", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tool, input, reason, apply }) });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to work out the correction.");
      // After a merge that keeps the other member, this member no longer exists: open the kept one.
      if (apply) { setPreview(null); setReason(""); setMessage(`Saved. ${result.result.summary}`); onSaved(tool === "merge" && keepOther ? other?.id : undefined); }
      else setPreview(result.result);
    } catch (failure) { setPreview(null); setMessage(failure instanceof Error ? failure.message : "Unable to work out the correction."); }
    finally { setBusy(false); }
  }

  const accountSelect = <div className="space-y-1"><Label htmlFor="tool-account">Account</Label>
    <select id="tool-account" className={field} value={accountId} onChange={(event) => { setAccountId(event.target.value); setMonths({}); setChosen(new Set()); setPreview(null); }}>
      {accounts.map((item) => <option key={item.id} value={item.id}>{item.program} · {item.id} ({item.receipts.length} receipts)</option>)}
    </select></div>;
  const startFields = (hint: string) => <div className="grid gap-3 sm:grid-cols-2">
    <div className="space-y-1"><Label htmlFor="start-nop">First NOP</Label><Input id="start-nop" type="number" min={1} placeholder={hint} value={form.startNop ?? ""} onChange={(event) => set("startNop", event.target.value)} /></div>
    <div className="space-y-1"><Label htmlFor="start-month">Month of the first NOP</Label><Input id="start-month" type="month" value={form.startMonth ?? ""} onChange={(event) => set("startMonth", event.target.value)} /></div>
  </div>;

  return <Card><CardContent className="space-y-4 pt-5">
    {tool === "coverage" && account && <>
      {accountSelect}
      {startFields(`now ${account.start.nop} (${account.start.month})`)}
      <p className="text-xs text-muted-foreground">Blank keeps the current start: NOP {account.start.nop} in {account.start.month}. The first receipt by OR date gets the first NOP; each next receipt continues after the one before. Months below: blank keeps the receipt&apos;s months.</p>
      <div className="space-y-1 sm:w-60"><Label htmlFor="cov-doi">DOI</Label><Input id="cov-doi" type="date" max={manilaToday()} placeholder={account.doi} value={form.doi ?? account.doi} onChange={(event) => set("doi", event.target.value)} /></div>
      <div className="overflow-x-auto rounded-md border"><table className="w-full min-w-[620px] text-sm"><thead className="bg-muted/50 text-left"><tr><th className="p-2">OR</th><th className="p-2">OR date</th><th className="p-2 text-right">Amount</th><th className="p-2">Now</th><th className="w-32 p-2">Months</th></tr></thead>
        <tbody>{account.receipts.map((receipt) => <tr key={receipt.id} className="border-t"><td className="p-2 font-medium">{receipt.orNumber}</td><td className="p-2">{showDate(receipt.orDate)}</td><td className="p-2 text-right">{formatPeso(receipt.amount)}</td><td className="p-2">{nop(receipt)}</td>
          <td className="p-2"><Input type="number" min={1} max={120} aria-label={`Months for OR ${receipt.orNumber}`} placeholder={String(receipt.months)} value={months[receipt.id] ?? ""} onChange={(event) => { setMonths((current) => ({ ...current, [receipt.id]: event.target.value })); setPreview(null); }} /></td></tr>)}</tbody></table></div>
    </>}

    {tool === "move" && <>
      {accounts.map((item) => <div key={item.id} className="space-y-1"><p className="text-sm font-semibold">{item.program} · {item.id}</p><ReceiptTable receipts={item.receipts} tick={{ chosen, toggle }} /></div>)}
      <fieldset className="space-y-2"><legend className="text-sm font-medium">Move the {chosen.size} ticked receipt(s) to</legend>
        {([["mine", "Another account of this member", accounts.length > 1], ["new", "A new account of this member in another program", true], ["other", "An account of another member (encoded under the wrong person)", true]] as Array<[MoveTo, string, boolean]>)
          .filter(([, , shown]) => shown).map(([value, label]) => <label key={value} className="flex items-center gap-2 text-sm"><input type="radio" name="move-to" checked={moveTo === value} onChange={() => { setMoveTo(value); setPreview(null); }} />{label}</label>)}
      </fieldset>
      {moveTo === "mine" && <div className="space-y-1 sm:w-96"><Label htmlFor="move-target">Account</Label>
        <select id="move-target" className={field} value={form.target ?? ""} onChange={(event) => set("target", event.target.value)}><option value="">Choose the account</option>{accounts.map((item) => <option key={item.id} value={item.id}>{item.program} · {item.id}</option>)}</select></div>}
      {moveTo === "new" && <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1"><Label htmlFor="move-program">Program of the new account</Label>
          <select id="move-program" className={field} value={form.newProgram ?? ""} onChange={(event) => set("newProgram", event.target.value)}><option value="">Choose the program</option>
            {programChoices.filter((item) => !accounts.some((account) => account.programId === item.id)).map((item) => <option key={item.id} value={item.id}>{item.name} · {formatPeso(item.rate)}</option>)}</select></div>
        <div className="space-y-1"><Label htmlFor="move-doi">DOI of the new account</Label><Input id="move-doi" type="date" max={manilaToday()} value={form.newDoi ?? ""} onChange={(event) => set("newDoi", event.target.value)} /></div>
        <p className="text-xs text-muted-foreground sm:col-span-2">The new account has the same branch and MAS as the account the receipts come from, and no New Sale; the moved receipts are numbered from the month after its DOI.</p>
      </div>}
      {moveTo === "other" && <div className="space-y-2">
        <MemberPicker label="The member the receipts belong to" exclude={member.member.id} onPick={(found) => { setPreview(null); set("otherTarget", ""); void loadMember(found.id).then(setMoveMember); }} />
        {moveMember && (moveMember.accounts.length ? <div className="space-y-1 sm:w-96"><Label htmlFor="move-other">{moveMember.member.number} {moveMember.member.surname}, {moveMember.member.firstName}: account</Label>
          <select id="move-other" className={field} value={form.otherTarget ?? ""} onChange={(event) => set("otherTarget", event.target.value)}><option value="">Choose the account</option>{moveMember.accounts.map((item) => <option key={item.id} value={item.id}>{item.program} · {item.id}</option>)}</select></div>
          : <p className="text-sm text-muted-foreground">{moveMember.member.number} has no account. Add one in Members first, or use Split member to create the person.</p>)}
      </div>}
      {chosen.size > 0 && <div className="space-y-1">
        <p className="text-sm font-medium">Amount on the new account</p>
        <div className="overflow-x-auto rounded-md border"><table className="w-full min-w-[480px] text-sm"><thead className="bg-muted/50 text-left"><tr><th className="p-2">OR</th><th className="p-2 text-right">Amount now</th><th className="w-44 p-2">Corrected amount</th></tr></thead>
          <tbody>{accounts.flatMap((item) => item.receipts).filter((receipt) => chosen.has(receipt.id)).map((receipt) => <tr key={receipt.id} className="border-t"><td className="p-2 font-medium">{receipt.orNumber || receipt.id}</td><td className="p-2 text-right tabular-nums">{formatPeso(receipt.amount)}</td>
            <td className="p-2"><Input type="number" min="0.01" step="0.01" aria-label={`Corrected amount for OR ${receipt.orNumber}`} placeholder="unchanged" value={amounts[receipt.id] ?? ""} onChange={(event) => { setAmounts((current) => ({ ...current, [receipt.id]: event.target.value })); setPreview(null); }} /></td></tr>)}</tbody></table></div>
      </div>}
      <p className="text-xs text-muted-foreground">A receipt moving to a program of another monthly pay is counted at the new pay (it must be a whole number of months there). When the amount was encoded wrong (e.g. ₱190 on a ₱180 program), enter the corrected amount: the receipt is counted from it, its incentives are worked out again, and Record Corrections keeps the old amount. A receipt on a remittance slip in progress keeps its amount.</p>
    </>}

    {tool === "remove" && <>
      {accounts.map((item) => <div key={item.id} className="space-y-1"><p className="text-sm font-semibold">{item.program} · {item.id}</p><ReceiptTable receipts={item.receipts} tick={{ chosen, toggle }} /></div>)}
      <p className="text-sm font-medium">{chosen.size ? `${chosen.size} receipt(s) ticked to remove` : "Tick the receipts to remove"}</p>
      <p className="text-xs text-muted-foreground">Each ticked receipt is deleted with its Fidelity rows and receipt-photo links; the Audit Log keeps it in full and its OR number can be encoded again. The next receipts take its NOPs and their incentives are worked out again. A receipt on a remittance slip is refused (correct the slip in Remittances first), as is one linked to a payroll deduction.</p>
    </>}

    {tool === "insert" && account && <>
      {accountSelect}
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1"><Label htmlFor="ins-or">OR number</Label><Input id="ins-or" placeholder="e.g. 12665 B" value={form.orNumber ?? ""} onChange={(event) => set("orNumber", event.target.value)} />
          <OrNoLetterCheck orNumber={form.orNumber ?? ""} checked={form.orNoLetter === "yes"} onChange={(checked) => set("orNoLetter", checked ? "yes" : "")} /></div>
        <div className="space-y-1"><Label htmlFor="ins-date">OR date</Label><Input id="ins-date" type="date" max={manilaToday()} value={form.orDate ?? ""} onChange={(event) => set("orDate", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="ins-amount">Amount</Label><Input id="ins-amount" type="number" min="0.01" step="0.01" placeholder={String(account.rate)} value={form.amount ?? ""} onChange={(event) => set("amount", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="ins-months">Months covered</Label><Input id="ins-months" type="number" min={1} max={120} value={form.months ?? "1"} onChange={(event) => set("months", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="ins-role">Collected by</Label><select id="ins-role" className={field} value={form.role ?? "MAS"} onChange={(event) => set("role", event.target.value)}>{["MAS", "Collector", "DTO"].map((role) => <option key={role}>{role}</option>)}</select></div>
        <div className="space-y-1"><Label htmlFor="ins-mas">MAS / Collector name</Label><Input id="ins-mas" placeholder={account.mas} value={form.mas ?? ""} onChange={(event) => set("mas", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="ins-remitted">Date remitted</Label><Input id="ins-remitted" type="date" max={manilaToday()} value={form.dateRemitted ?? ""} onChange={(event) => set("dateRemitted", event.target.value)} /></div>
      </div>
      {startFields(`now ${account.start.nop} (${account.start.month})`)}
      <p className="text-xs text-muted-foreground">The receipt takes its place among the account&apos;s receipts by OR date. Leave the first NOP blank unless the account&apos;s numbering should start somewhere else, for example when the inserted receipt is the earliest one.</p>
      <ReceiptTable receipts={account.receipts} />
    </>}

    {tool === "sale" && <>
      <fieldset className="space-y-2"><legend className="text-sm font-medium">The New Sale is for</legend>
        <label className="flex items-center gap-2 text-sm"><input type="radio" name="sale-for" checked={!saleToNew} disabled={!saleless.length} onChange={() => set("saleTarget", "account")} />An account of this member without a New Sale record{saleless.length ? "" : " (every account has one)"}</label>
        <label className="flex items-center gap-2 text-sm"><input type="radio" name="sale-for" checked={saleToNew} onChange={() => set("saleTarget", "new")} />A new account in another program (the member keeps the accounts they have)</label>
      </fieldset>
      {saleToNew ? <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1"><Label htmlFor="sale-program">Program</Label>
          <select id="sale-program" className={field} value={form.saleProgram ?? ""} onChange={(event) => set("saleProgram", event.target.value)}><option value="">Choose the program</option>
            {programChoices.filter((item) => !accounts.some((existing) => existing.programId === item.id)).map((item) => <option key={item.id} value={item.id}>{item.name} · {formatPeso(item.rate)}</option>)}</select></div>
        <div className="space-y-1"><Label htmlFor="sale-doi">DOI</Label><Input id="sale-doi" type="date" max={manilaToday()} value={form.saleDoi ?? ""} onChange={(event) => set("saleDoi", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="sale-doi-time">DOI time (optional)</Label><Input id="sale-doi-time" type="time" value={form.saleDoiTime ?? ""} onChange={(event) => set("saleDoiTime", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="sale-branch">Branch</Label>
          <select id="sale-branch" className={field} value={form.saleBranch ?? accounts[0]?.branch ?? ""} onChange={(event) => { setForm((current) => ({ ...current, saleBranch: event.target.value, saleMas: "" })); setPreview(null); }}><option value="">Choose the branch</option>
            {branchChoices.map((name) => <option key={name} value={name}>{name}</option>)}</select></div>
        <div className="space-y-1"><Label htmlFor="sale-mas">MAS</Label>
          <MasSelect id="sale-mas" branch={form.saleBranch ?? accounts[0]?.branch ?? ""} value={form.saleMas ?? ""} onChange={(name) => set("saleMas", name)} empty={accounts[0]?.mas ? `Same as the first account (${accounts[0].mas})` : "Choose the MAS"} /></div>
      </div> : account && <div className="space-y-1"><Label htmlFor="sale-account">Account</Label>
        <select id="sale-account" className={field} value={accountId} onChange={(event) => { setAccountId(event.target.value); setForm((current) => ({ ...current, saleMas: "" })); setPreview(null); }}>
          {saleless.map((item) => <option key={item.id} value={item.id}>{item.program} · {item.id} ({item.status || "NS"}, DOI {showDate(item.doi)}, {item.receipts.length} receipts)</option>)}
        </select></div>}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1"><Label htmlFor="sale-app">Application number</Label><Input id="sale-app" placeholder="as on the application form" value={form.applicationNo ?? ""} onChange={(event) => set("applicationNo", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="sale-amount">Amount paid</Label><Input id="sale-amount" type="number" min="0.01" step="0.01" placeholder={!saleToNew && account?.saleAmount != null ? `${account.saleAmount} (on the account)` : "the program's New Sale amount"} value={form.saleAmount ?? ""} onChange={(event) => set("saleAmount", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="sale-remitted">Date remitted</Label><Input id="sale-remitted" type="date" min={saleToNew ? form.saleDoi : account?.doi} max={manilaToday()} value={form.saleRemitted ?? ""} onChange={(event) => set("saleRemitted", event.target.value)} /></div>
        {!saleToNew && account && <div className="space-y-1"><Label htmlFor="sale-mas-account">MAS</Label>
          <MasSelect id="sale-mas-account" branch={account.branch} value={form.saleMas ?? ""} onChange={(name) => set("saleMas", name)} empty={account.mas ? `Same as the account (${account.mas})` : "Choose the MAS"} /></div>}
      </div>
      <p className="text-xs text-muted-foreground">{saleToNew
        ? "A new account is created in the chosen program with this DOI, branch and MAS (blank MAS: the member's first account's), and its New Sale with it. Blank amount: the program's New Sale amount (fixed unless editing is allowed in Programs). Blank date remitted: the DOI. Its receipts can then be added with Insert missing receipt."
        : `Blank amount: the amount stored on the account, or the program's New Sale amount. Blank date remitted: the DOI${account ? ` (${showDate(account.doi)})` : ""}. Blank MAS: the account's. The member's details, branch, DOI and payment method are copied from the member and the account. The amount follows the New Sales rule for the program. The account's receipts and NOPs stay as they are; its status changes only if what the New Sale paid changes it (a flexible program's payoff).`}</p>
    </>}

    {tool === "merge" && <>
      <p className="text-sm">Kept: <strong>{member.member.number}</strong> {member.member.surname}, {member.member.firstName}{member.member.birthdate ? ` (born ${showDate(member.member.birthdate)})` : ""}</p>
      <MemberPicker label="The duplicate to merge into it (removed afterwards)" exclude={member.member.id} onPick={(found) => { setOther(found); setPreview(null); }} />
      {other && <p className="text-sm">Duplicate: <strong>{other.number}</strong> {other.name}{other.birthdate ? ` (born ${showDate(other.birthdate)})` : ""}</p>}
      {other && shared.length > 0 && <p className="rounded-md border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900">Both have {shared.join(", ")}: those two accounts become one, with the receipts numbered again in OR-date order.</p>}
      {other && <fieldset className="space-y-1"><legend className="text-sm font-medium">Member number that stays (with its accounts; the other member is removed)</legend>
        <label className="flex items-center gap-2 text-sm"><input type="radio" name="keep-number" checked={!keepOther} onChange={() => { setKeepOther(false); setPreview(null); }} />{member.member.number} (this member)</label>
        <label className="flex items-center gap-2 text-sm"><input type="radio" name="keep-number" checked={keepOther} onChange={() => { setKeepOther(true); setPreview(null); }} />{other.number} (the duplicate)</label>
      </fieldset>}
      {other && otherFull && <div className="overflow-x-auto rounded-md border"><table className="w-full min-w-[620px] text-sm">
        <thead className="bg-muted/50 text-left"><tr><th className="p-2">Detail</th><th className="p-2">{member.member.number} (this member)</th><th className="p-2">{other.number} (the duplicate)</th></tr></thead>
        <tbody>{MERGE_FIELDS.map(([fieldName, label]) => {
          const mine = member.details?.[fieldName] ?? "", theirs = otherFull.details?.[fieldName] ?? "";
          const pick = picks[fieldName] ?? (mine || !theirs ? "this" : "duplicate");
          const choose = (value: "this" | "duplicate") => { setPicks((current) => ({ ...current, [fieldName]: value })); setPreview(null); };
          return <tr key={fieldName} className="border-t"><td className="p-2 font-medium">{label}</td>
            {(["this", "duplicate"] as const).map((side) => <td key={side} className="p-2"><label className="flex items-center gap-2"><input type="radio" name={`pick-${fieldName}`} checked={pick === side} disabled={mine === theirs} onChange={() => choose(side)} />
              <span className={side === "this" ? "" : "text-muted-foreground"}>{(fieldName === "birthdate" ? showDate(side === "this" ? mine : theirs) : side === "this" ? mine : theirs) || "—"}</span></label></td>)}</tr>;
        })}</tbody></table>
        <p className="p-2 text-xs text-muted-foreground">Pick whose value stays for each detail. A blank on one side takes the other side&apos;s value unless you pick the blank.</p></div>}
    </>}

    {tool === "split" && account && <>
      {accountSelect}
      <fieldset className="space-y-2"><legend className="text-sm font-medium">What belongs to the other person</legend>
        <label className="flex items-center gap-2 text-sm"><input type="radio" name="split-what" checked={!splitWhole} disabled={!account.receipts.length} onChange={() => set("splitWhole", "")} />Some receipts of this account{account.receipts.length ? "" : " (it has none)"}</label>
        <label className="flex items-center gap-2 text-sm"><input type="radio" name="split-what" checked={splitWhole} onChange={() => set("splitWhole", "yes")} />The whole {account.program} account ({account.status || "NS"}, {account.receipts.length} receipt(s)), with its New Sale</label>
      </fieldset>
      {splitWhole ? <>
        <fieldset className="space-y-2"><legend className="text-sm font-medium">Who takes the account</legend>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="split-who" checked={form.splitTo !== "other"} onChange={() => set("splitTo", "")} />A new member</label>
          <label className="flex items-center gap-2 text-sm"><input type="radio" name="split-who" checked={form.splitTo === "other"} onChange={() => set("splitTo", "other")} />A member already in the system</label>
        </fieldset>
        {splitToExisting && (other
          ? <p className="text-sm">Goes to <strong>{other.name}</strong> {other.number} <Button type="button" size="sm" variant="ghost" onClick={() => { setOther(null); setPreview(null); }}>Change</Button></p>
          : <MemberPicker label="Member who takes the account" exclude={member.member.id} onPick={(found) => { setOther(found); setPreview(null); }} />)}
        <p className="text-xs text-muted-foreground">The account keeps its ID, DOI, status and NOPs; its receipts, New Sale and transfers move with it.</p>
      </> : <>
        <p className="text-sm font-medium">Tick the receipts that belong to the new member</p>
        <ReceiptTable receipts={account.receipts} tick={{ chosen, toggle }} />
      </>}
      {!splitToExisting && <div className="grid gap-3 sm:grid-cols-3">
        <div className="space-y-1"><Label htmlFor="sp-surname">New member surname</Label><Input id="sp-surname" value={form.surname ?? ""} onChange={(event) => set("surname", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="sp-first">First name</Label><Input id="sp-first" value={form.firstName ?? ""} onChange={(event) => set("firstName", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="sp-middle">Middle name</Label><Input id="sp-middle" value={form.middleName ?? ""} onChange={(event) => set("middleName", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="sp-ext">Extension (Jr, Sr)</Label><Input id="sp-ext" value={form.nameExtension ?? ""} onChange={(event) => set("nameExtension", event.target.value)} /></div>
        <div className="space-y-1"><Label htmlFor="sp-birth">Birthdate</Label><Input id="sp-birth" type="date" max={manilaToday()} value={form.birthdate ?? ""} onChange={(event) => set("birthdate", event.target.value)} /></div>
        {!splitWhole && <div className="space-y-1"><Label htmlFor="sp-doi">New member&apos;s DOI</Label><Input id="sp-doi" type="date" max={manilaToday()} value={form.newDoi ?? ""} onChange={(event) => set("newDoi", event.target.value)} /></div>}
      </div>}
      {!splitWhole && startFields(`default: ${account.firstNop}, month after DOI`)}
      <div className="space-y-1 sm:w-80"><Label htmlFor="sp-keep">Correct {member.member.number}&apos;s first name (optional)</Label><Input id="sp-keep" placeholder={member.member.firstName} value={form.keepFirstName ?? ""} onChange={(event) => set("keepFirstName", event.target.value)} /></div>
    </>}

    <div className="flex flex-wrap items-center gap-3"><Button type="button" variant="outline" disabled={busy} onClick={() => void send(false)}>{busy && !preview ? "Working out..." : "Preview"}</Button>{message && <p role="status" className="text-sm">{message}</p>}</div>

    {preview && <PreviewSave preview={preview} reason={reason} setReason={setReason} busy={busy} onSave={() => void send(true)} />}
  </CardContent></Card>;
}

/** The preview of a repair (nothing saved yet), and the reason and Save correction under it. */
function PreviewSave({ preview, reason, setReason, busy, onSave }: { preview: Result; reason: string; setReason: (value: string) => void; busy: boolean; onSave: () => void }) {
  return <div className="space-y-3 rounded-lg border border-primary/40 bg-primary/5 p-3">
      <p className="text-sm font-semibold">Preview: nothing is saved yet</p>
      <p className="text-sm">{preview.summary}</p>
      {preview.statuses.length > 0 && <ul className="text-sm">{preview.statuses.map((item) => <li key={item.account}>{item.program} {item.account}: status {item.before} → <strong>{item.after}</strong></li>)}</ul>}
      {preview.receipts.length > 0 && <div className="overflow-x-auto rounded-md border bg-background"><table className="w-full min-w-[620px] text-sm"><thead className="bg-muted/50 text-left"><tr><th className="p-2">OR</th><th className="p-2">OR date</th><th className="p-2 text-right">Amount</th><th className="p-2">Before</th><th className="p-2">After</th></tr></thead>
        <tbody>{preview.receipts.map((item) => <tr key={item.id} className="border-t"><td className="p-2 font-medium">{item.orNumber}</td><td className="p-2">{showDate(item.orDate)}</td><td className="p-2 text-right">{formatPeso(item.amount)}</td><td className="p-2 text-muted-foreground">{item.before}</td><td className="p-2 font-medium">{item.after}</td></tr>)}</tbody></table></div>}
      {preview.notes.map((note) => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}
      <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
        <div className="space-y-1"><Label htmlFor="fix-reason">Reason (required)</Label><Input id="fix-reason" maxLength={300} placeholder="e.g. Owner confirmed from the paper record: January is NOP 31" value={reason} onChange={(event) => setReason(event.target.value)} /></div>
        <Button type="button" disabled={busy || reason.trim().length < 5} onClick={onSave}>{busy ? "Saving..." : "Save correction"}</Button>
      </div>
    </div>;
}

const CIVIL_STATUSES = ["Single", "Married", "Widowed", "Separated", "Live-in"];
const TYPED_MAS = "__typed";

/**
 * The MAS of a new account (owner, December 1, 2026: it was a text field): the active employees of the chosen branch,
 * or "Not in the list" to type the name of an old record's MAS who is no longer employed. The value is the MAS name.
 */
function MasSelect({ id, branch, value, onChange, empty }: { id: string; branch: string; value: string; onChange: (name: string) => void; empty: string }) {
  // The list is kept with the branch it was loaded for, so another branch shows nothing until its own list arrives.
  const [loaded, setLoaded] = useState<{ branch: string; names: string[] }>({ branch: "", names: [] });
  const names = loaded.branch === branch ? loaded.names : [];
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    if (!branch) return;
    const controller = new AbortController();
    fetch(`/api/member-corrections?mas=${encodeURIComponent(branch)}`, { cache: "no-store", signal: controller.signal })
      .then((response) => response.json()).then((result) => setLoaded({ branch, names: result.mas ?? [] })).catch(() => undefined);
    return () => controller.abort();
  }, [branch]);
  const typed = typing || Boolean(value && names.length && !names.includes(value));
  return <div className="space-y-2">
    <select id={id} className={field} value={typed ? TYPED_MAS : value} disabled={!branch} onChange={(event) => {
      const picked = event.target.value;
      setTyping(picked === TYPED_MAS);
      onChange(picked === TYPED_MAS ? "" : picked);
    }}>
      <option value="">{branch ? empty : "Choose the branch first"}</option>
      {names.map((name) => <option key={name} value={name}>{name}</option>)}
      {branch && <option value={TYPED_MAS}>Not in the list (type the name)</option>}
    </select>
    {typed && <Input aria-label="MAS name" placeholder="MAS name as on the record" value={value} onChange={(event) => onChange(event.target.value)} />}
    {branch && !names.length && !typed && <p className="text-xs text-muted-foreground">No active employee is assigned to {branch}.</p>}
  </div>;
}

/**
 * Add member (owner, December 1, 2026): a member missing from the system who already has a record. Their details,
 * first program and its New Sale (lib/member-corrections.ts addMember); previewed first, saved with a reason.
 */
function AddMemberPanel({ onAdded }: { onAdded: (memberId: string) => void }) {
  const [form, setForm] = useState<Record<string, string>>({});
  const [programs, setPrograms] = useState<Array<{ id: string; name: string; rate: number }>>([]);
  const [branches, setBranches] = useState<string[]>([]);
  const [preview, setPreview] = useState<Result | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const set = (key: string, value: string) => { setForm((current) => ({ ...current, [key]: value })); setPreview(null); };
  useEffect(() => {
    fetch("/api/member-corrections?programs=1", { cache: "no-store" }).then((response) => response.json()).then((result) => setPrograms(result.programs ?? [])).catch(() => setPrograms([]));
    fetch("/api/member-corrections?branches=1", { cache: "no-store" }).then((response) => response.json()).then((result) => setBranches(result.branches ?? [])).catch(() => setBranches([]));
  }, []);
  const input = {
    memberNumber: form.memberNumber || undefined,
    person: { surname: form.surname ?? "", firstName: form.firstName ?? "", middleName: form.middleName, nameExtension: form.nameExtension, birthdate: form.birthdate ?? "", birthplace: form.birthplace,
      gender: form.gender, civilStatus: form.civilStatus, contact: form.contact, address: form.address, claimantName: form.claimantName, claimantContact: form.claimantContact, claimantAddress: form.claimantAddress },
    newProgramId: form.program ?? "", doi: form.doi ?? "", doiTime: form.doiTime || undefined, branch: form.branch ?? "", mas: form.mas ?? "",
    applicationNo: form.applicationNo ?? "", amountPaid: form.amount ? Number(form.amount) : undefined, dateRemitted: form.dateRemitted || undefined,
  };
  async function send(apply: boolean) {
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/member-corrections", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tool: "add", input, reason, apply }) });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to work out the new member.");
      if (apply) { setPreview(null); setReason(""); setForm({}); setMessage(`Saved. ${result.result.summary}`); if (result.result.memberId) onAdded(result.result.memberId); }
      else setPreview(result.result);
    } catch (failure) { setPreview(null); setMessage(failure instanceof Error ? failure.message : "Unable to work out the new member."); }
    finally { setBusy(false); }
  }
  const text = (key: string, label: string, props: Record<string, unknown> = {}) => <div className="space-y-1"><Label htmlFor={`add-${key}`}>{label}</Label>
    <Input id={`add-${key}`} value={form[key] ?? ""} onChange={(event) => set(key, event.target.value)} {...props} /></div>;
  const choice = (key: string, label: string, options: Array<[string, string]>, empty: string) => <div className="space-y-1"><Label htmlFor={`add-${key}`}>{label}</Label>
    <select id={`add-${key}`} className={field} value={form[key] ?? ""} onChange={(event) => set(key, event.target.value)}><option value="">{empty}</option>{options.map(([value, name]) => <option key={value} value={value}>{name}</option>)}</select></div>;

  return <Card><CardContent className="space-y-5 pt-5">
    <fieldset className="space-y-3"><legend className="text-sm font-semibold">Member</legend>
      <div className="grid gap-3 sm:grid-cols-3">
        {text("surname", "Surname *")}{text("firstName", "First name *")}{text("middleName", "Middle name")}
        {text("nameExtension", "Extension (Jr, Sr)")}{text("birthdate", "Birthdate *", { type: "date", max: manilaToday() })}{text("birthplace", "Birthplace")}
        {choice("gender", "Sex", [["Female", "Female"], ["Male", "Male"]], "Not recorded")}{choice("civilStatus", "Civil status", CIVIL_STATUSES.map((value) => [value, value]), "Not recorded")}{text("contact", "Contact number", { inputMode: "tel" })}
        <div className="sm:col-span-2">{text("address", "Address")}</div>{text("memberNumber", "PH number (optional)", { placeholder: "blank: a new number" })}
      </div>
    </fieldset>
    <fieldset className="space-y-3"><legend className="text-sm font-semibold">Claimant (optional)</legend>
      <div className="grid gap-3 sm:grid-cols-3">{text("claimantName", "Claimant name")}{text("claimantContact", "Claimant contact")}{text("claimantAddress", "Claimant address", { placeholder: "blank: same as the member" })}</div>
    </fieldset>
    <fieldset className="space-y-3"><legend className="text-sm font-semibold">First program and its New Sale</legend>
      <div className="grid gap-3 sm:grid-cols-3">
        {choice("program", "Program *", programs.map((item) => [item.id, `${item.name} · ${formatPeso(item.rate)}`]), "Choose the program")}
        {text("doi", "DOI *", { type: "date", max: manilaToday() })}{text("doiTime", "DOI time (optional)", { type: "time" })}
        <div className="space-y-1"><Label htmlFor="add-branch">Branch *</Label>
          <select id="add-branch" className={field} value={form.branch ?? ""} onChange={(event) => { setForm((current) => ({ ...current, branch: event.target.value, mas: "" })); setPreview(null); }}>
            <option value="">Choose the branch</option>{branches.map((name) => <option key={name} value={name}>{name}</option>)}</select></div>
        <div className="space-y-1"><Label htmlFor="add-mas">MAS *</Label><MasSelect id="add-mas" branch={form.branch ?? ""} value={form.mas ?? ""} onChange={(name) => set("mas", name)} empty="Choose the MAS" /></div>
        {text("applicationNo", "Application number *", { placeholder: "as on the application form" })}
        {text("amount", "Amount paid", { type: "number", min: "0.01", step: "0.01", placeholder: "the program's New Sale amount" })}{text("dateRemitted", "Date remitted", { type: "date", min: form.doi, max: manilaToday() })}
      </div>
      <p className="text-xs text-muted-foreground">Blank amount: the program&apos;s New Sale amount (fixed unless editing is allowed in Programs). Blank date remitted: the DOI. A member with the same name and birthdate already on record is refused: open them under Correct member and use Insert New Sale.</p>
    </fieldset>
    <div className="flex flex-wrap items-center gap-3"><Button type="button" variant="outline" disabled={busy} onClick={() => void send(false)}>{busy && !preview ? "Working out..." : "Preview"}</Button>{message && <p role="status" className="text-sm">{message}</p>}</div>
    {preview && <PreviewSave preview={preview} reason={reason} setReason={setReason} busy={busy} onSave={() => void send(true)} />}
  </CardContent></Card>;
}
