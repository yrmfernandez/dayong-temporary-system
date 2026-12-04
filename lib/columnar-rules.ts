/** Columnar (owner, December 4, 2026; lib/columnar.ts): the shapes shared by the page and the server. Safe in the browser. */
export type ColumnarKind = "collections" | "sales";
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
