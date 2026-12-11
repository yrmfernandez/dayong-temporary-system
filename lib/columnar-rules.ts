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
const EXTENSIONS = new Set(["JR", "SR", "II", "III", "IV"]);
const isInitial = (word: string) => /^[A-Z]\.?$/i.test(word);
const isExtension = (word: string) => EXTENSIONS.has(word.replace(/\./g, "").toUpperCase());

/**
 * A person's name as SURNAME, FIRST with the extension and without the middle name (owner, December 5, 2026: "surename
 * first followed by name separated by comma include the extension, middle name not. apply also in the mas name").
 * For names saved as one text (the MAS on an entry): "BAUTISTA, JO-ANN E." is BAUTISTA, JO-ANN (a middle initial after
 * the first name is dropped); "MELINDA M. JIMENEZ" and "HAROLD GULTIANO" are JIMENEZ, MELINDA and GULTIANO, HAROLD. A name
 * with no comma and more than two words (first, middle and surname cannot be told apart) is shown as saved.
 */
export function surnameFirst(name: string) {
  const value = name.replace(/\s+/g, " ").trim();
  if (!value || value === "DTO" || value.startsWith("(")) return value;
  if (value.includes(",")) {
    const [surname, ...rest] = value.split(",");
    const words = rest.join(" ").trim().split(" ").filter(Boolean);
    const extension = words.filter(isExtension), given = words.filter((word, index) => !isExtension(word) && !(index > 0 && isInitial(word)));
    return [surname.trim(), [...given, ...extension].join(" ")].filter(Boolean).join(", ");
  }
  const words = value.split(" ").filter((word) => !isInitial(word));
  const extension = words.filter(isExtension), plain = words.filter((word) => !isExtension(word));
  if (plain.length !== 2) return value;
  return `${plain[1]}, ${[plain[0], ...extension].join(" ")}`;
}

export type ColumnarRow = {
  id: string; memberName: string; memberNumber: string; orNumber: string; date: string; dateRemitted: string; branch: string; program: string;
  monthOf: string; nop: string; amount: number; percent: number; incentive: number; net: number; note: string;
  /**
   * New Sales (owner, December 11, 2026: "in columnar new sales columns are: MAS, Member, Address, Application #,
   * claimant/beneficiary, program, amount, contact #, doi"): the MAS on each row, the sale's address, application no.,
   * claimant (else its beneficiaries), member contact no. and DOI. Not on Collections.
   */
  mas?: string; address?: string; applicationNumber?: string; claimant?: string; contact?: string; doi?: string;
};
export type ColumnarGroup = {
  mas: string; rows: ColumnarRow[];
  /** Fidelity handed in with these entries (on each batch's first entry). */
  fidelity: number;
  totals: { accounts: number; amount: number; incentive: number; net: number; /** Net plus Fidelity: what the MAS remitted for them. */ remit: number };
};
