import { collectionList } from "@/lib/mas-collection";
import { roundMoney, toCents } from "@/lib/money";

/**
 * The MAS phone MAM for one month (owner, December 10, 2026): for each member, whether they were collected in the
 * month, and what is still to collect. Pure, so it is tested on its own (scripts/test-encoder-tracking.cjs).
 *
 * This month, "to collect" is the MAS collection list (lib/mas-collection.ts): every month from the next month due
 * through this month. Another month uses its fixed quota (lib/mam-report.ts): what was due at the end of the month
 * before, less what its receipts paid toward it. A member can be collected and still owe (paid one of two months
 * behind): they are on both lists.
 */
type Receipt = { id: string; orDate: string; orNumber: string; amount: number };
type Period = { month: string; state: { status: string } | null; error: string; receipts: Receipt[]; quota: number; quotaCollected: number; ended: boolean };
type Row = Parameters<typeof collectionList>[0][number] & { periods: Period[]; history: Array<{ orDate: string; orNumber?: string; amount: number }> };

export type MasMonthKind = "urgent" | "owing" | "paid" | "none" | "review";

export function masMonthList<T extends Row>(rows: T[], month: string, today: string) {
  const thisMonth = today.slice(0, 7);
  const owingNow = month === thisMonth ? new Map(collectionList(rows, today).owing.map((item) => [item.row.id, item])) : null;
  const items = rows.flatMap((row) => {
    const period = row.periods.find((item) => item.month === month);
    // Not enrolled yet, or dropped before the month: not on the month's list.
    if (!period || (!period.state && !period.error)) return [];
    const receipts = [...period.receipts].sort((a, b) => b.orDate.localeCompare(a.orDate));
    const collected = roundMoney(receipts.reduce((sum, receipt) => sum + toCents(receipt.amount), 0) / 100);
    const owing = owingNow?.get(row.id);
    const toCollect = owingNow ? owing?.toCollect ?? 0 : roundMoney((toCents(period.quota) - toCents(period.quotaCollected)) / 100);
    const status = (month === thisMonth ? row.current?.status : undefined) ?? period.state?.status ?? "";
    const kind: MasMonthKind = period.error ? "review" : toCollect > 0 ? (owing?.closeToForfeit ? "urgent" : "owing") : collected > 0 ? "paid" : "none";
    const last = row.history.filter((payment) => payment.orDate <= today).reduce<Row["history"][number] | null>((latest, payment) => !latest || payment.orDate > latest.orDate ? payment : latest, null);
    return [{
      row, kind, status, receipts, collected, toCollect, error: period.error,
      months: owing?.months ?? 0, from: owing?.from ?? "", to: owing?.to ?? "",
      forfeitsOn: owing?.forfeitsOn ?? "", daysToForfeit: owing?.daysToForfeit ?? 0, waiverNeeded: owing?.waiverNeeded ?? false,
      lastPaid: last?.orDate ?? "", lastOr: last?.orNumber ?? "",
    }];
  });
  const owing = items.filter((item) => item.toCollect > 0 && !item.error).sort((a, b) =>
    Number(b.kind === "urgent") - Number(a.kind === "urgent") || (a.forfeitsOn || "9999").localeCompare(b.forfeitsOn || "9999")
    || b.toCollect - a.toCollect || a.row.memberName.localeCompare(b.row.memberName));
  const collected = items.filter((item) => item.collected > 0).sort((a, b) => (b.receipts[0]?.orDate ?? "").localeCompare(a.receipts[0]?.orDate ?? "") || a.row.memberName.localeCompare(b.row.memberName));
  // Done: collected in the month and owing nothing more for it.
  const done = collected.filter((item) => item.toCollect <= 0).length;
  return {
    month, items, owing, collected, done, due: done + owing.length,
    toCollect: roundMoney(owing.reduce((sum, item) => sum + toCents(item.toCollect), 0) / 100),
    collectedTotal: roundMoney(collected.reduce((sum, item) => sum + toCents(item.collected), 0) / 100),
    closeToForfeit: owing.filter((item) => item.kind === "urgent").length,
  };
}
