"use client";

import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

type Method = { name: string; isCash: boolean };
const select = "h-9 w-full rounded-md border bg-background px-2 text-sm";

/**
 * Paid by for the Fidelity or penalty of a batch (owner, December 2, 2026, approved mockup; lib/payment-parts.ts):
 * Same as remittance (blank, the default) or any active method. A non-cash method other than the batch's asks for its
 * own reference no., as it is a transfer of its own (its own Bank Deposits record).
 */
export function PaidByField({ id, part, value, onChange, reference, onReferenceChange, methods, batchMethod, disabled }: {
  id: string; part: string; value: string; onChange: (value: string) => void; reference: string; onReferenceChange: (value: string) => void;
  methods: Method[]; batchMethod: string; disabled?: boolean;
}) {
  const chosen = methods.find((method) => method.name === value);
  const ownTransfer = Boolean(chosen && !chosen.isCash && chosen.name.toLowerCase() !== batchMethod.toLowerCase());
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      <div className="space-y-1">
        <Label htmlFor={id}>{part} paid by</Label>
        <select id={id} className={select} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)}>
          <option value="">Same as remittance{batchMethod ? ` (${batchMethod})` : ""}</option>
          {methods.filter((method) => method.name.toLowerCase() !== batchMethod.toLowerCase()).map((method) => <option key={method.name} value={method.name}>{method.name}{method.isCash ? "" : " (not cash)"}</option>)}
        </select>
      </div>
      {ownTransfer && <div className="space-y-1">
        <Label htmlFor={`${id}-reference`}>{chosen!.name} reference no. *</Label>
        <Input id={`${id}-reference`} maxLength={100} value={reference} disabled={disabled} placeholder="Transaction / deposit slip number" onChange={(event) => onReferenceChange(event.target.value)} />
      </div>}
    </div>
  );
}
