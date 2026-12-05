import { isSalaryDeduction } from "@/lib/salary-deduction";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { currentDb, getDb, inTransaction, schema } from "@/lib/db";
import {
  DECEASED_CLAIMS, DECEASED_FILE_TYPES, DECEASED_REQUIREMENTS, DECEASED_SERVICES, MAX_DECEASED_FILE_BYTES, MAX_DECEASED_FILES,
  type DeceasedFile, type DeceasedRecord, type DeceasedReview,
} from "@/lib/deceased-members-rules";
import { getEncoder } from "@/lib/encoder-context";
import { getEmployees } from "@/lib/employees";
import { getBranches, getPrograms } from "@/lib/google-sheets-data";
import { inventoryBranches } from "@/lib/inventory";
import { manilaToday } from "@/lib/manila-date";
import { DECEASED_STATUS } from "@/lib/member-directory";
import { readStoredFile, storePhoto } from "@/lib/photo-storage";
import { createReadableId } from "@/lib/readable-id";
import { recordCorrection } from "@/lib/record-corrections";

/**
 * Deceased Members (owner, November 26, 2026: "for entry clerks, they encode the deceased members").
 *
 * - An Entry Clerk encodes a record for one of their branches (primary branch and the branches they clerk): branch, MAS,
 *   the deceased member or beneficiary, program, converted to services or not, NOP, total monthly deposit, date of
 *   death, the requirements handed in and the claims given (checklists with Other), the service and full payment when
 *   converted, date of release and remarks, and attaches any number of files.
 * - Only the clerk who encoded a record changes it; Administrators and Finance see every record (view only).
 * - The member can be picked from the branch and MAS list (any account status: a deceased member's account may already
 *   be marked Deceased) or the name typed.
 * - Review (owner, November 26, 2026: the member's status should change; chosen: after Admin/Finance confirms). A record
 *   starts Pending. An Administrator or Finance user other than the clerk confirms it; a picked member is then marked
 *   Deceased with the date of death, as an approved Dropout with reason Deceased does (a Member status correction is
 *   recorded, and the member's open accounts stop taking collections and leave MAM: openAccountOfDeceased in
 *   lib/account-deactivation.ts). So a clerk cannot end accounts alone. A rejected record goes back to Pending when the
 *   clerk edits it. A confirmed record keeps its member and date of death and cannot be removed by the clerk; a
 *   reviewer reopens it, which puts the member's status back.
 * - Removing a record keeps its row with the reason; a removed file keeps its stored file. The Audit Log has every
 *   change (attach_audit_triggers in migration 0057).
 */
export * from "@/lib/deceased-members-rules";

const { deceased_claims: claims, deceased_claim_files: files, member_programs: memberPrograms, members } = schema;
const text = (value: unknown) => String(value ?? "").trim();
const same = (a: unknown, b: unknown) => text(a).toLowerCase() === text(b).toLowerCase();
const isDate = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`));

const toFile = (row: typeof files.$inferSelect): DeceasedFile => ({ id: row.file_id, name: row.file_name, type: row.mime_type, size: row.size_bytes, uploadedAt: text(row.encoded_at), uploadedBy: text(row.encoded_by_name) });

const toRecord = (row: typeof claims.$inferSelect, attached: DeceasedFile[] = []): DeceasedRecord => ({
  id: row.claim_id, employeeId: row.employee_id, employeeName: text(row.employee_name), branch: row.branch,
  masEmployeeId: text(row.mas_employee_id), masName: text(row.mas_name), memberId: text(row.member_id), deceasedName: row.deceased_name,
  programId: text(row.program_id), programName: text(row.program_name), convertedToServices: row.converted_to_services,
  nop: row.nop, totalMonthlyDeposit: row.total_monthly_deposit === null ? null : Number(row.total_monthly_deposit), dateOfDeath: text(row.date_of_death),
  requirements: Array.isArray(row.requirements_json) ? row.requirements_json : [], requirementsOther: text(row.requirements_other),
  claims: Array.isArray(row.claims_json) ? row.claims_json : [], claimsOther: text(row.claims_other),
  service: text(row.service), serviceOther: text(row.service_other), fullPaymentAmount: row.full_payment_amount === null ? null : Number(row.full_payment_amount),
  dateOfRelease: text(row.date_of_release), remarks: text(row.remarks),
  fullPaymentPaidBy: text(row.full_payment_paid_by), fullPaymentReference: text(row.full_payment_reference), fullPaymentOn: text(row.full_payment_on),
  status: row.status === "Removed" ? "Removed" : "Active", removedReason: text(row.removed_reason), removedAt: text(row.removed_at),
  addedAt: text(row.encoded_at), updatedAt: text(row.updated_at),
  reviewStatus: (["Pending", "Confirmed", "Rejected"].includes(row.review_status) ? row.review_status : "Pending") as DeceasedReview,
  reviewNote: text(row.review_note), reviewedBy: text(row.reviewed_by_name), reviewedAt: text(row.reviewed_at),
  deceasedIs: row.deceased_is === "Beneficiary" ? "Beneficiary" : "Member", memberName: text(row.member_name), beneficiaryRelationship: text(row.beneficiary_relationship), accountEnrollmentId: text(row.account_enrollment_id),
  files: attached,
});

function wholeNumber(value: unknown, label: string) {
  if (value === null || value === undefined || text(value) === "") return null;
  const number = Number(text(value).replace(/,/g, ""));
  if (!Number.isInteger(number) || number < 0 || number > 10_000) throw new Error(`${label} must be a whole number from 0.`);
  return number;
}

function amount(value: unknown, label: string) {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return null;
  const number = Math.round(Number(raw) * 100) / 100;
  if (!Number.isFinite(number) || number < 0 || number > 99_999_999) throw new Error(`${label} must be an amount from 0.`);
  return number;
}

/** The ticked labels that belong to the list, in the list's order; "Other" needs its text. */
function checklist(value: unknown, allowed: readonly string[], other: unknown, label: string) {
  const ticked = Array.isArray(value) ? value.map(text) : [];
  const picked = allowed.filter((item) => ticked.some((tick) => same(tick, item)));
  const otherText = text(other).replace(/\s+/g, " ").slice(0, 200);
  if (ticked.some((tick) => same(tick, "Other")) && !otherText) throw new Error(`Type the other ${label}, or untick Other.`);
  return { picked, other: ticked.some((tick) => same(tick, "Other")) ? otherText : "" };
}

const yesNo = (value: unknown) => value === true || ["yes", "true", "1"].includes(text(value).toLowerCase()) ? true
  : value === false || ["no", "false", "0"].includes(text(value).toLowerCase()) ? false : null;

/** The branches a clerk encodes for (same as Inventory: primary branch and the branches they clerk). */
export const deceasedBranches = inventoryBranches;

/**
 * For each of these branches, every active employee assigned to it (any role or duty, or with it as primary branch), by
 * name, for the MAS field (owner, November 28, 2026: not only those with a MAS role); and every program.
 */
export async function deceasedFormOptions(branchNames: string[]) {
  const [employees, branches, programs] = await Promise.all([getEmployees(), getBranches(), getPrograms()]);
  const mas: Record<string, Array<{ id: string; name: string }>> = {};
  for (const name of branchNames) {
    const branch = branches.find((item) => same(item.name, name));
    mas[name] = employees
      .filter((employee) => employee.status === "active" && ((branch && employee.branchIds.includes(branch.id)) || same(employee.branch, name)))
      .map((employee) => ({ id: employee.id, name: employee.name }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const programList = programs.map((program) => ({ id: program.id, name: program.name, active: program.status === "active" }))
    .sort((a, b) => Number(b.active) - Number(a.active) || a.name.localeCompare(b.name));
  return { mas, programs: programList };
}

/**
 * Members with an account under this branch and MAS, whatever the account's status (a deceased member's may already be
 * Deceased or Forfeited), with the programs of those accounts. For the member field; at most 2,000.
 */
export async function deceasedMemberChoices(branch: string, masName: string) {
  if (!text(branch) || !text(masName)) return [];
  const rows = await getDb().select({
    id: members.member_id, number: members.member_number, surname: members.surname, firstName: members.first_name, middleName: members.middle_name, extension: members.name_extension,
    programId: memberPrograms.program_id, status: memberPrograms.account_status,
  }).from(memberPrograms).innerJoin(members, eq(members.member_id, memberPrograms.member_id))
    .where(and(sql`lower(trim(${memberPrograms.branch})) = ${text(branch).toLowerCase()}`, sql`lower(trim(${memberPrograms.mas})) = ${text(masName).toLowerCase()}`))
    .orderBy(asc(members.surname), asc(members.first_name)).limit(5000);
  const byMember = new Map<string, { id: string; number: string; name: string; programIds: string[]; statuses: string[] }>();
  for (const row of rows) {
    const name = [`${text(row.surname)},`, text(row.firstName), text(row.middleName), text(row.extension)].filter(Boolean).join(" ").replace(/,$/, "");
    const entry = byMember.get(row.id) ?? { id: row.id, number: text(row.number), name, programIds: [], statuses: [] };
    if (!entry.programIds.includes(row.programId)) { entry.programIds.push(row.programId); entry.statuses.push(text(row.status)); }
    byMember.set(row.id, entry);
  }
  return [...byMember.values()].slice(0, 2000);
}

/** The fields of a record, checked. `own` gives the clerk's branches and the form options to check against. */
export async function deceasedFields(input: Record<string, unknown>, own: { names: string[]; primary: string }) {
  const branch = own.names.find((name) => same(name, input.branch)) ?? (text(input.branch) ? "" : own.primary);
  if (!branch) throw new Error(own.names.length ? "Choose one of your branches." : "You have no branch yet. Ask an administrator to set your branch in Employees.");
  const options = await deceasedFormOptions([branch]);

  const masName = text(input.masName).replace(/\s+/g, " ").slice(0, 120);
  if (!masName) throw new Error("Choose the MAS.");
  const mas = options.mas[branch].find((item) => item.id === text(input.masEmployeeId)) ?? options.mas[branch].find((item) => same(item.name, masName));

  // A beneficiary's death on the member's program (owner, December 5, 2026): the member is named apart and stays as they are.
  const beneficiary = text(input.deceasedIs) === "Beneficiary";
  const deceasedName = text(input.deceasedName).replace(/\s+/g, " ").slice(0, 160);
  if (deceasedName.length < 3) throw new Error(beneficiary ? "Type the name of the deceased beneficiary." : "Type the name of the deceased member.");
  const memberName = beneficiary ? text(input.memberName).replace(/\s+/g, " ").slice(0, 160) : "";
  const relationship = beneficiary ? text(input.beneficiaryRelationship).replace(/\s+/g, " ").slice(0, 60) : "";
  if (beneficiary && memberName.length < 3) throw new Error("Choose the member whose program was used for the beneficiary.");
  if (beneficiary && relationship.length < 2) throw new Error("Type who the beneficiary was to the member (son, mother, spouse...).");
  if (beneficiary && same(memberName, deceasedName)) throw new Error("The beneficiary and the member have the same name. If the member died, choose Who died: The member.");

  const program = options.programs.find((item) => item.id === text(input.programId));
  if (!program) throw new Error("Choose the program.");

  const converted = yesNo(input.convertedToServices);
  if (converted === null) throw new Error("Answer Convert to services: Yes or No.");

  const dateOfDeath = text(input.dateOfDeath);
  if (!isDate(dateOfDeath)) throw new Error("Enter the date of death.");
  if (dateOfDeath > manilaToday()) throw new Error("The date of death cannot be after today.");
  const dateOfRelease = text(input.dateOfRelease);
  if (dateOfRelease && !isDate(dateOfRelease)) throw new Error("The date of release is not a valid date.");
  if (dateOfRelease && dateOfRelease < dateOfDeath) throw new Error("The date of release cannot be before the date of death.");

  const requirements = checklist(input.requirements, DECEASED_REQUIREMENTS, input.requirementsOther, "requirement");
  const given = checklist(input.claims, DECEASED_CLAIMS, input.claimsOther, "claim");

  let service: string | null = null, serviceOther: string | null = null;
  if (converted) {
    service = DECEASED_SERVICES.find((item) => same(item, input.service)) ?? null;
    if (!service) throw new Error("Choose the service: Half glass, Full glass or Other.");
    serviceOther = service === "Other" ? text(input.serviceOther).replace(/\s+/g, " ").slice(0, 120) : null;
    if (service === "Other" && !serviceOther) throw new Error("Type the other service.");
  }

  return {
    branch, mas_employee_id: mas?.id ?? null, mas_name: mas?.name ?? masName,
    member_id: text(input.memberId).slice(0, 60) || null, deceased_name: deceasedName,
    deceased_is: beneficiary ? "Beneficiary" : "Member", member_name: memberName || null, beneficiary_relationship: relationship || null,
    program_id: program.id, program_name: program.name, converted_to_services: converted,
    nop: wholeNumber(input.nop, "Number of payments (NOP)"), total_monthly_deposit: amount(input.totalMonthlyDeposit, "Total monthly deposit (TMD)"),
    date_of_death: dateOfDeath,
    requirements_json: requirements.picked, requirements_other: requirements.other || null,
    claims_json: given.picked, claims_other: given.other || null,
    service, service_other: serviceOther,
    ...fullPaymentFields(converted ? amount(input.fullPaymentAmount, "Amount of full payment") : null, input),
    date_of_release: dateOfRelease || null, remarks: text(input.remarks).slice(0, 1000) || null,
  } satisfies Partial<typeof claims.$inferInsert>;
}

/**
 * The full payment and how it was paid (owner, December 4, 2026). Paid by blank or Cash is cash; another method needs
 * its reference. Nothing is kept for a record not converted or without an amount.
 */
function fullPaymentFields(fullPayment: number | null, input: Record<string, unknown>) {
  if (!fullPayment) return { full_payment_amount: fullPayment, full_payment_paid_by: null, full_payment_reference: null };
  const paidBy = text(input.fullPaymentPaidBy).slice(0, 60), nonCash = Boolean(paidBy) && paidBy.toLowerCase() !== "cash";
  const reference = text(input.fullPaymentReference).replace(/\s+/g, " ").slice(0, 100);
  if (nonCash && !reference) throw new Error(`Enter the ${paidBy} reference no. of the full payment.`);
  return { full_payment_amount: fullPayment, full_payment_paid_by: nonCash ? paidBy : null, full_payment_reference: nonCash ? reference : null };
}

/** Paid by must be an active bank or e-wallet method (Master Data); blank is cash. */
async function assertPaidBy(paidBy: string | null) {
  if (!paidBy) return;
  const { getPaymentMethods } = await import("@/lib/remittance-methods");
  const method = (await getPaymentMethods()).find((item) => item.status === "active" && item.name.toLowerCase() === paidBy.toLowerCase());
  if (!method) throw new Error(`Paid by: ${paidBy} is not an active remittance method.`);
  if (method.isCash) throw new Error(`Paid by: ${paidBy} is a cash method; leave Paid by on Cash.`);
  if (isSalaryDeduction(method.name)) throw new Error("Paid by: Salary deduction is for staff programs on Collections, not a full payment.");
}

/** Active bank and e-wallet methods, for the full payment's Paid by. */
export async function fullPaymentMethods() {
  const { getPaymentMethods } = await import("@/lib/remittance-methods");
  return (await getPaymentMethods()).filter((item) => item.status === "active" && !item.isCash && !isSalaryDeduction(item.name)).map((item) => item.name);
}

type Money = { amount: number; paidBy: string; reference: string; on: string };
const moneyOf = (row: Pick<typeof claims.$inferSelect, "status" | "full_payment_amount" | "full_payment_paid_by" | "full_payment_reference" | "full_payment_on">): Money | null =>
  row.status === "Active" && Number(row.full_payment_amount) > 0 && row.full_payment_on
    ? { amount: Number(row.full_payment_amount), paidBy: text(row.full_payment_paid_by), reference: text(row.full_payment_reference), on: text(row.full_payment_on) } : null;
const sameMoney = (a: Money | null, b: Money | null) => (!a && !b) || Boolean(a && b && a.amount === b.amount && same(a.paidBy, b.paidBy) && a.reference === b.reference && a.on === b.on);

/** Refuses a change to money in a report the audit approved (lib/daily-audit.ts reportLockProblem). */
async function assertReportOpen(employeeId: string, money: Money | null) {
  if (!money) return;
  const { reportLockProblem } = await import("@/lib/daily-audit");
  const problem = await reportLockProblem(employeeId, money.on);
  if (problem) throw new Error(`The full payment of ₱${money.amount.toLocaleString("en-US", { minimumFractionDigits: 2 })} is in your report for ${money.on}. ${problem}`);
}

/**
 * The record's own non-cash Bank Deposits record for a full payment by bank or e-wallet: made, changed or voided with
 * the record, dated the report day, with the MAS and the reference. A cash full payment has none (it is cash on hand).
 */
async function writeFullPaymentDeposit(row: { claim_id: string; employee_id: string; employee_name: string | null; branch: string; mas_name: string | null; deceased_name: string; full_payment_deposit_id: string | null }, money: Money | null) {
  const depositsTable = schema.bank_deposits;
  if (row.full_payment_deposit_id) await currentDb().update(depositsTable).set({ status: "Voided", void_reason: `Deceased Members ${row.claim_id} changed` }).where(eq(depositsTable.deposit_id, row.full_payment_deposit_id));
  let depositId: string | null = null;
  if (money?.paidBy) {
    const { addDeposit } = await import("@/lib/clerk-cash");
    const saved = await addDeposit({ date: money.on, amount: money.amount, bankAccount: money.paidBy, transferType: money.paidBy, mas: text(row.mas_name), remarks: `Ref ${money.reference} · Deceased Members ${row.claim_id}: full payment, ${row.deceased_name}`, nonCash: true },
      { employeeId: row.employee_id, name: text(row.employee_name), branch: row.branch });
    depositId = saved.id;
  }
  await currentDb().update(claims).set({ full_payment_deposit_id: depositId }).where(eq(claims.claim_id, row.claim_id));
}

/**
 * Full payments the clerk received (owner, December 4, 2026: the amount of full payment goes to the Entry Clerk's
 * report), on or before `to`: active records converted to services with an amount, by the day it was first recorded.
 * Cash ones are cash received; bank or e-wallet ones are with the bank or e-wallet receipts (lib/clerk-report.ts).
 */
export async function deceasedFullPayments(employeeId: string, to: string) {
  try {
    const rows = await currentDb().select({
      id: claims.claim_id, name: claims.deceased_name, branch: claims.branch, mas: claims.mas_name, amount: claims.full_payment_amount,
      paidBy: claims.full_payment_paid_by, reference: claims.full_payment_reference, on: sql<string>`${claims.full_payment_on}::text`,
    }).from(claims).where(and(eq(claims.employee_id, employeeId), eq(claims.status, "Active"), eq(claims.converted_to_services, true), sql`${claims.full_payment_amount} > 0`, sql`${claims.full_payment_on} <= ${to}::date`))
      .orderBy(asc(claims.full_payment_on), asc(claims.row_seq));
    return rows.map((row) => ({ id: row.id, name: row.name, branch: row.branch, mas: text(row.mas), amount: Number(row.amount), paidBy: text(row.paidBy), reference: text(row.reference), date: text(row.on), cash: !text(row.paidBy) }));
  } catch (error) {
    // Before migration 0068 the columns do not exist yet: no full payments.
    if (/full_payment_on|42703/.test(String((error as { code?: string })?.code ?? "") + String((error as Error)?.message ?? ""))) return [];
    throw error;
  }
}
export type DeceasedFullPayment = Awaited<ReturnType<typeof deceasedFullPayments>>[number];

async function filesFor(ids: string[]) {
  if (!ids.length) return new Map<string, DeceasedFile[]>();
  const rows = await getDb().select().from(files).where(and(inArray(files.claim_id, ids), isNull(files.removed_at))).orderBy(asc(files.row_seq));
  const map = new Map<string, DeceasedFile[]>();
  for (const row of rows) map.set(row.claim_id, [...(map.get(row.claim_id) ?? []), toFile(row)]);
  return map;
}

/** One clerk's records (`employeeId`) or everyone's, newest death first; removed ones only when asked. */
export async function listDeceased(options: { employeeId?: string; includeRemoved?: boolean } = {}): Promise<DeceasedRecord[]> {
  const where = and(options.employeeId ? eq(claims.employee_id, options.employeeId) : undefined, options.includeRemoved ? undefined : eq(claims.status, "Active"));
  const rows = await getDb().select().from(claims).where(where).orderBy(desc(claims.date_of_death), desc(claims.row_seq));
  const attached = await filesFor(rows.map((row) => row.claim_id));
  return rows.map((row) => toRecord(row, attached.get(row.claim_id) ?? []));
}

async function ownRecord(id: string, employeeId: string) {
  const [row] = await getDb().select().from(claims).where(eq(claims.claim_id, text(id)));
  if (!row) throw new Error("Record not found. Refresh the list.");
  if (row.employee_id !== employeeId) throw new Error("Only the clerk who encoded this record changes it.");
  return row;
}

async function withFiles(id: string) {
  const [row] = await getDb().select().from(claims).where(eq(claims.claim_id, id));
  return toRecord(row, (await filesFor([id])).get(id) ?? []);
}

/** Refuses a second active record of the same person with the same date of death. */
async function refuseDuplicate(fields: { deceased_name: string; date_of_death: string }, exceptId = "") {
  const [other] = await getDb().select({ id: claims.claim_id, by: claims.employee_name, branch: claims.branch }).from(claims)
    .where(and(eq(claims.status, "Active"), eq(claims.date_of_death, fields.date_of_death), sql`lower(${claims.deceased_name}) = ${fields.deceased_name.toLowerCase()}`));
  if (other && other.id !== exceptId) throw new Error(`${fields.deceased_name} with this date of death is already encoded (${other.branch}, by ${text(other.by) || "another clerk"}).`);
}

export async function addDeceased(clerk: { employeeId: string; name: string }, input: Record<string, unknown>) {
  const fields = await deceasedFields(input, await deceasedBranches(clerk.employeeId));
  await assertPaidBy(fields.full_payment_paid_by);
  await refuseDuplicate(fields);
  const actor = getEncoder();
  const id = createReadableId("DEC");
  // The full payment counts in the clerk's report of today, the day it is recorded (owner, December 4, 2026).
  const fullPaymentOn = fields.full_payment_amount ? manilaToday() : null;
  await inTransaction(async () => {
    const values = {
      ...fields, claim_id: id, employee_id: clerk.employeeId, employee_name: clerk.name, status: "Active", updated_at: actor.encodedAt, full_payment_on: fullPaymentOn,
      encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: actor.encodedAt,
    };
    await currentDb().insert(claims).values(values);
    const money = moneyOf({ ...values, full_payment_amount: fields.full_payment_amount, full_payment_on: fullPaymentOn });
    if (money?.paidBy) await writeFullPaymentDeposit({ ...values, full_payment_deposit_id: null }, money);
  });
  return withFiles(id);
}

export async function updateDeceased(employeeId: string, id: string, input: Record<string, unknown>) {
  const row = await ownRecord(id, employeeId);
  if (row.status !== "Active") throw new Error("This record was removed. Restore it first.");
  const fields = await deceasedFields(input, await deceasedBranches(employeeId));
  if (row.review_status === "Confirmed" && (text(fields.member_id) !== text(row.member_id) || fields.date_of_death !== text(row.date_of_death) || fields.deceased_is !== row.deceased_is || text(fields.program_id) !== text(row.program_id)))
    throw new Error("This record is confirmed, so who died, the member, the program and the date of death stay. Ask Finance or an Administrator to reopen it to change them.");
  await refuseDuplicate(fields, row.claim_id);
  // A full payment keeps the report day it was first recorded on; one added later counts today.
  const before = moneyOf(row);
  // Saved before December 4, 2026 (no day yet): kept out of the reports while the amount stays the same
  // (scripts/backfill-deceased-full-payments.mts gives them their day).
  const hadAmount = Number(row.full_payment_amount) > 0;
  const legacy = hadAmount && !row.full_payment_on && Number(row.full_payment_amount) === fields.full_payment_amount;
  const fullPaymentOn = !fields.full_payment_amount || legacy ? null : hadAmount && row.full_payment_on ? text(row.full_payment_on) : manilaToday();
  const after = moneyOf({ status: "Active", full_payment_amount: fields.full_payment_amount, full_payment_paid_by: fields.full_payment_paid_by, full_payment_reference: fields.full_payment_reference, full_payment_on: fullPaymentOn });
  const moneyChanged = !sameMoney(before, after) || (Boolean(before) && !same(row.branch, fields.branch));
  if (moneyChanged) {
    await assertReportOpen(employeeId, before);
    await assertReportOpen(employeeId, after);
    if (!same(before?.paidBy, after?.paidBy) || before?.reference !== after?.reference) await assertPaidBy(fields.full_payment_paid_by);
  }
  // A rejected record goes back for confirmation once the clerk fixes it.
  const review = row.review_status === "Rejected" ? { review_status: "Pending", reviewed_by_employee_id: null, reviewed_by_name: null, reviewed_at: null } : {};
  await inTransaction(async () => {
    await currentDb().update(claims).set({ ...fields, ...review, full_payment_on: fullPaymentOn, updated_at: getEncoder().encodedAt }).where(eq(claims.claim_id, row.claim_id));
    if (moneyChanged || (row.full_payment_deposit_id && (!same(row.mas_name, fields.mas_name) || row.deceased_name !== fields.deceased_name)))
      await writeFullPaymentDeposit({ ...row, ...fields }, after);
  });
  return withFiles(row.claim_id);
}

/** Removes a record, with the reason (kept), or restores it. A full payment leaves or comes back to the clerk's report with it. */
export async function setDeceasedRemoved(employeeId: string, id: string, removed: boolean, reason = "") {
  const row = await ownRecord(id, employeeId);
  const actor = getEncoder();
  const money = moneyOf({ ...row, status: "Active" });
  if (removed) {
    if (row.status === "Removed") throw new Error("This record is already removed.");
    if (row.review_status === "Confirmed") throw new Error("This record is confirmed. Ask Finance or an Administrator to reopen it before removing it.");
    if (text(reason).length < 3) throw new Error("Say why the record is removed (encoded twice, wrong person...).");
    await assertReportOpen(employeeId, money);
    await inTransaction(async () => {
      await currentDb().update(claims).set({ status: "Removed", removed_reason: text(reason).slice(0, 200), removed_at: actor.encodedAt, updated_at: actor.encodedAt }).where(eq(claims.claim_id, row.claim_id));
      if (row.full_payment_deposit_id) await writeFullPaymentDeposit(row, null);
    });
  } else {
    if (row.status === "Active") throw new Error("This record is not removed.");
    await refuseDuplicate({ deceased_name: row.deceased_name, date_of_death: text(row.date_of_death) }, row.claim_id);
    await assertReportOpen(employeeId, money);
    await inTransaction(async () => {
      await currentDb().update(claims).set({ status: "Active", removed_reason: null, removed_at: null, review_status: "Pending", reviewed_by_employee_id: null, reviewed_by_name: null, reviewed_at: null, updated_at: actor.encodedAt }).where(eq(claims.claim_id, row.claim_id));
      if (money?.paidBy) await writeFullPaymentDeposit(row, money);
    });
  }
  return withFiles(row.claim_id);
}

/**
 * An Administrator or Finance user reviews a record (the route checks the role):
 * - confirm: a Pending record, not one they encoded. A picked member is marked Deceased with the date of death.
 * - reject: a Pending record, with the reason; the clerk fixes it (back to Pending) or removes it.
 * - reopen: a Confirmed record, with the reason; back to Pending, and the member's status and date of death are put
 *   back to what they were, unless they were changed by hand since (then they are left as they are).
 */
export async function reviewDeceased(reviewer: { employeeId: string; name: string }, id: string, action: "confirm" | "reject" | "reopen", note = "") {
  // The record and its files are read after the transaction: inside it, only the transaction's own connection may be used.
  const { claimId, notes } = await reviewInTransaction(reviewer, id, action, note);
  return { record: await withFiles(claimId), notes };
}

async function reviewInTransaction(reviewer: { employeeId: string; name: string }, id: string, action: "confirm" | "reject" | "reopen", note: string) {
  return inTransaction(async (tx) => {
    const [row] = await tx.select().from(claims).where(eq(claims.claim_id, text(id))).for("update");
    if (!row) throw new Error("Record not found. Refresh the list.");
    if (row.status !== "Active") throw new Error("This record was removed.");
    const actor = getEncoder();
    const reviewed = { reviewed_by_employee_id: reviewer.employeeId, reviewed_by_name: reviewer.name, reviewed_at: actor.encodedAt, updated_at: actor.encodedAt };
    const [member] = row.member_id ? await tx.select({ id: members.member_id, status: members.status, diedOn: members.died_on }).from(members).where(eq(members.member_id, row.member_id)).for("update") : [];
    let notes = "";

    if (action === "confirm") {
      if (row.review_status !== "Pending") throw new Error(`This record is already ${row.review_status.toLowerCase()}.`);
      if (row.employee_id === reviewer.employeeId) throw new Error("You encoded this record, so another Administrator or Finance user confirms it.");
      if (row.member_id && !member) throw new Error("The member picked on this record no longer exists (merged or removed). Reject it so the clerk picks the member again.");
      if (row.deceased_is === "Beneficiary") {
        const ended = await endBeneficiaryAccount(tx, row, reviewer);
        await tx.update(claims).set({ ...reviewed, review_status: "Confirmed", review_note: text(note).slice(0, 300) || null, member_status_before: null, member_died_on_before: null, ...ended.fields }).where(eq(claims.claim_id, row.claim_id));
        return { claimId: row.claim_id, notes: ended.notes };
      }
      const before = member ? { status: member.status, diedOn: member.diedOn } : { status: null, diedOn: null };
      if (member) {
        await tx.update(members).set({ status: DECEASED_STATUS, died_on: row.date_of_death }).where(eq(members.member_id, member.id));
        await recordCorrection("Member status", member.id, `Deceased (Deceased Members record ${row.claim_id}, confirmed by ${reviewer.name})`, before, { status: DECEASED_STATUS, diedOn: row.date_of_death });
        notes = ` ${row.deceased_name} is now marked Deceased.`;
      } else notes = " The name was typed, not picked from the members, so no member status was changed.";
      await tx.update(claims).set({ ...reviewed, review_status: "Confirmed", review_note: text(note).slice(0, 300) || null, member_status_before: before.status, member_died_on_before: before.diedOn }).where(eq(claims.claim_id, row.claim_id));
    } else if (action === "reject") {
      if (row.review_status !== "Pending") throw new Error(`This record is already ${row.review_status.toLowerCase()}.`);
      if (text(note).length < 3) throw new Error("Give the reason for rejecting it, so the clerk knows what to fix.");
      await tx.update(claims).set({ ...reviewed, review_status: "Rejected", review_note: text(note).slice(0, 300) }).where(eq(claims.claim_id, row.claim_id));
    } else {
      if (row.review_status !== "Confirmed") throw new Error("Only a confirmed record is reopened.");
      if (text(note).length < 3) throw new Error("Give the reason for reopening it.");
      if (row.deceased_is === "Beneficiary") notes = await putBackBeneficiaryAccount(tx, row, reviewer, text(note));
      else if (member) {
        const unchanged = text(member.status).toLowerCase() === DECEASED_STATUS.toLowerCase() && text(member.diedOn) === text(row.date_of_death);
        if (unchanged) {
          const back = { status: text(row.member_status_before) || "Active", diedOn: row.member_died_on_before ?? null };
          await tx.update(members).set({ status: back.status, died_on: back.diedOn }).where(eq(members.member_id, member.id));
          await recordCorrection("Member status", member.id, `Reopened Deceased Members record ${row.claim_id} (${reviewer.name}): ${text(note)}`, { status: member.status, diedOn: member.diedOn }, back);
          notes = ` The member status of ${row.deceased_name} is back to ${back.status}.`;
        } else notes = ` The member status of ${row.deceased_name} was changed by hand since, so it was left as it is.`;
      }
      await tx.update(claims).set({ ...reviewed, review_status: "Pending", review_note: text(note).slice(0, 300), member_status_before: null, member_died_on_before: null, account_enrollment_id: null, account_status_before: null, account_deactivated_on_before: null }).where(eq(claims.claim_id, row.claim_id));
    }
    return { claimId: row.claim_id, notes };
  });
}

type Tx = Parameters<Parameters<typeof inTransaction>[0]>[0];
type ClaimRow = typeof claims.$inferSelect;

/**
 * A beneficiary's death on the member's program (owner, December 5, 2026: the member stays Active; the account used
 * ends). The member's one open account of the record's program is Deactivated today, as Members does (it takes no more
 * payments and leaves MAM from next month), with a Program account status correction. Refused while it has entries
 * waiting on a remittance. A typed member, no open account, or more than one open account of the program: nothing is
 * ended and the note says so.
 */
async function endBeneficiaryAccount(tx: Tx, row: ClaimRow, reviewer: { name: string }) {
  const kept = ` ${row.member_name || "The member"} stays as they are (not marked Deceased).`;
  const none = { account_enrollment_id: null, account_status_before: null, account_deactivated_on_before: null };
  if (!row.member_id) return { fields: none, notes: `${kept} The member was typed, not picked, so no account was ended.` };
  if (!row.program_id) return { fields: none, notes: `${kept} No program on the record, so no account was ended.` };
  const { DEACTIVATED, isDeactivated, pendingEntries } = await import("@/lib/account-deactivation");
  const accounts = (await tx.select().from(memberPrograms).where(and(eq(memberPrograms.member_id, row.member_id), eq(memberPrograms.program_id, row.program_id))).for("update"))
    .filter((account) => !isDeactivated(account.status));
  if (!accounts.length) return { fields: none, notes: `${kept} The member has no open ${row.program_name || "program"} account, so none was ended.` };
  if (accounts.length > 1) return { fields: none, notes: `${kept} The member has ${accounts.length} open ${row.program_name || "program"} accounts, so none was ended: deactivate the one used in Members.` };
  const [account] = accounts;
  const pending = await pendingEntries(account.enrollment_id, text(account.member_number), account.program_id);
  if (pending) throw new Error(`The member's ${row.program_name || "program"} account has ${pending} entr${pending === 1 ? "y" : "ies"} still waiting on a remittance. Settle ${pending === 1 ? "it" : "them"} first, then confirm.`);
  const before = { status: text(account.status) || "Active", deactivatedOn: account.deactivated_on ?? null };
  await tx.update(memberPrograms).set({ status: DEACTIVATED, deactivated_on: manilaToday() }).where(eq(memberPrograms.enrollment_id, account.enrollment_id));
  await recordCorrection("Program account status", account.enrollment_id, `Used for the deceased beneficiary ${row.deceased_name} (Deceased Members record ${row.claim_id}, confirmed by ${reviewer.name})`, { status: before.status }, { status: DEACTIVATED });
  return {
    fields: { account_enrollment_id: account.enrollment_id, account_status_before: before.status, account_deactivated_on_before: before.deactivatedOn },
    notes: `${kept} Their ${row.program_name || "program"} account (${account.enrollment_id}) is ended: it takes no more payments and leaves MAM.`,
  };
}

/** Reopening a beneficiary's record puts the account it ended back, unless it was changed by hand since. */
async function putBackBeneficiaryAccount(tx: Tx, row: ClaimRow, reviewer: { name: string }, note: string) {
  if (!row.account_enrollment_id) return "";
  const { isDeactivated } = await import("@/lib/account-deactivation");
  const [account] = await tx.select().from(memberPrograms).where(eq(memberPrograms.enrollment_id, row.account_enrollment_id)).for("update");
  if (!account || !isDeactivated(account.status)) return ` The ${row.program_name || "program"} account was changed by hand since, so it was left as it is.`;
  const back = { status: text(row.account_status_before) || "Active", deactivatedOn: row.account_deactivated_on_before ?? null };
  await tx.update(memberPrograms).set({ status: back.status, deactivated_on: back.deactivatedOn }).where(eq(memberPrograms.enrollment_id, account.enrollment_id));
  await recordCorrection("Program account status", account.enrollment_id, `Reopened Deceased Members record ${row.claim_id} (${reviewer.name}): ${note}`, { status: account.status }, { status: back.status });
  return ` The ${row.program_name || "program"} account (${account.enrollment_id}) is open again.`;
}

/** Attaches one file to the clerk's own active record. */
export async function attachDeceasedFile(employeeId: string, claimId: string, file: { name: string; type: string; bytes: Uint8Array }) {
  const row = await ownRecord(claimId, employeeId);
  if (row.status !== "Active") throw new Error("This record was removed. Restore it first.");
  const extension = DECEASED_FILE_TYPES[text(file.type).toLowerCase()];
  if (!extension) throw new Error(`${file.name || "This file"} cannot be attached: use a photo, PDF, Word or Excel file.`);
  if (!file.bytes.length) throw new Error(`${file.name || "This file"} is empty.`);
  if (file.bytes.length > MAX_DECEASED_FILE_BYTES) throw new Error(`${file.name || "This file"} is over 4 MB. Attach a smaller copy (or a photo, which is shrunk for you).`);
  const [{ count }] = await getDb().select({ count: sql<number>`count(*)::int` }).from(files).where(and(eq(files.claim_id, row.claim_id), isNull(files.removed_at)));
  if (count >= MAX_DECEASED_FILES) throw new Error(`A record holds up to ${MAX_DECEASED_FILES} files. Remove one first.`);
  const actor = getEncoder();
  const id = createReadableId("DECF");
  const path = `deceased/${row.claim_id}/${id}.${extension}`;
  await storePhoto(path, file.bytes, file.type);
  const name = text(file.name).replace(/[\\/:*?"<>|]+/g, "_").slice(0, 160) || `file.${extension}`;
  await getDb().insert(files).values({
    file_id: id, claim_id: row.claim_id, file_name: name, mime_type: file.type, size_bytes: file.bytes.length, storage_path: path,
    encoded_by_user_id: actor.userId, encoded_by_employee_id: actor.employeeId, encoded_by_name: actor.name, encoded_at: actor.encodedAt,
  });
  return withFiles(row.claim_id);
}

/** Takes a file off the clerk's own record; the stored file and its row stay. */
export async function removeDeceasedFile(employeeId: string, fileId: string) {
  const [file] = await getDb().select().from(files).where(eq(files.file_id, text(fileId)));
  if (!file || file.removed_at) throw new Error("File not found. Refresh the list.");
  await ownRecord(file.claim_id, employeeId);
  await getDb().update(files).set({ removed_at: getEncoder().encodedAt }).where(eq(files.file_id, file.file_id));
  return withFiles(file.claim_id);
}

/** A file's bytes for the clerk who encoded the record, or for anyone who sees every record (`canOversee`). */
export async function readDeceasedFile(viewer: { employeeId: string; canOversee: boolean }, fileId: string) {
  const [file] = await getDb().select().from(files).where(eq(files.file_id, text(fileId)));
  if (!file || file.removed_at) throw new Error("File not found.");
  if (!viewer.canOversee) await ownRecord(file.claim_id, viewer.employeeId);
  return { name: file.file_name, type: file.mime_type, bytes: await readStoredFile(file.storage_path) };
}
