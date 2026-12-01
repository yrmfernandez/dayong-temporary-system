"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatPeso } from "@/lib/money";

/**
 * Edit remittance (owner, December 1, 2026: the clerk fixes a short or over by editing the remittance): the cash received
 * of a slip waiting for approval, with a reason. The new difference shows as it is typed; saving works the status out
 * again and the batch's turnover short or over follows (lib/remittance-workflow.ts editRemittance, PUT /api/remittances).
 */
export function EditRemittance({ remittance, onCancel, onSaved }: {
  remittance: { id: string; expectedAmount: number; actualAmount: number; cashCount?: string };
  onCancel: () => void; onSaved: (message: string) => void;
}) {
  const [amount, setAmount] = useState(String(remittance.actualAmount));
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const typed = Number(amount);
  const valid = amount.trim() !== "" && Number.isFinite(typed) && typed >= 0;
  const difference = valid ? Math.round((typed - remittance.expectedAmount) * 100) / 100 : 0;
  const changed = valid && Math.round(typed * 100) !== Math.round(remittance.actualAmount * 100);

  async function save() {
    setSaving(true); setError("");
    try {
      const response = await fetch("/api/remittances", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ remittanceId: remittance.id, actualAmount: typed, reason }) });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || "Unable to edit the remittance.");
      const { status, difference: left } = result.remittance as { status: string; difference: number };
      onSaved(`${remittance.id} edited: cash received ${formatPeso(typed)}; ${left === 0 ? "it now matches and waits for approval" : `still ${left < 0 ? "short" : "over"} by ${formatPeso(Math.abs(left))} (${status})`}.`);
    } catch (failure) { setError(failure instanceof Error ? failure.message : "Unable to edit the remittance."); }
    finally { setSaving(false); }
  }

  return <div className="space-y-3 rounded-lg border border-primary/40 bg-primary/5 p-3">
    <p className="text-sm font-semibold">Edit remittance {remittance.id}</p>
    <div className="grid gap-3 sm:grid-cols-[12rem_1fr]">
      <div className="space-y-1">
        <Label htmlFor={`edit-${remittance.id}`}>Cash received</Label>
        <Input id={`edit-${remittance.id}`} type="number" min="0" step="0.01" inputMode="decimal" value={amount} onChange={(event) => setAmount(event.target.value)} />
      </div>
      <div className="space-y-1">
        <Label htmlFor={`edit-reason-${remittance.id}`}>Reason (required)</Label>
        <Input id={`edit-reason-${remittance.id}`} maxLength={300} placeholder="e.g. the MAS handed over 1,250; 1,520 was typed" value={reason} onChange={(event) => setReason(event.target.value)} />
      </div>
    </div>
    <p className="text-sm">Expected {formatPeso(remittance.expectedAmount)} · {valid
      ? difference === 0 ? <strong className="text-emerald-700 dark:text-emerald-400">Matches</strong> : <strong className="text-red-700 dark:text-red-400">{difference < 0 ? "Short" : "Over"} by {formatPeso(Math.abs(difference))}</strong>
      : "Enter the cash received"}</p>
    <p className="text-xs text-muted-foreground">Correct the cash received when it was typed wrong. The batch&apos;s turnover short or over follows: when it now matches it is settled, and your report shows no short or over.{remittance.cashCount ? " The bill count saved on this remittance is cleared if it no longer adds up to the new amount." : ""} A wrong entry is not fixed here: use Request reject on the batch in My Entries.</p>
    {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={saving || !changed || reason.trim().length < 5} onClick={() => void save()}>{saving ? "Saving..." : "Save"}</Button>
      <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onCancel}>Cancel</Button>
    </div>
  </div>;
}
