import { isSalaryDeduction, onlySalaryDeduction } from "@/lib/salary-deduction";
import { and, eq, inArray, sql } from "drizzle-orm";

import { getDb, inTransaction, schema, type Queryable } from "@/lib/db";

import { readSheetRows } from "@/lib/sheets-on-db";
import { shortCached } from "@/lib/short-cache";
import { createReadableId } from "@/lib/readable-id";
import { getEncoder, isEncodingRequest, runAsSystem } from "@/lib/encoder-context";
import { INCENTIVE_GRACE_DAYS, incentiveDeadline, keepsIncentive, manilaDateOf, manilaNow, validTime } from "@/lib/remittance-deadline";
import { declaredNonWorkingDays } from "@/lib/work-calendar";
import { cashCountProblem } from "@/lib/cash-count";
import { photosByEntry } from "@/lib/receipt-photos";
import { clearedAt, closeClearings, pickedClearings } from "@/lib/clearing";
import { cashMethodNames, isCashMethod, saleBatchKey } from "@/lib/entry-batches";
import { incentiveDecisions } from "@/lib/incentive-decision";
import { formatDate as showDate } from "@/lib/date-format";
import { decideVariance, followSlipEdit, type SettleCash, linkVarianceToSlip, recordTurnoverVariance, openVarianceDayOfSlip, openVarianceFor, reopenVariance, varianceLabel, variancesOfSlips } from "@/lib/turnover-variance";
import { recordCorrection } from "@/lib/record-corrections";
import { varianceSource } from "@/lib/entry-controls";
import { differentLabel } from "@/lib/remittance";


/**
 * A MAS turns over Collections and New Sales on separate remittance slips, so every remittance is one kind. Both are
 * "items" owed by an accountable person; each kind keeps its remittance status in its own sheet and columns.
 */
export type RemittanceKind = "Collections" | "New Sales";
/** A slip's type: Collections or New Sales, or a Fidelity slip (Fidelity handed in after the MAS's entries were encoded). */
export type SlipType = RemittanceKind | "Fidelity";
// Incentive forfeited because the cash came in after the deadline: Collections AM, Sales AR. Remittances AA holds the
// time the cash was received, next to its date in D.
const FORFEIT_COLUMN = { Collections: 38, "New Sales": 43 } as const;
/** The Collections and Sales columns the ledger reads (row[n] in readLedger); add a column here when reading a new one. */
const LEDGER_COLUMNS = {
  Collections: [0, 1, 4, 5, 6, 7, 8, 9, 10, 19, 22, 23, 24, 25, 26, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, FORFEIT_COLUMN.Collections, 40],
  Sales: [0, 1, 2, 3, 4, 5, 21, 23, 26, 28, 29, 30, 32, 33, 34, 35, 36, 37, 38, 39, 41, 42, FORFEIT_COLUMN["New Sales"]],
};
const REMITTANCE_TIME_COLUMN = 26;
// Remittances AB: the bills and coins counted, e.g. "1000x3, 500x1" (lib/cash-count.ts).
const CASH_COUNT_COLUMN = 27;
const text = (value: unknown) => String(value ?? "").trim();
/** A UTC ISO stamp as Manila "YYYY-MM-DD HH:MM" ("" when blank or not a stamp). */
const manilaStamp = (value: string) => { if (!/T\d{2}:/.test(value) || Number.isNaN(Date.parse(value))) return ""; const now = manilaNow(new Date(value)); return `${now.date} ${now.time}`; };
const number = (value: unknown) => Number(value ?? 0) || 0;

export type CashCollection = {
  /** Collections (member payments) or New Sales; a remittance contains only one kind. */
  kind: RemittanceKind;
  id: string;
  batchId: string;
  rowNumber: number;
  memberNumber: string;
  programId: string;
  branch: string;
  accountableEmployeeId: string;
  accountableName: string;
  accountableRole: string;
  orNumber: string;
  orDate: string;
  amount: number;
  remittanceAmount:number;
  /** Incentive taken back when the cash came in after the deadline; already added to remittanceAmount. */
  forfeitedIncentive: number;
  /** When the cash must be received to keep the incentive ("YYYY-MM-DD HH:MM", Manila); blank without a valid OR date. */
  incentiveDeadline: string;
  /** An Administrator's decision on the incentive: "Keep" or "Forfeit" overrides the 3:00 PM rule (lib/incentive-decision.ts). */
  incentiveDecision?: string;
  /** The receipt photo attached to this item; every non-cash item needs one before its remittance is approved. */
  photoId: string;
  /** Every receipt photo of the item, oldest first (a batch may have several; October 14, 2026). */
  photoIds?: string[];
  /** Paid in cash (lib/entry-batches.ts): counted at Clearing, so no receipt photo is needed. */
  cash: boolean;
  /** The Entry Clerk who encoded it, and when (Manila "YYYY-MM-DD HH:MM"); blank on imported rows. */
  encodedByEmployeeId: string;
  encodedByName: string;
  encodedAt: string;
  /** The date the cash was remitted, as entered with the batch (Collections AO, Sales E). */
  dateRemitted: string;
  /** Remittance penalty charged to the accountable MAS/Collector; set on the batch's first Collection only. */
  penalty: number;
  penaltyNote: string;
  /** Fidelity entered with a Collections or New Sales batch (first row only): the employee's own money, added to the remittance. */
  fidelity: number;
  remittanceStatus: string;
  linkedRemittanceId: string;
  daysOutstanding: number;
  collectedBy: string;
  paymentMethod: string;
  paymentReference: string;
};

export type CashRemittance = {
  /** What this slip covers: Collections, New Sales, or Fidelity alone (blank rows written before New Sales remittances are Collections). */
  type: SlipType;
  id: string;
  rowNumber: number;
  branch: string;
  accountableName: string;
  remittanceDate: string;
  /** HH:MM the cash was received; blank on slips saved before times were recorded. */
  remittanceTime: string;
  /** Bills and coins counted when the cash was received; blank for non-cash slips and older slips. */
  cashCount: string;
  status: string;
  submittedAt: string;
  submittedByUserId: string;
  submittedByEmployeeId: string;
  submittedByName: string;
  expectedAmount: number;
  actualAmount: number;
  difference: number;
  accountableEmployeeId: string;
  accountableRole: string;
  collectionCount: number;
  receivedByEmployeeId: string;
  receivedByName: string;
  decisionByName: string;
  decisionAt: string;
  remarks: string;
  decisionReason: string;
  fidelityAmount: number;
  collectionIds: string[];
  /** How the MAS remitted the linked Collections; non-cash methods carry references for verification. */
  paymentMethods: string[];
  paymentReferences: string[];
  /** Penalties charged on the linked items, with what each was for; tracked separately and not part of the expected amount. */
  penaltyAmount: number;
  penaltyNotes: string[];
  /** Receipt photos of the linked items, and the items still without one (approval needs none missing). */
  photoIds: string[];
  missingPhotos: string[];
  /** Employee IDs and names of the Entry Clerks who encoded the slip's items (for filtering by clerk). */
  clerkIds: string[];
  clerkNames: string[];
};

/**
 * The remittance ledger, read from the database in the Sheets column order. Collections and Sales skip what plays no part
 * in remittances: items already Remitted with no encoder and no slip, which are the imported old data (about 59,000 of
 * 60,000 collections). Saves update by ID inside one transaction (owner, October 24, 2026; upgrade #6), never by row
 * position.
 */
/**
 * Kept for LEDGER_CACHE_MS in this server and shared by every reader (October 31, 2026): each operations dashboard and
 * Remittances page read the whole ledger, every few seconds in every open tab, a large share of the Supabase egress.
 * A save in this server clears it (inTransaction in lib/db.ts), and saves always read it fresh. Readers get their own
 * copy, so one page changing an item never changes another's.
 */
const LEDGER_CACHE_MS = 10_000;
const ledgerCache = globalThis as typeof globalThis & { dayongLedgerCache?: { at: number; data: ReturnType<typeof readLedger> } };
/** `include`: slips whose entries are needed in full even when older than LEDGER_RECENT_DAYS (opening or undoing one). */
async function loadLedger(include: string[] = []): ReturnType<typeof readLedger> {
  if (isEncodingRequest() || include.length) return readLedger(include);
  const cached = ledgerCache.dayongLedgerCache;
  if (cached && Date.now() - cached.at < LEDGER_CACHE_MS) return structuredClone(await cached.data);
  const data = readLedger();
  ledgerCache.dayongLedgerCache = { at: Date.now(), data };
  data.catch(() => { if (ledgerCache.dayongLedgerCache?.data === data) ledgerCache.dayongLedgerCache = undefined; });
  return structuredClone(await data);
}

/**
 * Which entries the ledger reads in full (November 3, 2026): reading every entry encoded since October, all columns, on
 * every load was the largest read in production and grew every day. Now in full: entries not yet Remitted (the queues and
 * totals), and the entries of slips still waiting or decided in the last LEDGER_RECENT_DAYS (approve, reject, undo).
 * Entries of older slips are read with only the columns their slip's details need (payment method and reference,
 * penalty, encoder: SLIP_DETAIL_COLUMNS), and in full only when that slip is opened or undone (`include`).
 */
const LEDGER_RECENT_DAYS = 30;
const SLIP_DETAIL_COLUMNS = { Collections: [0, 19, 22, 23, 33, 34, 35, 36], Sales: [0, 23, 32, 33, 38, 39] };
function ledgerConditions(idColumn: "collection_id" | "sale_id", include: string[]) {
  const id = sql.raw(idColumn);
  const included = include.length ? sql` or remittance_id in (${sql.join(include.map((slip) => sql`${slip}`), sql`, `)})` : sql``;
  const recentSlips = sql`select remittance_id from remittances where status in ('Pending Approval', 'Discrepancy') or coalesce(decision_at, created_at) >= now() - make_interval(days => ${LEDGER_RECENT_DAYS})${included}`;
  const onRecentSlip = sql`(linked_remittance_id in (${recentSlips}) or ${id} in (select collection_id from remittance_collections where remittance_id in (${recentSlips})))`;
  const full = sql`(coalesce(remittance_status, '') <> 'Remitted' or ${onRecentSlip})`;
  const onAnySlip = sql`(linked_remittance_id is not null or ${id} in (select collection_id from remittance_collections))`;
  return { full, olderSlips: sql`(${onAnySlip} and not ${full})` };
}

async function readLedger(include: string[] = []) {
  const collectionRows = ledgerConditions("collection_id", include), saleRows = ledgerConditions("sale_id", include);
  // The receipt-photo index is read alongside, not after: one round trip less on every Remittances and Finance load.
  const [remittanceRows, activeCollections, activeSales, linkRows, olderCollectionRows, olderSaleRows, photos, cashNames, offDays, decisions] = await Promise.all([
    readSheetRows("Remittances", sql`true`),
    // Not numbered: numbering every row of Collections before filtering was one of the reads production timed out on
    // (October 31, 2026); saves go by ID, so the row numbers were no longer used.
    // Only the columns read below (LEDGER_COLUMNS): every column of every entry encoded since October was the largest
    // read in production's pg_stat_statements (November 3, 2026).
    readSheetRows("Collections", collectionRows.full, { positions: LEDGER_COLUMNS.Collections }).then((rows) => ({ rows, rowNumbers: [] as number[] })),
    readSheetRows("Sales", saleRows.full, { positions: LEDGER_COLUMNS.Sales }).then((rows) => ({ rows, rowNumbers: [] as number[] })),
    slipEntryIds(),
    readSheetRows("Collections", collectionRows.olderSlips, { positions: SLIP_DETAIL_COLUMNS.Collections }),
    readSheetRows("Sales", saleRows.olderSlips, { positions: SLIP_DETAIL_COLUMNS.Sales }),
    photosByEntry(),
    cashMethodNames(),
    declaredNonWorkingDays(),
    incentiveDecisions(),
  ]);
  // The incentive deadline skips Sundays and the branch's declared non-working days (lib/working-days.ts).
  const deadline = (date: string, branch: string) => incentiveDeadline(date, { days: offDays, branch });
  const rows: Record<string, unknown[][]> = { Remittances: remittanceRows, Collections: activeCollections.rows, Sales: activeSales.rows };
  const collections: CashCollection[] = rows.Collections.slice(1).map((row, index) => ({
    kind: "Collections" as const, photoId: "", cash: false, encodedByEmployeeId: text(row[22]), encodedByName: text(row[23]), encodedAt: manilaStamp(text(row[24])), dateRemitted: text(row[40]).slice(0, 10), id: text(row[0]), batchId: text(row[1]), rowNumber: activeCollections.rowNumbers[index] ?? 0, memberNumber: text(row[4]), programId: text(row[5]), branch: text(row[6]),
    accountableEmployeeId: text(row[30]), accountableName: text(row[32]) === "DTO" || text(row[25]) === "DTO" ? "DTO" : text(row[31]) || text(row[7]), accountableRole: text(row[32]) || text(row[25]) || "MAS", // DTO shows as DTO; the clerk stays accountable by ID
    orNumber: text(row[8]), orDate: text(row[9]), amount: number(row[10]), remittanceAmount:number(row[26]), forfeitedIncentive: number(row[FORFEIT_COLUMN.Collections]), incentiveDeadline: deadline(text(row[9]), text(row[6])), remittanceStatus: text(row[28]) || "Needs Historical Review", linkedRemittanceId: text(row[29]),
    collectedBy: text(row[25]), paymentMethod: text(row[33]) || "Cash", paymentReference: text(row[34]), penalty: number(row[35]), penaltyNote: text(row[36]), fidelity: number(row[37]),
    daysOutstanding: Math.max(0, Math.floor((Date.now() - new Date(`${text(row[9])}T00:00:00Z`).getTime()) / 86400000)) || 0,
  })).filter((collection, index) => collection.id && text(rows.Collections[index + 1]?.[19]).toLowerCase() === "posted");
  // New Sales are owed by the sale's MAS (Sales AJ status, AK linked remittance, AL accountable ID). AP holds the company's
  // share after the MAS's New Sale incentive (AO); sales saved before incentives existed owe the full amount paid.
  // AQ is the batch's MAS Fidelity, on its first sale.
  // A New Sale has no OR; its date is the Manila date it was created (date_created is a UTC stamp).
  const saleDate = (row: unknown[]) => text(row[30]) || manilaDateOf(text(row[1]));
  const saleReferenceAt = rows.Sales[0]?.indexOf("payment_reference") ?? -1;
  const sales: CashCollection[] = rows.Sales.slice(1).map((row, index) => ({
    kind: "New Sales" as const, photoId: "", cash: false, encodedByEmployeeId: text(row[32]), encodedByName: text(row[33]), encodedAt: manilaStamp(text(row[34]) || text(row[1])), dateRemitted: text(row[4]).slice(0, 10), id: text(row[0]), batchId: "", rowNumber: activeSales.rowNumbers[index] ?? 0, memberNumber: text(row[5]), programId: text(row[21]), branch: text(row[2]),
    accountableEmployeeId: text(row[37]), accountableName: text(row[3]), accountableRole: "MAS",
    orNumber: text(row[29]) || (text(row[28]) ? `App ${text(row[28])}` : ""), orDate: saleDate(row), amount: number(row[26]), remittanceAmount: text(row[41]) === "" ? number(row[26]) : number(row[41]),
    forfeitedIncentive: number(row[FORFEIT_COLUMN["New Sales"]]), incentiveDeadline: deadline(saleDate(row), text(row[2])),
    remittanceStatus: text(row[35]) || "Needs Historical Review", linkedRemittanceId: text(row[36]),
    collectedBy: "MAS", paymentMethod: text(row[23]) || "Cash", paymentReference: saleReferenceAt >= 0 ? text(row[saleReferenceAt]) : "", penalty: number(row[38]), penaltyNote: text(row[39]), fidelity: number(row[42]),
    daysOutstanding: Math.max(0, Math.floor((Date.now() - new Date(`${saleDate(row)}T00:00:00Z`).getTime()) / 86400000)) || 0,
  })).filter((sale) => sale.id);
  // A New Sales batch: the sales saved together (lib/entry-batches.ts), remitted on one slip like a Collections batch.
  for (const sale of sales) sale.batchId = saleBatchKey(sale);
  collections.push(...sales);
  for (const item of collections) { item.incentiveDecision = decisions.get(item.id)?.decision ?? ""; item.photoId = photos.get(item.id)?.photoId ?? ""; item.photoIds = photos.get(item.id)?.allPhotoIds ?? []; item.cash = isCashMethod(item.paymentMethod, cashNames); }
  const remittances: CashRemittance[] = rows.Remittances.slice(1).map((row, index) => ({
    id: text(row[0]), rowNumber: index + 2, branch: text(row[1]), accountableName: text(row[2]), remittanceDate: text(row[3]), remittanceTime: text(row[REMITTANCE_TIME_COLUMN]), cashCount: text(row[CASH_COUNT_COLUMN]), status: text(row[4]) || "Legacy",
    submittedAt: text(row[5]), submittedByUserId: text(row[6]), submittedByEmployeeId: text(row[7]), submittedByName: text(row[8]),
    expectedAmount: number(row[10]), actualAmount: number(row[11]), difference: number(row[12]), accountableEmployeeId: text(row[13]), accountableRole: text(row[14]),
    collectionCount: number(row[15]), receivedByEmployeeId: text(row[16]), receivedByName: text(row[17]), decisionByName: text(row[20]), decisionAt: text(row[21]),
    remarks: text(row[22]), decisionReason: text(row[23]), fidelityAmount: number(row[24]), type: (text(row[25]) === "New Sales" ? "New Sales" : text(row[25]) === "Fidelity" ? "Fidelity" : "Collections") as SlipType, collectionIds: [...(linkRows.get(text(row[0])) ?? [])], paymentMethods: [], paymentReferences: [], penaltyAmount: 0, penaltyNotes: [], photoIds: [], missingPhotos: [], clerkIds: [], clerkNames: [],
  })).filter((remittance) => remittance.id);
  // The details older slips need from their entries (only these fields are read for them; see ledgerConditions).
  type SlipDetail = Pick<CashCollection, "id" | "paymentMethod" | "paymentReference" | "penalty" | "penaltyNote" | "encodedByEmployeeId" | "encodedByName" | "photoId" | "photoIds" | "cash">;
  const detail = (id: string, paymentMethod: string, paymentReference: string, penalty: number, penaltyNote: string, encodedByEmployeeId: string, encodedByName: string): SlipDetail => ({
    id, paymentMethod: paymentMethod || "Cash", paymentReference, penalty, penaltyNote, encodedByEmployeeId, encodedByName,
    photoId: photos.get(id)?.photoId ?? "", photoIds: photos.get(id)?.allPhotoIds ?? [], cash: isCashMethod(paymentMethod || "Cash", cashNames),
  });
  const olderSlipEntries: SlipDetail[] = [
    ...olderCollectionRows.slice(1).filter((row) => text(row[0]) && text(row[19]).toLowerCase() === "posted").map((row) => detail(text(row[0]), text(row[33]), text(row[34]), number(row[35]), text(row[36]), text(row[22]), text(row[23]))),
    ...olderSaleRows.slice(1).filter((row) => text(row[0])).map((row) => detail(text(row[0]), text(row[23]), "", number(row[38]), text(row[39]), text(row[32]), text(row[33]))),
  ];
  const byId = new Map<string, SlipDetail>([...olderSlipEntries.map((item) => [item.id, item] as const), ...collections.map((collection) => [collection.id, collection] as const)]);
  for (const remittance of remittances) {
    const linked = remittance.collectionIds.map((id) => byId.get(id)).filter((item): item is SlipDetail => Boolean(item));
    remittance.paymentMethods = [...new Set(linked.map((item) => item.paymentMethod))];
    remittance.paymentReferences = [...new Set(linked.map((item) => item.paymentReference).filter(Boolean))];
    remittance.penaltyAmount = Math.round(linked.reduce((sum, item) => sum + item.penalty, 0) * 100) / 100;
    remittance.penaltyNotes = linked.filter((item) => item.penalty > 0).map((item) => item.penaltyNote);
    remittance.photoIds = [...new Set(linked.flatMap((item) => item.photoIds?.length ? item.photoIds : [item.photoId]).filter(Boolean))];
    remittance.missingPhotos = linked.filter((item) => !item.photoId && !item.cash && !isSalaryDeduction(item.paymentMethod)).map((item) => item.id);
    remittance.clerkIds = [...new Set(linked.map((item) => item.encodedByEmployeeId).filter(Boolean))];
    remittance.clerkNames = [...new Set(linked.map((item) => item.encodedByName).filter(Boolean))];
  }
  // Encoders of older slips' entries too, for the approvers' clerk filter.
  const olderSlipClerks = olderSlipEntries.filter((item) => item.encodedByEmployeeId).map((item) => ({ employeeId: item.encodedByEmployeeId, name: item.encodedByName }));
  return { collections, remittances, olderSlipClerks };
}

/**
 * Each slip's entry IDs in link order (November 19, 2026): the ledger read every remittance link, five columns, on
 * every load, 35% of the rows production sent the app with the reports' read below. The database now groups them, one
 * row per slip with only the entry IDs (the link's own ID, amount and time were never used here).
 */
async function slipEntryIds() {
  const result = await getDb().execute(sql`select trim(remittance_id) as id, array_agg(coalesce(trim(collection_id), '') order by row_seq) as entries
    from remittance_collections where coalesce(trim(remittance_collection_id), '') <> '' group by 1`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ id: string; entries: string[] }>;
  return new Map(rows.map((row) => [row.id, row.entries]));
}

/** The incentive the accountable person keeps on an item (amount less the company remittance). */
const incentiveOf = (item: Pick<CashCollection, "amount" | "remittanceAmount">) => Math.max(0, Math.round((item.amount - item.remittanceAmount) * 100) / 100);

/**
 * True when cash received at `receivedAt` ("YYYY-MM-DD HH:MM") is too late to keep this item's incentive: after the
 * item's deadline (3:00 PM the next working day after its OR date, worked out when the ledger is read).
 */
export const forfeitsIncentive = (item: Pick<CashCollection, "amount" | "remittanceAmount" | "orDate" | "incentiveDeadline" | "incentiveDecision">, receivedAt: string) =>
  // An Administrator's decision (lib/incentive-decision.ts) overrides the rule; cash received on a grace day keeps
  // every incentive (lib/remittance-deadline.ts INCENTIVE_GRACE_DAYS).
  item.incentiveDecision === "Keep" ? false : item.incentiveDecision === "Forfeit" ? incentiveOf(item) > 0 :
  incentiveOf(item) > 0 && !INCENTIVE_GRACE_DAYS.includes(receivedAt.slice(0, 10)) && (item.incentiveDeadline ? receivedAt > item.incentiveDeadline : !keepsIncentive(item.orDate, receivedAt));

/**
 * What the accountable person must turn over for one item: the company remittance, or the full amount once the
 * incentive deadline has passed. A batch's Fidelity is added on top of it; a penalty is tracked separately.
 */
export const amountDue = (collection: Pick<CashCollection, "amount" | "remittanceAmount" | "orDate" | "incentiveDeadline" | "incentiveDecision">, receivedAt = "") =>
  receivedAt && forfeitsIncentive(collection, receivedAt) ? collection.amount : collection.remittanceAmount;

/**
 * Remittance figures. `clerkId` limits everything to what one Entry Clerk encoded (an Entry Clerk sees only theirs).
 * Items still waiting for receipt photos are Outstanding; items whose slip was rejected are Returned to the clerk.
 */
/**
 * Why each entry's Date Remitted was changed (date_remitted_reason, typed when it was moved off the clearing day), by
 * entry ID; only entries with a reason (owner, October 19, 2026: Remittances shows it).
 */
export async function dateRemittedReasons(ids?: string[]) {
  if (ids && !ids.length) return new Map<string, { date: string; reason: string }>();
  // Every reason (no ids) reads all of Collections and Sales: shared for 10 s per server, like the ledger.
  if (!ids) return shortCached("date-remitted-reasons", 10_000, () => readDateRemittedReasons());
  return readDateRemittedReasons(ids);
}

async function readDateRemittedReasons(ids?: string[]) {
  const only = (column: string) => ids ? sql` and ${sql.raw(column)} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)})` : sql``;
  const result = await getDb().execute(sql`select collection_id as id, coalesce(date_remitted::text, '') as date, trim(date_remitted_reason) as reason from collections where coalesce(trim(date_remitted_reason), '') <> ''${only("collection_id")}
    union all select sale_id, coalesce(date_remitted::text, ''), trim(date_remitted_reason) from sales where coalesce(trim(date_remitted_reason), '') <> ''${only("sale_id")}`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ id: string; date: string; reason: string }>;
  return new Map(rows.map((row) => [row.id, { date: row.date, reason: row.reason }]));
}
/** Why each of these entries earns no incentive (no_incentive_reason, owner, October 20, 2026), by entry ID; only marked ones. */
export async function noIncentiveReasons(ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const result = await getDb().execute(sql`select collection_id as id, trim(no_incentive_reason) as reason from collections where collection_id in (${list}) and coalesce(trim(no_incentive_reason), '') <> ''
    union all select sale_id, trim(no_incentive_reason) from sales where sale_id in (${list}) and coalesce(trim(no_incentive_reason), '') <> ''`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ id: string; reason: string }>;
  return new Map(rows.map((row) => [row.id, row.reason]));
}
/** The collections of these that were priced at Different incentives, with the rate typed for each (owner, November 6 and 9, 2026). */
async function differentIncentiveLabels(ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await getDb().select({ id: schema.collections.collection_id, type: schema.collections.different_incentive_type, amount: schema.collections.different_incentive_amount }).from(schema.collections).where(and(inArray(schema.collections.collection_id, ids), eq(schema.collections.different_incentive, true)));
  return new Map(rows.map((row) => [row.id, differentLabel(row.type, row.amount)]));
}
/** The distinct "date: reason" lines of these entries. */
const reasonLines = (ids: string[], reasons: Map<string, { date: string; reason: string }>) =>
  [...new Set(ids.map((id) => reasons.get(id)).filter((item): item is { date: string; reason: string } => Boolean(item)).map((item) => `${item.date ? `${showDate(item.date)}: ` : ""}${item.reason}`))];

export async function getRemittanceDashboard(clerkId = "") {
  // Read-only: the active part of the ledger is enough for the summary, the queues and the clerk list.
  const [all, reasons] = await Promise.all([loadLedger(), dateRemittedReasons()]);
  // The turnover short or over of each slip still waiting (lib/turnover-variance.ts), for the approval question.
  const turnovers = await variancesOfSlips(all.remittances.filter((remittance) => ["Pending Approval", "Discrepancy"].includes(remittance.status)).map((remittance) => remittance.id));
  const ledger = clerkId
    ? { ...all, collections: all.collections.filter((item) => item.encodedByEmployeeId === clerkId), remittances: all.remittances.filter((remittance) => remittance.clerkIds.includes(clerkId)) }
    : all;
  const today = manilaNow().date;
  const available = ledger.collections.filter((collection) => ["Outstanding", "Returned"].includes(collection.remittanceStatus));
  const accountable = ledger.collections.filter((collection) => ["Outstanding", "Returned", "Pending Remittance Approval"].includes(collection.remittanceStatus));
  const pending = ledger.remittances.filter((remittance) => ["Pending Approval", "Discrepancy"].includes(remittance.status));
  // decisionAt is a UTC stamp: its Manila date, so approvals before 8:00 AM count on the right day.
  const approvedToday = ledger.remittances.filter((remittance) => remittance.status === "Approved" && manilaDateOf(remittance.decisionAt) === today);
  // Receipt photos and approval may come after 3 PM; cash already cleared on time keeps its incentive.
  // Resolve one receipt time per saved batch, and keep pending slips at the amounts already recorded on them.
  const batches = new Map<string, CashCollection[]>();
  for (const item of available) {
    const key = JSON.stringify([item.kind, item.batchId || item.id, item.accountableEmployeeId, item.branch, item.dateRemitted]);
    const group = batches.get(key) ?? [];
    group.push(item); batches.set(key, group);
  }
  const receivedTimes = new Map<string, string>();
  await Promise.all([...batches.values()].map(async (group) => {
    const received = await receivedAtOf(group);
    for (const item of group) receivedTimes.set(item.id, `${received.date} ${received.time}`);
  }));
  const due = (item: CashCollection) => amountDue(item, receivedTimes.get(item.id) ?? "") + item.fidelity;
  // Entry Clerks with encoded items, for the approvers' filter.
  const clerks = [...new Map([...all.olderSlipClerks.map((clerk) => [clerk.employeeId, clerk.name] as const), ...all.collections.filter((item) => item.encodedByEmployeeId).map((item) => [item.encodedByEmployeeId, item.encodedByName] as const)]).entries()].map(([employeeId, name]) => ({ employeeId, name })).sort((a, b) => a.name.localeCompare(b.name));
  const accountability = [...new Set(accountable.map((collection) => `${collection.accountableEmployeeId}\u0000${collection.accountableName}\u0000${collection.accountableRole}\u0000${collection.branch}`))].map((key) => {
    const [employeeId, name, role, branch] = key.split("\u0000");
    const owned = accountable.filter((collection) => collection.accountableEmployeeId === employeeId && collection.accountableName === name && collection.branch === branch);
    return { employeeId, name, role, branch, collectionCount: owned.length, outstandingAmount: owned.reduce((sum, collection) => sum + due(collection), 0) };
  });
  return {
    summary: {
      outstandingAmount: accountable.reduce((sum, collection) => sum + due(collection), 0), outstandingCount: accountable.length,
      pendingAmount: pending.reduce((sum, remittance) => sum + remittance.expectedAmount, 0), pendingCount: pending.length,
      approvedTodayAmount: approvedToday.reduce((sum, remittance) => sum + remittance.actualAmount, 0), approvedTodayCount: approvedToday.length,
      discrepancyAmount: pending.reduce((sum, remittance) => sum + Math.abs(remittance.difference), 0),
      historicalReviewCount: ledger.collections.filter((collection) => collection.remittanceStatus === "Needs Historical Review").length,
    },
    accountability,
    outstanding: available.map((item) => ({ ...item, dateRemittedReason: reasons.get(item.id)?.reason ?? "" })),
    remittances: ledger.remittances.map((remittance) => { const turnover = turnovers.get(remittance.id); return { ...remittance, dateRemittedReasons: reasonLines(remittance.collectionIds, reasons), turnover: turnover && turnover.status === "Open" ? { id: turnover.id, difference: turnover.difference, note: turnover.note } : null }; }),
    clerks,
  };
}

export type RemittanceEntry = Pick<CashCollection, "kind" | "id" | "batchId" | "memberNumber" | "programId" | "orNumber" | "orDate" | "amount" | "remittanceAmount" | "forfeitedIncentive" | "incentiveDecision" | "remittanceStatus" | "paymentMethod" | "paymentReference" | "photoId" | "cash" | "encodedByName" | "encodedAt" | "penalty" | "fidelity" | "dateRemitted"> & { differentIncentive: boolean; differentIncentiveLabel: string; memberName: string; program: string; dateRemittedReason: string; noIncentiveReason: string; incentiveDecisionNote: string };

/**
 * Every entry on one remittance slip, for the approver's View entries (owner, October 10, 2026): member, program, OR,
 * amount, company share, method and receipt photo. `clerkId` (an Entry Clerk's own view) refuses a slip they did not encode.
 */
export async function getRemittanceEntries(remittanceId: string, clerkId = "") {
  // An older slip's entries are read in full only now (ledgerConditions).
  const ledger = await loadLedger([text(remittanceId)]);
  const remittance = ledger.remittances.find((item) => item.id === text(remittanceId));
  if (!remittance) throw new Error("Remittance not found.");
  if (clerkId && !remittance.clerkIds.includes(clerkId)) throw new Error("You can only view the entries of remittances you encoded.");
  const byId = new Map(ledger.collections.map((item) => [item.id, item]));
  const items = remittance.collectionIds.map((id) => byId.get(id)).filter((item): item is CashCollection => Boolean(item));
  const numbers = [...new Set(items.map((item) => item.memberNumber).filter(Boolean))];
  const programIds = [...new Set(items.map((item) => item.programId).filter(Boolean))];
  const [members, programs, reasons, noIncentive, different, decisions] = await Promise.all([
    numbers.length ? getDb().select({ number: schema.members.member_number, surname: schema.members.surname, first: schema.members.first_name }).from(schema.members).where(inArray(schema.members.member_number, numbers)) : [],
    programIds.length ? getDb().select({ id: schema.programs.program_id, code: schema.programs.program_code, name: schema.programs.program_name }).from(schema.programs).where(inArray(schema.programs.program_id, programIds)) : [],
    dateRemittedReasons(items.map((item) => item.id)),
    noIncentiveReasons(items.map((item) => item.id)),
    differentIncentiveLabels(items.map((item) => item.id)),
    incentiveDecisions(),
  ]);
  const names = new Map(members.map((member) => [member.number, `${text(member.first)} ${text(member.surname)}`.trim()]));
  const programNames = new Map(programs.map((program) => [program.id, text(program.name) || text(program.code)]));
  const entries: RemittanceEntry[] = items.map((item) => ({
    kind: item.kind, id: item.id, batchId: item.batchId, memberNumber: item.memberNumber, memberName: names.get(item.memberNumber) ?? "", programId: item.programId, program: programNames.get(item.programId) ?? item.programId,
    orNumber: item.orNumber, orDate: item.orDate, amount: item.amount, remittanceAmount: item.remittanceAmount, forfeitedIncentive: item.forfeitedIncentive, remittanceStatus: item.remittanceStatus,
    paymentMethod: item.paymentMethod, paymentReference: item.paymentReference, photoId: item.photoId, cash: item.cash, encodedByName: item.encodedByName, encodedAt: item.encodedAt, penalty: item.penalty, fidelity: item.fidelity,
    dateRemitted: item.dateRemitted, dateRemittedReason: reasons.get(item.id)?.reason ?? "", noIncentiveReason: noIncentive.get(item.id) ?? "", differentIncentive: different.has(item.id), differentIncentiveLabel: different.get(item.id) ?? "",
    incentiveDecision: item.incentiveDecision ?? "", incentiveDecisionNote: decisions.get(item.id) ? `${decisions.get(item.id)!.by} ${decisions.get(item.id)!.at}: ${decisions.get(item.id)!.reason}` : "",
  }));
  return { remittanceId: remittance.id, entries, missing: remittance.collectionIds.filter((id) => !byId.has(id)) };
}

/**
 * Sets an item's remittance status and linked remittance ID, by ID, in one update. With `forfeit`, the same update
 * moves the item's incentive into the company remittance (forfeited > 0) or gives it back (forfeited = 0, restoring
 * `remittanceAmount`); Sales also keep mas_incentive (amount less remittance). Reports, commissions and payroll read the
 * incentive as amount less remittance_amount, so they follow automatically.
 */
async function setStatus(tx: Queryable, item: Pick<CashCollection, "kind" | "id" | "amount">, status: string, remittanceId: string, forfeit?: { remittanceAmount: number; forfeited: number }) {
  const linked = remittanceId || null;
  const forfeited = forfeit ? (forfeit.forfeited > 0 ? forfeit.forfeited : null) : undefined;
  if (item.kind === "New Sales") {
    await tx.update(schema.sales).set({ remittance_status: status, linked_remittance_id: linked,
      ...(forfeit ? { mas_incentive: Math.round((item.amount - forfeit.remittanceAmount) * 100) / 100, remittance_amount: forfeit.remittanceAmount, forfeited_incentive: forfeited } : {}) }).where(eq(schema.sales.sale_id, item.id));
  } else {
    await tx.update(schema.collections).set({ remittance_status: status, linked_remittance_id: linked,
      ...(forfeit ? { remittance_amount: forfeit.remittanceAmount, forfeited_incentive: forfeited } : {}) }).where(eq(schema.collections.collection_id, item.id));
  }
}

/** Locks a slip's row and returns its current status (the ledger was read before the transaction). */
async function lockSlip(tx: Queryable, remittanceId: string) {
  const [row] = await tx.select({ status: schema.remittances.status, type: schema.remittances.remittance_type }).from(schema.remittances).where(eq(schema.remittances.remittance_id, remittanceId)).for("update");
  if (!row) throw new Error("Remittance not found.");
  return { status: text(row.status), type: text(row.type) };
}

/**
 * An administrator's approval of a submitted slip needs a receipt photo for every item, so the approver can check the
 * cash against the receipts. Cash received in full (approved at once by whoever received it) does not wait for photos:
 * the clerk attaches them later in Today's Entries or My Entries.
 */
function requirePhotos(items: CashCollection[]) {
  // Cash was counted at Clearing; only bank and e-wallet payments need the photo of their slip or transfer. A salary
  // deduction is checked by Finance against the payroll deduction, so it needs none (owner, December 4, 2026).
  const missing = items.filter((item) => !item.photoId && !item.cash && !isSalaryDeduction(item.paymentMethod)).map((item) => item.id);
  if (missing.length) throw new Error(`Attach the receipt photo${missing.length === 1 ? "" : "s"} before approval (My Entries): ${missing.join(", ")}.`);
}

export const CASH_IN_FULL_NOTE = "Cash received in full and confirmed during encoding.";

/** Called inside the write transaction, after all ledger reads and before any slip writes. */
export async function lockOutstandingRemittanceEntries(tx: Queryable, kind: RemittanceKind, ids: string[]) {
  const table = kind === "New Sales" ? schema.sales : schema.collections;
  const idColumn = kind === "New Sales" ? schema.sales.sale_id : schema.collections.collection_id;
  const result = await tx.execute(sql`select ${idColumn} as id, remittance_status, linked_remittance_id from ${table}
    where ${inArray(idColumn, ids)} order by ${idColumn} for update`);
  type Link = { remittance_status: unknown; linked_remittance_id: unknown };
  const locked = (Array.isArray(result) ? result : (result as { rows?: Link[] })?.rows ?? []) as Link[];
  if (locked.length !== ids.length || locked.some((row) => text(row.remittance_status) !== "Outstanding" || text(row.linked_remittance_id))) {
    throw new Error("One or more selected Collections are no longer outstanding. Refresh and try again.");
  }
}

export async function createCashRemittance(input: { collectionIds: string[]; actualAmount: number; fidelityAmount: number; remittanceDate: string; remittanceTime: string; cashCount?: string; remarks?: string; cashConfirmed?: boolean; actualIsExpected?: boolean }) {
  const actor = getEncoder();
  const ledger = await loadLedger();
  const ids = [...new Set(input.collectionIds.map(text).filter(Boolean))];
  if (!ids.length) throw new Error("Select at least one outstanding Collection or New Sale.");
  const selected = ids.map((id) => ledger.collections.find((collection) => collection.id === id));
  if (selected.some((collection) => !collection)) throw new Error("One or more selected items no longer exist.");
  const collections = selected as CashCollection[];
  const kind = collections[0].kind;
  if (collections.some((collection) => collection.kind !== kind)) throw new Error("Collections and New Sales are remitted on separate slips. Select only one kind.");
  if (collections[0].batchId) {
    const completeBatch = ledger.collections.filter((collection) => collection.batchId === collections[0].batchId && collection.remittanceStatus === "Outstanding");
    if (collections.some((collection) => collection.batchId !== collections[0].batchId) || completeBatch.length !== collections.length || completeBatch.some((collection) => !ids.includes(collection.id))) throw new Error(`One ${kind === "New Sales" ? "New Sales" : "Collection"} save is one Remittance. Select every ${kind === "New Sales" ? "New Sale" : "Collection card"} from the same saved batch.`);
  }
  if (collections.some((collection) => collection.remittanceStatus !== "Outstanding" || collection.linkedRemittanceId)) throw new Error("One or more selected Collections are no longer outstanding. Refresh and try again.");
  const owner = collections[0];
  if (collections.some((collection) => collection.accountableName !== owner.accountableName || collection.accountableEmployeeId !== owner.accountableEmployeeId || collection.branch !== owner.branch)) {
    throw new Error("A Remittance can only contain Collections for one accountable person and branch.");
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.remittanceDate)) throw new Error("Enter a valid remittance date.");
  if (!validTime(input.remittanceTime)) throw new Error("Enter the time the cash was received.");
  // The time the cash was actually handed over decides the incentive, so a slip encoded late can still record it.
  const now = manilaNow(), receivedAt = `${input.remittanceDate} ${input.remittanceTime}`;
  if (receivedAt > `${now.date} ${now.time}`) throw new Error("The time received cannot be in the future.");
  if (collections.some((collection) => /^\d{4}-\d{2}-\d{2}/.test(collection.orDate) && input.remittanceDate < collection.orDate.slice(0, 10))) throw new Error("The remittance date cannot be before the OR date.");
  if (!input.actualIsExpected && (!Number.isFinite(input.actualAmount) || input.actualAmount < 0)) throw new Error("Enter the actual amount received.");
  if (!Number.isFinite(input.fidelityAmount) || input.fidelityAmount < 0) throw new Error("Fidelity must be zero or a positive amount.");
  const encodedFidelity = Math.round(collections.reduce((sum, item) => sum + item.fidelity, 0) * 100) / 100;
  if (encodedFidelity > 0 && input.fidelityAmount > 0 && Math.round(input.fidelityAmount * 100) !== Math.round(encodedFidelity * 100)) throw new Error("Fidelity for this batch was entered when it was encoded and is already recorded.");
  const fidelityAmount = encodedFidelity || input.fidelityAmount;
  // Fidelity is the accountable employee's own money: it has no limit and is added to the cash expected.
  if (fidelityAmount > 0 && !owner.accountableEmployeeId) throw new Error("Fidelity needs an accountable employee on record.");
  // Cash received after the deadline carries no incentive: the full amount is remitted.
  const forfeits = collections.filter((collection) => forfeitsIncentive(collection, receivedAt));
  const forfeitedTotal = Math.round(forfeits.reduce((sum, collection) => sum + incentiveOf(collection), 0) * 100) / 100;
  const due = new Map(collections.map((collection) => [collection.id, amountDue(collection, receivedAt)]));
  const expected = Math.round((collections.reduce((sum, collection) => sum + (due.get(collection.id) ?? 0), 0) + fidelityAmount) * 100) / 100;
  /*
   * A batch saved with its turnover sheet short or over (lib/turnover-variance.ts): the automatic slip records the cash
   * handed over, the expected amount moved by the turnover difference. The difference is worked out again from the
   * entries as they are now, so a returned batch whose mistake was corrected in My Entries comes back matching.
   */
  const variance = await openVarianceFor(ids, getDb());
  const entriesNow = Math.round((collections.reduce((sum, collection) => sum + collection.remittanceAmount, 0) + fidelityAmount) * 100) / 100;
  const turnoverOffset = variance ? Math.round((variance.controlTotal - entriesNow) * 100) / 100 : 0;
  /*
   * An incentive forfeited here (received after the deadline) was not in the amount the batch was compared with when it
   * was saved, so the MAS handed over that amount, not the full one (owner, December 10, 2026: BARRERA, MACRINE's TORIL
   * New Sales of Dec 2 were ₱640 on the slip while ₱440 came by Bank Transfer; MALAZARTE and BANSAGAN alike). The
   * automatic slip records what came in: the turnover amount when one was recorded, else the entries as saved. The
   * forfeited incentive the MAS kept is then a short on the slip (its approver asks: MAS paid now, or MAS will pay later,
   * lib/owed-shorts.ts); a MAS who handed over the full amount had an over at the save, which this settles.
   */
  const forfeitedHere = input.actualIsExpected && forfeitedTotal > 0;
  const actual = !input.actualIsExpected ? Math.round(input.actualAmount * 100) / 100
    : forfeitedHere ? (variance ? variance.controlTotal : entriesNow)
    : Math.round((expected + turnoverOffset) * 100) / 100;
  const cashCount = text(input.cashCount);
  const countProblem = cashCountProblem(cashCount, actual);
  if (countProblem) throw new Error(countProblem);
  const difference = Math.round((actual - expected) * 100) / 100;
  // Confirmed full cash is created and approved in one atomic write by whoever received it.
  if (input.cashConfirmed && difference !== 0) throw new Error("Cash received in full requires the actual amount to equal the expected amount.");
  const approved = Boolean(input.cashConfirmed);
  // The Remittances sheet itself shows any penalty and Fidelity on the batch. Fidelity is part of the expected amount; a penalty is not.
  const penalized = collections.filter((collection) => collection.penalty > 0);
  const penaltyText = penalized.map((collection) => `Penalty ${collection.penalty.toLocaleString("en-PH", { style: "currency", currency: "PHP" })} (separate from remittance): ${collection.penaltyNote}`).join("; ");
  const fidelityText = fidelityAmount > 0 ? `Fidelity ${fidelityAmount.toLocaleString("en-PH", { style: "currency", currency: "PHP" })} (employee's own money), included in the expected amount` : "";
  const forfeitText = forfeits.length ? `Incentive forfeited on ${forfeits.length} item${forfeits.length === 1 ? "" : "s"} (${forfeitedTotal.toLocaleString("en-PH", { style: "currency", currency: "PHP" })}): cash received after 3:00 PM the day after the OR date, or an Administrator's decision` : "";
  const turnoverText = variance && turnoverOffset ? `${varianceSource(variance.note)} ${varianceLabel(turnoverOffset).toLowerCase()} (${variance.id})${variance.note ? `: ${variance.note}` : ""}` : "";
  const forfeitShort = forfeitedHere && !variance && actual < expected ? Math.round((actual - expected) * 100) / 100 : 0;
  const forfeitShortText = forfeitShort ? `The MAS remitted ${actual.toLocaleString("en-PH", { style: "currency", currency: "PHP" })} with the incentive: the forfeited ${Math.abs(forfeitShort).toLocaleString("en-PH", { style: "currency", currency: "PHP" })} is a short of the MAS` : "";
  const remarks = [text(input.remarks), turnoverText, penaltyText, fidelityText, forfeitText, forfeitShortText].filter(Boolean).join(" | ");
  const status = approved ? "Approved" : difference === 0 ? "Pending Approval" : "Discrepancy";
  const id = createReadableId("REM");
  const timestamp = actor.encodedAt;
  const identity = { encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: timestamp };
  await inTransaction(async (tx) => {
    // Both concurrent requests may have read Outstanding above. Only one may
    // commit a slip: the second waits, then sees the first request's entry link.
    await lockOutstandingRemittanceEntries(tx, kind, ids);
    await tx.insert(schema.remittances).values({
      remittance_id: id, branch: owner.branch, mas: owner.accountableName, date_remitted: input.remittanceDate, status, created_at: timestamp, ...identity,
      gross_collection: expected, total_remittance: actual, difference, accountable_employee_id: owner.accountableEmployeeId || null, accountable_role: owner.accountableRole, collection_count: collections.length,
      received_by_employee_id: actor.employeeId, received_by_name: actor.name,
      ...(approved ? { decision_by_user_id: actor.userId, decision_by_employee_id: actor.employeeId, decision_by_name: actor.name, decision_at: timestamp } : {}),
      remarks, rejection_reason: approved ? CASH_IN_FULL_NOTE : null, fidelity_amount: Math.round(fidelityAmount * 100) / 100, remittance_type: kind, time_remitted: input.remittanceTime, cash_count: cashCount || null,
    });
    await tx.insert(schema.remittance_collections).values(collections.map((collection) => ({ remittance_collection_id: createReadableId("RCL") + Math.random().toString(36).slice(2, 5).toUpperCase(), remittance_id: id, collection_id: collection.id, amount: due.get(collection.id) ?? collection.remittanceAmount, linked_at: timestamp, ...identity })));
    for (const collection of collections) await setStatus(tx, collection, approved ? "Remitted" : "Pending Remittance Approval", id, forfeits.includes(collection) ? { remittanceAmount: collection.amount, forfeited: incentiveOf(collection) } : undefined);
    if (variance) await linkVarianceToSlip(tx, variance, id, forfeitedHere ? difference : input.actualIsExpected ? turnoverOffset : difference);
    // The forfeited incentive kept by the MAS: a short of the clerk who encoded the batch, on the day encoded (its report).
    if (forfeitShort) {
      const short = await recordTurnoverVariance({ kind: kind === "New Sales" ? "New Sales" : "Collections", entryIds: ids, branch: owner.branch, mas: owner.accountableName, accountableEmployeeId: owner.accountableEmployeeId, dateRemitted: owner.dateRemitted || input.remittanceDate,
        controlTotal: actual, systemTotal: expected, note: `Incentive forfeited ${Math.abs(forfeitShort).toLocaleString("en-PH", { style: "currency", currency: "PHP" })} (received after the deadline): the MAS remitted with the incentive` });
      const encodedIso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(owner.encodedAt) ? `${owner.encodedAt.slice(0, 10)}T${owner.encodedAt.slice(11, 16)}:00+08:00` : "";
      if (short) await tx.update(schema.turnover_variances).set({ remittance_id: id, ...(owner.encodedByEmployeeId ? { encoded_by_employee_id: owner.encodedByEmployeeId, encoded_by_name: owner.encodedByName } : {}), ...(encodedIso ? { encoded_at: new Date(encodedIso).toISOString() } : {}) })
        .where(eq(schema.turnover_variances.variance_id, short.id));
    }
  });
  // The person's clearing for that day is done once their entries are on a slip (lib/clearing.ts); with a clearing picked
  // for the batch, only that one (another handover the same day stays Open). A DTO slip has no
  // clearing: its accountable person is the clerk who received the cash, whose own clearing (as a MAS) stays open.
  if (owner.accountableRole !== "DTO") await closeClearings(owner.accountableEmployeeId, owner.branch, owner.dateRemitted || input.remittanceDate, id, kind, [...new Set([...(await pickedClearings(ids)).values()].map((clearing) => clearing.id))]);
  return { id, type: kind, status, expectedAmount: expected, actualAmount: actual, difference, fidelityAmount: Math.round(fidelityAmount*100)/100, forfeitedCount: forfeits.length, forfeitedAmount: forfeitedTotal };
}

/** `settleCash`: a turnover short or over on the slip was settled in cash now, or ("later") a short the MAS pays later (lib/turnover-variance.ts decideVariance). */
export async function decideCashRemittance(remittanceId: string, decision: "approve" | "reject", reason = "", allowOwnDecision = false, settleCash: SettleCash = false, salaryOnly = false) {
  const ledger = await loadLedger();
  // Finance decides only slips paid all by salary deduction (owner, December 4, 2026; lib/salary-deduction.ts).
  const asked = ledger.remittances.find((item) => item.id === remittanceId);
  if (salaryOnly && asked && (asked.type === "Fidelity" || !onlySalaryDeduction(asked.paymentMethods))) throw new Error("Finance approves or rejects only remittances paid by salary deduction; an approver decides the rest.");
  const { remittance, items } = checkDecision(ledger, remittanceId, decision, reason, allowOwnDecision);
  // Entries marked No incentive at encoding keep it forfeited when their slip is rejected.
  const noIncentive = decision === "reject" ? await noIncentiveReasons(remittance.collectionIds) : new Map<string, string>();
  const status = await inTransaction((tx) => applyDecision(tx, remittance, items, decision, reason, settleCash, noIncentive));
  return { id: remittance.id, status };
}

/** Whether this slip can be decided now (read from the ledger, before any write), and its entries; throws the reason when not. */
function checkDecision(ledger: Awaited<ReturnType<typeof loadLedger>>, remittanceId: string, decision: "approve" | "reject", reason: string, allowOwnDecision: boolean) {
  const actor = getEncoder();
  const remittance = ledger.remittances.find((item) => item.id === remittanceId);
  if (!remittance) throw new Error("Remittance not found.");
  if (!["Pending Approval", "Discrepancy"].includes(remittance.status)) throw new Error("Only pending or discrepancy Remittances can be decided.");
  if (!allowOwnDecision && remittance.submittedByUserId === actor.userId) throw new Error("The submitting user cannot approve or reject the same Remittance.");
  if (decision === "reject" && !text(reason)) throw new Error("A rejection reason is required.");
  if (decision === "approve" && remittance.difference !== 0 && !text(reason)) throw new Error("Explain how the remittance discrepancy was resolved before approval.");
  const linked = remittance.collectionIds.map((id) => ledger.collections.find((collection) => collection.id === id));
  // A Fidelity slip has no entries: only the slip itself is decided.
  if (remittance.type !== "Fidelity" && (!linked.length || linked.some((collection) => !collection))) throw new Error("The Remittance links are incomplete.");
  if (decision === "approve" && linked.some((collection) => collection?.linkedRemittanceId !== remittance.id || collection.remittanceStatus !== "Pending Remittance Approval")) {
    throw new Error(`A linked ${remittance.type === "New Sales" ? "New Sale" : "Collection"} changed before approval. Refresh and investigate it.`);
  }
  if (decision === "approve") requirePhotos(linked as CashCollection[]);
  return { remittance, items: linked as CashCollection[] };
}

/** Writes the decision on a slip checked by checkDecision, in the caller's transaction. */
async function applyDecision(tx: Queryable, remittance: CashRemittance, items: CashCollection[], decision: "approve" | "reject", reason: string, settleCash: SettleCash, noIncentive: Map<string, string>) {
  const actor = getEncoder();
  const timestamp = actor.encodedAt;
  const status = decision === "approve" ? "Approved" as const : "Rejected" as const;
  {
    // Locked and checked again: two approvers deciding the same slip at once cannot both go through.
    const current = await lockSlip(tx, remittance.id);
    if (!["Pending Approval", "Discrepancy"].includes(current.status)) throw new Error(`This Remittance was already ${current.status.toLowerCase()} by someone else. Refresh the page.`);
    if (items.length) {
      const kindTable = remittance.type === "New Sales" ? schema.sales : schema.collections;
      const idColumn = remittance.type === "New Sales" ? schema.sales.sale_id : schema.collections.collection_id;
      const stillLinked = await tx.select({ id: idColumn }).from(kindTable).where(and(inArray(idColumn, items.map((item) => item.id)), eq(kindTable.linked_remittance_id, remittance.id), eq(kindTable.remittance_status, "Pending Remittance Approval"))).for("update");
      if (stillLinked.length !== items.length) throw new Error(`A linked ${remittance.type === "New Sales" ? "New Sale" : "Collection"} changed before the decision. Refresh and investigate it.`);
    }
    await tx.update(schema.remittances).set({ status, decision_by_user_id: actor.userId, decision_by_employee_id: actor.employeeId, decision_by_name: actor.name, decision_at: timestamp, remarks: remittance.remarks || null, rejection_reason: text(reason) || null })
      .where(eq(schema.remittances.remittance_id, remittance.id));
    // Rejected items are Returned to the clerk with the slip still linked, so My Entries shows the reason. A rejected slip
    // gives forfeited incentives back (not No incentive ones); the next slip decides again from its own time received.
    for (const item of items) {
      const giveBack = decision === "reject" && item.forfeitedIncentive > 0 && !noIncentive.has(item.id);
      await setStatus(tx, item, decision === "approve" ? "Remitted" : "Returned", remittance.id, giveBack ? { remittanceAmount: Math.round((item.amount - item.forfeitedIncentive) * 100) / 100, forfeited: 0 } : undefined);
    }
    // A turnover short or over is settled by the approval's explanation; a rejected slip leaves it open for the next one.
    await decideVariance(tx, remittance.id, decision, reason, settleCash);
  }
  return status;
}

/**
 * The remittance slips of an Entry Clerk's report that its audit approval accepts too (owner, November 19, 2026: the
 * Administrator approving the audit should not have to approve the same remittances again in Remittances). A slip is
 * the report's when every entry on it was encoded by the clerk in the report's dates (Manila), or, for a Fidelity slip,
 * the clerk received it on a date in the report. Only slips waiting for approval with no short or over: a Discrepancy
 * keeps its own approval in Remittances, with how it was settled.
 *
 * `prepare` reads and checks everything first (the ledger once) and throws, naming the slips, when any of them cannot be
 * approved (a receipt photo missing, an entry changed), so nothing is approved by halves; `apply` writes the approvals
 * inside the audit's own transaction. Slips with only some entries in the report are named in `partial`, left as they are.
 */
export async function reportSlips(employeeId: string, from: string, to: string, allowOwnDecision: boolean) {
  const day = (alias: "c" | "s", created: string) => sql.raw(`(coalesce(${alias}.encoded_at, ${alias}.${created}) at time zone 'Asia/Manila')::date`);
  const inReport = sql`((c.collection_id is not null and c.encoded_by_employee_id = ${employeeId} and ${day("c", "created_at")} between ${from}::date and ${to}::date)
    or (s.sale_id is not null and s.encoded_by_employee_id = ${employeeId} and ${day("s", "date_created")} between ${from}::date and ${to}::date))`;
  const result = await getDb().execute(sql`select r.remittance_id as id, bool_and(${inReport}) as whole
    from remittances r join remittance_collections l on l.remittance_id = r.remittance_id
    left join collections c on c.collection_id = l.collection_id left join sales s on s.sale_id = l.collection_id
    where r.status = 'Pending Approval' and coalesce(r.remittance_type, '') <> 'Fidelity'
    group by r.remittance_id having bool_or(${inReport})
    union all select remittance_id, true from remittances where status = 'Pending Approval' and remittance_type = 'Fidelity'
      and coalesce(received_by_employee_id, encoded_by_employee_id) = ${employeeId} and date_remitted between ${from}::date and ${to}::date
    order by 1`);
  const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ id: string; whole: boolean }>;
  const ids = rows.filter((row) => row.whole).map((row) => row.id), partial = rows.filter((row) => !row.whole).map((row) => row.id);
  if (!ids.length) return { ids, partial, apply: async () => [] as string[] };
  const ledger = await loadLedger(ids);
  const checked: Array<ReturnType<typeof checkDecision>> = [], problems: string[] = [];
  for (const id of ids) {
    try { checked.push(checkDecision(ledger, id, "approve", "", allowOwnDecision)); }
    catch (error) { problems.push(`${id}: ${error instanceof Error ? error.message : "cannot be approved"}`); }
  }
  if (problems.length) throw new Error(`Approving this audit also approves its remittances, and ${problems.length === 1 ? "one cannot be approved" : `${problems.length} cannot be approved`} yet. Fix ${problems.length === 1 ? "it" : "them"} in Remittances first. ${problems.join(" ")}`);
  return {
    ids, partial,
    apply: async (tx: Queryable) => {
      for (const { remittance, items } of checked) await applyDecision(tx, remittance, items, "approve", "", false, new Map());
      return ids;
    },
  };
}

/**
 * An approval made by mistake (owner, October 29, 2026: a slip approved instead of rejected). An Administrator undoes it
 * with a reason: the slip goes back to Pending Approval (Discrepancy when short or over) and its entries back to Pending
 * Remittance Approval, as before the decision, so it can be rejected or approved again in the usual way. A turnover
 * short or over its approval settled is open again; the reason is added to the slip's remarks (and the Audit Log keeps
 * every change). Refused when an entry left the slip since, or when the settled turnover cash is in an approved report.
 */
export async function undoRemittanceApproval(remittanceId: string, reason: string) {
  const actor = getEncoder();
  if (text(reason).length < 3) throw new Error("Give the reason for undoing the approval.");
  // The slip's entries in full, even when it was decided more than LEDGER_RECENT_DAYS ago (ledgerConditions).
  const ledger = await loadLedger([text(remittanceId)]);
  const remittance = ledger.remittances.find((item) => item.id === remittanceId);
  if (!remittance) throw new Error("Remittance not found.");
  if (remittance.status !== "Approved") throw new Error("Only an approved Remittance can have its approval undone.");
  const items = remittance.collectionIds.map((id) => ledger.collections.find((collection) => collection.id === id));
  if (items.some((item) => !item || item.linkedRemittanceId !== remittance.id || item.remittanceStatus !== "Remitted")) throw new Error(`A ${remittance.type === "New Sales" ? "New Sale" : "Collection"} on this Remittance changed after its approval. Refresh and investigate it.`);
  const variance = (await variancesOfSlips([remittance.id])).get(remittance.id);
  if (variance?.status === "Resolved" && variance.settledCash && variance.settledOn) {
    const { reportLockProblem } = await import("@/lib/daily-audit");
    if (await reportLockProblem(variance.encodedByEmployeeId, variance.settledOn)) throw new Error(`The turnover cash settled on this approval is in ${variance.encodedByName}'s report for ${showDate(variance.settledOn)}, which is approved in Audits. Reopen that report first.`);
  }
  const status = remittance.difference !== 0 ? "Discrepancy" : "Pending Approval";
  const note = `Approval by ${remittance.decisionByName || "—"} undone by ${actor.name} on ${showDate(manilaNow().date)}: ${text(reason).slice(0, 300)}`;
  await inTransaction(async (tx) => {
    const current = await lockSlip(tx, remittance.id);
    if (current.status !== "Approved") throw new Error(`This Remittance is now ${current.status.toLowerCase()}. Refresh the page.`);
    if (items.length) {
      const kindTable = remittance.type === "New Sales" ? schema.sales : schema.collections;
      const idColumn = remittance.type === "New Sales" ? schema.sales.sale_id : schema.collections.collection_id;
      const stillLinked = await tx.select({ id: idColumn }).from(kindTable).where(and(inArray(idColumn, items.map((item) => item!.id)), eq(kindTable.linked_remittance_id, remittance.id), eq(kindTable.remittance_status, "Remitted"))).for("update");
      if (stillLinked.length !== items.length) throw new Error(`A ${remittance.type === "New Sales" ? "New Sale" : "Collection"} on this Remittance changed after its approval. Refresh and investigate it.`);
    }
    await tx.update(schema.remittances).set({ status, decision_by_user_id: null, decision_by_employee_id: null, decision_by_name: null, decision_at: null, rejection_reason: null, remarks: [remittance.remarks, note].filter(Boolean).join(" | ") })
      .where(eq(schema.remittances.remittance_id, remittance.id));
    for (const item of items) await setStatus(tx, item!, "Pending Remittance Approval", remittance.id);
    await reopenVariance(tx, remittance.id);
  });
  return { id: remittance.id, status };
}

/**
 * The Entry Clerk edits a remittance waiting for approval (owner, December 1, 2026: "it is much better that they can edit
 * the remittance so that they can fix it", instead of correcting the turnover amount in the report): the cash received
 * (actual amount), with a reason added to its remarks (the remarks the system wrote, penalty, Fidelity, turnover, stay). The difference and status are worked out again from the expected
 * amount: Pending Approval when it now matches, Discrepancy otherwise. The batch's open turnover short or over moves with
 * it (followSlipEdit) and is settled as Remittance corrected when nothing is left, so the clerk's report follows.
 *
 * Who: an Administrator, or the clerk who encoded the slip's entries (or recorded or received the slip). Only while it is
 * Pending Approval or Discrepancy, not a Fidelity slip (edited in the clerk's report), and not when the report its short
 * or over is on is approved in Audits. A bill-by-bill cash count no longer matching a new amount is cleared (the slip's
 * remarks and Record Corrections keep it). Record Corrections keeps the reason, before and after.
 */
export async function editRemittance(remittanceId: string, input: { actualAmount: unknown; reason: unknown }, actor: { employeeId: string; isAdmin: boolean }) {
  const id = text(remittanceId), why = text(input.reason);
  if (why.length < 5 || why.length > 300) throw new Error("Give the reason for the edit (5 to 300 characters), e.g. the MAS handed over ₱1,250, ₱1,520 was typed.");
  const typed = Number(input.actualAmount);
  if (String(input.actualAmount ?? "").trim() === "" || !Number.isFinite(typed) || typed < 0) throw new Error("Enter the cash received.");
  const actual = Math.round(typed * 100) / 100;
  const r = schema.remittances;
  const [slip] = await getDb().select().from(r).where(eq(r.remittance_id, id));
  if (!slip) throw new Error("Remittance not found.");
  if (!actor.isAdmin) {
    const encoders = await getDb().execute(sql`select encoded_by_employee_id as id from collections where linked_remittance_id = ${id} union select encoded_by_employee_id from sales where linked_remittance_id = ${id}`);
    const ids = ((Array.isArray(encoders) ? encoders : (encoders as { rows?: unknown[] }).rows ?? []) as Array<{ id: string | null }>).map((row) => text(row.id));
    const mine = [text(slip.encoded_by_employee_id), text(slip.received_by_employee_id)].includes(actor.employeeId) || (ids.length > 0 && ids.every((value) => value === actor.employeeId));
    if (!mine) throw new Error("Only the Entry Clerk who encoded this remittance's entries, or an Administrator, can edit it.");
  }
  const locked = await openVarianceDayOfSlip(id);
  if (locked?.day) {
    const { reportLockProblem } = await import("@/lib/daily-audit");
    const problem = await reportLockProblem(locked.employeeId, locked.day);
    if (problem) throw new Error(problem);
  }
  const result = await inTransaction(async (tx) => {
    const current = await lockSlip(tx, id);
    if (!["Pending Approval", "Discrepancy"].includes(current.status)) throw new Error(`This remittance is ${current.status.toLowerCase()} and can no longer be edited.`);
    if (current.type === "Fidelity") throw new Error("A Fidelity entry is edited in your report (Fidelity received).");
    const [row] = await tx.select().from(r).where(eq(r.remittance_id, id));
    const before = Number(row.total_remittance), expected = Number(row.gross_collection);
    const change = Math.round((actual - before) * 100) / 100;
    if (!change) throw new Error(`The cash received is already ${actual.toLocaleString("en-PH", { style: "currency", currency: "PHP" })}.`);
    const difference = Math.round((actual - expected) * 100) / 100;
    const status = difference === 0 ? "Pending Approval" : "Discrepancy";
    const actorNow = getEncoder();
    const money = (value: number) => value.toLocaleString("en-PH", { style: "currency", currency: "PHP" });
    const clearCount = Boolean(text(row.cash_count) && cashCountProblem(text(row.cash_count), actual));
    const note = `Edited by ${actorNow.name} on ${showDate(manilaNow().date)}: cash received ${money(before)} → ${money(actual)}${clearCount ? " (the bill count no longer matched and was cleared)" : ""}; reason: ${why}`;
    await tx.update(r).set({ total_remittance: actual, difference, status, remarks: [text(row.remarks), note].filter(Boolean).join(" | "), ...(clearCount ? { cash_count: null } : {}) }).where(eq(r.remittance_id, id));
    const variance = await followSlipEdit(tx, id, change, `Remittance ${id} cash received ${money(before)} → ${money(actual)} by ${actorNow.name}: ${why}`);
    return { before: { actual: before, difference: Number(row.difference), status: row.status, remarks: row.remarks, cashCount: row.cash_count }, after: { actual, difference, status, variance }, status, difference, variance };
  });
  await recordCorrection("Remittance edited", id, why, result.before, result.after).catch(() => {});
  return { id, status: result.status, difference: result.difference, variance: result.variance };
}

/**
 * Fidelity handed in after the MAS's entries were encoded (owner, October 13, 2026): the clerk records it from their
 * report as a Fidelity slip, a remittance with no entries whose expected and actual amount is the Fidelity. It is cash
 * the clerk received (the report's Fidelity Bond line); an approver approves it in Remittances, and then it counts in
 * the MAS's Fidelity savings (lib/fidelity.ts reads approved slips' Fidelity). Until then the clerk may edit or void it.
 */
/** Paid by on a Fidelity entry (owner, December 2, 2026): blank = cash; a non-cash method needs its reference no. */
function fidelitySlipPaidBy(input: { paidBy?: string; reference?: string }) {
  const paidBy = text(input.paidBy), reference = text(input.reference).slice(0, 100);
  if (paidBy && paidBy.toLowerCase() !== "cash" && !reference) throw new Error(`Enter the ${paidBy} reference no. of the Fidelity.`);
  return { fidelity_paid_by: paidBy && paidBy.toLowerCase() !== "cash" ? paidBy : null, fidelity_reference: paidBy && paidBy.toLowerCase() !== "cash" ? reference : null };
}

export async function createFidelitySlip(input: { masEmployeeId: string; masName: string; branch: string; amount: number; date: string; remarks?: string; paidBy?: string; reference?: string }) {
  const actor = getEncoder();
  const amount = Math.round(Number(input.amount) * 100) / 100;
  if (!text(input.masEmployeeId) || !text(input.masName)) throw new Error("Choose the MAS whose Fidelity this is.");
  if (!text(input.branch)) throw new Error("Choose the branch of the report.");
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter the Fidelity amount.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || input.date > manilaNow().date) throw new Error("Enter the date received (today or earlier).");
  const id = createReadableId("REM");
  const timestamp = actor.encodedAt;
  await getDb().insert(schema.remittances).values({
    remittance_id: id, branch: text(input.branch), mas: text(input.masName), date_remitted: input.date, status: "Pending Approval", created_at: timestamp,
    encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: timestamp,
    gross_collection: amount, total_remittance: amount, difference: 0, accountable_employee_id: text(input.masEmployeeId), accountable_role: "MAS", collection_count: 0,
    received_by_employee_id: actor.employeeId, received_by_name: actor.name, remarks: text(input.remarks).slice(0, 300) || "Fidelity handed in after encoding", fidelity_amount: amount, remittance_type: "Fidelity", ...fidelitySlipPaidBy(input),
  });
  return { id };
}

/** The Fidelity slip, if `by` (its clerk, or an administrator) may still change it: pending, not decided. */
async function openFidelitySlip(id: string, by: { employeeId: string; isAdmin: boolean }) {
  const slip = (await loadLedger()).remittances.find((item) => item.id === text(id));
  if (!slip || slip.type !== "Fidelity") throw new Error("Fidelity entry not found.");
  if (!["Pending Approval", "Discrepancy"].includes(slip.status)) throw new Error(`This Fidelity entry is ${slip.status} and can no longer be changed.`);
  if (!by.isAdmin && slip.receivedByEmployeeId !== by.employeeId && slip.submittedByEmployeeId !== by.employeeId) throw new Error("You can change only Fidelity entries you recorded.");
  return slip;
}

export async function editFidelitySlip(id: string, input: { masEmployeeId: string; masName: string; amount: number; date: string; remarks?: string; paidBy?: string; reference?: string }, by: { employeeId: string; isAdmin: boolean }) {
  getEncoder();
  const slip = await openFidelitySlip(id, by);
  const amount = Math.round(Number(input.amount) * 100) / 100;
  if (!text(input.masEmployeeId) || !text(input.masName)) throw new Error("Choose the MAS whose Fidelity this is.");
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Enter the Fidelity amount.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date) || input.date > manilaNow().date) throw new Error("Enter the date received (today or earlier).");
  await inTransaction(async (tx) => {
    const current = await lockSlip(tx, slip.id);
    if (!["Pending Approval", "Discrepancy"].includes(current.status)) throw new Error(`This Fidelity entry is ${current.status} and can no longer be changed.`);
    await tx.update(schema.remittances).set({ mas: text(input.masName), date_remitted: input.date, gross_collection: amount, total_remittance: amount, difference: 0, accountable_employee_id: text(input.masEmployeeId), remarks: text(input.remarks).slice(0, 300) || slip.remarks, fidelity_amount: amount, ...fidelitySlipPaidBy(input) })
      .where(eq(schema.remittances.remittance_id, slip.id));
  });
}

export async function voidFidelitySlip(id: string, reason: string, by: { employeeId: string; isAdmin: boolean }) {
  getEncoder();
  if (text(reason).length < 3) throw new Error("Give the reason for voiding the Fidelity entry.");
  const slip = await openFidelitySlip(id, by);
  await inTransaction(async (tx) => {
    const current = await lockSlip(tx, slip.id);
    if (!["Pending Approval", "Discrepancy"].includes(current.status)) throw new Error(`This Fidelity entry is ${current.status} and can no longer be changed.`);
    await tx.update(schema.remittances).set({ status: "Voided", rejection_reason: text(reason).slice(0, 300) }).where(eq(schema.remittances.remittance_id, slip.id));
  });
}

/**
 * When the cash for a batch was received (owner's rule, October 8, 2026): the time of the clearing picked for it when it
 * was encoded (October 29, 2026: a MAS may hand over cash twice a day), else the time its accountable person was cleared
 * for that branch on the Date Remitted (lib/clearing.ts); without a clearing, the time it was encoded. The incentive is
 * kept when this is by 3:00 PM the day after the OR date. (It used to assume 11:59 PM of the Date Remitted when encoded
 * on a later day, which made cash received on time look late.)
 */
export async function receivedAtOf(items: Array<Pick<CashCollection, "id" | "encodedAt" | "dateRemitted" | "accountableEmployeeId" | "branch" | "kind">>) {
  const encoded = items.map((item) => item.encodedAt).filter(Boolean).sort().at(-1) ?? "";
  const day = items.map((item) => item.dateRemitted).find(Boolean) || encoded.slice(0, 10) || manilaNow().date;
  // A resubmitted batch (owner, October 16, 2026): its cash was received once, when it was cleared. The clearing linked
  // to its earlier slip says when, exactly; and it is never later than that returned slip's time. Searching again could
  // pick a later clearing of the same person (another handover that day or the next) and forfeit the incentive.
  const [earlier, picked] = await Promise.all([earlierReceipt(items.map((item) => item.id)), pickedClearings(items.map((item) => item.id))]);
  const cleared = [...picked.values()].map((clearing) => clearing.at).sort()[0] || earlier.clearedAt || await clearedAt(items[0].accountableEmployeeId, items[0].branch, day, encoded, items[0].kind);
  const found = cleared || encoded || `${manilaNow().date} ${manilaNow().time}`;
  const stamp = earlier.slipAt && earlier.slipAt < found ? earlier.slipAt : found;
  /*
   * A Date Remitted moved earlier with a reason (owner, October 13, 2026): the clerk received the cash that day but could
   * not clear or encode it (a meeting and the like), so the cash counts as received on the Date Remitted. Its time is
   * not known, so the start of that day is used; the incentive is kept when that day is on time.
   */
  if (day < stamp.slice(0, 10) && await movedWithReason(items.map((item) => item.id))) return { date: day, time: "00:00" };
  return { date: stamp.slice(0, 10), time: stamp.slice(11, 16) };
}

/**
 * For entries already sent on a slip that was returned: the time ("YYYY-MM-DD HH:MM", Manila) of the clearing linked to
 * one of their slips (closeClearings records it), and the earliest time received on a returned slip. Blank when none.
 */
async function earlierReceipt(ids: string[]) {
  if (!ids.length) return { clearedAt: "", slipAt: "" };
  const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  const result = await getDb().execute(sql`select
      (select to_char(min(c.cleared_at) at time zone 'Asia/Manila', 'YYYY-MM-DD HH24:MI') from clearings c
        where c.status <> 'Removed' and c.remittance_id in (select rc.remittance_id from remittance_collections rc where rc.collection_id in (${list}))) as cleared_at,
      (select min(r.date_remitted::text || ' ' || coalesce(nullif(trim(r.time_remitted), ''), '23:59')) from remittances r
        where r.status = 'Rejected' and r.date_remitted is not null and r.remittance_id in (select rc.remittance_id from remittance_collections rc where rc.collection_id in (${list}))) as slip_at`);
  const [row] = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ cleared_at: string | null; slip_at: string | null }>;
  return { clearedAt: text(row?.cleared_at), slipAt: text(row?.slip_at) };
}

/** True when these entries' Date Remitted was moved off the clearing day with a reason (date_remitted_reason). */
async function movedWithReason(ids: string[]) {
  if (!ids.length) return false;
  const result = await getDb().execute(sql`select 1 from collections where collection_id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) and coalesce(trim(date_remitted_reason), '') <> ''
    union all select 1 from sales where sale_id in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) and coalesce(trim(date_remitted_reason), '') <> '' limit 1`);
  return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []).length > 0;
}

/**
 * Sends ready entries for approval on their own: an Outstanding item paid in cash, or with its receipt photo, goes to
 * Pending Approval. A saved batch (Collections, or New Sales saved together) goes as one remittance once every entry in
 * it is ready; an imported New Sale without a batch goes alone. The slip expects exactly the company share (plus any
 * Fidelity); the approver checks it against the cash counted and the receipts. Slips are created by "System", so any
 * approver may decide them. Called when entries are saved and when a photo is attached. Returns the slips created.
 */
export async function submitReadyEntries(entryIds: string[]) {
  return runAsSystem(async () => {
    const ledger = await loadLedger();
    const wanted = new Set(entryIds);
    const ready = (item: CashCollection) => item.remittanceStatus === "Outstanding" && !item.linkedRemittanceId && (item.cash || Boolean(item.photoId) || isSalaryDeduction(item.paymentMethod));
    const groups: CashCollection[][] = [];
    const batches = new Set<string>();
    for (const item of ledger.collections.filter((entry) => wanted.has(entry.id))) {
      if (item.batchId) {
        if (batches.has(item.batchId)) continue;
        batches.add(item.batchId);
        const batch = ledger.collections.filter((entry) => entry.batchId === item.batchId && ["Outstanding", "Returned", "Pending Remittance Approval"].includes(entry.remittanceStatus));
        if (batch.length && batch.every(ready)) groups.push(batch);
      } else if (ready(item)) groups.push([item]);
    }
    const created: string[] = [];
    for (const group of groups) {
      const { date, time } = await receivedAtOf(group);
      const clerk = group[0].encodedByName ? ` encoded by ${group[0].encodedByName}` : "";
      const slip = await createCashRemittance({ collectionIds: group.map((item) => item.id), actualAmount: 0, actualIsExpected: true, fidelityAmount: 0, remittanceDate: date, remittanceTime: time, remarks: `Submitted automatically ${group.every((item) => item.cash) ? "as cash counted at Clearing" : "when the receipt photos were attached"}${clerk}.` });
      created.push(slip.id);
    }
    return created;
  });
}

/**
 * Right after New Sales or Collections are saved: a batch paid in cash goes to Pending Approval at once (the cash was
 * counted at Clearing). Never fails the save; a batch that could not be sent waits in My Entries ("Send for approval").
 */
export async function submitCashAfterSave(entryIds: string[]) {
  try { return await submitReadyEntries(entryIds); }
  catch (error) { console.error("Entries saved, but the cash batch could not be sent for approval.", error); return []; }
}

/**
 * The clerk resubmits Returned entries after fixing them: they become Outstanding again and go back to Pending Approval
 * if their receipt photos are attached. Only the clerk who encoded them or an administrator may do this.
 */
export async function resubmitReturned(entryIds: string[], by: { employeeId: string; isAdmin: boolean }) {
  const ledger = await loadLedger();
  const items = ledger.collections.filter((item) => entryIds.includes(item.id) && item.remittanceStatus === "Returned");
  if (!items.length) throw new Error("Choose returned entries to resubmit.");
  if (!by.isAdmin && items.some((item) => item.encodedByEmployeeId !== by.employeeId)) throw new Error("You can resubmit only entries you encoded.");
  // A Collection batch goes back together, so the whole returned batch is reopened.
  const batchIds = new Set(items.map((item) => item.batchId).filter(Boolean));
  const reopen = ledger.collections.filter((item) => item.remittanceStatus === "Returned" && (items.includes(item) || (item.batchId && batchIds.has(item.batchId))));
  await inTransaction(async (tx) => {
    for (const item of reopen) {
      // Only entries still Returned are reopened; one changed meanwhile stops the whole resubmission.
      const table = item.kind === "New Sales" ? schema.sales : schema.collections;
      const idColumn = item.kind === "New Sales" ? schema.sales.sale_id : schema.collections.collection_id;
      const updated = await tx.update(table).set({ remittance_status: "Outstanding", linked_remittance_id: null }).where(and(eq(idColumn, item.id), eq(table.remittance_status, "Returned"))).returning({ id: idColumn });
      if (!updated.length) throw new Error(`${item.id} changed before it was resubmitted. Refresh and try again.`);
    }
  });
  return submitReadyEntries(reopen.map((item) => item.id));
}
