import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { batchPaidBy } from "@/lib/remittance-methods";
import { accountState, COLLECTION_CHANNELS, incentiveRoleFor, monthCount, monthIndex, monthName, paymentsByEnrollment, validatePayment, validMonth, type AccountPayment } from "@/lib/account-rules";
import { commitCollections, loadAccountData, type NewCollection } from "@/lib/account-data";
import { planDeletion } from "@/lib/admin-delete";
import { clearingProblem } from "@/lib/clearing";
import { DATE_REMITTED_REASON_MIN } from "@/lib/clearing-kinds";
import { blockingDateProblem } from "@/lib/date-checks";
import { currentDb, inTransaction, schema, type Queryable, type Transaction } from "@/lib/db";
import { entryKey, personKey, recordedApplicationNumbers, recordedMembersByPerson, recordedOrNumbers } from "@/lib/duplicate-entries";
import { getEmployees } from "@/lib/employees";
import { getEncoder } from "@/lib/encoder-context";
import { storedHandoverLines } from "@/lib/handover-rules";
import { saleBatchKey } from "@/lib/entry-batches";
import { checkBackdate, DOI_TIME_MESSAGE, INCOMPLETE_APPLICATION_MESSAGE, isDoiTime, isIncompleteApplicationNumber } from "@/lib/entry-controls";
import { getBranches, getPrograms } from "@/lib/google-sheets-data";
import { addBeneficiaries, memberColumns, type MemberDetails } from "@/lib/member-records";
import { anotherPersonProblem } from "@/lib/member-identity";
import { ageOn, ageRestrictionError, isoDate } from "@/lib/program-age";
import { normalizeOrNumber, orNumberProblem } from "@/lib/or-number";
import { cashOnSpotProblem, fixedNewSaleAmount } from "@/lib/program-amount-lock";
import { createReadableId } from "@/lib/readable-id";
import { recordCorrection } from "@/lib/record-corrections";
import { loadWorkCalendar } from "@/lib/work-calendar";
import type { WorkCalendar } from "@/lib/working-days";
import { calculateRemittance, calculateSaleIncentive, differentRateOf, noIncentiveReasonOf, savedDifferentRate, tiersForBranch, withoutIncentive } from "@/lib/remittance";
import { findActivePaymentMethod } from "@/lib/remittance-methods";
import { manilaNow } from "@/lib/remittance-deadline";
import { toCents } from "@/lib/money";
import { phoneKey } from "@/lib/match-keys";
import { isHandoverVariance, openVarianceFor, setReturnedTurnover } from "@/lib/turnover-variance";

/**
 * Editing a Returned batch (owner, October 12, 2026). When the approver returns a batch (rejects its remittance slip),
 * the Entry Clerk who encoded it, or an administrator, can fix the whole batch in My Entries: the batch details (Date
 * Remitted, remittance method, reference, collected by, penalty, Fidelity) and every entry (Collections: OR number, OR
 * date, amount, months to; New Sales: application number and date, amount, notes), or remove an entry that should not
 * be there. A New Sale's details can all be corrected too (owner, October 17, 2026): the member's name, birthdate,
 * birthplace, gender, civil status, contact and address, the claimant, the program (while the account has no
 * collections) and the beneficiaries; the member's record follows. A Collection keeps its member, and can move to another
 * of the member's accounts of the same branch and MAS (owner, November 4, 2026): it takes that account's next month and
 * NOP, and the amount and incentive follow the program. A New Sales batch can also go to another MAS (owner, October 21, 2026), one cleared
 * for New Sales in the batch's branch on its Date Remitted, as when encoding; the sales, their accounts and the slip
 * made on resubmitting follow that MAS. It can also go to another branch (owner, November 11, 2026): an active branch where
 * its MAS (the same or the one chosen) works and is cleared for New Sales on the Date Remitted (another batch of theirs
 * waiting that day does not stop it: no receipt is entered again); the sales and their
 * accounts move with it and are priced with that branch's incentives. Entries keep their IDs,
 * receipt photos and encoder; the same checks as encoding apply, every change is kept in Record Corrections, and the
 * batch stays Returned until the clerk resubmits it. What else was set when encoding can be fixed too (owner, October 29,
 * 2026): ORC on a Collector batch, and per entry No incentive with its reason; Collections also Reactivation,
 * Transferred and Waiver (If Suspended). The remittance is worked out again with them, as when encoding.
 *
 * The clerk now does all this on the Collections and New Sales forms themselves (owner, November 6, 2026). On Collections
 * a collection can also go to another member of the batch's branch and MAS, and new collections can be added to the
 * batch; its Branch and MAS stay, since its cash and handover are recorded against them. An added collection joins the
 * batch as Returned, under the batch's encoder, and goes back with it on resubmitting.
 */
export type BatchKind = "New Sale" | "Collection";
const text = (value: unknown) => String(value ?? "").trim();
const round = (value: number) => toCents(value) / 100;
const day = (value: unknown) => text(value).slice(0, 10);
const manilaDate = (stamp: unknown) => (text(stamp) ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(new Date(text(stamp))) : "");

type By = { employeeId: string; isAdmin: boolean };

export type EditableBatch = {
  kind: BatchKind;
  branch: string;
  person: string;
  /** The accountable person's Employee ID. */
  personEmployeeId: string;
  /** The Manila day it was first encoded: late dates are judged from it, so fixing it later needs no new reason. */
  encodedOn: string;
  /** Collections: whose members they are, and whether it is a DTO batch. */
  memberMas?: string;
  dto?: boolean;
  /**
   * New Sales: the MAS the batch can go to (owner, October 21, 2026): active employees of the batch's branch, each with
   * whether they are cleared for New Sales on the batch's Date Remitted (only a cleared one can be saved).
   */
  masChoices?: Array<{ id: string; name: string; cleared: boolean }>;
  /** New Sales: the active branches the batch can move to (owner, November 11, 2026). */
  branchChoices?: string[];
  returnReason: string;
  dateRemitted: string;
  /** Why the Date Remitted is not the clearing day, when it was changed (owner, October 13, 2026). */
  dateRemittedReason: string;
  paymentMethod: string;
  paymentReference: string;
  collectedBy: string;
  /** Collections: ORC, outright commission (a Collector batch only). */
  orc: boolean;
  penalty: number;
  penaltyNote: string;
  fidelity: number;
  /** How the Fidelity and penalty were paid (owner, December 2, 2026; lib/payment-parts.ts): blank = same as the remittance. */
  paidBy: { fidelity: string; fidelityReference: string; penalty: string; penaltyReference: string };
  entries: Array<{
    id: string; memberNumber: string; memberName: string; program: string;
    /** Collections: the member and program it is on, for the Collections form. */
    memberId: string; programId: string;
    orNumber: string; orDate: string; amount: number; backdateReason: string;
    /** Why it earns no incentive, when marked No incentive; blank otherwise. */
    noIncentiveReason: string;
    /** New Sales: Cash on spot, the whole program paid on the sale at 20% (owner, November 26, 2026). */
    cashOnSpot?: boolean;
    // Collections
    reactivation: boolean; transferred: boolean; waiver: boolean;
    /** Collections: Different incentives ticked, with the incentive typed for it (owner, November 6 and 9, 2026). */
    differentIncentive: boolean; differentIncentiveType: "" | "fixed" | "percentage"; differentIncentiveAmount: number;
    monthFrom: string; monthTo: string; nopFrom: number; nopTo: number; basePay: number; flexible: boolean;
    /** Collections: the account it is on, and the member's accounts it may be on (itself first). */
    accountId: string; accounts: CollectionAccountChoice[];
    // New Sales
    applicationNumber: string; notes: string;
    /** New Sales: HH:MM, the time of the DOI (owner, October 19, 2026); blank on older sales. */
    doiTime: string;
    /** New Sales: everything else on the sale, editable (owner, October 17, 2026). */
    sale?: SaleDetails & { hasCollections: boolean };
  }>;
  /**
   * The Total amount remitted (owner, December 11, 2026): what the MAS handed over for the batch, the amount its next slip
   * records as received: the turnover amount of its open short or over, else the entries as saved (with Fidelity, not the
   * penalty). Not editable on a handover (its amount is the handover's), with `note` saying why.
   */
  remitted: { amount: number; editable: boolean; note: string };
  /** New Sales: the active programs the sale may move to, with how their amount works. */
  programs?: Array<{ id: string; name: string; rate: number; amount: number; flexible: boolean; amountEditable: boolean }>;
};

/** A member's account a returned collection may be on: where it would start, and what it pays a month. */
export type CollectionAccountChoice = { id: string; program: string; minimum: number; monthly: number; flexible: boolean; nextMonth: string; nextNop: number };

export type SaleBeneficiary = { surname: string; firstName: string; middleName: string; birthdate: string; relationship: string };
export type SaleDetails = {
  surname: string; firstName: string; middleName: string; nameExtension: string; birthdate: string; birthplace: string;
  gender: string; civilStatus: string; contactNumber: string; address: string;
  claimantName: string; claimantContact: string; claimantSameAddress: boolean; claimantAddress: string;
  programId: string; beneficiaries: SaleBeneficiary[];
};

const { sales, collections, members, programs, remittances, member_programs: memberPrograms, beneficiaries } = schema;

/** The Returned entries `ids` name, checked to be one whole batch the user may edit. */
async function returnedBatch(ids: string[], by: By, db = currentDb()) {
  const unique = [...new Set(ids.map(text).filter(Boolean))];
  if (!unique.length) throw new Error("Choose the returned batch to edit.");
  const [saleRows, collectionRows] = await Promise.all([
    db.select().from(sales).where(inArray(sales.sale_id, unique)).orderBy(asc(sales.row_seq)),
    db.select().from(collections).where(inArray(collections.collection_id, unique)).orderBy(asc(collections.row_seq)),
  ]);
  if (saleRows.length && collectionRows.length) throw new Error("A batch is either New Sales or Collections.");
  const rows = saleRows.length ? saleRows : collectionRows;
  if (rows.length !== unique.length) throw new Error("Some entries of this batch were not found. Refresh My Entries.");
  if (rows.some((row) => row.remittance_status !== "Returned")) throw new Error("Only a batch the approver returned can be edited.");
  if (!by.isAdmin && rows.some((row) => row.encoded_by_employee_id !== by.employeeId)) throw new Error("You can edit only batches you encoded.");
  if (saleRows.length) {
    const key = (row: (typeof saleRows)[number]) => saleBatchKey({ encodedByEmployeeId: text(row.encoded_by_employee_id), encodedAt: text(row.encoded_at || row.date_created), accountableEmployeeId: text(row.accountable_employee_id), branch: text(row.branch), dateRemitted: day(row.date_remitted) });
    if (new Set(saleRows.map(key)).size !== 1) throw new Error("These New Sales are not one batch.");
    return { kind: "New Sale" as const, sales: saleRows, collections: [] as typeof collectionRows };
  }
  const batchIds = new Set(collectionRows.map((row) => row.collection_batch_id));
  if (batchIds.size !== 1) throw new Error("These collections are not one batch.");
  // The whole returned batch is edited together.
  const rest = await db.select({ id: collections.collection_id }).from(collections)
    .where(and(eq(collections.collection_batch_id, [...batchIds][0]), eq(collections.remittance_status, "Returned"), eq(collections.status, "Posted")));
  if (rest.some((row) => !unique.includes(row.id))) throw new Error("Open the whole returned batch to edit it. Refresh My Entries.");
  return { kind: "Collection" as const, sales: [] as typeof saleRows, collections: collectionRows };
}

async function returnReason(remittanceId: string | null) {
  if (!remittanceId) return "";
  const [row] = await currentDb().select({ reason: remittances.rejection_reason }).from(remittances).where(eq(remittances.remittance_id, remittanceId));
  return text(row?.reason);
}

type MoneyRow = { remittance_amount: unknown; fidelity_amount: unknown; clearing_id: string | null; amount_paid?: unknown };
/** The entries' remittance with Fidelity (no penalty), as a slip expects: a New Sale with no remittance saved is its amount paid. */
const entriesTotal = (rows: MoneyRow[]) => round(rows.reduce((sum, row) => sum + Number(row.remittance_amount ?? row.amount_paid ?? 0) + Number(row.fidelity_amount ?? 0), 0));
const HANDOVER_REMITTED = "This batch was saved under a MAS handover, so its total amount remitted is the handover's. Ask an administrator to correct the handover.";

/** The batch's Total amount remitted, and whether the clerk may change it here (see EditableBatch.remitted). */
async function remittedOf(rows: MoneyRow[], ids: string[], db: Queryable = currentDb()) {
  const variance = await openVarianceFor(ids, db);
  const amount = variance ? variance.controlTotal : entriesTotal(rows);
  const clearingIds = [...new Set(rows.map((row) => text(row.clearing_id)).filter(Boolean))];
  const handovers = clearingIds.length ? await db.select({ lines: schema.clearings.handover_lines }).from(schema.clearings).where(inArray(schema.clearings.clearing_id, clearingIds)) : [];
  const onHandover = (variance && isHandoverVariance(variance.note)) || handovers.some((row) => storedHandoverLines(row.lines).length > 0);
  return { amount, editable: !onHandover, note: onHandover ? HANDOVER_REMITTED : "" };
}

/** What the editor shows for a Returned batch. */
/** `branch` (New Sales): list the MAS choices of that branch instead, when the clerk picks another branch for the batch. */
export async function getReturnedBatch(ids: string[], by: By, branch = ""): Promise<EditableBatch> {
  const batch = await returnedBatch(ids, by);
  const db = currentDb();
  const blank = { memberId: "", programId: "", monthFrom: "", monthTo: "", nopFrom: 0, nopTo: 0, basePay: 0, flexible: false, accountId: "", accounts: [] as CollectionAccountChoice[], applicationNumber: "", notes: "", doiTime: "", reactivation: false, transferred: false, waiver: false, differentIncentive: false, differentIncentiveType: "" as "" | "fixed" | "percentage", differentIncentiveAmount: 0 };
  if (batch.kind === "New Sale") {
    const rows = batch.sales;
    const programRows = await db.select({ id: programs.program_id, name: programs.program_name, code: programs.program_code }).from(programs).where(inArray(programs.program_id, [...new Set(rows.map((row) => row.program_id))]));
    const programName = new Map(programRows.map((row) => [row.id, text(row.code) || text(row.name)]));
    const first = rows[0];
    const [programList, beneficiaryRows, accounts] = await Promise.all([
      getPrograms(),
      db.select().from(beneficiaries).where(inArray(beneficiaries.sale_id, rows.map((row) => row.sale_id))).orderBy(asc(beneficiaries.row_seq)),
      db.select({ memberNumber: memberPrograms.member_number, programId: memberPrograms.program_id, paid: sql<number>`(select count(*)::int from collections c where c.enrollment_id = ${memberPrograms.enrollment_id})` })
        .from(memberPrograms).where(inArray(memberPrograms.member_number, [...new Set(rows.map((row) => text(row.member_number)))])),
    ]);
    const details = (row: (typeof rows)[number]): SaleDetails & { hasCollections: boolean } => ({
      ...saleDetailsOf(row, beneficiaryRows.filter((item) => item.sale_id === row.sale_id).map(beneficiaryOf)),
      hasCollections: accounts.some((account) => text(account.memberNumber) === text(row.member_number) && account.programId === row.program_id && Number(account.paid) > 0),
    });
    return {
      programs: programList.filter((program) => program.status === "active" || rows.some((row) => row.program_id === program.id))
        .map((program) => ({ id: program.id, name: program.name, rate: Number(program.basePay) || 0, amount: fixedNewSaleAmount(program), flexible: Boolean(program.flexible), amountEditable: Boolean(program.newSaleAmountEditable) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      masChoices: await masChoices(text(branch) || text(first.branch), day(first.date_remitted), text(first.accountable_employee_id)),
      branchChoices: (await getBranches()).filter((item) => item.status === "active" || entryKey(item.name) === entryKey(first.branch)).map((item) => item.name).sort((a, b) => a.localeCompare(b)),
      remitted: await remittedOf(rows, rows.map((row) => row.sale_id), db),
      encodedOn: manilaDate(first.encoded_at), kind: "New Sale", branch: text(first.branch), person: text(first.mas), personEmployeeId: text(first.accountable_employee_id), returnReason: await returnReason(first.linked_remittance_id),
      dateRemitted: day(first.date_remitted), dateRemittedReason: text(first.date_remitted_reason), paymentMethod: text(first.payment_method) || "Cash", paymentReference: text(first.payment_reference), collectedBy: "", orc: false,
      penalty: rows.reduce((sum, row) => sum + Number(row.penalty_amount ?? 0), 0), penaltyNote: rows.map((row) => text(row.penalty_note)).find(Boolean) ?? "",
      fidelity: rows.reduce((sum, row) => sum + Number(row.fidelity_amount ?? 0), 0),
      paidBy: { fidelity: rows.map((row) => text(row.fidelity_paid_by)).find(Boolean) ?? "", fidelityReference: rows.map((row) => text(row.fidelity_reference)).find(Boolean) ?? "", penalty: rows.map((row) => text(row.penalty_paid_by)).find(Boolean) ?? "", penaltyReference: rows.map((row) => text(row.penalty_reference)).find(Boolean) ?? "" },
      entries: rows.map((row) => ({
        ...blank, id: row.sale_id, memberNumber: text(row.member_number), memberName: `${text(row.first_name)} ${text(row.surname)}`.trim(), program: programName.get(row.program_id) ?? row.program_id,
        orNumber: "", orDate: day(row.or_date), amount: Number(row.amount_paid ?? 0), backdateReason: text(row.backdate_reason), noIncentiveReason: text(row.no_incentive_reason), cashOnSpot: row.cash_on_spot === true,
        applicationNumber: text(row.application_no), notes: text(row.notes), doiTime: text(row.doi_time).slice(0, 5), sale: details(row),
      })),
    };
  }
  const rows = batch.collections;
  const accounts = await db.select({ id: memberPrograms.enrollment_id, surname: members.surname, firstName: members.first_name, program: programs.program_code, programName: programs.program_name, basePay: programs.base_pay, flexible: programs.flexible })
    .from(memberPrograms).innerJoin(members, eq(members.member_id, memberPrograms.member_id)).innerJoin(programs, eq(programs.program_id, memberPrograms.program_id))
    .where(inArray(memberPrograms.enrollment_id, [...new Set(rows.map((row) => row.enrollment_id))]));
  const account = new Map(accounts.map((row) => [row.id, row]));
  const first = rows[0];
  // The members' accounts, for moving a collection to the right program.
  const owned = await db.select({ id: memberPrograms.enrollment_id }).from(memberPrograms).where(inArray(memberPrograms.member_id, [...new Set(rows.map((row) => row.member_id))]));
  const choices = await loadAccountData({ enrollmentIds: owned.map((row) => row.id) }, db);
  const paid = paymentsByEnrollment(choices.payments);
  const choice = (item: (typeof choices.accounts)[number]): CollectionAccountChoice | null => {
    try {
      const state = accountState(item, paid.get(item.id) ?? []);
      return state.status === "Fully Paid" || state.status === "Forfeited" ? null : { id: item.id, program: item.programName, minimum: item.basePay, monthly: state.monthlyAmount, flexible: Boolean(item.flexible), nextMonth: state.nextMonth, nextNop: state.nextNop };
    } catch { return null; }
  };
  const accountsFor = (row: (typeof rows)[number]) => {
    const own = choices.accounts.find((item) => item.id === row.enrollment_id);
    if (!own) return [];
    const others = choices.accounts.filter((item) => item.id !== own.id && item.memberId === own.memberId && sameAccountOwner(item, own)).map(choice).filter((item) => item !== null);
    return others.length ? [{ id: own.id, program: own.programName, minimum: own.basePay, monthly: own.basePay, flexible: Boolean(own.flexible), nextMonth: text(row.month_from).slice(0, 7), nextNop: row.nop_from ?? 0 }, ...others] : [];
  };
  return {
    kind: "Collection", branch: text(first.branch), person: text(first.accountable_name) || text(first.mas), personEmployeeId: text(first.accountable_employee_id), returnReason: await returnReason(first.linked_remittance_id),
    encodedOn: manilaDate(first.encoded_at), memberMas: text(first.mas), dto: text(first.accountable_role) === "DTO", remitted: await remittedOf(rows, rows.map((row) => row.collection_id), db),
    dateRemitted: day(first.date_remitted), dateRemittedReason: text(first.date_remitted_reason), paymentMethod: text(first.remittance_method) || "Cash", paymentReference: text(first.payment_reference), collectedBy: text(first.collected_by_role) || "MAS",
    orc: text(first.collected_by_role) === "Collector" && rows.some(orcOf),
    penalty: rows.reduce((sum, row) => sum + Number(row.penalty_amount ?? 0), 0), penaltyNote: rows.map((row) => text(row.penalty_note)).find(Boolean) ?? "",
    fidelity: rows.reduce((sum, row) => sum + Number(row.fidelity_amount ?? 0), 0),
    paidBy: { fidelity: rows.map((row) => text(row.fidelity_paid_by)).find(Boolean) ?? "", fidelityReference: rows.map((row) => text(row.fidelity_reference)).find(Boolean) ?? "", penalty: rows.map((row) => text(row.penalty_paid_by)).find(Boolean) ?? "", penaltyReference: rows.map((row) => text(row.penalty_reference)).find(Boolean) ?? "" },
    entries: rows.map((row) => {
      const info = account.get(row.enrollment_id);
      return {
        ...blank, id: row.collection_id, memberNumber: text(row.member_number), memberName: info ? `${text(info.firstName)} ${text(info.surname)}`.trim() : "",
        program: text(info?.program) || text(info?.programName), orNumber: text(row.or_number), orDate: day(row.or_date), amount: Number(row.amount_collected), backdateReason: text(row.backdate_reason),
        noIncentiveReason: text(row.no_incentive_reason), reactivation: row.reactivation === true, transferred: row.transferred === true, waiver: text(row.suspended) === "Waiver",
        memberId: text(row.member_id), programId: text(row.program_id),
        differentIncentive: row.different_incentive, differentIncentiveType: row.different_incentive_type === "fixed" || row.different_incentive_type === "percentage" ? row.different_incentive_type : "", differentIncentiveAmount: Number(row.different_incentive_amount ?? 0),
        monthFrom: text(row.month_from).slice(0, 7), monthTo: text(row.month_to).slice(0, 7), nopFrom: row.nop_from ?? 0, nopTo: row.nop_to ?? 0,
        basePay: Number(info?.basePay ?? 0), flexible: Boolean(info?.flexible), accountId: row.enrollment_id, accounts: accountsFor(row),
      };
    }),
  };
}

/** Accounts a collection can move between: the same branch and MAS, as a batch is cleared for one MAS of one branch. */
const sameAccountOwner = (a: { branch: string; mas: string }, b: { branch: string; mas: string }) => entryKey(a.branch) === entryKey(b.branch) && entryKey(a.mas) === entryKey(b.mas);

type EntryInput = {
  id: string; remove?: boolean; orNumber?: string; orDate?: string; amount?: number; monthTo?: string; backdateReason?: string; applicationNumber?: string; notes?: string; doiTime?: string; sale?: Partial<SaleDetails>;
  /** Left out: as encoded. */
  noIncentive?: boolean; noIncentiveReason?: string; reactivation?: boolean; transferred?: boolean; waiver?: boolean;
  /** New Sales: Cash on spot. Left out: as encoded. */
  cashOnSpot?: boolean;
  /** Different incentives and the incentive typed for it. Left out: as encoded. */
  differentIncentive?: boolean; differentIncentiveType?: string; differentIncentiveAmount?: number;
  /** Collections: another account of the member, for the `months` the receipt covers there. Left out: where it is. */
  accountId?: string; months?: number;
};
/** ORC as saved: the remittance breakdown of a Collector batch's entry says so (it is set per batch). */
const orcOf = (row: { remittance_breakdown: unknown }) => Array.isArray(row.remittance_breakdown) && (row.remittance_breakdown as Array<{ orc?: boolean }>).some((item) => item?.orc === true);
/** A collection added to a Returned batch on the Collections form (owner, November 6, 2026). */
export type AddedCollection = {
  accountId: string; orNumber: string; orDate: string; amount: number; monthFrom: string; monthTo: string; nopFrom: number; nopTo: number;
  backdateReason?: string; reactivation?: boolean; transferred?: boolean; waiver?: boolean; noIncentive?: boolean; noIncentiveReason?: string; differentIncentive?: boolean; differentIncentiveType?: string; differentIncentiveAmount?: number;
};
/** The No incentive reason an entry ends up with: the edited one, or as encoded. */
function noIncentiveAfter(change: EntryInput, saved: unknown, label: string) {
  if (change.noIncentive === undefined) return text(saved);
  return noIncentiveReasonOf(change.noIncentive, change.noIncentiveReason, label);
}
export type BatchEditInput = {
  ids: string[];
  /** New Sales: the MAS the batch goes to; blank or the same keeps it. */
  masEmployeeId?: string;
  /** New Sales: the branch the batch goes to (November 11, 2026); blank or the same keeps it. */
  branch?: string;
  dateRemitted: string; dateRemittedReason?: string; paymentMethod: string; paymentReference?: string; collectedBy?: string;
  /** Collections: ORC (a Collector batch only); left out, as encoded. */
  orc?: boolean;
  penalty?: number; penaltyNote?: string; fidelity?: number;
  fidelityPaidBy?: string; fidelityReference?: string; penaltyPaidBy?: string; penaltyReference?: string;
  entries: EntryInput[];
  /** Collections: new entries for the batch. */
  added?: AddedCollection[];
  /** The Total amount remitted, sent only when the clerk changed it (owner, December 11, 2026); left out, as it is. */
  remittedTotal?: number | string;
  note?: string;
};

/** Saves the edited Returned batch. Returns what changed, for the message, and the IDs of any collections added. */
export async function saveReturnedBatch(input: BatchEditInput, by: By) {
  const batch = await returnedBatch(input.ids, by);
  const today = manilaNow().date;
  const dateRemitted = day(input.dateRemitted);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateRemitted)) throw new Error("Enter the Date Remitted.");
  const method = await findActivePaymentMethod(input.paymentMethod);
  const penalty = round(Number(input.penalty) || 0), penaltyNote = text(input.penaltyNote), fidelity = round(Number(input.fidelity) || 0);
  if (!Number.isFinite(penalty) || penalty < 0) throw new Error("The penalty must be zero or a positive amount.");
  if (penalty > 0 && penaltyNote.length < 3) throw new Error("Explain what the penalty is for (at least 3 characters).");
  if (penaltyNote.length > 300) throw new Error("The penalty note must be 300 characters or fewer.");
  if (!Number.isFinite(fidelity) || fidelity < 0) throw new Error("Fidelity must be zero or a positive amount.");
  // Paid by (owner, December 2, 2026): checked like a new batch; the report and the carried cash follow it.
  const paid = await batchPaidBy(input as unknown as Record<string, unknown>, { method, reference: text(input.paymentReference), remittance: 0, fidelity, penalty, handover: false });
  const paidColumns = { fidelity_paid_by: paid.fidelityPaidBy || null, fidelity_reference: paid.fidelityReference || null, penalty_paid_by: paid.penaltyPaidBy || null, penalty_reference: paid.penaltyReference || null };
  const changes = new Map(input.entries.map((entry) => [text(entry.id), entry]));
  const rows = batch.kind === "New Sale" ? batch.sales : batch.collections;
  const idOf = (row: (typeof rows)[number]) => ("sale_id" in row ? row.sale_id : row.collection_id);
  const kept = rows.filter((row) => !changes.get(idOf(row))?.remove);
  const removed = rows.filter((row) => changes.get(idOf(row))?.remove);
  const added = batch.kind === "Collection" ? input.added ?? [] : [];
  if (!kept.length && !added.length) throw new Error("Keep at least one entry. To drop the whole batch, ask an administrator to delete it.");
  const addedIds: string[] = [];
  const reason = `Fixed after the approver returned the batch${text(input.note) ? `: ${text(input.note).slice(0, 250)}` : ""}`;
  // Late dates are judged against the day the batch was first encoded, so fixing it later needs no new reason.
  const encodedOn = manilaDate(rows[0].encoded_at) || today;
  const first = rows[0];
  // Another branch for a New Sales batch (owner, November 11, 2026): an active one, where its MAS works, cleared as below.
  const allBranches = await getBranches();
  const requestedBranch = batch.kind === "New Sale" ? text(input.branch) : "";
  const movedBranch = requestedBranch && entryKey(requestedBranch) !== entryKey(first.branch) ? allBranches.find((item) => item.status === "active" && entryKey(item.name) === entryKey(requestedBranch)) ?? null : null;
  if (requestedBranch && entryKey(requestedBranch) !== entryKey(first.branch) && !movedBranch) throw new Error(`Choose an active branch; ${requestedBranch} is not one.`);
  const branchName = movedBranch?.name ?? text(first.branch);
  // Another MAS for a New Sales batch (owner, October 21, 2026): an active employee of the branch, cleared as below.
  const masId = batch.kind === "New Sale" ? text(input.masEmployeeId) : "";
  const newMas = masId && masId !== text(first.accountable_employee_id) ? await branchEmployee(masId, branchName) : null;
  // Moved with the same MAS: they must work in that branch too.
  if (movedBranch && !newMas) await branchEmployee(text(first.accountable_employee_id), branchName);
  const accountableId = newMas?.id ?? text(first.accountable_employee_id);
  const accountableName = newMas?.name ?? ("accountable_name" in first ? text(first.accountable_name) || text(first.mas) : text(first.mas));
  // A changed Date Remitted needs a clearing that covers it and the reason it was changed (owner, October 13, 2026);
  // otherwise each row keeps the reason it has.
  let dateRemittedReason: string | null = null;
  // A DTO batch (paid at the office, the receiving clerk accountable) has no clearing to check.
  const dtoBatch = "accountable_role" in first && text(first.accountable_role) === "DTO";
  if (dateRemitted !== day(first.date_remitted) || newMas || movedBranch) {
    if (dtoBatch && dateRemitted > today) throw new Error("The Date Remitted cannot be in the future.");
    const notCleared = dtoBatch ? "" : await clearingProblem(accountableId, accountableName, branchName, dateRemitted, batch.kind === "New Sale" ? "New Sales" : "Collections");
    if (notCleared) throw new Error(notCleared);
  }
  // No double-entry check here (owner, November 11, 2026): moving a returned batch to another MAS or branch enters no
  // receipt again (each sale keeps its application number), so another batch of that MAS waiting that day is fine.
  if (dateRemitted !== day(first.date_remitted)) {
    dateRemittedReason = text(input.dateRemittedReason).slice(0, 300);
    if (dateRemittedReason.length < DATE_REMITTED_REASON_MIN) throw new Error("Enter the reason the Date Remitted was changed.");
  }
  // The Total amount remitted, when the clerk changed it (owner, December 11, 2026): checked before anything is saved.
  let remitted: { before: number; typed: number } | null = null;
  if (input.remittedTotal !== undefined && input.remittedTotal !== null && String(input.remittedTotal).trim() !== "") {
    const typed = Number(input.remittedTotal);
    if (!Number.isFinite(typed) || typed <= 0) throw new Error("Enter the total amount remitted: what the MAS handed over for this batch.");
    const now = await remittedOf(rows, rows.map(idOf));
    if (toCents(typed) !== toCents(now.amount)) {
      if (!now.editable) throw new Error(now.note);
      // Its short or over is in the report of the day the batch was encoded: not once the audit approved that report.
      const { reportLockProblem } = await import("@/lib/daily-audit");
      const lock = await reportLockProblem(text(first.encoded_by_employee_id), encodedOn);
      if (lock) throw new Error(lock);
      remitted = { before: now.amount, typed: round(typed) };
    }
  }
  const branch = allBranches.find((item) => item.name.trim().toLowerCase() === branchName.toLowerCase());
  const corrections: Array<{ module: string; id: string; before: unknown; after: unknown }> = [];
  const calendar = await loadWorkCalendar(branchName);

  await inTransaction(async (tx) => {
    // Removed entries leave the rejected slip first, so the usual delete takes them with what belongs to them.
    for (const row of removed) {
      const id = idOf(row);
      const kind = batch.kind === "New Sale" ? "sale" : "collection";
      const plan = await planDeletion(kind, id, tx);
      if (kind === "sale" && plan.ids.collections.length) throw new Error(`${row.member_number}: this account already has collections, so its New Sale cannot be removed here. Ask an administrator.`);
      await removeEntry(tx, kind, id, plan);
      corrections.push({ module: `Delete ${kind}`, id, before: { title: plan.title, deleted: plan.effects }, after: { deleted: true } });
    }
    if (batch.kind === "New Sale") await saveSales(tx, kept as typeof batch.sales, changes, { calendar, dateRemitted, dateRemittedReason, method: method.name, penalty, penaltyNote, fidelity, paidColumns, encodedOn, today, branchId: branch?.id ?? "", corrections, mas: newMas, branch: movedBranch?.name ?? null });
    else await saveCollections(tx, kept as typeof batch.collections, changes, { calendar, dateRemitted, dateRemittedReason, method: method.name, reference: text(input.paymentReference), collectedBy: text(input.collectedBy), added, addedIds, first: batch.collections[0], orc: input.orc, penalty, penaltyNote, fidelity, paidColumns, encodedOn, today, branchId: branch?.id ?? "", corrections });
    // The Total amount remitted changed: the batch's short or over follows it, against the entries as now saved.
    if (remitted) {
      const ids = [...kept.map(idOf), ...addedIds];
      const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
      const result = await tx.execute(batch.kind === "New Sale"
        ? sql`select coalesce(sum(coalesce(remittance_amount, amount_paid, 0) + coalesce(fidelity_amount, 0)), 0)::float8 as total from sales where sale_id in (${list})`
        : sql`select coalesce(sum(coalesce(remittance_amount, 0) + coalesce(fidelity_amount, 0)), 0)::float8 as total from collections where collection_id in (${list})`);
      const [sum] = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ total: number }>;
      const entriesNow = round(Number(sum?.total ?? 0));
      const peso = (value: number) => value.toLocaleString("en-PH", { style: "currency", currency: "PHP" });
      const variance = await setReturnedTurnover(tx, {
        entryIds: ids, kind: batch.kind === "New Sale" ? "New Sales" : "Collections", branch: branchName, mas: accountableName, accountableEmployeeId: accountableId, dateRemitted,
        encodedBy: { userId: text(first.encoded_by_user_id), employeeId: text(first.encoded_by_employee_id), name: text(first.encoded_by_name), at: text(first.encoded_at) },
        controlTotal: remitted.typed, systemTotal: entriesNow, note: `Total amount remitted ${peso(remitted.before)} → ${peso(remitted.typed)} on the returned batch, by ${getEncoder().name}`,
      });
      corrections.push({ module: "Total amount remitted", id: ids[0], before: { totalRemitted: remitted.before }, after: { totalRemitted: remitted.typed, entries: entriesNow, variance } });
    }
    // Off its handover now, paid by bank or e-wallet (owner, December 3, 2026: BARRIENTOS, RUTCHELYN's ALACRE batch left
    // its handover with a new Date Remitted and was never in Bank Deposits): its own non-cash record, unless one already
    // names the batch (the handover's, lib/mas-handover.ts settleHandover).
    if (first.clearing_id && !method.isCash) {
      const batchId = "collection_batch_id" in first ? text(first.collection_batch_id) : text(first.sale_id);
      const ids = batch.kind === "New Sale" ? (kept as typeof batch.sales).map((row) => row.sale_id) : [...kept.map(idOf), ...addedIds];
      const result = await tx.execute(sql`select
          (select count(*) from ${batch.kind === "New Sale" ? sql`sales` : sql`collections`} where ${batch.kind === "New Sale" ? sql`sale_id` : sql`collection_id`} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}) and clearing_id is not null)::int as still,
          (select coalesce(sum(coalesce(remittance_amount, 0) + coalesce(fidelity_amount, 0) + coalesce(penalty_amount, 0)), 0) from ${batch.kind === "New Sale" ? sql`sales` : sql`collections`} where ${batch.kind === "New Sale" ? sql`sale_id` : sql`collection_id`} in (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}))::float8 as amount,
          (select count(*) from bank_deposits where coalesce(status, '') <> 'Voided' and remarks like ${`%${batchId}%`})::int as recorded`);
      const [state] = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ still: number; amount: number; recorded: number }>;
      if (state && !Number(state.still) && !Number(state.recorded) && Number(state.amount) > 0) {
        const { recordBatchTransfer } = await import("@/lib/clerk-cash");
        await recordBatchTransfer({ kind: batch.kind === "New Sale" ? "New Sales" : "Collections", branch: branchName, mas: accountableName, method: method.name, reference: text(input.paymentReference), amount: Number(state.amount), entryIds: batch.kind === "New Sale" ? ids : [batchId] });
      }
    }
  });
  // The saved batch stands even if the correction log cannot be written; the Audit Log has every change as well.
  for (const change of corrections) await recordCorrection(change.module, change.id, reason, change.before, change.after).catch(() => {});
  const edited = corrections.filter((change) => !change.module.startsWith("Delete") && change.module !== "Total amount remitted").length - addedIds.length;
  const message = `Saved: ${edited} entr${edited === 1 ? "y" : "ies"} changed${addedIds.length ? `, ${addedIds.length} added` : ""}${removed.length ? `, ${removed.length} removed` : ""}${newMas ? `; the batch now goes to ${newMas.name}` : ""}${movedBranch ? `; it is now in ${movedBranch.name}` : ""}${remitted ? `; total amount remitted ${remitted.before.toLocaleString("en-PH", { style: "currency", currency: "PHP" })} → ${remitted.typed.toLocaleString("en-PH", { style: "currency", currency: "PHP" })}` : ""}. The batch stays Returned; press Resubmit batch when it is right.`;
  return { message, addedIds };
}

/** An active employee assigned to the branch, for a New Sales batch moved to another MAS. */
async function branchEmployee(employeeId: string, branchName: string) {
  const [employees, branches] = await Promise.all([getEmployees(), getBranches()]);
  const branch = branches.find((item) => item.name.trim().toLowerCase() === branchName.toLowerCase());
  const employee = employees.find((item) => item.id === employeeId);
  if (!employee || employee.status.toLowerCase() !== "active" || !branch || !employee.branchIds.includes(branch.id)) throw new Error(`Choose an active MAS of ${branchName}.`);
  return { id: employee.id, name: employee.name };
}

/** The MAS a returned New Sales batch can go to: active employees of the branch, and whether each is cleared that day. */
async function masChoices(branchName: string, dateRemitted: string, currentId: string) {
  const [employees, branches] = await Promise.all([getEmployees(), getBranches()]);
  const branch = branches.find((item) => item.name.trim().toLowerCase() === branchName.toLowerCase());
  const staff = employees.filter((item) => item.status.toLowerCase() === "active" && branch && item.branchIds.includes(branch.id));
  const choices = await Promise.all(staff.map(async (employee) => ({ id: employee.id, name: employee.name,
    cleared: employee.id === currentId || !(await clearingProblem(employee.id, employee.name, branchName, dateRemitted, "New Sales")) })));
  return choices.sort((a, b) => Number(b.cleared) - Number(a.cleared) || a.name.localeCompare(b.name));
}

async function removeEntry(tx: Transaction, kind: "sale" | "collection", id: string, plan: Awaited<ReturnType<typeof planDeletion>>) {
  const { members: memberIds, enrollments, sales: saleIds, collections: collectionIds } = plan.ids;
  const list = (values: string[]) => (values.length ? sql.join(values.map((value) => sql`${value}`), sql`, `) : sql`null`);
  if (kind === "collection") {
    await tx.execute(sql`delete from remittance_collections where collection_id = ${id}`);
    await tx.execute(sql`delete from fidelity where collection_id = ${id}`);
  }
  await tx.execute(sql`delete from beneficiaries where sale_id in (${list(saleIds)}) or member_id in (${list(memberIds)})`);
  await tx.execute(sql`delete from member_transfers where enrollment_id in (${list(enrollments)}) or member_id in (${list(memberIds)})`);
  await tx.execute(sql`delete from collections where collection_id in (${list(collectionIds)})`);
  await tx.execute(sql`delete from sales where sale_id in (${list(saleIds)})`);
  await tx.execute(sql`delete from member_programs where enrollment_id in (${list(enrollments)})`);
  await tx.execute(sql`delete from members where member_id in (${list(memberIds)})`);
  const entryIds = [...collectionIds, ...saleIds];
  await tx.execute(sql`delete from copy_exceptions where record_id in (${list([...entryIds, ...enrollments, ...memberIds])})`);
  // Receipt photos list the entries they show; a photo left with none is removed.
  const photos = await tx.execute(sql`select photo_id, entry_ids from receipt_photos where string_to_array(replace(coalesce(entry_ids, ''), ' ', ''), ',') && array[${list(entryIds)}]::text[]`);
  for (const photo of (Array.isArray(photos) ? photos : (photos as { rows?: unknown[] }).rows ?? []) as Array<{ photo_id: string; entry_ids: string }>) {
    const remaining = text(photo.entry_ids).split(",").map(text).filter((entry) => entry && !entryIds.includes(entry));
    if (remaining.length) await tx.execute(sql`update receipt_photos set entry_ids = ${remaining.join(",")} where photo_id = ${photo.photo_id}`);
    else await tx.execute(sql`delete from receipt_photos where photo_id = ${photo.photo_id}`);
  }
}

type Common = { mas?: { id: string; name: string } | null; branch?: string | null; calendar: WorkCalendar; dateRemitted: string; dateRemittedReason: string | null; method: string; penalty: number; penaltyNote: string; fidelity: number; paidColumns: Record<string, string | null>; encodedOn: string; today: string; branchId: string; corrections: Array<{ module: string; id: string; before: unknown; after: unknown }> };

type SaleRow = typeof sales.$inferSelect;
const beneficiaryOf = (item: typeof beneficiaries.$inferSelect): SaleBeneficiary => ({ surname: text(item.surname), firstName: text(item.first_name), middleName: text(item.middle_name), birthdate: isoDate(item.birthdate), relationship: text(item.relationship) });

/** The details a New Sale was saved with, as the editor shows them. */
function saleDetailsOf(row: SaleRow, saleBeneficiaries: SaleBeneficiary[]): SaleDetails {
  return {
    surname: text(row.surname), firstName: text(row.first_name), middleName: text(row.middle_name), nameExtension: text(row.name_extension), birthdate: isoDate(row.birthdate),
    birthplace: text(row.birthplace), gender: text(row.gender), civilStatus: text(row.civil_status), contactNumber: text(row.member_contact), address: text(row.address),
    claimantName: text(row.claimant_name), claimantContact: text(row.claimant_contact), claimantSameAddress: Boolean(row.claimant_same_address), claimantAddress: text(row.claimant_address),
    programId: row.program_id, beneficiaries: saleBeneficiaries,
  };
}

/** The edited details with the clerk's values cleaned up; anything not sent keeps what the sale has. */
function editedDetails(current: SaleDetails, given: Partial<SaleDetails> | undefined): SaleDetails {
  if (!given) return current;
  const pick = (key: Exclude<keyof SaleDetails, "claimantSameAddress" | "beneficiaries">) => (given[key] === undefined ? current[key] : text(given[key]));
  const next: SaleDetails = {
    surname: pick("surname"), firstName: pick("firstName"), middleName: pick("middleName"), nameExtension: pick("nameExtension"), birthdate: pick("birthdate"),
    birthplace: pick("birthplace"), gender: pick("gender"), civilStatus: pick("civilStatus"), contactNumber: pick("contactNumber"), address: pick("address"),
    claimantName: pick("claimantName"), claimantContact: pick("claimantContact"), claimantSameAddress: given.claimantSameAddress ?? current.claimantSameAddress, claimantAddress: pick("claimantAddress"),
    programId: pick("programId"),
    beneficiaries: given.beneficiaries === undefined ? current.beneficiaries : given.beneficiaries.map((item) => ({ surname: text(item.surname), firstName: text(item.firstName), middleName: text(item.middleName), birthdate: text(item.birthdate), relationship: text(item.relationship) })),
  };
  if (next.claimantSameAddress) next.claimantAddress = next.address;
  return next;
}

const memberDetailsOf = (details: SaleDetails, today: string): MemberDetails => ({
  surname: details.surname, firstName: details.firstName, middleName: details.middleName, nameExtension: details.nameExtension, birthdate: details.birthdate, birthplace: details.birthplace,
  gender: details.gender, age: details.birthdate ? String(ageOn(details.birthdate, today) ?? "") : "", civilStatus: details.civilStatus, contactNumber: details.contactNumber, addressHouse: details.address,
  claimantName: details.claimantName, claimantContact: details.claimantContact, claimantSameAsMember: details.claimantSameAddress ? "Yes" : "No", claimantAddressHouse: details.claimantAddress,
});

/** Philippine mobile numbers compared without spaces, dashes or +63; blank when there is no usable number. */

async function saveSales(tx: Transaction, rows: SaleRow[], changes: Map<string, EntryInput>, common: Common) {
  const programList = await getPrograms();
  const used = await recordedApplicationNumbers(rows.map((row) => changes.get(row.sale_id)?.applicationNumber ?? row.application_no), tx);
  const inBatch = new Map<string, string>();
  const ids = rows.map((row) => row.sale_id);
  const [beneficiaryRows, memberRows, employees] = await Promise.all([
    tx.select().from(beneficiaries).where(inArray(beneficiaries.sale_id, ids)).orderBy(asc(beneficiaries.row_seq)),
    tx.select({ memberId: members.member_id, memberNumber: members.member_number }).from(members).where(inArray(members.member_number, [...new Set(rows.map((row) => text(row.member_number)))])),
    getEmployees(),
  ]);
  const employeeContacts = new Map(employees.map((employee) => [phoneKey(employee.contact), employee] as const).filter(([key]) => key));
  // Every entry is checked before anything is written.
  const writes: Array<() => Promise<unknown>> = [];
  // Application numbers are unique: clear the batch's changed ones first, so two entries can swap numbers.
  for (const row of rows) {
    const next = changes.get(row.sale_id)?.applicationNumber;
    if (next !== undefined && entryKey(next) !== entryKey(row.application_no)) await tx.update(sales).set({ application_no: `${row.sale_id}-editing` }).where(eq(sales.sale_id, row.sale_id));
  }
  for (const [index, row] of rows.entries()) {
    const change = changes.get(row.sale_id) ?? { id: row.sale_id };
    const label = `${row.member_number || `Sale #${index + 1}`}`;
    const applicationNumber = text(change.applicationNumber ?? row.application_no);
    const orDate = day(change.orDate ?? row.or_date);
    const amount = round(Number(change.amount ?? row.amount_paid));
    const notes = text(change.notes ?? row.notes);
    const doiTime = text(change.doiTime ?? text(row.doi_time).slice(0, 5));
    if (doiTime && !isDoiTime(doiTime)) throw new Error(`${label}: ${DOI_TIME_MESSAGE}`);
    const backdateReason = text(change.backdateReason ?? row.backdate_reason).slice(0, 300);
    if (!applicationNumber) throw new Error(`${label}: the Application Number is required.`);
    if (isIncompleteApplicationNumber(applicationNumber)) throw new Error(`${label}: ${INCOMPLETE_APPLICATION_MESSAGE}`);
    const key = entryKey(applicationNumber);
    const other = used.get(key);
    if (other && !ids.includes(other.saleId)) throw new Error(`${label}: Application number ${applicationNumber} is already recorded on sale ${other.saleId}.`);
    if (inBatch.has(key)) throw new Error(`${label}: Application number ${applicationNumber} is entered twice in this batch.`);
    inBatch.set(key, row.sale_id);
    // Blank is allowed, as when encoding (older sales have none).
    if (orDate && (!/^\d{4}-\d{2}-\d{2}$/.test(orDate) || orDate > common.today)) throw new Error(`${label}: enter a valid application date, today or earlier.`);
    const dateProblem = blockingDateProblem({ receiptDate: orDate, receiptLabel: "application date", dateRemitted: common.dateRemitted, today: common.today });
    if (dateProblem) throw new Error(`${label}: ${dateProblem}`);
    checkBackdate(orDate, backdateReason, label, common.encodedOn, common.calendar);

    // The sale's details: member, claimant, program and beneficiaries (owner, October 17, 2026).
    const current = saleDetailsOf(row, beneficiaryRows.filter((item) => item.sale_id === row.sale_id).map(beneficiaryOf));
    const details = editedDetails(current, change.sale);
    const memberId = memberRows.find((item) => text(item.memberNumber) === text(row.member_number))?.memberId ?? "";
    if (!details.surname || !details.firstName) throw new Error(`${label}: the member's surname and first name are required.`);
    if (!details.address) throw new Error(`${label}: the member's complete address is required.`);
    if (details.birthdate && (!/^\d{4}-\d{2}-\d{2}$/.test(details.birthdate) || details.birthdate > common.today)) throw new Error(`${label}: enter a valid birthdate, today or earlier.`);
    for (const [who, value, before] of [["Member", details.contactNumber, current.contactNumber], ["Claimant", details.claimantContact, current.claimantContact]] as const) {
      if (phoneKey(value) === phoneKey(before) && text(value) === text(before)) continue;
      if (!/^09\d{9}$/.test(value.replace(/\D/g, ""))) throw new Error(`${label}: ${who} contact number must use the Philippine mobile format 09XX XXX XXXX.`);
      const employee = employeeContacts.get(phoneKey(value));
      if (employee) throw new Error(`${label}: ${who} contact number ${value} belongs to employee ${employee.name} (${employee.id}). Use the member's or claimant's own number.`);
    }
    if (details.beneficiaries.length > 20) throw new Error(`${label}: at most 20 beneficiaries.`);
    if (details.beneficiaries.some((item) => !item.surname || !item.firstName || !item.relationship)) throw new Error(`${label}: each beneficiary needs a surname, first name, and relationship.`);
    if (details.beneficiaries.some((item) => item.birthdate && (!/^\d{4}-\d{2}-\d{2}$/.test(item.birthdate) || item.birthdate > common.today))) throw new Error(`${label}: enter a valid beneficiary birthdate, today or earlier.`);
    // A changed name or birthdate must not make this member a copy of another member already on record.
    if (personKey(details) && personKey(details) !== personKey(current)) {
      const onRecord = (await recordedMembersByPerson([details], tx)).get(personKey(details));
      if (onRecord && onRecord.memberId !== memberId) throw new Error(`${label}: ${onRecord.name} with this birthdate is already member ${onRecord.memberNumber}. Remove this entry and encode the sale for that member instead.`);
    }
    const programChanged = details.programId !== row.program_id;
    const program = programList.find((item) => item.id === details.programId);
    if (!program) throw new Error(`${label}: choose a program.`);
    // The account (this member in the sale's program); its DOI follows the application date while it has no collections.
    const [account] = await tx.select({ id: memberPrograms.enrollment_id }).from(memberPrograms).where(and(eq(memberPrograms.member_number, text(row.member_number)), eq(memberPrograms.program_id, row.program_id)));
    const [paid] = account ? await tx.select({ n: sql<number>`count(*)::int` }).from(collections).where(eq(collections.enrollment_id, account.id)) : [{ n: 0 }];
    const hasCollections = Boolean(Number(paid?.n));
    if (programChanged) {
      if (program.status !== "active") throw new Error(`${label}: ${program.name} is not active.`);
      if (hasCollections) throw new Error(`${label}: this account already has collections, so its program cannot change here. Ask an administrator (Edit / Corrections).`);
      const [taken] = await tx.select({ id: memberPrograms.enrollment_id }).from(memberPrograms).where(and(eq(memberPrograms.member_number, text(row.member_number)), eq(memberPrograms.program_id, program.id)));
      if (taken) throw new Error(`${label}: this member already has ${program.name}.`);
    }
    if (programChanged || details.birthdate !== current.birthdate) {
      const ageError = ageRestrictionError(program, details.birthdate, common.today);
      if (ageError) throw new Error(`${label}: ${ageError}`);
    }
    if (!Number.isFinite(amount) || amount < 0) throw new Error(`${label}: enter a valid amount paid.`);
    // Cash on spot (owner, November 26, 2026): stays the whole program's payment at 20%, so the amount must stay its Total amount payable.
    const cashOnSpot = change.cashOnSpot === undefined ? row.cash_on_spot === true : change.cashOnSpot === true;
    const cashOnSpotChanged = cashOnSpot !== (row.cash_on_spot === true);
    const fullPaymentProblem = cashOnSpot ? cashOnSpotProblem(program, amount) : "";
    if (fullPaymentProblem) throw new Error(`${label}: ${fullPaymentProblem}`);
    if (!cashOnSpot && program.flexible && toCents(amount) < toCents(fixedNewSaleAmount(program))) throw new Error(`${label}: ${program.name} needs at least ${fixedNewSaleAmount(program)}.`);
    if (!cashOnSpot && !program.flexible && !program.newSaleAmountEditable && toCents(amount) !== toCents(fixedNewSaleAmount(program))) throw new Error(`${label}: ${program.name} has a fixed amount of ${fixedNewSaleAmount(program)}.`);
    const priced = calculateSaleIncentive({ ...program, incentiveTiers: tiersForBranch(program.incentiveTiers, common.branchId), cashOnSpot }, amount);
    // No incentive (owner, October 20, 2026): still remitted whole; it can be marked or unmarked here.
    const noIncentiveReason = noIncentiveAfter(change, row.no_incentive_reason, label);
    const noIncentive = Boolean(noIncentiveReason), kept = withoutIncentive(amount, priced.remittance);
    if (cashOnSpot && noIncentive) throw new Error(`${label}: choose Cash on spot or No incentive, not both.`);
    const incentiveMarkChanged = noIncentiveReason !== text(row.no_incentive_reason);
    const quote = noIncentive ? { incentive: 0, remittance: kept.remittance } : priced;
    let doi = day(row.doi);
    if (account && !hasCollections && orDate && orDate !== day(row.or_date) && doi === day(row.or_date)) { doi = orDate; writes.push(() => tx.update(memberPrograms).set({ doi: orDate }).where(eq(memberPrograms.enrollment_id, account.id))); }
    const registration = { registration_fee: program.registrationFeeRequired, registration_amount: program.registrationFeeRequired ? program.registrationAmount : 0 };
    const firstRow = index === 0;
    const memberAfter = memberColumns(memberDetailsOf(details, common.today)), memberBefore = memberColumns(memberDetailsOf(current, common.today));
    const after = {
      application_no: applicationNumber, or_date: orDate || null, doi: doi || null, doi_time: doiTime || null, amount_paid: amount, notes: notes || null, backdate_reason: backdateReason || null,
      date_remitted: common.dateRemitted, date_remitted_reason: common.dateRemittedReason ?? (row.date_remitted_reason || null), payment_method: common.method, mas_incentive: quote.incentive, remittance_amount: quote.remittance,
      // Another MAS or Date Remitted no longer matches the handover picked when encoding: the time rule decides (lib/clearing.ts).
      ...(row.clearing_id && (common.mas || common.branch || common.dateRemitted !== day(row.date_remitted)) ? { clearing_id: null } : {}),
      ...(noIncentive ? { forfeited_incentive: kept.forfeited > 0 ? kept.forfeited : null } : incentiveMarkChanged ? { forfeited_incentive: null } : {}),
      ...(incentiveMarkChanged ? { no_incentive_reason: noIncentiveReason || null } : {}),
      ...(cashOnSpotChanged ? { cash_on_spot: cashOnSpot } : {}),
      penalty_amount: firstRow && common.penalty > 0 ? common.penalty : null, penalty_note: firstRow && common.penalty > 0 ? common.penaltyNote : null,
      fidelity_amount: firstRow && common.fidelity > 0 ? common.fidelity : null,
      ...(firstRow ? common.paidColumns : { fidelity_paid_by: null, fidelity_reference: null, penalty_paid_by: null, penalty_reference: null }),
      program_id: details.programId, ...(programChanged ? registration : {}), ...memberAfter,
      ...(common.mas ? { mas: common.mas.name, accountable_employee_id: common.mas.id, mas_employee_id: common.mas.id } : {}),
      ...(common.branch ? { branch: common.branch } : {}),
    };
    const before = {
      application_no: row.application_no, or_date: day(row.or_date) || null, doi: day(row.doi) || null, doi_time: text(row.doi_time).slice(0, 5) || null, amount_paid: Number(row.amount_paid ?? 0), notes: row.notes || null, backdate_reason: row.backdate_reason || null,
      date_remitted: day(row.date_remitted), date_remitted_reason: row.date_remitted_reason || null, payment_method: row.payment_method, mas_incentive: Number(row.mas_incentive ?? 0), remittance_amount: Number(row.remittance_amount ?? 0),
      ...(noIncentive || incentiveMarkChanged ? { forfeited_incentive: row.forfeited_incentive === null ? null : Number(row.forfeited_incentive) } : {}),
      ...(incentiveMarkChanged ? { no_incentive_reason: row.no_incentive_reason || null } : {}),
      ...(cashOnSpotChanged ? { cash_on_spot: row.cash_on_spot === true } : {}),
      penalty_amount: row.penalty_amount === null ? null : Number(row.penalty_amount), penalty_note: row.penalty_note || null, fidelity_amount: row.fidelity_amount === null ? null : Number(row.fidelity_amount),
      program_id: row.program_id, ...(programChanged ? { registration_fee: row.registration_fee, registration_amount: row.registration_amount === null ? null : Number(row.registration_amount) } : {}), ...memberBefore,
      ...(common.mas ? { mas: row.mas, accountable_employee_id: row.accountable_employee_id, mas_employee_id: row.mas_employee_id } : {}),
      ...(common.branch ? { branch: row.branch } : {}),
    };
    const beneficiariesChanged = JSON.stringify(details.beneficiaries) !== JSON.stringify(current.beneficiaries);
    if (JSON.stringify(before) === JSON.stringify(after) && !beneficiariesChanged) continue;
    writes.push(() => tx.update(sales).set(after).where(eq(sales.sale_id, row.sale_id)));
    writes.push(() => tx.update(memberPrograms).set({ amount_paid: amount, remittance_method: common.method, doi_time: doiTime || null, ...(programChanged ? { program_id: details.programId, ...registration } : {}), ...(common.mas ? { mas: common.mas.name } : {}), ...(common.branch ? { branch: common.branch } : {}) })
      .where(and(eq(memberPrograms.member_number, text(row.member_number)), eq(memberPrograms.program_id, row.program_id))));
    // The member's record follows the details the clerk changed on this sale; others on the record stay.
    const memberChanges = Object.fromEntries(Object.entries(memberAfter).filter(([column, value]) => value !== memberBefore[column as keyof typeof memberBefore]));
    // Another person typed over a member with other accounts is refused (lib/member-identity.ts, November 19, 2026); a member
    // this sale registered (no other account) is this sale's person, so their name can be corrected freely here.
    if (memberId && ("surname" in memberChanges || "first_name" in memberChanges)) {
      const [others] = await tx.select({ count: sql<number>`count(*)::int` }).from(memberPrograms).where(and(eq(memberPrograms.member_id, memberId), sql`${memberPrograms.program_id} <> ${row.program_id}`));
      const anotherPerson = Number(others?.count ?? 0) > 0 ? anotherPersonProblem(text(row.member_number), { surname: memberBefore.surname, firstName: memberBefore.first_name }, { surname: memberAfter.surname, firstName: memberAfter.first_name }) : "";
      if (anotherPerson) throw new Error(`${label}: ${anotherPerson.replace("press Not this member so a new member is registered", "remove this entry and encode the sale as a new member")}`);
    }
    if (memberId && Object.keys(memberChanges).length) writes.push(() => tx.update(members).set(memberChanges).where(eq(members.member_id, memberId)));
    if (memberId && beneficiariesChanged) {
      writes.push(() => tx.delete(beneficiaries).where(eq(beneficiaries.sale_id, row.sale_id)));
      writes.push(() => addBeneficiaries(memberId, row.sale_id, details.beneficiaries.map((item) => ({ ...item, age: item.birthdate ? ageOn(item.birthdate, common.today) : null }))));
    }
    common.corrections.push({ module: "New Sales", id: row.sale_id, before: { ...before, ...(beneficiariesChanged ? { beneficiaries: current.beneficiaries } : {}) }, after: { ...after, ...(beneficiariesChanged ? { beneficiaries: details.beneficiaries } : {}) } });
  }
  for (const write of writes) await write();
}

async function saveCollections(tx: Transaction, rows: Array<typeof collections.$inferSelect>, changes: Map<string, EntryInput>, common: Common & { reference: string; collectedBy: string; orc?: boolean; added: AddedCollection[]; addedIds: string[]; first: typeof collections.$inferSelect }) {
  if (!(COLLECTION_CHANNELS as readonly string[]).includes(common.collectedBy)) throw new Error("Select whether the batch was collected by MAS, Collector, or DTO (Direct to Office).");
  // ORC is set per batch (as when encoding): only a Collector batch can be ORC; left out, it stays as encoded.
  const { first, added } = common;
  const orc = common.collectedBy === "Collector" && (common.orc ?? rows.some(orcOf));
  if (common.orc && common.collectedBy !== "Collector") throw new Error("ORC (outright commission) applies only when the batch is collected by a Collector.");
  const dto = text(first.accountable_role) === "DTO";
  // Its Branch and MAS stay: another account must be of the same branch and, unless DTO (any account of the branch), the same MAS.
  const inThisBatch = (account: { branch: string; mas: string }) => entryKey(account.branch) === entryKey(first.branch) && (dto || entryKey(account.mas) === entryKey(first.mas));
  if (common.reference.length > 100) throw new Error("The payment reference must be 100 characters or fewer.");
  const ids = rows.map((row) => row.collection_id);
  const targetOf = (row: (typeof rows)[number]) => text(changes.get(row.collection_id)?.accountId) || row.enrollment_id;
  const moving = new Set(rows.filter((row) => targetOf(row) !== row.enrollment_id).map((row) => row.collection_id));
  const data = await loadAccountData({ enrollmentIds: [...new Set([...rows.flatMap((row) => [row.enrollment_id, targetOf(row)]), ...added.map((entry) => text(entry.accountId))])], includeDeactivated: true }, tx, { lock: true });
  const orNumbers = [...rows.map((row) => normalizeOrNumber(text(changes.get(row.collection_id)?.orNumber ?? row.or_number))), ...added.map((entry) => normalizeOrNumber(text(entry.orNumber)))];
  const recorded = await recordedOrNumbers(orNumbers, tx);
  // The other payments of these accounts; the batch's own are checked again one by one, in NOP order.
  let payments: AccountPayment[] = data.payments.filter((payment) => !ids.includes(payment.id));
  const ordered = [...rows].sort((a, b) => (a.nop_from ?? 0) - (b.nop_from ?? 0));
  const inBatch = new Map<string, string>();
  const updates: Array<{ row: (typeof rows)[number]; after: Record<string, unknown>; before: Record<string, unknown> }> = [];
  for (const row of ordered) {
    const change = changes.get(row.collection_id) ?? { id: row.collection_id };
    const encoded = data.accounts.find((item) => item.id === row.enrollment_id);
    const account = data.accounts.find((item) => item.id === targetOf(row));
    if (!encoded || !account) throw new Error(`${row.member_number}: the account was not found.`);
    const label = `Collection for ${row.member_number}`;
    const moved = moving.has(row.collection_id);
    if (moved && (account.deactivatedOn || !inThisBatch(account))) throw new Error(`${label}: it can move only to an active account of this batch's branch${dto ? "" : " and MAS"}.`);
    const orNumber = normalizeOrNumber(text(change.orNumber ?? row.or_number));
    const orDate = day(change.orDate ?? row.or_date);
    const amount = round(Number(change.amount ?? row.amount_collected));
    const backdateReason = text(change.backdateReason ?? row.backdate_reason).slice(0, 300);
    // Moved: it continues the new account, for the months the receipt covers.
    const target = moved ? accountState(account, payments.filter((payment) => payment.enrollmentId === account.id), common.today) : null;
    const monthFrom = target?.nextMonth ?? text(row.month_from).slice(0, 7);
    const covered = Number(change.months ?? monthCount(text(row.month_from).slice(0, 7), text(row.month_to).slice(0, 7)));
    if (moved && (!Number.isInteger(covered) || covered < 1 || covered > 120)) throw new Error(`${label}: enter the months paid.`);
    const monthTo = moved ? monthName(monthIndex(monthFrom) + covered - 1) : text(change.monthTo ?? row.month_to).slice(0, 7);
    if (!validMonth(monthTo) || monthTo < monthFrom) throw new Error(`${label}: choose the last month paid (${monthFrom} or later).`);
    const count = monthCount(monthFrom, monthTo);
    const nopFrom = target?.nextNop ?? row.nop_from ?? 0, nopTo = nopFrom + count - 1;
    if (entryKey(orNumber) !== entryKey(row.or_number)) {
      const problem = orNumberProblem(orNumber);
      if (problem) throw new Error(`${label}: ${problem}`);
    }
    const used = recorded.get(entryKey(orNumber));
    if (used && !ids.includes(used.collectionId)) throw new Error(`OR Number ${orNumber} is already recorded (collection ${used.collectionId}). Each OR Number is used once.`);
    if (inBatch.has(entryKey(orNumber))) throw new Error(`OR Number ${orNumber} is entered twice in this batch.`);
    inBatch.set(entryKey(orNumber), row.collection_id);
    checkBackdate(orDate, backdateReason, label, common.encodedOn, common.calendar);
    const dateProblem = blockingDateProblem({ receiptDate: orDate, dateRemitted: common.dateRemitted, today: common.today });
    if (dateProblem) throw new Error(`${label}: ${dateProblem}`);
    const waiver = change.waiver === undefined ? text(row.suspended) : change.waiver ? "Waiver" : "";
    const reactivation = change.reactivation ?? row.reactivation === true;
    const transferred = change.transferred ?? row.transferred === true;
    if (orc && reactivation) throw new Error(`${label}: a reactivation cannot be in an ORC batch.`);
    // A DTO batch earns no incentive anyway (as when encoding).
    const noIncentiveReason = dto ? text(row.no_incentive_reason) : noIncentiveAfter(change, row.no_incentive_reason, label);
    const incentiveMarkChanged = noIncentiveReason !== text(row.no_incentive_reason);
    const paymentChanged = moved || toCents(amount) !== toCents(Number(row.amount_collected)) || monthTo !== text(row.month_to).slice(0, 7) || orDate !== day(row.or_date) || waiver !== text(row.suspended);
    if (paymentChanged) {
      // A later payment of the account was built on this one, so its months and amount stay as they are.
      // Another entry of this batch for the same account counts too.
      const later = data.payments.find((payment) => payment.enrollmentId === row.enrollment_id && payment.id !== row.collection_id && !moving.has(payment.id) && payment.nopFrom > (row.nop_from ?? 0));
      if (later && moved) throw new Error(`${label}: OR ${later.orNumber} was recorded after it on ${encoded.programName}, so it cannot move. Ask an administrator.`);
      if (later && (toCents(amount) !== toCents(Number(row.amount_collected)) || monthTo !== text(row.month_to).slice(0, 7))) throw new Error(`${label}: OR ${later.orNumber} was recorded after it, so its months and amount cannot change here. Ask an administrator.`);
      if (!later) {
        const before = payments.filter((payment) => payment.enrollmentId === account.id && payment.nopFrom < nopFrom);
        try {
          validatePayment(account, [...payments.filter((payment) => payment.enrollmentId !== account.id), ...before],
            { monthFrom, monthTo, nopFrom, nopTo, amount, orDate, orNumber, waiver, collectedByRole: common.collectedBy, originalMas: text(row.original_mas) }, common.today);
        } catch (error) {
          throw new Error(`${label}: ${error instanceof Error ? error.message : "cannot be saved."}`);
        }
      }
    }
    // Different incentives (owner, November 6, 2026): only on a MAS batch, with the incentive typed on the collection
    // (November 9, 2026); left out, it stays as encoded. On a batch no longer collected by MAS it goes off.
    const programTiers = data.incentives.filter((tier) => tier.programId === account.programId);
    const typed = change.differentIncentive === undefined
      ? savedDifferentRate(row)
      : differentRateOf(change.differentIncentive, change.differentIncentiveType, change.differentIncentiveAmount, `${label}: Different incentives`);
    const different = common.collectedBy === "MAS" ? typed : null;
    const quote = calculateRemittance(account.basePay, tiersForBranch(programTiers, common.branchId, different), incentiveRoleFor(common.collectedBy), nopFrom, nopTo, amount, account.flexible, account.maxMonthlyPayment, { orc, reactivation });
    // No incentive (owner, October 20, 2026): still remitted whole.
    const noIncentive = Boolean(noIncentiveReason), kept = withoutIncentive(amount, quote.remittance);
    payments = [...payments, { id: row.collection_id, enrollmentId: account.id, orDate, orNumber, monthFrom, monthTo, nopFrom, nopTo, amount, dateRemitted: common.dateRemitted, mas: text(row.mas) }];
    const firstRow = row === rows[0];
    const after = {
      enrollment_id: account.id, member_id: account.memberId, member_number: account.memberNumber, mas: moved && dto ? account.mas : row.mas, program_id: account.programId, month_from: monthFrom, nop_from: nopFrom,
      or_number: orNumber, or_date: orDate, amount_collected: amount, month_to: monthTo, nop_to: nopTo, backdate_reason: backdateReason || null,
      date_remitted: common.dateRemitted, date_remitted_reason: common.dateRemittedReason ?? (row.date_remitted_reason || null), remittance_method: common.method, payment_reference: common.reference || null, collected_by_role: common.collectedBy,
      ...(row.clearing_id && common.dateRemitted !== day(row.date_remitted) ? { clearing_id: null } : {}),
      original_mas: common.collectedBy === "Collector" ? text(row.mas) : null, remittance_amount: noIncentive ? kept.remittance : quote.remittance, remittance_breakdown: quote.breakdown,
      orc, reactivation, transferred, suspended: waiver || null, different_incentive: Boolean(different), different_incentive_type: different?.type ?? null, different_incentive_amount: different?.amount ?? null,
      ...(noIncentive ? { forfeited_incentive: kept.forfeited > 0 ? kept.forfeited : null } : incentiveMarkChanged ? { forfeited_incentive: null } : {}),
      ...(incentiveMarkChanged ? { no_incentive_reason: noIncentiveReason || null } : {}),
      penalty_amount: firstRow && common.penalty > 0 ? common.penalty : null, penalty_note: firstRow && common.penalty > 0 ? common.penaltyNote : null,
      fidelity_amount: firstRow && common.fidelity > 0 ? common.fidelity : null,
      ...(firstRow ? common.paidColumns : { fidelity_paid_by: null, fidelity_reference: null, penalty_paid_by: null, penalty_reference: null }),
    };
    const before = {
      enrollment_id: row.enrollment_id, member_id: row.member_id, member_number: row.member_number, mas: row.mas, program_id: row.program_id, month_from: text(row.month_from).slice(0, 7), nop_from: row.nop_from,
      or_number: row.or_number, or_date: day(row.or_date), amount_collected: Number(row.amount_collected), month_to: text(row.month_to).slice(0, 7), nop_to: row.nop_to, backdate_reason: row.backdate_reason || null,
      date_remitted: day(row.date_remitted), date_remitted_reason: row.date_remitted_reason || null, remittance_method: row.remittance_method, payment_reference: row.payment_reference || null, collected_by_role: row.collected_by_role,
      original_mas: row.original_mas || null, remittance_amount: Number(row.remittance_amount ?? 0), remittance_breakdown: row.remittance_breakdown,
      orc: text(row.collected_by_role) === "Collector" && orcOf(row), reactivation: row.reactivation === true, transferred: row.transferred === true, suspended: row.suspended || null, different_incentive: row.different_incentive, different_incentive_type: row.different_incentive_type ?? null, different_incentive_amount: row.different_incentive_amount === null ? null : Number(row.different_incentive_amount),
      ...(noIncentive || incentiveMarkChanged ? { forfeited_incentive: row.forfeited_incentive === null ? null : Number(row.forfeited_incentive) } : {}),
      ...(incentiveMarkChanged ? { no_incentive_reason: row.no_incentive_reason || null } : {}),
      penalty_amount: row.penalty_amount === null ? null : Number(row.penalty_amount), penalty_note: row.penalty_note || null, fidelity_amount: row.fidelity_amount === null ? null : Number(row.fidelity_amount),
    };
    updates.push({ row, after, before });
  }
  // Each OR number is unique among posted collections: clear the batch's own first, so two entries can swap numbers.
  const changedOr = updates.filter((update) => entryKey(update.after.or_number) !== entryKey(update.row.or_number));
  for (const update of changedOr) await tx.update(collections).set({ or_number: `${update.row.collection_id}-editing` }).where(eq(collections.collection_id, update.row.collection_id));
  for (const { row, after, before } of updates) {
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    // ORC is not a column: it is kept in the remittance breakdown, shown in the correction only.
    const { orc: _orc, ...columns } = after;
    void _orc;
    await tx.update(collections).set(columns).where(eq(collections.collection_id, row.collection_id));
    const { remittance_breakdown: _before, ...beforeShown } = before;
    const { remittance_breakdown: _after, ...afterShown } = after;
    void _before; void _after;
    common.corrections.push({ module: "Collections", id: row.collection_id, before: beforeShown, after: afterShown });
  }
  // Added collections: every check of encoding, then they join the batch as Returned.
  const newRows: NewCollection[] = [];
  const touched = new Map<string, (typeof data.accounts)[number]>();
  for (const entry of added) {
    const account = data.accounts.find((item) => item.id === text(entry.accountId));
    if (!account) throw new Error("Select the member and program of each added collection.");
    const label = `Collection for ${account.memberNumber}`;
    if (account.deactivatedOn || !inThisBatch(account)) throw new Error(`${label}: it must be an active account of this batch's branch${dto ? "" : " and MAS"}.`);
    const orNumber = normalizeOrNumber(text(entry.orNumber)), orDate = day(entry.orDate), amount = round(Number(entry.amount));
    const problem = orNumberProblem(orNumber);
    if (problem) throw new Error(`${label}: ${problem}`);
    const used = recorded.get(entryKey(orNumber));
    if (used && !ids.includes(used.collectionId)) throw new Error(`OR Number ${orNumber} is already recorded (collection ${used.collectionId}). Each OR Number is used once.`);
    if (inBatch.has(entryKey(orNumber))) throw new Error(`OR Number ${orNumber} is entered twice in this batch.`);
    const id = createReadableId("COL");
    inBatch.set(entryKey(orNumber), id);
    const backdateReason = text(entry.backdateReason).slice(0, 300);
    checkBackdate(orDate, backdateReason, label, common.encodedOn, common.calendar);
    const dateProblem = blockingDateProblem({ receiptDate: orDate, dateRemitted: common.dateRemitted, today: common.today });
    if (dateProblem) throw new Error(`${label}: ${dateProblem}`);
    const reactivation = entry.reactivation === true;
    if (orc && reactivation) throw new Error(`${label}: a reactivation cannot be in an ORC batch.`);
    const originalMas = common.collectedBy === "Collector" ? text(first.mas) : "";
    const input = { monthFrom: text(entry.monthFrom).slice(0, 7), monthTo: text(entry.monthTo).slice(0, 7), nopFrom: Number(entry.nopFrom), nopTo: Number(entry.nopTo), amount, orDate, orNumber, waiver: entry.waiver ? "Waiver" : "", collectedByRole: common.collectedBy, originalMas };
    // Named, so the clerk knows which entry to fix (December 12, 2026).
    try {
      validatePayment(account, payments, input, common.today);
    } catch (error) {
      throw new Error(`${label} (${input.monthFrom}${input.monthTo !== input.monthFrom ? ` to ${input.monthTo}` : ""}): ${error instanceof Error ? error.message : "cannot be saved."}`);
    }
    const programTiers = data.incentives.filter((tier) => tier.programId === account.programId);
    const different = differentRateOf(entry.differentIncentive, entry.differentIncentiveType, entry.differentIncentiveAmount, `${label}: Different incentives`);
    if (different && common.collectedBy !== "MAS") throw new Error(`${label}: Different incentives apply only to a batch collected by MAS.`);
    const quote = calculateRemittance(account.basePay, tiersForBranch(programTiers, common.branchId, different), incentiveRoleFor(common.collectedBy), input.nopFrom, input.nopTo, amount, account.flexible, account.maxMonthlyPayment, { orc, reactivation });
    const noIncentiveReason = dto ? "" : noIncentiveReasonOf(entry.noIncentive, entry.noIncentiveReason, label);
    const kept = noIncentiveReason ? withoutIncentive(amount, quote.remittance) : { remittance: quote.remittance, forfeited: 0 };
    payments = [...payments, { ...input, id, enrollmentId: account.id, dateRemitted: common.dateRemitted, mas: dto ? account.mas : text(first.mas) }];
    touched.set(account.id, account);
    newRows.push({
      collection_id: id, collection_batch_id: first.collection_batch_id, enrollment_id: account.id, member_id: account.memberId, member_number: account.memberNumber, program_id: account.programId,
      branch: first.branch, mas: dto ? account.mas : first.mas, or_number: orNumber, or_date: orDate, amount_collected: amount, month_from: input.monthFrom, month_to: input.monthTo, nop_from: input.nopFrom, nop_to: input.nopTo,
      reactivation, transferred: entry.transferred === true, suspended: input.waiver || null, original_mas: originalMas || null, status: "Posted", created_at: first.created_at,
      collected_by_role: common.collectedBy, remittance_amount: kept.remittance, forfeited_incentive: kept.forfeited > 0 ? kept.forfeited : null, no_incentive_reason: noIncentiveReason || null, different_incentive: Boolean(different), different_incentive_type: different?.type ?? null, different_incentive_amount: different?.amount ?? null, remittance_breakdown: quote.breakdown,
      remittance_status: "Returned", linked_remittance_id: first.linked_remittance_id, accountable_employee_id: first.accountable_employee_id, accountable_name: first.accountable_name, accountable_role: first.accountable_role,
      remittance_method: common.method, payment_reference: common.reference || null, backdate_reason: backdateReason || null, date_remitted: common.dateRemitted,
      date_remitted_reason: common.dateRemittedReason ?? first.date_remitted_reason, clearing_id: common.dateRemitted === day(first.date_remitted) ? first.clearing_id : null,
    });
  }
  if (newRows.length) {
    await commitCollections(tx, newRows, [...touched.values()], payments);
    // They belong to the batch: under its encoder, on the day it was encoded, whoever added them.
    const newIds = newRows.map((row) => row.collection_id);
    await tx.update(collections).set({ encoded_by_user_id: first.encoded_by_user_id, encoded_by_employee_id: first.encoded_by_employee_id, encoded_by_name: first.encoded_by_name, encoded_at: first.encoded_at }).where(inArray(collections.collection_id, newIds));
    common.addedIds.push(...newIds);
    for (const row of newRows) common.corrections.push({ module: "Collections", id: row.collection_id, before: null, after: { added: true, member_number: row.member_number, program_id: row.program_id, or_number: row.or_number, amount_collected: row.amount_collected, nop_from: row.nop_from, nop_to: row.nop_to } });
  }
  // Account statuses follow the corrected payments.
  const byEnrollment = paymentsByEnrollment(payments);
  for (const account of data.accounts) {
    const status = accountState(account, byEnrollment.get(account.id) ?? []).status;
    if (status !== account.storedStatus) await tx.update(memberPrograms).set({ account_status: status }).where(eq(memberPrograms.enrollment_id, account.id));
  }
}
