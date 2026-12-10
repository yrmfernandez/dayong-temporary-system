"use client";

import { HandCoins, Plus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { DenominationCounter } from "@/components/control-total-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDate, formatDateTime } from "@/lib/date-format";
import { cashCountTotal, type CashCounts } from "@/lib/entry-controls";
import { handoverDaySplit, HANDOVER_LINES_MAX, HANDOVER_NOTE_MAX, HANDOVER_NOTE_MIN, type HandoverMethod } from "@/lib/handover-rules";
import { toCents } from "@/lib/money";

/** Who is handing over: a MAS in a branch, and the batch the clerk pressed Mark remitted on (its day starts ticked). */
export type HandoverTarget = { employeeId: string; branchId: string; mas: string; branch: string; batchId?: string };

type Batch = { kind: "New Sales" | "Collections"; id: string; count: number; collected: number; incentive: number; toRemit: number; late: boolean; deadline: string; submittedAt: string; submittedDay: string };
type Earlier = { id: string; at: string; covers: string; received: number; text: string; closed: boolean; counted: boolean };
type Owed = { id: string; kind: string; dateRemitted: string; amount: number };
type Options = { mas: string; branch: string; batches: Batch[]; earlier: Earlier[]; owed?: Owed[]; methods: HandoverMethod[] };
type Line = { method: string; amount: string; reference: string };

const peso = (value: number) => value.toLocaleString("en-PH", { style: "currency", currency: "PHP" });

/**
 * Mark remitted, one handover (owner, November 28, 2026; from December 1, 2026; lib/mas-handover.ts). Opened from
 * New Sales or Collections → Submitted by MAS, it lists every batch the MAS is waiting to remit in the branch (both
 * kinds, ticked), asks how it was remitted (one line per payment; + Add another for part cash, the rest GCash or
 * bank), counts the cash by denomination, and shows received against expected. A short or over needs a note; it is
 * recorded when the last batch is saved. With an earlier handover today, the clerk says whether this is a new one (its
 * time decides the incentive) or part of the earlier one. Only the batches sent on the day of the one pressed start
 * ticked (December 10, 2026): for each batch sent on another day the clerk says whether it is part of this handover.
 */
export function MarkRemittedDialog({ target, onClose, onDone }: { target: HandoverTarget | null; onClose: () => void; onDone: (message: string) => void }) {
  // A fresh window (empty lines and count) each time it opens, for each MAS and branch.
  if (!target) return null;
  return <MarkRemittedWindow key={`${target.employeeId}|${target.branchId}`} target={target} onClose={onClose} onDone={onDone} />;
}

function MarkRemittedWindow({ target, onClose, onDone }: { target: HandoverTarget; onClose: () => void; onDone: (message: string) => void }) {
  const [options, setOptions] = useState<Options | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  // Batches sent on another day the clerk has answered for (part of this handover or not).
  const [answered, setAnswered] = useState<Set<string>>(new Set());
  // Shorts the MAS owes (lib/owed-shorts.ts), ticked: collected with this handover.
  const [owedTicked, setOwedTicked] = useState<Set<string>>(new Set());
  const [lines, setLines] = useState<Line[]>([]);
  const [counts, setCounts] = useState<CashCounts>({});
  const [note, setNote] = useState("");
  const [handover, setHandover] = useState("new");

  useEffect(() => {
    let live = true;
    fetch(`/api/mas-handover?employeeId=${encodeURIComponent(target.employeeId)}&branchId=${encodeURIComponent(target.branchId)}`, { cache: "no-store" })
      .then(async (response) => ({ response, result: await response.json() }))
      .then(({ response, result }) => {
        if (!live) return;
        if (!response.ok || !result.success) { setError(result.message || "Unable to load the batches."); return; }
        setOptions(result);
        setTicked(new Set(handoverDaySplit(result.batches as Batch[], target.batchId).sameDay.map((batch) => batch.id)));
        setOwedTicked(new Set(((result.owed ?? []) as Owed[]).map((item) => item.id)));
      })
      .catch(() => { if (live) setError("No connection. Close the window and try again."); });
    return () => { live = false; };
  }, [target]);

  const methods = options?.methods ?? [];
  const expected = useMemo(() => ((options?.batches ?? []).filter((batch) => ticked.has(batch.id)).reduce((cents, batch) => cents + toCents(batch.toRemit), 0)
    + (options?.owed ?? []).filter((item) => owedTicked.has(item.id)).reduce((cents, item) => cents + toCents(item.amount), 0)) / 100, [options, ticked, owedTicked]);
  const received = linesReceived(lines, counts, methods);
  const difference = (toCents(received) - toCents(expected)) / 100;
  const open = (options?.earlier ?? []).filter((item) => !item.closed);
  const split = useMemo(() => handoverDaySplit(options?.batches ?? [], target.batchId), [options, target.batchId]);
  const unanswered = split.otherDays.filter((batch) => !answered.has(batch.id)).length;
  const answer = (id: string, part: boolean) => {
    setAnswered((current) => new Set(current).add(id));
    setTicked((current) => { const next = new Set(current); if (part) next.add(id); else next.delete(id); return next; });
  };

  const problem = !options ? "" : unanswered ? `Say for ${unanswered === 1 ? "the batch" : `each of the ${unanswered} batches`} sent on another day whether it is part of this handover.`
    : !ticked.size ? "Tick at least one batch the MAS is handing over."
    : linesProblem(lines, counts, methods)
    || (difference && note.trim().length < HANDOVER_NOTE_MIN ? `Write a note for the ${difference < 0 ? "short" : "over"} (at least ${HANDOVER_NOTE_MIN} characters).` : "");

  async function submit() {
    if (problem || busy) return;
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/mas-handover", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        employeeId: target.employeeId, branchId: target.branchId, batchIds: [...ticked], owedIds: [...owedTicked], note, handover, lines: linesToSend(lines, counts, methods),
      }) });
      const result = await response.json();
      if (!response.ok || !result.success) { setError(result.message || "Unable to mark it remitted."); return; }
      onDone(result.message);
    } catch { setError("The connection dropped. Reload Submitted by MAS to see whether it was marked before trying again."); }
    finally { setBusy(false); }
  }

  return createPortal(
    <div className="fixed inset-0 z-[55] flex items-start justify-center overflow-y-auto bg-black/50 p-4 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby="mark-remitted-title" className="my-auto w-full max-w-2xl space-y-4 rounded-2xl border bg-card p-5 text-card-foreground shadow-2xl">
        <div className="flex gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary"><HandCoins className="size-4" /></span>
          <div className="min-w-0 space-y-1">
            <p id="mark-remitted-title" className="font-semibold">Mark remitted: {options?.mas || target.mas} · {target.branch}</p>
            <p className="text-sm text-muted-foreground">Only once the money is in your hands: this time decides the incentive. Everything the MAS hands over now is one handover.</p>
          </div>
        </div>

        {!options && !error && <p className="text-sm text-muted-foreground">Loading the batches…</p>}
        {options && (
          <>
            <section className="space-y-2 border-t pt-3">
              <p className="text-sm font-semibold">1. What is the MAS handing over?</p>
              {!options.batches.length && <p className="text-sm text-muted-foreground">No batch of this MAS is waiting to be remitted in this branch.</p>}
              {split.otherDays.length > 0 && split.day && <p className="text-xs text-muted-foreground">Sent {formatDate(split.day)}:</p>}
              {split.sameDay.map((batch) => (
                <label key={batch.id} className="flex items-center justify-between gap-3 rounded-lg border p-2 text-sm">
                  <span className="flex min-w-0 items-center gap-2">
                    <input type="checkbox" className="size-4" checked={ticked.has(batch.id)} onChange={(event) => setTicked((current) => { const next = new Set(current); if (event.target.checked) next.add(batch.id); else next.delete(batch.id); return next; })} />
                    <span className="min-w-0">
                      <span className={`mr-2 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${batch.kind === "New Sales" ? "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200" : "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200"}`}>{batch.kind}</span>
                      {batch.count} {batch.kind === "New Sales" ? `sale${batch.count === 1 ? "" : "s"}` : `member${batch.count === 1 ? "" : "s"}`} · submitted {formatDateTime(batch.submittedAt)}
                      {batch.late && <span className="block text-xs font-medium text-amber-700">Deadline passed: the whole amount is due, no incentive</span>}
                    </span>
                  </span>
                  <span className="shrink-0 text-right tabular-nums"><strong>{peso(batch.toRemit)}</strong><span className="block text-xs text-muted-foreground">{peso(batch.collected)} − {peso(batch.incentive)}</span></span>
                </label>
              ))}
              {split.otherDays.length > 0 && (
                <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
                  <p className="text-sm font-semibold">Sent on another day: is it part of this handover?</p>
                  <p className="text-xs">A separate submission is not handed over with this one by itself. Part of this handover: the MAS is handing its money over now, with the rest (now decides its incentive). Separate: it stays waiting; if the MAS remitted it on its own day, mark it remitted on its own and change its Date Remitted with a reason when you save it.</p>
                  {split.otherDays.map((batch) => (
                    <div key={batch.id} className="space-y-1 rounded-lg border border-amber-200 bg-card p-2 text-sm text-card-foreground dark:border-amber-900">
                      <div className="flex items-center justify-between gap-3">
                        <span className="min-w-0">
                          <span className={`mr-2 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${batch.kind === "New Sales" ? "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200" : "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200"}`}>{batch.kind}</span>
                          {batch.count} {batch.kind === "New Sales" ? `sale${batch.count === 1 ? "" : "s"}` : `member${batch.count === 1 ? "" : "s"}`} · submitted <strong>{formatDateTime(batch.submittedAt)}</strong>
                          {batch.late && <span className="block text-xs font-medium text-amber-700">Deadline passed: the whole amount is due, no incentive</span>}
                        </span>
                        <span className="shrink-0 text-right tabular-nums"><strong>{peso(batch.toRemit)}</strong><span className="block text-xs text-muted-foreground">{peso(batch.collected)} − {peso(batch.incentive)}</span></span>
                      </div>
                      <div role="radiogroup" aria-label={`Batch submitted ${formatDateTime(batch.submittedAt)}`} className="flex flex-wrap gap-x-4 gap-y-1">
                        <label className="flex items-center gap-2"><input type="radio" name={`day-${batch.id}`} checked={answered.has(batch.id) && ticked.has(batch.id)} onChange={() => answer(batch.id, true)} /><span>Part of this handover</span></label>
                        <label className="flex items-center gap-2"><input type="radio" name={`day-${batch.id}`} checked={answered.has(batch.id) && !ticked.has(batch.id)} onChange={() => answer(batch.id, false)} /><span>Separate: not handed over now</span></label>
                      </div>
                    </div>
                  ))}
                </div>
              )}
              {(options.owed ?? []).length > 0 && (
                <div className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
                  <p className="text-sm font-semibold">Short owed by {options.mas || target.mas}: collect it now</p>
                  <p className="text-xs">Approved as MAS will pay later. Ticked, it is added to what is expected and recorded as paid with this handover. Untick it if the MAS is not paying it now: it stays owed.</p>
                  {(options.owed ?? []).map((item) => (
                    <label key={item.id} className="flex items-center justify-between gap-3 rounded-lg border border-amber-200 bg-card p-2 text-sm text-card-foreground dark:border-amber-900">
                      <span className="flex min-w-0 items-center gap-2">
                        <input type="checkbox" className="size-4" checked={owedTicked.has(item.id)} onChange={(event) => setOwedTicked((current) => { const next = new Set(current); if (event.target.checked) next.add(item.id); else next.delete(item.id); return next; })} />
                        <span>Short on {item.kind} remitted {formatDate(item.dateRemitted)} <span className="text-xs text-muted-foreground">{item.id}</span></span>
                      </span>
                      <strong className="shrink-0 tabular-nums">{peso(item.amount)}</strong>
                    </label>
                  ))}
                </div>
              )}
              <p className="text-xs text-muted-foreground">To remit = collected − incentive (an estimate: the save works it out again, with Fidelity and any penalty). Untick a batch not paid yet: it stays waiting.</p>
            </section>

            {open.length > 0 && (
              <section className="space-y-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-950 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-100">
                <p className="font-semibold">{options.mas} already handed over today</p>
                <label className="flex gap-2"><input type="radio" name="handover" checked={handover === "new"} onChange={() => setHandover("new")} /><span><strong>New handover now</strong>: this money came separately. Its own count; now decides the incentive.</span></label>
                {open.map((item) => (
                  <label key={item.id} className="flex gap-2"><input type="radio" name="handover" checked={handover === item.id} onChange={() => setHandover(item.id)} />
                    <span><strong>Part of the {item.at.slice(11)} handover</strong> ({item.covers}{item.counted ? `: ${item.text}` : ""}): I did not mark it then. It keeps {item.at.slice(11)}; what you enter here is added to it (count only this money).</span></label>
                ))}
              </section>
            )}

            <HandoverLinesEditor methods={methods} lines={lines} setLines={setLines} counts={counts} setCounts={setCounts} />

            {lines.length > 0 && (
              <section className="space-y-1 rounded-lg bg-muted/50 p-3 text-sm">
                <LinesSummary lines={lines} counts={counts} methods={methods} />
                <div className="flex justify-between gap-2 border-t pt-1 font-semibold"><span>Total received</span><span className="tabular-nums">{peso(received)}</span></div>
                <div className="flex justify-between gap-2"><span>Expected</span><span className="tabular-nums">{peso(expected)}</span></div>
                <p className={`font-semibold ${!difference ? "text-emerald-700" : difference < 0 ? "text-red-700" : "text-amber-700"}`}>{!difference ? "Matches the expected amount" : `${difference < 0 ? "Short" : "Over"} by ${peso(Math.abs(difference))}`}</p>
                {difference > 0 && <p className="text-xs text-muted-foreground">Part of it for entries still to be encoded? Record that part as pending cash for {target.mas} in your report (Notes tab, Pending cash), today: it is taken off this over, so it counts once.</p>}
                {difference !== 0 && <Input aria-label="Note for the short or over" maxLength={HANDOVER_NOTE_MAX} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note for the short or over (required), e.g. MAS to pay Monday" />}
                <p className="text-xs text-muted-foreground">The short or over is recorded when the last batch is saved, from the entries as saved; until then this is an estimate.</p>
              </section>
            )}
          </>
        )}

        {(error || (lines.length > 0 && problem)) && <p role="alert" className="text-sm text-red-700">{error || problem}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" onClick={() => void submit()} disabled={!options || Boolean(problem) || busy}>{busy ? "Saving…" : "Mark remitted"}</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

const isCashLine = (line: Line, methods: HandoverMethod[]) => Boolean(methods.find((method) => method.name === line.method)?.isCash);

/** Everything received: the cash counted plus every bank or e-wallet line. */
function linesReceived(lines: Line[], counts: CashCounts, methods: HandoverMethod[]) {
  const counted = cashCountTotal(counts);
  return lines.reduce((cents, line) => cents + toCents(isCashLine(line, methods) ? counted : Number(line.amount) || 0), 0) / 100;
}

/** What is still missing in the method lines (the server checks again, lib/handover-rules.ts). */
function linesProblem(lines: Line[], counts: CashCounts, methods: HandoverMethod[]) {
  if (!lines.length) return "Choose how the MAS remitted.";
  if (lines.some((line) => isCashLine(line, methods)) && !cashCountTotal(counts)) return "Count the cash: type how many pieces of each bill and coin.";
  const seen = new Set<string>();
  for (const line of lines) {
    if (isCashLine(line, methods)) continue;
    if (!(Number(line.amount) > 0)) return `Enter the ${line.method} amount.`;
    if (!/\d/.test(line.reference)) return `Enter the ${line.method} reference no. (the transaction or deposit slip number).`;
    const key = line.reference.trim().toLowerCase();
    if (seen.has(key)) return `Reference no. ${line.reference.trim()} is on two lines. Each transfer, deposit or GCash has its own: one payment per line.`;
    seen.add(key);
  }
  return "";
}

const linesToSend = (lines: Line[], counts: CashCounts, methods: HandoverMethod[]) =>
  lines.map((line) => isCashLine(line, methods) ? { method: line.method, counts } : { method: line.method, amount: Number(line.amount), reference: line.reference.trim() });

/**
 * 2. How did they remit? and 3. Count the cash, shared by Mark remitted and Edit. One cash line at most; a bank or
 * e-wallet method may be added again for each transfer, deposit or GCash (owner, December 1, 2026), each with its own
 * amount and reference no.
 */
function HandoverLinesEditor({ methods, lines, setLines, counts, setCounts }: { methods: HandoverMethod[]; lines: Line[]; setLines: (update: (current: Line[]) => Line[]) => void; counts: CashCounts; setCounts: (counts: CashCounts) => void }) {
  const cashLine = lines.some((line) => isCashLine(line, methods));
  const counted = cashCountTotal(counts);
  const addLine = (name: string) => setLines((current) => [...current, { method: name, amount: "", reference: "" }]);
  const more = methods.filter((method) => !(method.isCash && cashLine));
  const full = lines.length >= HANDOVER_LINES_MAX;
  return (
    <>
      <section className="space-y-2 border-t pt-3">
        <p className="text-sm font-semibold">2. How did they remit?</p>
        {!lines.length && (
          <div className="flex flex-wrap gap-2">
            {methods.map((method) => <Button key={method.name} type="button" size="sm" variant="outline" onClick={() => addLine(method.name)}>{method.name}</Button>)}
          </div>
        )}
        {lines.map((line, index) => {
          const cash = isCashLine(line, methods);
          const nth = cash ? 0 : lines.slice(0, index + 1).filter((item) => item.method === line.method).length;
          const several = !cash && lines.filter((item) => item.method === line.method).length > 1;
          const label = several ? `${line.method} ${nth}` : line.method;
          return (
            <div key={index} className="grid grid-cols-2 items-center gap-2 sm:grid-cols-[9rem_8rem_minmax(0,1fr)_auto]">
              <span className="text-sm font-medium">{label}</span>
              {cash ? <span className="text-sm tabular-nums text-muted-foreground sm:col-span-2">{counted ? peso(counted) : "count below"}</span> : <>
                <Input type="number" min="0" step="0.01" placeholder="Amount" value={line.amount} onWheel={(event) => event.currentTarget.blur()} onChange={(event) => setLines((current) => current.map((item, at) => at === index ? { ...item, amount: event.target.value } : item))} aria-label={`${label} amount`} />
                <Input placeholder="Reference no." maxLength={100} value={line.reference} onChange={(event) => setLines((current) => current.map((item, at) => at === index ? { ...item, reference: event.target.value } : item))} aria-label={`${label} reference no.`} />
              </>}
              <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${label}`} onClick={() => { setLines((current) => current.filter((_, at) => at !== index)); if (cash) setCounts({}); }}><X className="size-4" /></Button>
            </div>
          );
        })}
        {lines.length > 0 && more.length > 0 && !full && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="inline-flex items-center gap-1 text-muted-foreground"><Plus className="size-3.5" />Add another (part cash, the rest GCash or bank; each transfer, deposit or GCash on its own line):</span>
            {more.map((method) => <Button key={method.name} type="button" size="sm" variant="outline" onClick={() => addLine(method.name)}>{method.name}</Button>)}
          </div>
        )}
      </section>

      {cashLine && (
        <section className="space-y-2 border-t pt-3">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm font-semibold">3. Count the cash</p>
            <Button type="button" size="sm" variant="ghost" disabled={!counted} onClick={() => setCounts({})}>Clear</Button>
          </div>
          <DenominationCounter id="handover-count" counts={counts} onCountsChange={setCounts} />
        </section>
      )}
    </>
  );
}

/** One row per method line, with its reference. */
function LinesSummary({ lines, counts, methods }: { lines: Line[]; counts: CashCounts; methods: HandoverMethod[] }) {
  const counted = cashCountTotal(counts);
  return <>{lines.map((line, index) => {
    const cash = isCashLine(line, methods);
    return <div key={index} className="flex justify-between gap-2"><span className="min-w-0 break-words">{line.method}{!cash && line.reference ? ` (ref ${line.reference})` : ""}{cash ? "" : " · not cash"}</span><span className="tabular-nums">{peso(cash ? counted : Number(line.amount) || 0)}</span></div>;
  })}</>;
}

/** Tells every useHandover showing this handover to load it again after an edit. */
const HANDOVER_CHANGED = "dayong:handover-changed";

/**
 * Edit a handover (owner, December 1, 2026): its methods, cash count and note, while it is open (before its last batch
 * is saved). The time and the batches stay (lib/mas-handover.ts editHandover).
 */
function EditHandoverWindow({ handover, onClose, onDone }: { handover: HandoverSummary; onClose: () => void; onDone: (message: string) => void }) {
  const methods = handover.methods ?? [];
  const [lines, setLines] = useState<Line[]>(() => handover.lines.map((line) => ({ method: line.method, amount: line.cash ? "" : String(line.amount), reference: line.reference })));
  const [counts, setCounts] = useState<CashCounts>(() => ({ ...(handover.lines.find((line) => line.cash)?.counts ?? {}) }));
  const [note, setNote] = useState(handover.note);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const received = linesReceived(lines, counts, methods);
  const problem = linesProblem(lines, counts, methods);

  async function save() {
    if (problem || busy) return;
    setBusy(true); setError("");
    try {
      const response = await fetch("/api/mas-handover", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clearingId: handover.id, note, lines: linesToSend(lines, counts, methods) }) });
      const result = await response.json();
      if (!response.ok || !result.success) { setError(result.message || "Unable to update the handover."); return; }
      window.dispatchEvent(new CustomEvent(HANDOVER_CHANGED, { detail: handover.id }));
      onDone(result.message);
    } catch { setError("The connection dropped. Reload the page to see whether it was updated before trying again."); }
    finally { setBusy(false); }
  }

  return createPortal(
    <div className="fixed inset-0 z-[55] flex items-start justify-center overflow-y-auto bg-black/50 p-4 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby="edit-handover-title" className="my-auto w-full max-w-2xl space-y-4 rounded-2xl border bg-card p-5 text-card-foreground shadow-2xl">
        <div className="flex gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary"><HandCoins className="size-4" /></span>
          <div className="min-w-0 space-y-1">
            <p id="edit-handover-title" className="font-semibold">Edit handover {handover.at.slice(11)}</p>
            <p className="text-sm text-muted-foreground">Correct how the MAS remitted, the cash count or the note. The time ({handover.at.slice(11)}) and the batches stay. Now: {handover.text}.</p>
          </div>
        </div>
        <HandoverLinesEditor methods={methods} lines={lines} setLines={setLines} counts={counts} setCounts={setCounts} />
        {lines.length > 0 && (
          <section className="space-y-1 rounded-lg bg-muted/50 p-3 text-sm">
            <LinesSummary lines={lines} counts={counts} methods={methods} />
            <div className="flex justify-between gap-2 border-t pt-1 font-semibold"><span>Total received</span><span className="tabular-nums">{peso(received)}</span></div>
            <div className="flex justify-between gap-2 text-muted-foreground"><span>Before</span><span className="tabular-nums">{peso(handover.received)}</span></div>
            <Input aria-label="Note" maxLength={HANDOVER_NOTE_MAX} value={note} onChange={(event) => setNote(event.target.value)} placeholder="Note for a short or over, e.g. MAS to pay Monday" />
            <p className="text-xs text-muted-foreground">The short or over is still worked out when the last batch is saved, from the entries as saved.</p>
          </section>
        )}
        {(error || problem) && <p role="alert" className="text-sm text-red-700">{error || problem}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" onClick={() => void save()} disabled={Boolean(problem) || busy}>{busy ? "Saving…" : "Save changes"}</Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

type SummaryLine = { method: string; cash: boolean; amount: number; reference: string; counts?: Record<string, number> };
export type HandoverSummary = { id: string; at: string; text: string; received: number; method: string; reference: string; cash: boolean; closed: boolean; note: string; lines: SummaryLine[]; methods?: HandoverMethod[] };

/**
 * The handover a batch is saved under, when it was counted at Mark remitted (null otherwise, or while loading): the
 * encoding form then takes its method and reference and asks no cash count or turnover total (lib/mas-handover.ts).
 */
export function useHandover(clearingId: string, onLoad?: (handover: HandoverSummary) => void) {
  const [loaded, setLoaded] = useState<{ id: string; handover: HandoverSummary | null }>({ id: "", handover: null });
  // Loaded again after Edit (December 1, 2026), so the form takes the method and reference as corrected.
  const [revision, setRevision] = useState(0);
  const onLoadRef = useRef(onLoad);
  useEffect(() => { onLoadRef.current = onLoad; });
  useEffect(() => {
    const changed = (event: Event) => { if ((event as CustomEvent).detail === clearingId) setRevision((value) => value + 1); };
    window.addEventListener(HANDOVER_CHANGED, changed);
    return () => window.removeEventListener(HANDOVER_CHANGED, changed);
  }, [clearingId]);
  useEffect(() => {
    if (!clearingId) return;
    let live = true;
    fetch(`/api/mas-handover?clearingId=${encodeURIComponent(clearingId)}`, { cache: "no-store" })
      .then((response) => response.ok ? response.json() : null)
      .then((result) => {
        if (!live || !result?.success) return;
        const handover = result.handover ? { ...result.handover, methods: result.methods ?? [] } as HandoverSummary : null;
        setLoaded({ id: clearingId, handover });
        if (handover) onLoadRef.current?.(handover);
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [clearingId, revision]);
  return clearingId && loaded.id === clearingId ? loaded.handover : null;
}

/** In the save bar in place of Cash counted / Control total: what was handed over, counted at Mark remitted. */
export function HandoverSaveBar({ handover, className = "" }: { handover: HandoverSummary; className?: string }) {
  // Full width and wrapping: in a row of the save bar it must not take its text's width and squeeze the totals.
  const [editing, setEditing] = useState(false);
  const [message, setMessage] = useState("");
  // Compact (owner, December 1, 2026: on a phone the box covered the collections): one line with the time, received and
  // how many payments; Details shows each payment and the explanation. A closed handover opens them, as it is a warning.
  const [open, setOpen] = useState(false);
  const shown = open || handover.closed;
  const payments = handover.lines.length;
  return (
    <div className={`w-full min-w-0 break-words rounded-lg border px-3 py-1.5 text-sm ${className} ${handover.closed ? "border-red-300 bg-red-50 text-red-900 dark:border-red-900 dark:bg-red-950/30 dark:text-red-100" : "bg-muted/40"}`}>
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0"><strong>Handover {handover.at.slice(11)}</strong> · received <strong className="tabular-nums">{peso(handover.received)}</strong>{payments > 1 && <span className="text-muted-foreground"> · {payments} payments</span>}</p>
        <div className="flex shrink-0 gap-1">
          {!handover.closed && <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" aria-expanded={open} onClick={() => setOpen((value) => !value)}>{open ? "Hide" : "Details"}</Button>}
          {/* Edit while open (owner, December 1, 2026): the methods, cash count and note; the time stays. */}
          {!handover.closed && <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => { setMessage(""); setEditing(true); }}>Edit</Button>}
        </div>
      </div>
      {shown && <>
        <ul className="mt-1 space-y-0.5 text-xs">{handover.lines.map((line, index) => <li key={index} className="flex justify-between gap-2"><span className="min-w-0">{line.method}{line.cash ? "" : line.reference ? ` ref ${line.reference}` : ""}</span><span className="tabular-nums">{peso(line.amount)}</span></li>)}</ul>
        <p className="mt-1 text-xs text-muted-foreground">{handover.closed
          ? "This handover was already counted and closed when its last batch was saved. For more money, mark it remitted as a new handover."
          : "Counted at Mark remitted: no cash count here. The short or over of the whole handover (New Sales and Collections) is worked out when its last batch is saved."}</p>
      </>}
      {message && <p role="status" className="text-xs font-medium text-emerald-700 dark:text-emerald-400">{message}</p>}
      {editing && <EditHandoverWindow handover={handover} onClose={() => setEditing(false)} onDone={(text) => { setEditing(false); setMessage(text); }} />}
    </div>
  );
}
