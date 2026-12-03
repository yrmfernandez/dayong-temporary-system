"use client";

import { useEffect, useMemo, useState } from "react";

import { Input } from "@/components/ui/input";
import { formatDate as showDate } from "@/lib/date-format";

type OpenLine = { id: string; receivedOn: string; amount: number; encoded: number; left: number; kind: string; note: string; paidBy?: string; reference?: string };
const cents = (value: number) => Math.round((Number(value) || 0) * 100);
const peso = (value: number) => value.toLocaleString("en-PH", { style: "currency", currency: "PHP" });

/**
 * Pending cash of the batch's MAS (owner, December 2, 2026; lib/pending-cash.ts): the lines the clerk recorded and still
 * holds, read when the MAS or branch changes (GET /api/pending-cash, a few rows). How much of the batch is that cash is
 * filled in oldest first, up to the batch's total remittance, until the clerk changes it. `total` is taken off the
 * expected cash counted; `applied` goes with the save; `problem` stops the save.
 */
export function usePendingCash({ enabled, branch, masEmployeeId, kind, batchTotal, cash = true }: { enabled: boolean; branch: string; masEmployeeId: string; kind: "Collections" | "New Sales"; batchTotal: number | null; cash?: boolean }) {
  // cash = false (owner, December 3, 2026): a bank or e-wallet batch, offered the MAS's bank or e-wallet pending.
  // Kept with the MAS / branch they were read for, so another MAS starts empty and filled in again.
  const [loaded, setLoaded] = useState<{ key: string; lines: OpenLine[] }>({ key: "", lines: [] });
  const [typedFor, setTypedFor] = useState<{ key: string; amounts: Record<string, string> }>({ key: "", amounts: {} });
  const key = enabled && branch && masEmployeeId ? `${kind}|${branch}|${masEmployeeId}|${cash ? "cash" : "bank"}` : "";
  useEffect(() => {
    if (!key) return;
    let live = true;
    void fetch(`/api/pending-cash?${new URLSearchParams({ branch, mas: masEmployeeId, kind, ...(cash ? {} : { cash: "0" }) })}`, { cache: "no-store" })
      .then((response) => response.json()).then((result) => { if (live) setLoaded({ key, lines: result.success ? result.lines ?? [] : [] }); })
      .catch(() => { if (live) setLoaded({ key, lines: [] }); });
    return () => { live = false; };
  }, [key, branch, masEmployeeId, kind, cash]);
  const lines = useMemo(() => (key && loaded.key === key ? loaded.lines : []), [key, loaded]);
  const filled = useMemo(() => lines.reduce((acc, line) => {
    const take = Math.min(acc.rest, cents(line.left));
    return { rest: acc.rest - take, amounts: { ...acc.amounts, [line.id]: take ? String(take / 100) : "" } };
  }, { rest: cents(batchTotal ?? 0), amounts: {} as Record<string, string> }).amounts, [lines, batchTotal]);
  const amounts = key && typedFor.key === key ? typedFor.amounts : filled;
  const setTyped = (next: Record<string, string>) => setTypedFor({ key, amounts: next });
  const applied = lines.map((line) => ({ id: line.id, amount: Math.max(0, cents(Number(amounts[line.id]) || 0)) / 100 })).filter((item) => item.amount > 0);
  const total = applied.reduce((sum, item) => sum + cents(item.amount), 0) / 100;
  const over = lines.find((line) => cents(Number(amounts[line.id]) || 0) > cents(line.left));
  const problem = !key || !lines.length ? ""
    : over ? `Only ${peso(over.left)} of the pending cash received ${showDate(over.receivedOn)} is still pending.`
    : batchTotal !== null && cents(total) > cents(batchTotal) ? `The pending cash taken (${peso(total)}) is more than the batch's total remittance (${peso(batchTotal)}).` : "";
  return { lines, amounts, setAmount: (id: string, value: string) => setTyped({ ...amounts, [id]: value }), applied: key ? applied : [], total: key ? total : 0, problem, cash };
}

export function PendingCashBox({ pending, mas }: { pending: ReturnType<typeof usePendingCash>; mas: string }) {
  if (!pending.lines.length) return null;
  return (
    <div className="w-full rounded-lg border border-amber-300 bg-amber-50/70 p-3 text-sm dark:border-amber-900 dark:bg-amber-950/30">
      <p className="font-semibold text-amber-900 dark:text-amber-200">{pending.cash ? "Pending cash" : "Pending bank or e-wallet"} from {mas}</p>
      <p className="text-xs text-muted-foreground">{pending.cash
        ? "Cash you already hold, recorded on your report and not yet encoded. How much of this batch is that cash? It is not counted again; the cash counted is only the new cash."
        : "Money already in the bank, recorded on your report and not yet encoded. How much of this batch is it? Its Bank Deposits record leaves that part out, as it is recorded already."}</p>
      <div className="mt-2 space-y-1.5">
        {pending.lines.map((line) => (
          <label key={line.id} className="flex flex-wrap items-center gap-2 text-xs">
            <span className="min-w-56">{showDate(line.receivedOn)} · {peso(line.left)} still pending{line.encoded > 0 ? ` (of ${peso(line.amount)})` : ""}{line.paidBy ? ` · ${line.paidBy}${line.reference ? ` ref ${line.reference}` : ""}` : ""}{line.note ? ` · ${line.note}` : ""}</span>
            <Input type="number" min="0" step="0.01" className="h-8 w-32 text-right tabular-nums" value={pending.amounts[line.id] ?? ""} placeholder="0.00"
              onWheel={(event) => event.currentTarget.blur()} onChange={(event) => pending.setAmount(line.id, event.target.value)} aria-label={`Pending cash of ${showDate(line.receivedOn)} in this batch`} />
          </label>
        ))}
      </div>
      <p className="mt-1.5 text-xs">In this batch: <strong className="tabular-nums">{peso(pending.total)}</strong>. Filled in oldest first; change it if part of the batch is new cash.</p>
      {pending.problem && <p className="mt-1 text-xs font-medium text-red-700 dark:text-red-400">{pending.problem}</p>}
    </div>
  );
}
