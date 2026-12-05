import { sql, type SQL } from "drizzle-orm";

import { paidByOf } from "@/lib/payment-parts";
import { GOOGLE_SHEET_ID, sheets } from "@/lib/google-sheets";
import { PROGRAMS_RANGE } from "@/lib/sheet-ranges";
import { readSheetRows } from "@/lib/sheets-on-db";
import { incentiveDeadline, manilaDateOf, manilaNow } from "@/lib/remittance-deadline";
import { declaredNonWorkingDays } from "@/lib/work-calendar";
import { dateWarnings } from "@/lib/date-checks";
import { photosForEntries } from "@/lib/receipt-photos";
import { cashMethodNames, isCashMethod, saleBatchKey } from "@/lib/entry-batches";
import type { TodayMode } from "@/lib/today-mode";
import { differentLabel } from "@/lib/remittance";
import { accountableScope, masScope, type Person } from "@/lib/person-scope";
import { formatDate as showDate, formatDateTime as showDateTime } from "@/lib/date-format";

const text = (value: unknown) => String(value ?? "").trim();
const number = (value: unknown) => Number(value ?? 0) || 0;
const round = (value: number) => Math.round(value * 100) / 100;
const manilaStamp = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
// Encoded-at values are UTC ISO stamps; shown and compared as Manila "YYYY-MM-DD HH:MM".
const manilaTime = (stamp: string) => {
  if (!/T\d{2}:/.test(stamp) || Number.isNaN(Date.parse(stamp))) return stamp.slice(0, 16);
  const parts = manilaStamp.formatToParts(new Date(stamp));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}`;
};
// Only a real timestamp (as the remittance ledger reads it) makes a New Sales batch key.
const isoManila = (stamp: string) => (/T\d{2}:/.test(stamp) && !Number.isNaN(Date.parse(stamp)) ? manilaTime(stamp) : "");

export type DayEntry = {
  kind: "New Sale" | "Collection";
  id: string;
  memberNumber: string;
  memberName: string;
  /** "SURNAME, FIRST JR." (the extension kept, no middle name), for lists such as the Columnar (owner, December 5, 2026). */
  memberSurnameFirst?: string;
  program: string;
  branch: string;
  /** The MAS or Collector accountable for the cash. */
  person: string;
  orNumber: string;
  orDate: string;
  applicationNumber: string;
  notes: string;
  amount: number;
  /** Incentive the person keeps (zero once forfeited). */
  incentive: number;
  forfeitedIncentive: number;
  /** Why it earns no incentive, when marked No incentive at encoding (owner, October 20, 2026); blank otherwise. */
  noIncentiveReason: string;
  /** Collections: priced at the program's Different incentives (owner, November 6, 2026). */
  differentIncentive?: boolean;
  /** Its typed rate, e.g. "Different incentives: 30%" (November 9, 2026). */
  differentIncentiveLabel?: string;
  incentiveDeadline: string;
  remittanceStatus: string;
  remittanceId: string;
  /** "YYYY-MM-DD HH:MM" (or just the date on older slips) the cash was received; blank until remitted. */
  remittedAt: string;
  encodedBy: string;
  encodedAt: string;
  /** Amounts can only be corrected before the item is on a remittance slip. */
  onRemittance: boolean;
  /** The Date Remitted on the entry (Collections AO, Sales E); blank when not recorded. */
  dateRemitted: string;
  /** Date the entry was recorded (created), Manila. */
  recordedOn: string;
  /** Dates that are out of order or far apart (lib/date-checks.ts). */
  warnings: string[];
  /** Everything worth knowing about the entry, as label and value, for the View panel. Blank values are left out. */
  details: Array<[string, string]>;
  /** Who encoded it (blank on imported rows). */
  encodedByEmployeeId: string;
  /** Figures for reports: company share, Fidelity and penalty on this entry. */
  remittanceAmount: number;
  fidelity: number;
  penalty: number;
  /** The receipt photo attached to this entry, if any. */
  photoId: string;
  /** Every receipt photo of the entry, oldest first (a batch may have several). */
  photoIds: string[];
  /** The saved batch it belongs to (Collections batch ID, or the New Sales saved together; lib/entry-batches.ts); blank on imported rows. */
  batchId: string;
  /** How it was paid; cash needs no receipt photo (counted at Clearing). */
  paymentMethod: string;
  cash: boolean;
  /** How the Fidelity and penalty were paid (owner, December 2, 2026; lib/payment-parts.ts): the method, and whether it is cash. */
  fidelityPaidBy: string; penaltyPaidBy: string; fidelityCash: boolean; penaltyCash: boolean;
  /** Why the approver returned it (rejected its remittance); blank unless Returned. */
  returnReason: string;
  /** Month(s) covered and NOP(s), for the Columnar (December 4, 2026): a Collection's range; a New Sale's DOI month and NOP 1. */
  monthOf?: string;
  nop?: string;
};

/**
 * New Sales and posted Collections for one day, where the day is when they were encoded, their OR date, or the date
 * the office received the cash on a remittance slip (rejected slips are unlinked, so they do not count).
 */
export async function getEntriesForDay(date: string, mode: TodayMode, person: Person | null = null) {
  return getEntriesForRange(date, date, mode, { person });
}

/**
 * New Sales and posted Collections whose day (by `mode`) falls from `from` to `to`, optionally only one MAS/Collector's
 * (`person`, picked by Employee ID: lib/person-scope.ts) or only what one employee encoded (`encodedBy`, an Employee ID).
 */
/**
 * The database narrows Sales and Collections to the rows that can match before anything is converted: the encoder,
 * the person accountable, and the date the mode uses (one day of margin each side for the Manila day). The exact
 * filters below still decide, so this only has to keep every row that could match.
 */
function prefilter(kind: "sales" | "collections", from: string, to: string, mode: TodayMode, person: Person | null, encodedBy: string, branches: string[] = []) {
  const conditions: SQL[] = [];
  // Only these branches (MAS Report, November 16, 2026), compared without spaces or capitals.
  if (branches.length) conditions.push(sql`lower(trim(coalesce(branch, ''))) in (${sql.join(branches.map((name) => sql`${name.trim().toLowerCase()}`), sql`, `)})`);
  const low = sql`(${from}::date - 1)`, high = sql`(${to}::date + 1)`;
  if (encodedBy) conditions.push(sql`encoded_by_employee_id = ${encodedBy}`);
  if (person) conditions.push(kind === "sales" ? masScope(person) : accountableScope(person));
  const created = kind === "sales" ? sql`coalesce(encoded_at, date_created)` : sql`coalesce(encoded_at, created_at)`;
  // "By date encoded" means encoded in this system. Imported old data has no encoder and carries its import date
  // (about 60,000 rows on October 1, 4 and 8, 2026), so it is left out here: before this, any range covering those days
  // read every imported row and could take minutes (October 10, 2026).
  if (mode === "encoded" && !encodedBy) conditions.push(sql`coalesce(encoded_by_employee_id, '') <> ''`);
  if (from > "2000-01-01" || mode !== "encoded") {
    if (mode === "encoded") conditions.push(sql`(${created})::date between ${low} and ${high}`);
    else if (mode === "or") conditions.push(kind === "sales" ? sql`coalesce(or_date, (date_created)::date) between ${low} and ${high}` : sql`or_date between ${low} and ${high}`);
    else conditions.push(sql`(date_remitted between ${low} and ${high} or linked_remittance_id in (select remittance_id from remittances where date_remitted between ${low} and ${high}))`);
  } else conditions.push(sql`(${created})::date <= ${high}`);
  return conditions.length ? sql.join(conditions, sql` and `) : sql`true`;
}

export async function getEntriesForRange(from: string, to: string, mode: TodayMode, { person = null, encodedBy = "", branches = [] }: { person?: Person | null; encodedBy?: string; branches?: string[] } = {}) {
  const [sales, collections, response] = await Promise.all([
    readSheetRows("Sales", prefilter("sales", from, to, mode, person, encodedBy, branches)),
    readSheetRows("Collections", prefilter("collections", from, to, mode, person, encodedBy, branches)),
    sheets.spreadsheets.values.batchGet({ spreadsheetId: GOOGLE_SHEET_ID, ranges: [PROGRAMS_RANGE], valueRenderOption: "UNFORMATTED_VALUE", dateTimeRenderOption: "FORMATTED_STRING" }),
  ]);
  const [programs] = response.data.valueRanges?.map((range) => range.values ?? []) ?? [];
  // Member names only for the members on these collections; slips and receipt photos only for these entries (November
  // 10, 2026): every slip, all columns, and every photo's details were read on each load and live refresh of Today's
  // Entries and My Entries, the largest Remittances reader in production's pg_stat_statements.
  const memberIds = [...new Set(collections.slice(1).map((row) => text(row[3])).filter(Boolean))];
  const slipIds = [...new Set([...sales.slice(1).map((row) => text(row[36])), ...collections.slice(1).map((row) => text(row[29]))].filter(Boolean))];
  const entryIds = [...sales.slice(1), ...collections.slice(1)].map((row) => text(row[0]));
  const [members, remittances, photos, cashNames, offDays] = await Promise.all([
    memberIds.length ? readSheetRows("Members", sql`member_id in (${sql.join(memberIds.map((id) => sql`${id}`), sql`, `)})`) : [[]],
    // Only what is read below: the slip's date (D), time received (AA) and rejection reason (X).
    slipIds.length ? readSheetRows("Remittances", sql`remittance_id in (${sql.join(slipIds.map((id) => sql`${id}`), sql`, `)})`, { positions: [0, 3, 23, 26] }) : [[]],
    photosForEntries(entryIds), cashMethodNames(), declaredNonWorkingDays(),
  ]);
  const programNames = new Map(programs.slice(1).map((row) => [text(row[0]), text(row[2]) || text(row[1])]));
  const memberNames = new Map(members.slice(1).map((row) => [text(row[0]), `${text(row[3])} ${text(row[2])}`.trim()]));
  const surnameFirst = (surname: unknown, first: unknown, extension: unknown) => [text(surname), [text(first), text(extension)].filter(Boolean).join(" ")].filter(Boolean).join(", ");
  const memberSurnames = new Map(members.slice(1).map((row) => [text(row[0]), surnameFirst(row[2], row[3], row[5])]));
  const slipRows = new Map(remittances.slice(1).filter((row) => text(row[0])).map((row) => [text(row[0]), row]));
  const slipStamp = (id: string) => { const row = slipRows.get(id); return row ? `${text(row[3])}${text(row[26]) ? ` ${text(row[26])}` : ""}` : ""; };
  const peso = (value: number) => value.toLocaleString("en-PH", { style: "currency", currency: "PHP" });
  const money = (value: unknown) => (text(value) === "" ? "" : peso(number(value)));
  const today = manilaNow().date;
  // no_incentive_reason was added after the sheet layout (migration 0025), so it is found by its header.
  const saleReferenceAt = sales[0]?.indexOf("payment_reference") ?? -1;
  const saleNoIncentive = sales[0]?.indexOf("no_incentive_reason") ?? -1, collectionNoIncentive = collections[0]?.indexOf("no_incentive_reason") ?? -1;
  const reasonAt = (row: unknown[], index: number) => (index >= 0 ? text(row[index]) : "");
  const collectionDifferent = collections[0]?.indexOf("different_incentive") ?? -1;
  const differentAt = (row: unknown[]) => collectionDifferent >= 0 && /^(true|yes|1)$/i.test(text(row[collectionDifferent]));
  const differentTypeAt = collections[0]?.indexOf("different_incentive_type") ?? -1, differentAmountAt = collections[0]?.indexOf("different_incentive_amount") ?? -1;
  // How the Fidelity and penalty were paid (migration 0065), by header like the columns above.
  const paidAt = (rows: unknown[][], name: string) => rows[0]?.indexOf(name) ?? -1;
  const salePaid = { fidelity: paidAt(sales, "fidelity_paid_by"), penalty: paidAt(sales, "penalty_paid_by") }, collectionPaid = { fidelity: paidAt(collections, "fidelity_paid_by"), penalty: paidAt(collections, "penalty_paid_by") };
  const differentText = (row: unknown[]) => differentAt(row) ? differentLabel(differentTypeAt >= 0 ? text(row[differentTypeAt]) : "", differentAmountAt >= 0 ? row[differentAmountAt] : 0) : "";

  type Base = Omit<DayEntry, "remittedAt" | "onRemittance" | "incentiveDeadline" | "warnings" | "photoId" | "photoIds" | "returnReason" | "cash" | "fidelityPaidBy" | "penaltyPaidBy" | "fidelityCash" | "penaltyCash"> & { fidelityOwn?: string; penaltyOwn?: string };
  const entry = ({ fidelityOwn = "", penaltyOwn = "", ...values }: Base): DayEntry => {
    const slipDate = text(slipRows.get(values.remittanceId)?.[3]).slice(0, 10);
    const fidelityPaidBy = paidByOf(fidelityOwn, values.paymentMethod), penaltyPaidBy = paidByOf(penaltyOwn, values.paymentMethod);
    return {
      ...values,
      fidelityPaidBy, penaltyPaidBy, fidelityCash: isCashMethod(fidelityPaidBy, cashNames), penaltyCash: isCashMethod(penaltyPaidBy, cashNames),
      // The office received the cash on the remittance slip's date; without a slip, the Date Remitted on the entry.
      remittedAt: values.remittanceStatus === "Returned" ? "" : slipStamp(values.remittanceId) || values.dateRemitted,
      onRemittance: !["", "Outstanding", "Returned"].includes(values.remittanceStatus),
      returnReason: values.remittanceStatus === "Returned" ? text(slipRows.get(values.remittanceId)?.[23]) : "",
      incentiveDeadline: incentiveDeadline(values.orDate, { days: offDays, branch: values.branch }),
      warnings: dateWarnings({ receiptDate: values.orDate, receiptLabel: values.kind === "New Sale" ? "application date" : "OR date", dateRemitted: values.dateRemitted, slipDate, recordedOn: values.recordedOn, today }),
      details: values.details.filter(([, value]) => value !== ""),
      photoId: photos.get(values.id)?.photoId ?? "", photoIds: photos.get(values.id)?.allPhotoIds ?? [],
      cash: isCashMethod(values.paymentMethod, cashNames),
    };
  };
  const all: DayEntry[] = [
    ...sales.slice(1).filter((row) => text(row[0])).map((row) => {
      const amount = number(row[26]), remittance = text(row[41]) === "" ? amount : number(row[41]);
      const memberName = `${text(row[7])} ${text(row[6])}`.trim(), orDate = text(row[30]).slice(0, 10) || manilaDateOf(text(row[1]));
      const dateRemitted = text(row[4]).slice(0, 10), recordedOn = manilaDateOf(text(row[1]));
      return entry({
        kind: "New Sale", id: text(row[0]), memberNumber: text(row[5]), memberName, memberSurnameFirst: surnameFirst(row[6], row[7], row[9]),
        program: programNames.get(text(row[21])) || text(row[21]), branch: text(row[2]), person: text(row[3]),
        orNumber: text(row[29]), orDate, applicationNumber: text(row[28]), notes: text(row[27]), monthOf: text(row[22]).slice(0, 7), nop: "1",
        amount, incentive: Math.max(0, round(amount - remittance)), forfeitedIncentive: number(row[43]), noIncentiveReason: reasonAt(row, saleNoIncentive),
        remittanceStatus: text(row[35]), remittanceId: text(row[36]), encodedBy: text(row[33]), encodedAt: manilaTime(text(row[34]) || text(row[1])),
        dateRemitted, recordedOn, encodedByEmployeeId: text(row[32]), remittanceAmount: remittance, fidelity: number(row[42]), penalty: number(row[38]),
        paymentMethod: text(row[23]) || "Cash", fidelityOwn: reasonAt(row, salePaid.fidelity), penaltyOwn: reasonAt(row, salePaid.penalty),
        // Same key as the remittance ledger (lib/remittance-workflow.ts), so the photo and the slip cover the same sales.
        batchId: saleBatchKey({ encodedByEmployeeId: text(row[32]), encodedAt: isoManila(text(row[34]) || text(row[1])), accountableEmployeeId: text(row[37]), branch: text(row[2]), dateRemitted }),
        details: [
          ["Sale ID", text(row[0])], ["Member", [memberName, text(row[5])].filter(Boolean).join(" · ")],
          ["Program", programNames.get(text(row[21])) || text(row[21])], ["Branch", text(row[2])], ["MAS", text(row[3])],
          ["Application no.", text(row[28])], ["Application date", showDate(orDate)], ["DOI", showDate(text(row[22]).slice(0, 10))],
          ["Date remitted", showDate(dateRemitted)], ["Payment method", [text(row[23]), reasonAt(row, saleReferenceAt) && `ref ${reasonAt(row, saleReferenceAt)}`].filter(Boolean).join(" · ")],
          ["Registration fee", /^yes$/i.test(text(row[24])) ? money(row[25]) : ""], ["Amount paid", peso(amount)],
          ["MAS incentive", peso(Math.max(0, round(amount - remittance)))], ["Company share (to remit)", peso(remittance)],
          ["Forfeited incentive", number(row[43]) ? peso(number(row[43])) : ""], ["No incentive", reasonAt(row, saleNoIncentive)],
          ["Penalty", number(row[38]) ? `${peso(number(row[38]))}${text(row[39]) ? ` · ${text(row[39])}` : ""}` : ""],
          ["Fidelity", number(row[42]) ? `${peso(number(row[42]))}${reasonAt(row, salePaid.fidelity) ? ` · paid by ${reasonAt(row, salePaid.fidelity)}` : ""}` : ""],
          ["Remittance status", text(row[35])], ["Remittance slip", text(row[36]) ? `${text(row[36])} · received ${slipStamp(text(row[36]))}` : ""],
          ["Notes", text(row[27])], ["Late-entry reason", text(row[44])],
          ["Recorded on", showDate(recordedOn)], ["Encoded by", `${text(row[33]) || "Not recorded"} · ${showDateTime(manilaTime(text(row[34]) || text(row[1])))}`],
        ],
      });
    }),
    ...collections.slice(1).filter((row) => text(row[0]) && text(row[19]).toLowerCase() === "posted").map((row) => {
      // A blank company share (imported rows) means no incentive was recorded, not that all of it was incentive.
      const amount = number(row[10]), remittance = text(row[26]) === "" ? amount : number(row[26]);
      const memberName = memberNames.get(text(row[3])) ?? "", orDate = text(row[9]).slice(0, 10);
      const dateRemitted = text(row[40]).slice(0, 10), recordedOn = manilaDateOf(text(row[20]) || text(row[24]));
      const months = text(row[11]) === text(row[12]) ? text(row[11]) : `${text(row[11])} to ${text(row[12])}`;
      const nop = text(row[13]) === text(row[14]) ? text(row[13]) : `${text(row[13])} to ${text(row[14])}`;
      return entry({
        kind: "Collection", id: text(row[0]), memberNumber: text(row[4]), memberName, memberSurnameFirst: memberSurnames.get(text(row[3])) ?? "",
        program: programNames.get(text(row[5])) || text(row[5]), branch: text(row[6]), person: text(row[32]) === "DTO" || text(row[25]) === "DTO" ? "DTO" : text(row[31]) || text(row[7]), // a DTO payment shows DTO, not the clerk or MAS (owner, October 13, 2026)
        orNumber: text(row[8]), orDate, applicationNumber: "", notes: "", monthOf: months, nop,
        amount, incentive: Math.max(0, round(amount - remittance)), forfeitedIncentive: number(row[38]), noIncentiveReason: reasonAt(row, collectionNoIncentive), differentIncentive: differentAt(row), differentIncentiveLabel: differentText(row),
        remittanceStatus: text(row[28]), remittanceId: text(row[29]), encodedBy: text(row[23]), encodedAt: manilaTime(text(row[24]) || text(row[20])),
        dateRemitted, recordedOn, encodedByEmployeeId: text(row[22]), remittanceAmount: remittance, fidelity: number(row[37]), penalty: number(row[35]),
        paymentMethod: text(row[33]) || "Cash", batchId: text(row[1]), fidelityOwn: reasonAt(row, collectionPaid.fidelity), penaltyOwn: reasonAt(row, collectionPaid.penalty),
        details: [
          ["Collection ID", text(row[0])], ["Batch", text(row[1])], ["Member", [memberName, text(row[4])].filter(Boolean).join(" · ")],
          ["Program", programNames.get(text(row[5])) || text(row[5])], ["Branch", text(row[6])], ["MAS", text(row[7])],
          ["Accountable for the cash", [text(row[31]), text(row[32])].filter(Boolean).join(" · ")], ["Collected by", text(row[25])],
          ["OR number", text(row[8])], ["OR date", showDate(orDate)], ["Date remitted", dateRemitted ? showDate(dateRemitted) : "Not recorded"],
          ["Months covered", months], ["NOP", nop], ["Amount collected", peso(amount)],
          ["Company share (to remit)", peso(remittance)], ["Incentive", peso(Math.max(0, round(amount - remittance)))],
          ["Forfeited incentive", number(row[38]) ? peso(number(row[38])) : ""], ["No incentive", reasonAt(row, collectionNoIncentive)], ["Different incentives", differentText(row).replace(/^Different incentives:? ?/, "") || (differentAt(row) ? "Yes" : "")],
          ["Penalty", number(row[35]) ? `${peso(number(row[35]))}${text(row[36]) ? ` · ${text(row[36])}` : ""}` : ""],
          ["Fidelity", number(row[37]) ? `${peso(number(row[37]))}${reasonAt(row, collectionPaid.fidelity) ? ` · paid by ${reasonAt(row, collectionPaid.fidelity)}` : ""}` : ""],
          ["Payment method", [text(row[33]), text(row[34]) && `ref ${text(row[34])}`].filter(Boolean).join(" · ")],
          ["Remittance status", text(row[28])], ["Remittance slip", text(row[29]) ? `${text(row[29])} · received ${slipStamp(text(row[29]))}` : ""],
          ["Reactivation", text(row[15]) === "Yes" ? "Yes" : ""], ["Transferred", text(row[16]) === "Yes" ? "Yes" : ""],
          ["If suspended", text(row[17])], ["Original MAS", text(row[18])], ["Late-entry reason", text(row[39])],
          ["Recorded on", showDate(recordedOn)], ["Encoded by", `${text(row[23]) || "Not recorded"} · ${showDateTime(manilaTime(text(row[24]) || text(row[20])))}`],
        ],
      });
    }),
  ];
  const dayOf = (item: DayEntry) => (mode === "encoded" ? item.encodedAt : mode === "or" ? item.orDate : item.remittedAt).slice(0, 10);
  const entries = all.filter((item) => dayOf(item) >= from && dayOf(item) <= to && (!encodedBy || item.encodedByEmployeeId === encodedBy))
    .sort((first, second) => second.encodedAt.localeCompare(first.encodedAt));
  const total = (kind: DayEntry["kind"]) => {
    const items = entries.filter((item) => item.kind === kind);
    return { count: items.length, amount: round(items.reduce((sum, item) => sum + item.amount, 0)), incentives: round(items.reduce((sum, item) => sum + item.incentive, 0)), forfeited: round(items.reduce((sum, item) => sum + item.forfeitedIncentive, 0)) };
  };
  return { entries, sales: total("New Sale"), collections: total("Collection") };
}
