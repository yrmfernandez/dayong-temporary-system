/**
 * Fidelity Bond summary by year (owner, December 4, 2026: "add a section in fidelity that display fidelity in this
 * format", the old system's Fidelity Bond sheet): per employee, the Fidelity saved in 2022-2023, 2024, 2025, 2026 and
 * later years, the TOTAL, the employment status, what was withdrawn (Y with the percentage when it was one, and the
 * amount) and what remains.
 *
 * - Old-system balances ("Opening Balance (old system)") are split by the years the old sheet gave them (year_amounts,
 *   filled by scripts/fidelity-old-years-20261204.mts); one without years is shown apart as "Old system (years not kept)".
 * - This system's approved contributions and Fidelity added by hand go to the year of their date; 2023 and before go to
 *   2022-2023. Pending or returned slips are not counted.
 * - Withdrawn: every payout (old-system withdrawals and this system's). Remaining = TOTAL − Withdrawn, the balance.
 * Pure, so the page and the tests share it.
 */
export const OLD_YEARS = "2022-2023";
export const UNSPLIT = "Old system (years not kept)";

export type SummaryTransaction = { masEmployeeId: string; date: string; status: string; amount: number; type: string; direction: "in" | "out"; remarks?: string; yearAmounts?: Record<string, number> | null };
export type SummaryAccount = { masEmployeeId: string; masName: string; employmentStatus: string };
export type SummaryRow = {
  masEmployeeId: string; masName: string; status: string; years: Record<string, number>; unsplit: number; total: number;
  withdrawn: number; withdrawnLabel: string; remaining: number;
};

const round = (value: number) => Math.round(value * 100) / 100;
const yearKey = (year: number) => year <= 2023 ? OLD_YEARS : String(year);
const keyOfLabel = (label: string) => /^\d{4}$/.test(label.trim()) ? yearKey(Number(label)) : label.trim() === OLD_YEARS || /^20(1|2)\d-2023$/.test(label.trim()) ? OLD_YEARS : "";

/** The year columns: 2022-2023, then 2024 to the latest of `currentYear` and the years in the data. */
export function yearColumns(rows: SummaryRow[], currentYear: number) {
  const latest = Math.max(currentYear, ...rows.flatMap((row) => Object.keys(row.years).filter((key) => /^\d{4}$/.test(key)).map(Number)));
  return [OLD_YEARS, ...Array.from({ length: Math.max(0, latest - 2023) }, (_, index) => String(2024 + index))];
}

/** "50%" when every percentage payout was the same (as on the old sheet), "50%, 25%" when several, else "Y"; "" when none. */
function withdrawnLabel(outs: SummaryTransaction[]) {
  if (!outs.length) return "";
  const percents = [...new Set(outs.flatMap((item) => [...String(item.remarks ?? "").matchAll(/(\d+(?:\.\d+)?)\s*%/g)].map((match) => `${Number(match[1])}%`)))];
  return percents.length ? percents.join(", ") : "Y";
}

export function fidelitySummary(accounts: SummaryAccount[], transactions: SummaryTransaction[]): SummaryRow[] {
  const byId = new Map<string, SummaryTransaction[]>();
  for (const item of transactions) byId.set(item.masEmployeeId, [...(byId.get(item.masEmployeeId) ?? []), item]);
  return accounts.map((account) => {
    const own = byId.get(account.masEmployeeId) ?? [];
    const years: Record<string, number> = {};
    const add = (key: string, value: number) => { years[key] = round((years[key] ?? 0) + value); };
    let unsplit = 0;
    for (const item of own.filter((entry) => entry.direction === "in" && entry.status === "Approved")) {
      const split = item.yearAmounts && Object.entries(item.yearAmounts).filter(([label]) => keyOfLabel(label));
      // An opening balance with its years: by the old sheet's years, as long as they add up to the amount.
      if (split?.length && Math.abs(round(split.reduce((sum, [, value]) => sum + (Number(value) || 0), 0)) - item.amount) < 0.01) {
        for (const [label, value] of split) if (Number(value)) add(keyOfLabel(label), Number(value));
      } else if (/old system/i.test(item.type)) unsplit = round(unsplit + item.amount);
      else if (/^\d{4}/.test(item.date)) add(yearKey(Number(item.date.slice(0, 4))), item.amount);
      else unsplit = round(unsplit + item.amount);
    }
    const outs = own.filter((entry) => entry.direction === "out");
    const total = round(Object.values(years).reduce((sum, value) => sum + value, 0) + unsplit);
    const withdrawn = round(outs.reduce((sum, item) => sum + item.amount, 0));
    const status = account.employmentStatus ? account.employmentStatus.charAt(0).toUpperCase() + account.employmentStatus.slice(1).toLowerCase() : "";
    return { masEmployeeId: account.masEmployeeId, masName: account.masName, status, years, unsplit, total, withdrawn, withdrawnLabel: withdrawnLabel(outs), remaining: round(total - withdrawn) };
  }).filter((row) => row.total !== 0 || row.withdrawn !== 0).sort((a, b) => a.masName.localeCompare(b.masName));
}
