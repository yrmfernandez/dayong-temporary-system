/** Columnar (owner, December 4, 2026; lib/columnar.ts): the shapes shared by the page and the server. Safe in the browser. */
export type ColumnarKind = "collections" | "sales";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthWord = (value: string) => { const match = /^(\d{4})-(\d{2})$/.exec(value.trim()); return match ? { month: MONTHS[Number(match[2]) - 1] ?? value, year: match[1] } : null; };

/**
 * Month of in words (owner, December 4, 2026: "month of is what month the member paid for, also it is word not number
 * date"): "2026-12" is December 2026; a range "2026-11 to 2026-12" is November – December 2026 (both years when they
 * differ). Anything else is shown as stored.
 */
export function monthOfWords(value: string) {
  const [first, last = first] = value.split(/\s+to\s+/).map((part) => part.trim());
  const [a, b] = [monthWord(first ?? ""), monthWord(last ?? "")];
  if (!a || !b) return value;
  if (first === last) return `${a.month} ${a.year}`;
  return a.year === b.year ? `${a.month} – ${b.month} ${b.year}` : `${a.month} ${a.year} – ${b.month} ${b.year}`;
}
export type ColumnarRow = {
  id: string; memberName: string; memberNumber: string; orNumber: string; date: string; dateRemitted: string; branch: string; program: string;
  monthOf: string; nop: string; amount: number; percent: number; incentive: number; net: number; note: string;
};
export type ColumnarGroup = {
  mas: string; rows: ColumnarRow[];
  /** Fidelity handed in with these entries (on each batch's first entry). */
  fidelity: number;
  totals: { accounts: number; amount: number; incentive: number; net: number; /** Net plus Fidelity: what the MAS remitted for them. */ remit: number };
};
