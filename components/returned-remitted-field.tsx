"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { varianceLabel } from "@/lib/entry-controls";
import { formatPeso, toCents } from "@/lib/money";

export type ReturnedRemitted = { amount: number; editable: boolean; note: string };

/** The amount typed, or null when it is blank or not a number. */
export const typedRemitted = (value: string) => (value.trim() === "" || !Number.isFinite(Number(value)) ? null : Number(value));

/**
 * The Total amount remitted on a returned batch (owner, December 11, 2026: "when an entry is rejected, clerk can't edit
 * the total amount remitted"): what the MAS handed over for the batch, which its next slip records as received. It starts
 * at the batch's turnover amount (lib/batch-edit.ts remittedOf) and is sent only when changed; the save moves the batch's
 * short or over with it (lib/turnover-variance.ts setReturnedTurnover). On a handover it is shown, not editable.
 */
export function ReturnedRemittedField({ id, value, onChange, remitted, totalRemittance }: {
  id: string; value: string; onChange: (value: string) => void; remitted: ReturnedRemitted; totalRemittance: number | null;
}) {
  const typed = typedRemitted(value);
  const difference = typed !== null && totalRemittance !== null ? (toCents(typed) - toCents(totalRemittance)) / 100 : null;
  return <div className="space-y-1 rounded-lg border bg-background p-2 text-sm">
    <div className="flex flex-wrap items-center gap-2">
      <Label htmlFor={id} className="shrink-0">Total amount remitted</Label>
      <Input id={id} type="number" min="0" step="0.01" className="h-9 w-40" value={value} disabled={!remitted.editable}
        onWheel={(event) => event.currentTarget.blur()} onChange={(event) => onChange(event.target.value)} />
      {difference !== null && <span className={difference === 0 ? "text-emerald-700 dark:text-emerald-400" : "text-amber-700 dark:text-amber-400"}>
        {difference === 0 ? "Matches the total remittance" : `${varianceLabel(difference)} against the total remittance ${formatPeso(totalRemittance ?? 0)}`}</span>}
    </div>
    <p className="text-xs text-muted-foreground">{remitted.editable
      ? `What the MAS handed over for this batch (with Fidelity, not the penalty); it was ${formatPeso(remitted.amount)}. Change it only if it was wrong: a short or over is recorded as when encoding.`
      : remitted.note}</p>
  </div>;
}
