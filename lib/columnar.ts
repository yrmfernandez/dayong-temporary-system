import { asc, inArray } from "drizzle-orm";

import { getDb, schema } from "@/lib/db";
import { getBranches } from "@/lib/google-sheets-data";
import { inventoryBranches } from "@/lib/inventory";
import { getEntriesForRange, type DayEntry } from "@/lib/todays-entries";
import { monthOfWords, surnameFirst, type ColumnarGroup, type ColumnarKind, type ColumnarRow } from "@/lib/columnar-rules";

export * from "@/lib/columnar-rules";

/**
 * Columnar (owner, December 4, 2026: "columnar section for entry clerk roles ... displayed by remittance date (can be in
 * range). column is by mas, then member list, or #, or date, plan/program, month of, nop, amount, %, inc, net, then after
 * each mas is the fedility"; New Sales and Collections on separate tabs; Entry Clerks see everything in their branches;
 * Administrators and Finance too, every branch).
 *
 * The entries encoded in the range (owner, December 4, 2026: "instead of remit date, use encode date"; Manila date,
 * lib/todays-entries.ts encoded mode), of
 * the kind asked, grouped by the MAS or Collector accountable for the cash (DTO apart), each with its rows, its Fidelity
 * (handed in with those entries) and totals.
 */
const text = (value: unknown) => String(value ?? "").trim();
const round = (value: number) => Math.round(value * 100) / 100;
const same = (a: unknown, b: unknown) => text(a).toLowerCase() === text(b).toLowerCase();
const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
export const COLUMNAR_MAX_DAYS = 93;

/** The branches the viewer may choose: an Entry Clerk's own (primary and clerk branches); every active branch otherwise. */
export async function columnarBranches(viewer: { employeeId: string; everyBranch: boolean }) {
  if (viewer.everyBranch) return (await getBranches()).filter((branch) => branch.status === "active").map((branch) => branch.name).sort((a, b) => a.localeCompare(b));
  return (await inventoryBranches(viewer.employeeId)).names;
}

const toRow = (entry: DayEntry): ColumnarRow => ({
  // SURNAME, FIRST with the extension, no middle name (owner, December 5, 2026).
  id: entry.id, memberName: entry.memberSurnameFirst || surnameFirst(entry.memberName), memberNumber: entry.memberNumber,
  orNumber: entry.kind === "New Sale" ? entry.orNumber || entry.applicationNumber : entry.orNumber,
  date: entry.orDate, dateRemitted: entry.dateRemitted || entry.remittedAt.slice(0, 10), branch: entry.branch, program: entry.program,
  // The month(s) the member paid for, in words (owner, December 4, 2026).
  monthOf: monthOfWords(text(entry.monthOf)), nop: text(entry.nop), amount: entry.amount,
  percent: entry.amount > 0 ? round((entry.incentive / entry.amount) * 100) : 0, incentive: entry.incentive, net: round(entry.amount - entry.incentive),
  note: entry.noIncentiveReason ? `No incentive: ${entry.noIncentiveReason}` : entry.differentIncentiveLabel ?? "",
});

/**
 * The New Sales details the Columnar shows (owner, December 11, 2026): address, member contact no., DOI, and the claimant,
 * else the beneficiaries ("SURNAME, FIRST"), by sale ID. Only the sales in the report are read.
 */
async function saleDetails(ids: string[]) {
  const found = new Map<string, { address: string; contact: string; doi: string; claimant: string }>();
  if (!ids.length) return found;
  const { sales, beneficiaries } = schema;
  const [saleRows, beneficiaryRows] = await Promise.all([
    getDb().select({ id: sales.sale_id, address: sales.address, contact: sales.member_contact, claimant: sales.claimant_name, doi: sales.doi }).from(sales).where(inArray(sales.sale_id, ids)),
    getDb().select({ saleId: beneficiaries.sale_id, surname: beneficiaries.surname, firstName: beneficiaries.first_name }).from(beneficiaries).where(inArray(beneficiaries.sale_id, ids)).orderBy(asc(beneficiaries.row_seq)),
  ]);
  for (const row of saleRows) {
    const named = beneficiaryRows.filter((item) => item.saleId === row.id).map((item) => [text(item.surname), text(item.firstName)].filter(Boolean).join(", ")).filter(Boolean);
    found.set(row.id, { address: text(row.address), contact: text(row.contact), doi: text(row.doi).slice(0, 10), claimant: text(row.claimant) || named.join("; ") });
  }
  return found;
}

export async function columnarReport(viewer: { employeeId: string; everyBranch: boolean }, input: { kind: ColumnarKind; from: string; to: string; branch?: string; mas?: string }) {
  if (!isDate(input.from) || !isDate(input.to)) throw new Error("Choose the dates encoded.");
  if (input.from > input.to) throw new Error("The first date must be on or before the last date.");
  const days = Math.round((Date.parse(`${input.to}T00:00:00Z`) - Date.parse(`${input.from}T00:00:00Z`)) / 86_400_000) + 1;
  if (days > COLUMNAR_MAX_DAYS) throw new Error(`Choose at most ${COLUMNAR_MAX_DAYS} days (about three months) at a time.`);
  const branches = await columnarBranches(viewer);
  if (!branches.length) throw new Error("You have no branch yet. Ask an administrator to set your branch in Employees.");
  const branch = text(input.branch) ? branches.find((name) => same(name, input.branch)) : "";
  if (branch === undefined) throw new Error("Choose one of your branches.");
  // Every branch for Administrators and Finance with no branch chosen; otherwise the branch, or the clerk's branches.
  const scope = branch ? [branch] : viewer.everyBranch ? [] : branches;
  const { entries } = await getEntriesForRange(input.from, input.to, "encoded", { branches: scope });
  const kind = input.kind === "sales" ? "New Sale" : "Collection";
  const inRange = (entry: DayEntry) => { const day = entry.encodedAt.slice(0, 10); return day >= input.from && day <= input.to; };
  const chosen = entries.filter((entry) => entry.kind === kind && inRange(entry) && (!scope.length || scope.some((name) => same(name, entry.branch))));
  // The MAS as SURNAME, FIRST too (owner, December 5, 2026); the filter and the groups use the name shown.
  const masOf = (entry: DayEntry) => surnameFirst(entry.person) || "(no MAS)";
  const masNames = [...new Set(chosen.map(masOf))].sort((a, b) => a.localeCompare(b));
  const shown = text(input.mas) ? chosen.filter((entry) => same(masOf(entry), input.mas)) : chosen;

  const details = input.kind === "sales" ? await saleDetails(shown.map((entry) => entry.id)) : null;
  const rowOf = (entry: DayEntry): ColumnarRow => {
    const row = toRow(entry), sale = details?.get(entry.id);
    return details ? { ...row, mas: masOf(entry), applicationNumber: entry.applicationNumber, address: sale?.address ?? "", contact: sale?.contact ?? "", doi: sale?.doi ?? "", claimant: sale?.claimant ?? "" } : row;
  };
  const byMas = new Map<string, DayEntry[]>();
  for (const entry of shown) { const key = masOf(entry); byMas.set(key, [...(byMas.get(key) ?? []), entry]); }
  const groups: ColumnarGroup[] = [...byMas.entries()].sort(([a], [b]) => (a === "DTO" ? 1 : 0) - (b === "DTO" ? 1 : 0) || a.localeCompare(b)).map(([mas, list]) => {
    const rows = list.map(rowOf).sort((a, b) => a.date.localeCompare(b.date) || a.orNumber.localeCompare(b.orNumber, undefined, { numeric: true }));
    const amount = round(rows.reduce((sum, row) => sum + row.amount, 0)), incentive = round(rows.reduce((sum, row) => sum + row.incentive, 0));
    const fidelity = round(list.reduce((sum, entry) => sum + entry.fidelity, 0));
    return { mas, rows, fidelity, totals: { accounts: rows.length, amount, incentive, net: round(amount - incentive), remit: round(amount - incentive + fidelity) } };
  });
  const sum = (pick: (group: ColumnarGroup) => number) => round(groups.reduce((total, group) => total + pick(group), 0));
  return {
    kind: input.kind, from: input.from, to: input.to, branch: branch ?? "", branches, masNames, groups,
    totals: { accounts: sum((group) => group.totals.accounts), amount: sum((group) => group.totals.amount), incentive: sum((group) => group.totals.incentive), net: sum((group) => group.totals.net), fidelity: sum((group) => group.fidelity), remit: sum((group) => group.totals.remit) },
  };
}
export type ColumnarReport = Awaited<ReturnType<typeof columnarReport>>;
