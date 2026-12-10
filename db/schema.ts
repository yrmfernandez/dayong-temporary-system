/**
 * PostgreSQL schema (Supabase). One table per former Google Sheets tab, with the same snake_case column names, so each
 * module's rewrite maps column for column. See docs/supabase-migration-plan.md.
 *
 * Types: IDs, codes and phone numbers are text (leading zeroes kept); money is numeric(12,2) read as a JS number;
 * calendar dates are `date` read as "YYYY-MM-DD"; moments are timestamptz read as ISO strings; comma-separated lists
 * stay text as in the sheets; *_json columns are jsonb. Every table has row-level security on with no policies, so
 * Supabase's public API can never reach it; the app connects as the database owner from the server only.
 */
import { sql } from "drizzle-orm";
import { bigint, boolean, date, doublePrecision, index, integer, jsonb, numeric, pgTable, primaryKey, text, time, timestamp, uniqueIndex } from "drizzle-orm/pg-core";

const money = (name: string) => numeric(name, { precision: 12, scale: 2, mode: "number" });
const day = (name: string) => date(name, { mode: "string" });
const moment = (name: string) => timestamp(name, { withTimezone: true, mode: "string" });
/** Who saved the row (lib/encoder-context.ts). */
const encoder = () => ({
  encoded_by_user_id: text(),
  encoded_by_employee_id: text(),
  encoded_by_name: text(),
  encoded_at: moment("encoded_at"),
});
/** Receipt and application numbers compare without spaces or punctuation, ignoring case (lib/duplicate-entries.ts entryKey). */
const entryKey = (column: string) => sql.raw(`upper(regexp_replace(coalesce(${column}, ''), '[^A-Za-z0-9]', '', 'g'))`);
const employeeRef = { onUpdate: "cascade" as const };
/**
 * Every table keeps its rows in the order they were added (row_seq), like rows in a sheet tab. lib/sheets-on-db.ts
 * uses it so code written for Google Sheets ("row 5 of Remittances") reads and writes the same rows here.
 */
const rowSeq = () => ({ row_seq: bigint("row_seq", { mode: "number" }).generatedAlwaysAsIdentity() });

// ---------------------------------------------------------------- organization

export const branches = pgTable("branches", {
  ...rowSeq(),
  branch_id: text().primaryKey(),
  branch_name_code: text().notNull(),
  territory: text(),
  barangay: text(),
  city_municipality: text(),
  province: text(),
  country: text(),
  postal_code: text(),
  contact_number: text(),
  email: text(),
  date_opened: day("date_opened"),
  date_closed: day("date_closed"),
  status: text(),
  ...encoder(),
  // Where the office is, for the clock-in location check (migration 0027, October 24, 2026). Blank: not checked yet.
  latitude: doublePrecision(),
  longitude: doublePrecision(),
  location_radius_m: integer(),
  location_set_by: text(),
  location_set_at: moment("location_set_at"),
  /** Area at the start of its Fully Paid certificate numbers, e.g. DAVAO, DAVNOR, DDO, SDS (migration 0030). */
  certificate_prefix: text(),
}, (t) => [uniqueIndex("branches_name_code_key").on(t.branch_name_code)]).enableRLS();

export const employees = pgTable("employees", {
  ...rowSeq(),
  employee_id: text().primaryKey(),
  full_name: text().notNull(),
  primary_branch: text(),
  operational_roles: text(),
  employment_status: text(),
  contact_number: text(),
  email: text(),
  date_hired: day("date_hired"),
  created_at: moment("created_at"),
  ...encoder(),
}, (t) => [index("employees_full_name_idx").on(sql`lower(${t.full_name})`)]).enableRLS();

export const employee_branches = pgTable("employee_branches", {
  ...rowSeq(),
  assignment_id: text().primaryKey(),
  employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  branch_id: text().notNull().references(() => branches.branch_id, { onUpdate: "cascade" }),
  // What the employee does in this branch (owner, November 5, 2026; lib/employees.ts).
  clerk_duty: boolean().notNull().default(true),
  mas_duty: boolean().notNull().default(true),
  // MAS-Officer (owner, November 16, 2026): their MAS Report covers the branches where this is on.
  officer_duty: boolean().notNull().default(true),
  ...encoder(),
}, (t) => [
  index("employee_branches_employee_idx").on(t.employee_id),
  uniqueIndex("employee_branches_employee_branch_key").on(t.employee_id, t.branch_id),
]).enableRLS();

export const roles = pgTable("roles", {
  ...rowSeq(),
  role_id: text().primaryKey(),
  role_name: text().notNull(),
  description: text(),
  manage_users: boolean().notNull().default(false),
  manage_attendance: boolean().notNull().default(false),
  view_attendance_reports: boolean().notNull().default(false),
  status: text(),
  ...encoder(),
  page_access: text(),
}).enableRLS();

export const users = pgTable("users", {
  ...rowSeq(),
  user_id: text().primaryKey(),
  employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  full_name: text(),
  password_hash: text().notNull(),
  status: text(),
  created_at: moment("created_at"),
  role_id: text().references(() => roles.role_id),
  ...encoder(),
}, (t) => [uniqueIndex("users_employee_id_key").on(t.employee_id)]).enableRLS();

export const user_roles = pgTable("user_roles", {
  ...rowSeq(),
  user_id: text().notNull().references(() => users.user_id, { onDelete: "cascade" }),
  role_id: text().notNull().references(() => roles.role_id),
  ...encoder(),
}, (t) => [primaryKey({ columns: [t.user_id, t.role_id] })]).enableRLS();

export const system_settings = pgTable("system_settings", {
  ...rowSeq(),
  setting_key: text().primaryKey(),
  value: text(),
  updated_at: moment("updated_at"),
  updated_by: text(),
}).enableRLS();

export const holidays = pgTable("holidays", {
  ...rowSeq(),
  holiday_id: text().primaryKey(),
  holiday_date: day("holiday_date").notNull(),
  name: text().notNull(),
  holiday_type: text(),
  notes: text(),
  ...encoder(),
}, (t) => [index("holidays_date_idx").on(t.holiday_date)]).enableRLS();

export const remittance_methods = pgTable("remittance_methods", {
  ...rowSeq(),
  remittance_method_id: text().primaryKey(),
  method_name: text().notNull(),
  is_cash: boolean().notNull().default(false),
  requires_reference: boolean().notNull().default(false),
  status: text(),
  ...encoder(),
}).enableRLS();

// ---------------------------------------------------------------- programs

export const program_categories = pgTable("program_categories", {
  ...rowSeq(),
  category_id: text().primaryKey(),
  category_name: text().notNull(),
  status: text(),
  description: text(),
  ...encoder(),
}).enableRLS();

export const programs = pgTable("programs", {
  ...rowSeq(),
  program_id: text().primaryKey(),
  program_code: text(),
  program_name: text().notNull(),
  base_pay: money("base_pay"),
  status: text(),
  description: text(),
  ...encoder(),
  registration_fee_required: boolean().notNull().default(false),
  registration_amount: money("registration_amount"),
  pay_balance_total: money("pay_balance_total"),
  age_restricted: boolean().notNull().default(false),
  min_age: integer(),
  max_age: integer(),
  new_sale_incentive_type: text(),
  new_sale_incentive_amount: money("new_sale_incentive_amount"),
  category_id: text().references(() => program_categories.category_id),
  new_sale_amount_editable: boolean().notNull().default(false),
  collection_amount_editable: boolean().notNull().default(false),
  /** Flexible payments: base_pay is the minimum monthly payment and amounts follow what is paid (lib/account-rules.ts). */
  flexible: boolean().notNull().default(false),
  /** Null = no maximum for a flexible monthly payment. */
  max_monthly_payment: money("max_monthly_payment"),
  /**
   * Flexible payments (owner, November 4, 2026): the usual monthly payment, filled in and shown as due instead of the
   * minimum. Null = none, so the minimum (base_pay) is used. A member may still pay down to the minimum.
   */
  flexible_base_pay: money("flexible_base_pay"),
}).enableRLS();

export const program_incentives = pgTable("program_incentives", {
  ...rowSeq(),
  incentive_id: text().primaryKey(),
  program_id: text().notNull().references(() => programs.program_id),
  role: text(),
  from_month: integer(),
  to_month: integer(),
  incentive_type: text(),
  mark_up: money("mark_up"),
  incentive_amount: money("incentive_amount"),
  ...encoder(),
  branch_id: text().references(() => branches.branch_id, { onUpdate: "cascade" }),
  /** Non-commissionable period (owner, October 10, 2026): only the Collector earns; the MAS gets nothing (lib/remittance.ts). */
  non_commissionable: boolean().notNull().default(false),
  /** No longer used (November 9, 2026): Different incentives are typed on each collection (collections.different_incentive_type), not set on Programs. Kept so older code still reads; always false. */
  different: boolean().notNull().default(false),
}, (t) => [index("program_incentives_program_idx").on(t.program_id)]).enableRLS();

// ---------------------------------------------------------------- members

export const members = pgTable("members", {
  ...rowSeq(),
  member_id: text().primaryKey(),
  member_number: text().notNull(),
  surname: text().notNull(),
  first_name: text().notNull(),
  middle_name: text(),
  name_extension: text(),
  birthdate: day("birthdate"),
  birthplace: text(),
  gender: text(),
  age: integer(),
  civil_status: text(),
  member_contact: text(),
  address: text(),
  claimant_name: text(),
  claimant_contact: text(),
  claimant_same_address: boolean().notNull().default(false),
  claimant_address: text(),
  status: text(),
  /** Date of death (migration 0037): set with status Deceased through an approved Dropout; a record, not the quota date. */
  died_on: day("died_on"),
  ...encoder(),
}, (t) => [
  uniqueIndex("members_member_number_key").on(t.member_number),
  index("members_name_idx").on(sql`lower(${t.surname})`, sql`lower(${t.first_name})`),
]).enableRLS();

export const member_programs = pgTable("member_programs", {
  ...rowSeq(),
  enrollment_id: text().primaryKey(),
  member_id: text().notNull().references(() => members.member_id),
  member_number: text(),
  program_id: text().notNull().references(() => programs.program_id),
  doi: day("doi"),
  /** The time of the DOI (owner, October 19, 2026: some programs need it); the New Sale's encoding time unless edited. */
  doi_time: time("doi_time"),
  branch: text(),
  mas: text(),
  remittance_method: text(),
  registration_fee: boolean().notNull().default(false),
  registration_amount: money("registration_amount"),
  amount_paid: money("amount_paid"),
  program_terms: text(),
  status: text(),
  date_created: moment("date_created"),
  ...encoder(),
  account_status: text(),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
  mas_employee_id: text().references(() => employees.employee_id, employeeRef),
  /**
   * The Collector assigned to this account (owner, November 6, 2026; migration 0045): who sees it in the Collector workspace
   * and on My assigned members in Submit Collections. Set by hand (Members, Edit / Corrections), never by a payment.
   */
  collector_employee_id: text().references(() => employees.employee_id, employeeRef),
  /**
   * Forfeited as carried from the old system: holds whatever the receipts say (migration 0029, October 26, 2026). A
   * Forfeited the app worked out is only account_status, so a corrected history can reopen the account.
   */
  forfeit_held: boolean().notNull().default(false),
  /**
   * Fully Paid (migration 0030, October 27, 2026): the account's full payment and its certificate. Set when the receipts
   * reach the program's total (source "Receipts"), when recorded by hand ("Manual"), or from the old Fully Paid form
   * ("Old list"). While fully_paid_on is set the account is Fully Paid: no dues, no status clock, no more payments.
   * Certificate numbers are AREA + YEAR + "-" + sequence (e.g. DAVAO2026-038), the area from the branch's prefix.
   */
  fully_paid_on: day("fully_paid_on"),
  fully_paid_total: money("fully_paid_total"),
  fully_paid_source: text(),
  fully_paid_recorded_by: text(),
  certificate_number: text(),
  certificate_status: text(),
  certificate_released_on: day("certificate_released_on"),
  certificate_released_by: text(),
  /**
   * The day the account was deactivated (dropped out, deceased, entered by mistake; migration 0037). MAM still counts it
   * in that month and stops from the next, so finished months keep their quota. Blank on accounts deactivated before
   * October 31, 2026: those stay out of every month, as before.
   */
  deactivated_on: day("deactivated_on"),
}, (t) => [uniqueIndex("member_programs_certificate_key").on(t.certificate_number).where(sql`${t.certificate_number} is not null`), index("member_programs_branch_id_idx").on(t.branch_id), index("member_programs_mas_employee_id_idx").on(t.mas_employee_id), 
  // A member enrolls in each program once (app/api/sales/route.ts checks first; this stops two racing saves).
  uniqueIndex("member_programs_member_program_key").on(t.member_id, t.program_id),
  index("member_programs_member_idx").on(t.member_id),
  index("member_programs_program_idx").on(t.program_id),
  index("member_programs_mas_idx").on(t.mas),
  index("member_programs_collector_idx").on(t.collector_employee_id),
  index("member_programs_branch_idx").on(t.branch),
]).enableRLS();

export const member_transfers = pgTable("member_transfers", {
  ...rowSeq(),
  transfer_id: text().primaryKey(),
  enrollment_id: text().references(() => member_programs.enrollment_id),
  member_id: text().references(() => members.member_id),
  member_number: text(),
  program_id: text(),
  branch: text(),
  from_mas: text(),
  to_mas: text(),
  to_employee_id: text().references(() => employees.employee_id, employeeRef),
  reason: text(),
  ...encoder(),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
  from_employee_id: text().references(() => employees.employee_id, employeeRef),
}, (t) => [index("member_transfers_branch_id_idx").on(t.branch_id), index("member_transfers_from_employee_id_idx").on(t.from_employee_id), index("member_transfers_enrollment_idx").on(t.enrollment_id)]).enableRLS();

// ---------------------------------------------------------------- remittances (parent of sales and collections links)

export const remittances = pgTable("remittances", {
  ...rowSeq(),
  remittance_id: text().primaryKey(),
  branch: text(),
  mas: text(),
  date_remitted: day("date_remitted"),
  status: text(),
  created_at: moment("created_at"),
  ...encoder(),
  gross_collection: money("gross_collection"),
  total_remittance: money("total_remittance"),
  difference: money("difference"),
  accountable_employee_id: text().references(() => employees.employee_id, employeeRef),
  accountable_role: text(),
  collection_count: integer(),
  received_by_employee_id: text(),
  received_by_name: text(),
  decision_by_user_id: text(),
  decision_by_employee_id: text(),
  decision_by_name: text(),
  decision_at: moment("decision_at"),
  remarks: text(),
  rejection_reason: text(),
  fidelity_amount: money("fidelity_amount"),
  /** A Fidelity entry handed in later: how it was paid (owner, December 2, 2026); blank = cash. */
  fidelity_paid_by: text(),
  fidelity_reference: text(),
  remittance_type: text(),
  time_remitted: text(),
  cash_count: text(),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
  mas_employee_id: text().references(() => employees.employee_id, employeeRef),
}, (t) => [index("remittances_branch_id_idx").on(t.branch_id), index("remittances_mas_employee_id_idx").on(t.mas_employee_id), 
  index("remittances_status_idx").on(t.status),
  index("remittances_encoder_idx").on(t.encoded_by_employee_id),
  index("remittances_date_idx").on(t.date_remitted),
]).enableRLS();

// ---------------------------------------------------------------- new sales

export const sales = pgTable("sales", {
  ...rowSeq(),
  sale_id: text().primaryKey(),
  date_created: moment("date_created"),
  branch: text(),
  mas: text(),
  date_remitted: day("date_remitted"),
  member_number: text(),
  surname: text(),
  first_name: text(),
  middle_name: text(),
  name_extension: text(),
  birthdate: day("birthdate"),
  birthplace: text(),
  gender: text(),
  age: integer(),
  civil_status: text(),
  member_contact: text(),
  address: text(),
  claimant_name: text(),
  claimant_contact: text(),
  claimant_same_address: boolean().notNull().default(false),
  claimant_address: text(),
  program_id: text().notNull().references(() => programs.program_id),
  doi: day("doi"),
  /** The time of the DOI, as on the account (member_programs.doi_time). */
  doi_time: time("doi_time"),
  payment_method: text(),
  registration_fee: boolean().notNull().default(false),
  registration_amount: money("registration_amount"),
  amount_paid: money("amount_paid"),
  notes: text(),
  application_no: text(),
  or_number: text(),
  or_date: day("or_date"),
  ...encoder(),
  remittance_status: text(),
  linked_remittance_id: text().references(() => remittances.remittance_id),
  accountable_employee_id: text().references(() => employees.employee_id, employeeRef),
  penalty_amount: money("penalty_amount"),
  penalty_note: text(),
  mas_incentive: money("mas_incentive"),
  remittance_amount: money("remittance_amount"),
  fidelity_amount: money("fidelity_amount"),
  /** How the Fidelity and penalty were paid (owner, December 2, 2026; lib/payment-parts.ts): blank = same as the remittance method. */
  fidelity_paid_by: text(),
  fidelity_reference: text(),
  penalty_paid_by: text(),
  penalty_reference: text(),
  forfeited_incentive: money("forfeited_incentive"),
  backdate_reason: text(),
  /** Why the Date Remitted is not the day the MAS was cleared (owner, October 13, 2026). */
  date_remitted_reason: text(),
  /** Why this sale earns the MAS no incentive (owner, October 20, 2026): its whole amount is remitted. */
  no_incentive_reason: text(),
  /** Cash on spot (owner, November 26, 2026; lib/remittance.ts CASH_ON_SPOT_RATE): the member paid the whole program on this New Sale; the MAS keeps 20%. */
  cash_on_spot: boolean().notNull().default(false),
  /** The reference no. of a bank or e-wallet batch (owner, November 27, 2026), typed by the Entry Clerk; blank on cash batches and MAS submissions. */
  payment_reference: text(),
  /** The clearing (handover of cash) the clerk picked for this batch (owner, October 29, 2026; lib/clearing.ts). Blank before then. */
  clearing_id: text(),
  /** An Administrator's decision on the incentive (owner, October 23, 2026; lib/incentive-decision.ts): "Keep" or "Forfeit" overrides the 3:00 PM rule; blank follows it. */
  incentive_decision: text(),
  incentive_decision_reason: text(),
  incentive_decision_by: text(),
  incentive_decision_at: moment("incentive_decision_at"),
  /** Normalized application_no; one sale per application number. */
  application_key: text().generatedAlwaysAs(entryKey("application_no")),
  /** True only on the second or later copy of an application number that was already duplicated before the move. */
  legacy_duplicate: boolean().notNull().default(false),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
  mas_employee_id: text().references(() => employees.employee_id, employeeRef),
}, (t) => [index("sales_branch_id_idx").on(t.branch_id), index("sales_mas_employee_id_idx").on(t.mas_employee_id), 
  uniqueIndex("sales_application_key_unique").on(t.application_key).where(sql`${t.application_key} <> '' and not ${t.legacy_duplicate}`),
  index("sales_application_key_idx").on(t.application_key, t.row_seq),
  index("sales_encoder_idx").on(t.encoded_by_employee_id, t.encoded_at),
  index("sales_remittance_status_idx").on(t.remittance_status),
  index("sales_member_number_idx").on(t.member_number),
  index("sales_linked_remittance_idx").on(t.linked_remittance_id),
]).enableRLS();

/**
 * Clearing (October 8, 2026): after checking a MAS's physical receipts and bank slips, the entry clerk lists them here.
 * The clearing time is when the cash was received, so entries encoded later keep the incentive they earned
 * (lib/clearing.ts). Open until that MAS's entries for the day are sent for approval (Encoded) or it is removed.
 */
export const clearings = pgTable("clearings", {
  ...rowSeq(),
  clearing_id: text().primaryKey(),
  branch: text().notNull(),
  employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  employee_name: text(),
  cleared_at: moment("cleared_at").notNull(),
  cleared_date: day("cleared_date").notNull(),
  amount: money("amount"),
  notes: text(),
  status: text().notNull().default("Open"),
  remittance_id: text(),
  closed_at: moment("closed_at"),
  closed_reason: text(),
  /** What the person is remitting (owner, October 10, 2026): "Both", "New Sales" or "Collections"; each is tracked on its own. */
  covers: text().notNull().default("Both"),
  /**
   * The handover counted at Mark remitted (owner, November 28, 2026; from December 1, 2026; lib/mas-handover.ts): how the
   * MAS remitted, one line per method ({ method, cash, amount, reference, counts }), the cash counted by denomination.
   * Null on clearings without a count (before then, or Mark cleared). The short or over is worked out once, when the
   * last batch of the handover is saved (handover_closed_at, handover_variance_id).
   */
  handover_lines: jsonb(),
  handover_note: text(),
  handover_closed_at: moment("handover_closed_at"),
  handover_variance_id: text(),
  ...encoder(),
}, (t) => [index("clearings_employee_date_idx").on(t.employee_id, t.cleared_date), index("clearings_status_idx").on(t.status)]).enableRLS();

/**
 * New Sales a MAS submits from the field (MAS New Sales page). An Entry Clerk assigned to the branch reviews one on New
 * Sales → Submitted by MAS and saves it as a normal New Sales batch (status Saved, sale_ids set in the same transaction),
 * or returns it with a reason. `sales` holds the sale cards exactly as the form keeps them.
 */
export const sale_submissions = pgTable("sale_submissions", {
  ...rowSeq(),
  submission_id: text().primaryKey(),
  branch_id: text().notNull(),
  branch: text().notNull(),
  mas_employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  mas: text().notNull(),
  status: text().notNull().default("Submitted"),
  sales: jsonb().notNull(),
  sale_count: integer().notNull(),
  total_amount: money("total_amount").notNull(),
  submitted_at: moment("submitted_at").notNull(),
  return_reason: text(),
  reviewed_by_employee_id: text(),
  reviewed_by_name: text(),
  reviewed_at: moment("reviewed_at"),
  sale_ids: text(),
  /** Mark remitted (owner, November 3, 2026), as for collections: the clearing recorded when the clerk received the cash. */
  clearing_id: text(),
  remitted_at: moment("remitted_at"),
  remitted_by_name: text(),
  /** When the MAS saw this batch was rejected: its red number clears (lib/notifications.ts). */
  rejection_seen_at: moment("rejection_seen_at"),
  ...encoder(),
}, (t) => [
  index("sale_submissions_branch_status_idx").on(t.branch_id, t.status),
  index("sale_submissions_mas_idx").on(t.mas_employee_id),
]).enableRLS();

/**
 * Collections a MAS submits from the field (Submit Collections page, owner, October 31, 2026). The MAS picks their own
 * members and how many months each paid; the OR date is the day the member was added. An Entry Clerk assigned to the
 * branch reviews and corrects one on Collections → Submitted by MAS (the MAS cannot change it), types the OR numbers,
 * picks the MAS's handover in From Clearing and saves it as a normal Collections batch (status Saved, collection_ids set
 * in the same transaction), or rejects it with a reason (status Rejected). `entries` holds what the MAS chose
 * (lib/collection-submissions.ts SubmittedCollection).
 */
export const collection_submissions = pgTable("collection_submissions", {
  ...rowSeq(),
  submission_id: text().primaryKey(),
  branch_id: text().notNull(),
  branch: text().notNull(),
  mas_employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  mas: text().notNull(),
  status: text().notNull().default("Submitted"),
  entries: jsonb().notNull(),
  entry_count: integer().notNull(),
  total_amount: money("total_amount").notNull(),
  total_incentive: money("total_incentive").notNull(),
  submitted_at: moment("submitted_at").notNull(),
  return_reason: text(),
  reviewed_by_employee_id: text(),
  reviewed_by_name: text(),
  reviewed_at: moment("reviewed_at"),
  collection_ids: text(),
  /** Mark remitted: the clerk received the cash; a Clearing is recorded at that moment and its time decides the incentive. */
  clearing_id: text(),
  remitted_at: moment("remitted_at"),
  remitted_by_name: text(),
  /**
   * Who collected (owner, November 3, 2026): "MAS", their own members; or "Collector", a Collector collecting the members
   * of another MAS (member_mas), with ORC (outright commission) set for the whole batch. The submitter stays accountable.
   */
  collected_by: text().notNull().default("MAS"),
  member_mas_employee_id: text(),
  member_mas: text(),
  orc: boolean().notNull().default(false),
  /** A Collector's batch marked DTO (owner, November 11, 2026): no incentive, the whole amount remitted. */
  dto: boolean().notNull().default(false),
  /** When the MAS saw this batch was rejected: its red number clears (lib/notifications.ts). */
  rejection_seen_at: moment("rejection_seen_at"),
  /** Sent by the nightly job because the MAS never pressed Submit (owner, November 4, 2026): the clerk is warned to contact them. */
  auto_submitted: boolean().notNull().default(false),
  ...encoder(),
}, (t) => [
  index("collection_submissions_branch_status_idx").on(t.branch_id, t.status),
  index("collection_submissions_mas_idx").on(t.mas_employee_id),
]).enableRLS();

/**
 * The batch a MAS or Collector is still filling on Submit Collections (owner, November 4, 2026), one row per person, so
 * the nightly job can send what they forgot to submit (lib/collection-submissions.ts autoSubmitCollectionDrafts).
 */
export const collection_drafts = pgTable("collection_drafts", {
  ...rowSeq(),
  employee_id: text().primaryKey().references(() => employees.employee_id, employeeRef),
  collected_by: text().notNull().default("MAS"),
  member_mas_employee_id: text(),
  orc: boolean().notNull().default(false),
  dto: boolean().notNull().default(false),
  /** [{ enrollmentId, months, amount, waiver, addedOn }]; addedOn is the day the member was added, their OR date if sent automatically. */
  entries: jsonb().notNull(),
  updated_at: moment("updated_at").notNull(),
}).enableRLS();

/**
 * Dropout requests (owner, October 31, 2026; lib/dropouts.ts): an Entry Clerk asks to drop one member's program
 * account(s), with a reason; an Administrator approves (the accounts are deactivated that day, and a Deceased reason
 * also marks the member Deceased with the date of death) or rejects it with a note.
 */
export const dropout_requests = pgTable("dropout_requests", {
  ...rowSeq(),
  request_id: text().primaryKey(),
  branch_id: text(),
  branch: text().notNull(),
  /** No foreign key: merging or deleting a member must not be blocked by an old request. */
  member_id: text().notNull(),
  member_number: text().notNull(),
  member_name: text().notNull(),
  /** [{ enrollmentId, programId, programName, accountStatus }] */
  accounts: jsonb().notNull(),
  /** Dropped out, Deceased, Entered by mistake, Other */
  reason_type: text().notNull(),
  reason: text().notNull(),
  died_on: day("died_on"),
  status: text().notNull().default("Pending"),
  requested_at: moment("requested_at").notNull(),
  requested_by_employee_id: text(),
  requested_by_name: text(),
  reviewed_by_name: text(),
  reviewed_at: moment("reviewed_at"),
  review_note: text(),
  ...encoder(),
}, (t) => [
  index("dropout_requests_status_idx").on(t.status),
  index("dropout_requests_member_idx").on(t.member_id),
]).enableRLS();

/**
 * Reject requests (owner, November 20, 2026; lib/entry-reject-requests.ts): an Entry Clerk asks, with a reason, for one
 * of their entries waiting for approval to be rejected; an approver accepts it (its remittance slip is rejected and the
 * batch returned to the clerk with that reason, to fix or remove the entry) or declines it with a note.
 */
export const entry_reject_requests = pgTable("entry_reject_requests", {
  ...rowSeq(),
  request_id: text().primaryKey(),
  /** New Sale or Collection */
  entry_kind: text().notNull(),
  /** No foreign key: an entry removed after the request must not be blocked by it. */
  entry_id: text().notNull(),
  remittance_id: text().notNull(),
  branch: text(),
  member_number: text(),
  member_name: text(),
  /** OR number (collection) or application number (New Sale). */
  reference: text(),
  amount: money("amount"),
  reason: text().notNull(),
  /** Pending, Accepted, Declined */
  status: text().notNull().default("Pending"),
  requested_at: moment("requested_at").notNull(),
  requested_by_employee_id: text(),
  requested_by_name: text(),
  reviewed_by_name: text(),
  reviewed_at: moment("reviewed_at"),
  review_note: text(),
  ...encoder(),
}, (t) => [
  index("entry_reject_requests_status_idx").on(t.status),
  index("entry_reject_requests_entry_idx").on(t.entry_id),
]).enableRLS();

/**
 * The cash an Entry Clerk physically holds for a branch, counted at the start of a day (owner, November 24, 2026), the
 * starting point from which the clerk report carries the cash on hand (lib/cash-position.ts): the first on December 1,
 * 2026, and later ones whenever the cash is counted again. Finance or an Administrator confirms a count before it is used.
 */
export const cash_counts = pgTable("cash_counts", {
  ...rowSeq(),
  count_id: text().primaryKey(),
  employee_id: text().notNull(),
  employee_name: text(),
  branch: text().notNull(),
  /** Counted before that day's transactions: the cash held at the start of this day. */
  count_date: day("count_date").notNull(),
  amount: money("amount").notNull(),
  /** By denomination, e.g. "1000x3, 500x1" (lib/cash-count.ts); optional. */
  denominations: text(),
  note: text(),
  /** Pending, Confirmed, Rejected */
  status: text().notNull().default("Pending"),
  decided_by_employee_id: text(),
  decided_by_name: text(),
  decided_at: moment("decided_at"),
  decision_note: text(),
  ...encoder(),
}, (t) => [
  index("cash_counts_clerk_idx").on(t.employee_id, t.count_date),
  index("cash_counts_status_idx").on(t.status),
]).enableRLS();

/**
 * Pending cash, per MAS (owner, December 2, 2026; lib/pending-cash.ts): cash an Entry Clerk received from a MAS and holds
 * for a branch, to be encoded on a later day. It is in the report's cash on hand until encoded (pending_cash_uses) or
 * closed with the rest (returned, typed wrong, encoded elsewhere). Status is Open or Voided; how much is encoded is
 * worked out from the uses.
 */
export const pending_cash = pgTable("pending_cash", {
  ...rowSeq(),
  pending_id: text().primaryKey(),
  employee_id: text().notNull(),
  employee_name: text(),
  branch: text().notNull(),
  mas_employee_id: text(),
  mas_name: text().notNull(),
  /** Collections, New Sales or Both */
  entry_kind: text().notNull().default("Collections"),
  amount: money("amount").notNull(),
  received_on: day("received_on").notNull(),
  note: text(),
  /** Open or Voided */
  status: text().notNull().default("Open"),
  void_reason: text(),
  /** The rest closed without encoding: how much, what happened (Returned to MAS, Typed wrong, Encoded elsewhere), why, on which day. */
  closed_amount: money("closed_amount"),
  close_kind: text(),
  close_reason: text(),
  closed_on: day("closed_on"),
  closed_by_name: text(),
  /**
   * Paid by (owner, December 3, 2026): blank is cash (in the cash on hand); a bank or e-wallet method with its reference is
   * money in the bank, with the bank receipts, never cash. deposit_id: the line's own Bank Deposits record, for the part
   * not already recorded by a handover.
   */
  paid_by: text(),
  reference: text(),
  deposit_id: text(),
  ...encoder(),
}, (t) => [
  index("pending_cash_clerk_idx").on(t.employee_id, t.received_on),
  index("pending_cash_mas_idx").on(t.mas_employee_id, t.status),
]).enableRLS();

/** A batch that encoded part or all of a pending cash line: which entries, how much, on the day it was encoded. */
export const pending_cash_uses = pgTable("pending_cash_uses", {
  ...rowSeq(),
  use_id: text().primaryKey(),
  pending_id: text().notNull(),
  entry_kind: text().notNull(),
  entry_ids: jsonb().$type<string[]>().notNull(),
  amount: money("amount").notNull(),
  applied_on: day("applied_on").notNull(),
  ...encoder(),
}, (t) => [
  index("pending_cash_uses_pending_idx").on(t.pending_id),
  index("pending_cash_uses_entries_idx").using("gin", t.entry_ids),
]).enableRLS();

/**
 * Inventory (owner, November 26, 2026): what each Entry Clerk keeps for a branch (supplies, forms, equipment), listed
 * by the clerk and seen by Administrators and Finance (lib/inventory.ts). A removed item keeps its row with the reason.
 */
export const inventory_items = pgTable("inventory_items", {
  ...rowSeq(),
  item_id: text().primaryKey(),
  /** The clerk whose list it is. */
  employee_id: text().notNull(),
  employee_name: text(),
  branch: text().notNull(),
  name: text().notNull(),
  category: text(),
  quantity: integer().notNull().default(0),
  unit: text(),
  /** Good, Needs repair, Damaged, Missing */
  condition: text().notNull().default("Good"),
  /** Low stock: flagged when the quantity is at or below this; blank for none. */
  min_quantity: integer(),
  unit_cost: money("unit_cost"),
  note: text(),
  /** The last day the clerk confirmed the item is there as listed. */
  last_checked_on: day("last_checked_on"),
  /** Active, Removed */
  status: text().notNull().default("Active"),
  removed_reason: text(),
  removed_at: moment("removed_at"),
  updated_at: moment("updated_at"),
  ...encoder(),
}, (t) => [
  index("inventory_items_clerk_idx").on(t.employee_id, t.status),
  index("inventory_items_branch_idx").on(t.branch),
]).enableRLS();

/**
 * Deceased Members (owner, November 26, 2026): what an Entry Clerk encodes when a member dies: who, the program and
 * its NOP and total monthly deposit, the date of death, which requirements were handed in and which claims were given,
 * whether the account was converted to services (casket and full payment) and when it was released
 * (lib/deceased-members.ts). Requirement and claim lists are jsonb arrays of the ticked labels. A removed record keeps
 * its row with the reason.
 */
export const deceased_claims = pgTable("deceased_claims", {
  ...rowSeq(),
  claim_id: text().primaryKey(),
  /** The clerk who encoded it (only they change it). */
  employee_id: text().notNull(),
  employee_name: text(),
  branch: text().notNull(),
  mas_employee_id: text(),
  mas_name: text(),
  /** The member, when picked from the branch and MAS list; blank when the name was typed. */
  member_id: text(),
  /** Name of the deceased member or beneficiary. */
  deceased_name: text().notNull(),
  program_id: text(),
  program_name: text(),
  converted_to_services: boolean().notNull().default(false),
  nop: integer(),
  total_monthly_deposit: money("total_monthly_deposit"),
  date_of_death: day("date_of_death").notNull(),
  requirements_json: jsonb().$type<string[]>().notNull().default([]),
  requirements_other: text(),
  claims_json: jsonb().$type<string[]>().notNull().default([]),
  claims_other: text(),
  /** Half glass, Full glass, Other (with service_other); only when converted to services. */
  service: text(),
  service_other: text(),
  full_payment_amount: money("full_payment_amount"),
  /**
   * The full payment is money the clerk receives (owner, December 4, 2026): it counts in the clerk's report of
   * full_payment_on, the day it was first recorded. Paid by: blank is cash (cash on hand); a bank or e-wallet method,
   * with its reference, goes with the bank or e-wallet receipts and has its own non-cash Bank Deposits record
   * (full_payment_deposit_id), changed or voided with the record (lib/deceased-members.ts).
   */
  full_payment_paid_by: text(),
  full_payment_reference: text(),
  full_payment_on: day("full_payment_on"),
  full_payment_deposit_id: text(),
  date_of_release: day("date_of_release"),
  remarks: text(),
  /**
   * Pending, Confirmed, Rejected (owner, November 26, 2026): an Administrator or Finance user confirms the record; only
   * then is a picked member marked Deceased with the date of death. member_status_before and member_died_on_before keep
   * what the member had, so reopening a confirmed record puts it back.
   */
  review_status: text().notNull().default("Pending"),
  review_note: text(),
  reviewed_by_employee_id: text(),
  reviewed_by_name: text(),
  reviewed_at: moment("reviewed_at"),
  member_status_before: text(),
  member_died_on_before: day("member_died_on_before"),
  /**
   * Member or Beneficiary (owner, December 5, 2026: "there is situations that the member use the program, but for their
   * beneficiaries"). For a Beneficiary, deceased_name is the beneficiary, member_name and member_id the member who owns
   * the program, beneficiary_relationship who they were to the member. Confirming leaves the member's status as it is
   * and ends only the account used (account_enrollment_id, Deactivated), keeping what it had to put back on reopen.
   */
  deceased_is: text().notNull().default("Member"),
  member_name: text(),
  beneficiary_relationship: text(),
  account_enrollment_id: text(),
  account_status_before: text(),
  account_deactivated_on_before: day("account_deactivated_on_before"),
  /** Active, Removed */
  status: text().notNull().default("Active"),
  removed_reason: text(),
  removed_at: moment("removed_at"),
  updated_at: moment("updated_at"),
  ...encoder(),
}, (t) => [
  index("deceased_claims_clerk_idx").on(t.employee_id, t.status),
  index("deceased_claims_review_idx").on(t.review_status, t.status),
  index("deceased_claims_branch_idx").on(t.branch, t.date_of_death),
]).enableRLS();

/** Files attached to a Deceased Members record (any number): kept in Supabase Storage, path in storage_path. */
export const deceased_claim_files = pgTable("deceased_claim_files", {
  ...rowSeq(),
  file_id: text().primaryKey(),
  claim_id: text().notNull(),
  file_name: text().notNull(),
  mime_type: text().notNull(),
  size_bytes: integer().notNull(),
  storage_path: text().notNull(),
  /** Set when the clerk takes the file off the record; the stored file and the row stay. */
  removed_at: moment("removed_at"),
  ...encoder(),
}, (t) => [
  index("deceased_claim_files_claim_idx").on(t.claim_id),
]).enableRLS();

/**
 * Incident Reports (owner, December 4, 2026): what an Entry Clerk reports about their branch office: something broken,
 * an outage, a theft, an accident, a complaint (lib/incident-reports.ts). Administrators, HR, Finance and IT handle
 * them: Open, then In progress, then Resolved with what was done. A removed (withdrawn) report keeps its row.
 */
export const incident_reports = pgTable("incident_reports", {
  ...rowSeq(),
  report_id: text().primaryKey(),
  /** The clerk who filed it (only they change its details). */
  employee_id: text().notNull(),
  employee_name: text(),
  branch: text().notNull(),
  /** One of INCIDENT_CATEGORIES (lib/incident-reports-rules.ts); "Other" with category_other. */
  category: text().notNull(),
  category_other: text(),
  /** Minor, Major, Urgent */
  severity: text().notNull().default("Minor"),
  title: text().notNull(),
  occurred_on: day("occurred_on").notNull(),
  /** HH:MM, when known. */
  occurred_time: text(),
  /** Where in the office (counter, CR, roof...). */
  location: text(),
  description: text().notNull(),
  people_involved: text(),
  /** What the clerk did right away. */
  action_taken: text(),
  estimated_cost: money("estimated_cost"),
  /** Open, In progress, Resolved: moved by Administrators, HR, Finance and IT. */
  progress: text().notNull().default("Open"),
  /** What was done, written when it is resolved. */
  resolution: text(),
  handled_by_employee_id: text(),
  handled_by_name: text(),
  handled_at: moment("handled_at"),
  resolved_at: moment("resolved_at"),
  /** The last time a handler changed it or wrote on it; the clerk's sidebar number counts reports updated since clerk_seen_at. */
  handler_updated_at: moment("handler_updated_at"),
  clerk_seen_at: moment("clerk_seen_at"),
  /** Active, Removed */
  status: text().notNull().default("Active"),
  removed_reason: text(),
  removed_at: moment("removed_at"),
  updated_at: moment("updated_at"),
  ...encoder(),
}, (t) => [
  index("incident_reports_clerk_idx").on(t.employee_id, t.status),
  index("incident_reports_progress_idx").on(t.progress, t.status),
  index("incident_reports_branch_idx").on(t.branch, t.occurred_on),
]).enableRLS();

/** Photos and documents on an Incident Report (any number, up to MAX_INCIDENT_FILES): kept in Supabase Storage. */
export const incident_report_files = pgTable("incident_report_files", {
  ...rowSeq(),
  file_id: text().primaryKey(),
  report_id: text().notNull(),
  file_name: text().notNull(),
  mime_type: text().notNull(),
  size_bytes: integer().notNull(),
  storage_path: text().notNull(),
  /** Set when the file is taken off the report; the stored file and the row stay. */
  removed_at: moment("removed_at"),
  ...encoder(),
}, (t) => [
  index("incident_report_files_report_idx").on(t.report_id),
]).enableRLS();

/**
 * The timeline of an Incident Report: follow-up notes from the clerk or a handler, and each change of progress
 * (progress_to set) with its note.
 */
export const incident_report_notes = pgTable("incident_report_notes", {
  ...rowSeq(),
  note_id: text().primaryKey(),
  report_id: text().notNull(),
  body: text().notNull(),
  /** Open, In progress or Resolved when this note moved the report; blank for a plain note. */
  progress_to: text(),
  /** Written by a handler (Administrator, HR, Finance, IT), not the clerk. */
  by_handler: boolean().notNull().default(false),
  ...encoder(),
}, (t) => [
  index("incident_report_notes_report_idx").on(t.report_id),
]).enableRLS();

export const beneficiaries = pgTable("beneficiaries", {
  ...rowSeq(),
  beneficiary_id: text().primaryKey(),
  member_id: text().notNull().references(() => members.member_id),
  sale_id: text().references(() => sales.sale_id),
  surname: text(),
  first_name: text(),
  middle_name: text(),
  birthdate: day("birthdate"),
  age: integer(),
  relationship: text(),
  ...encoder(),
}, (t) => [index("beneficiaries_member_idx").on(t.member_id)]).enableRLS();

// ---------------------------------------------------------------- collections

export const collections = pgTable("collections", {
  ...rowSeq(),
  collection_id: text().primaryKey(),
  collection_batch_id: text().notNull(),
  enrollment_id: text().notNull().references(() => member_programs.enrollment_id),
  member_id: text().notNull().references(() => members.member_id),
  member_number: text(),
  program_id: text().notNull().references(() => programs.program_id),
  branch: text(),
  mas: text(),
  or_number: text(),
  or_date: day("or_date"),
  amount_collected: money("amount_collected").notNull(),
  month_from: text(),
  month_to: text(),
  nop_from: integer(),
  nop_to: integer(),
  reactivation: boolean().notNull().default(false),
  transferred: boolean().notNull().default(false),
  suspended: text(),
  original_mas: text(),
  status: text().notNull(),
  created_at: moment("created_at"),
  ...encoder(),
  collected_by_role: text(),
  remittance_amount: money("remittance_amount"),
  remittance_breakdown: jsonb(),
  remittance_status: text(),
  linked_remittance_id: text().references(() => remittances.remittance_id),
  accountable_employee_id: text().references(() => employees.employee_id, employeeRef),
  accountable_name: text(),
  accountable_role: text(),
  remittance_method: text(),
  payment_reference: text(),
  penalty_amount: money("penalty_amount"),
  penalty_note: text(),
  fidelity_amount: money("fidelity_amount"),
  /** How the Fidelity and penalty were paid (owner, December 2, 2026; lib/payment-parts.ts): blank = same as the remittance method. */
  fidelity_paid_by: text(),
  fidelity_reference: text(),
  penalty_paid_by: text(),
  penalty_reference: text(),
  forfeited_incentive: money("forfeited_incentive"),
  backdate_reason: text(),
  date_remitted: day("date_remitted"),
  /** Why the Date Remitted is not the day the accountable person was cleared (owner, October 13, 2026). */
  date_remitted_reason: text(),
  /** Why this collection earns the collector no incentive (owner, October 20, 2026): its whole amount is remitted. */
  no_incentive_reason: text(),
  /** The clearing (handover of cash) the clerk picked for this batch (owner, October 29, 2026; lib/clearing.ts). Blank before then. */
  clearing_id: text(),
  /** An Administrator's decision on the incentive (owner, October 23, 2026; lib/incentive-decision.ts): "Keep" or "Forfeit" overrides the 3:00 PM rule; blank follows it. */
  incentive_decision: text(),
  incentive_decision_reason: text(),
  incentive_decision_by: text(),
  incentive_decision_at: moment("incentive_decision_at"),
  /** Normalized or_number; a receipt is used by one posted collection only. */
  or_key: text().generatedAlwaysAs(entryKey("or_number")),
  /** True only on the second or later copy of an OR number that was already duplicated before the move. */
  legacy_duplicate: boolean().notNull().default(false),
  /**
   * Links to the branch and MAS records (phase 2 of linked tables, October 7, 2026). Filled by the database from the
   * branch and mas names on every insert or update (trigger fill_collection_links, migration 0011), so every writer is
   * covered; empty when a name matches no record. Hidden from the Sheets layer (lib/sheets-on-db.ts).
   */
  branch_id: text().references(() => branches.branch_id, employeeRef),
  mas_employee_id: text().references(() => employees.employee_id, employeeRef),
  /**
   * Different incentives (owner, November 6, 2026; typed on the collection since November 9, 2026): the Entry Clerk
   * ticks it and types the MAS incentive, a percentage of (base pay - mark-up) or a fixed amount per NOP, in place of
   * the program's usual MAS rate (lib/remittance.ts tiersForBranch). Repricing keeps it.
   */
  different_incentive: boolean().notNull().default(false),
  different_incentive_type: text(),
  different_incentive_amount: money("different_incentive_amount"),
}, (t) => [
  uniqueIndex("collections_or_key_unique").on(t.or_key).where(sql`${t.or_key} <> '' and ${t.status} = 'Posted' and not ${t.legacy_duplicate}`),
  // Exceptions finds the entry a flagged duplicate shares its OR number with; the unique index above skips flagged rows.
  index("collections_or_key_posted_idx").on(t.or_key, t.row_seq).where(sql`${t.status} = 'Posted'`),
  index("collections_enrollment_idx").on(t.enrollment_id),
  index("collections_member_idx").on(t.member_id),
  index("collections_batch_idx").on(t.collection_batch_id),
  index("collections_encoder_idx").on(t.encoded_by_employee_id, t.encoded_at),
  index("collections_or_date_idx").on(t.or_date),
  // Search Records: a word that matches a program name finds that program's collections (lib/record-search.ts).
  index("collections_program_idx").on(t.program_id),
  index("collections_created_idx").on(t.created_at),
  index("collections_branch_id_idx").on(t.branch_id),
  index("collections_mas_employee_idx").on(t.mas_employee_id),
  index("collections_remittance_status_idx").on(t.remittance_status),
  index("collections_linked_remittance_idx").on(t.linked_remittance_id),
  index("collections_mas_idx").on(t.mas),
  index("collections_branch_idx").on(t.branch),
]).enableRLS();

export const remittance_collections = pgTable("remittance_collections", {
  ...rowSeq(),
  remittance_collection_id: text().primaryKey(),
  remittance_id: text().notNull().references(() => remittances.remittance_id),
  collection_id: text().notNull(),
  amount: money("amount"),
  linked_at: moment("linked_at"),
  ...encoder(),
}, (t) => [
  index("remittance_collections_remittance_idx").on(t.remittance_id),
  index("remittance_collections_collection_idx").on(t.collection_id),
]).enableRLS();

/**
 * A New Sales or Collections batch saved although its total remittance did not equal the control total on the MAS's
 * turnover sheet (owner, October 29, 2026; lib/turnover-variance.ts). difference = control total − total remittance:
 * negative is short (less cash handed over than the entries need), positive is over. Its slip is recorded at the
 * cash handed over, so it goes to Discrepancy; the variance is Open until that slip is approved with the explanation.
 */
export const turnover_variances = pgTable("turnover_variances", {
  ...rowSeq(),
  variance_id: text().primaryKey(),
  kind: text().notNull(),
  entry_ids: jsonb().$type<string[]>().notNull(),
  branch: text(),
  mas: text(),
  accountable_employee_id: text(),
  date_remitted: day("date_remitted"),
  control_total: money("control_total").notNull(),
  system_total: money("system_total").notNull(),
  difference: money("difference").notNull(),
  note: text(),
  status: text().notNull().default("Open"),
  remittance_id: text(),
  resolution: text(),
  resolved_by_name: text(),
  resolved_at: moment("resolved_at"),
  /** How it was settled: Paid by MAS, Returned to MAS, No cash, or Entries corrected (lib/turnover-variance.ts). */
  settlement: text(),
  /** Cash that changed hands to settle it, in the clerk's report of settled_on: + the MAS paid the short, − the overage returned. */
  settled_cash: money("settled_cash"),
  settled_on: day("settled_on"),
  /**
   * A short owed by the MAS, paid later (owner, December 10, 2026; lib/owed-shorts.ts): the clerk who received it (whose
   * report has it), the method (blank = cash), its reference no., and the Mark remitted handover it came with, if any.
   */
  settled_by_employee_id: text("settled_by_employee_id"),
  settled_method: text("settled_method"),
  settled_reference: text("settled_reference"),
  settled_clearing_id: text("settled_clearing_id"),
  ...encoder(),
}, (t) => [
  index("turnover_variances_status_idx").on(t.status),
  index("turnover_variances_settled_clearing_idx").on(t.settled_clearing_id),
  index("turnover_variances_encoder_idx").on(t.encoded_by_employee_id, t.encoded_at),
  index("turnover_variances_remittance_idx").on(t.remittance_id),
  index("turnover_variances_entries_idx").using("gin", t.entry_ids),
]).enableRLS();

/** Receipt photos: which entries a photo covers, and the compressed photo itself in up to four base64 chunks. */
export const receipt_photos = pgTable("receipt_photos", {
  ...rowSeq(),
  photo_id: text().primaryKey(),
  entry_ids: text().notNull(),
  mime_type: text(),
  size_bytes: integer(),
  width: integer(),
  height: integer(),
  uploaded_at: moment("uploaded_at"),
  uploaded_by_employee_id: text(),
  uploaded_by_name: text(),
  /** For a later move of the photo files to Supabase Storage (bucket "receipts"); blank while the data is below. */
  storage_path: text(),
  chunk_count: integer(),
  photo_data_1: text(),
  photo_data_2: text(),
  photo_data_3: text(),
  photo_data_4: text(),
}).enableRLS();

// ---------------------------------------------------------------- finance

export const cash_accounts = pgTable("cash_accounts", {
  ...rowSeq(),
  cash_account_id: text().primaryKey(),
  account_name: text().notNull(),
  account_type: text(),
  opening_balance: money("opening_balance"),
  status: text(),
  ...encoder(),
}).enableRLS();

export const expenses = pgTable("expenses", {
  ...rowSeq(),
  expense_id: text().primaryKey(),
  expense_date: day("expense_date"),
  category: text(),
  description: text(),
  amount: money("amount"),
  payee: text(),
  paid_by: text(),
  branch: text(),
  payment_method: text(),
  reference_number: text(),
  receipt_number: text(),
  status: text(),
  remarks: text(),
  created_at: moment("created_at"),
  voided_at: moment("voided_at"),
  voided_by_user_id: text(),
  void_reason: text(),
  ...encoder(),
  attachments: text(),
  approved_by: text(),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
}, (t) => [index("expenses_branch_id_idx").on(t.branch_id), index("expenses_date_idx").on(t.expense_date)]).enableRLS();

export const cash_transactions = pgTable("cash_transactions", {
  ...rowSeq(),
  transaction_id: text().primaryKey(),
  transaction_date: day("transaction_date"),
  direction: text(),
  category: text(),
  description: text(),
  amount: money("amount"),
  branch: text(),
  cash_account: text(),
  reference_type: text(),
  reference_id: text(),
  status: text(),
  remarks: text(),
  created_at: moment("created_at"),
  voided_at: moment("voided_at"),
  voided_by_user_id: text(),
  void_reason: text(),
  ...encoder(),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
}, (t) => [index("cash_transactions_branch_id_idx").on(t.branch_id), index("cash_transactions_date_idx").on(t.transaction_date)]).enableRLS();

export const vendor_payables = pgTable("vendor_payables", {
  ...rowSeq(),
  payable_id: text().primaryKey(),
  invoice_date: day("invoice_date"),
  due_date: day("due_date"),
  vendor: text(),
  category: text(),
  description: text(),
  amount: money("amount"),
  amount_paid: money("amount_paid"),
  balance: money("balance"),
  branch: text(),
  status: text(),
  reference_number: text(),
  remarks: text(),
  paid_at: moment("paid_at"),
  payment_account: text(),
  ...encoder(),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
  /**
   * Cancelled (no payment yet) or Voided (its payments' cash outflows voided too), with the reason (owner, December 4,
   * 2026; lib/finance-operations.ts cancelVendorPayable). The row stays.
   */
  void_reason: text(),
  voided_at: moment("voided_at"),
  voided_by_name: text(),
}, (t) => [index("vendor_payables_branch_id_idx").on(t.branch_id)]).enableRLS();

export const bank_deposits = pgTable("bank_deposits", {
  ...rowSeq(),
  deposit_id: text().primaryKey(),
  deposit_date: day("deposit_date"),
  employee_id: text().references(() => employees.employee_id, employeeRef),
  employee_name: text(),
  branch: text(),
  bank_account_name: text(),
  amount: money("amount"),
  transfer_type: text(),
  mas: text(),
  remarks: text(),
  status: text(),
  void_reason: text(),
  created_at: moment("created_at"),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
  mas_employee_id: text().references(() => employees.employee_id, employeeRef),
  /**
   * A bank or e-wallet payment recorded for its details (owner, November 24, 2026): money already in the bank, never
   * cash, so it does not take cash out of the clerk report from December 1, 2026 (lib/cash-position.ts).
   */
  non_cash: boolean().notNull().default(false),
  /**
   * Remitted whole amount (owner, November 28, 2026): cash remitted to Finance rounded up to whole pesos when the cash on
   * hand had centavos (e.g. ₱13,421 for ₱13,420.53). The centavos added (under ₱1) count as cash in, so the cash on hand
   * ends at zero instead of below it (lib/clerk-report.ts).
   */
  whole_amount_added: money("whole_amount_added"),
  /** A GCash or bank line of a cash handover (lib/mas-handover.ts): non-cash, received with the batch, not a deposit (owner, December 2, 2026). */
  handover_clearing_id: text(),
  /**
   * Cash remitted to Finance (owner, November 27, 2026): Finance confirms the amount received before the clerk's audit
   * can be saved (lib/clerk-cash.ts decideFinanceRemittance). Pending, Confirmed or Rejected; blank on bank deposits and
   * on records made before then.
   */
  finance_status: text(),
  finance_decided_by_employee_id: text(),
  finance_decided_by_name: text(),
  finance_decided_at: text(),
  finance_note: text(),
}, (t) => [index("bank_deposits_branch_id_idx").on(t.branch_id), index("bank_deposits_mas_employee_id_idx").on(t.mas_employee_id), index("bank_deposits_employee_idx").on(t.employee_id, t.deposit_date)]).enableRLS();

export const fidelity = pgTable("fidelity", {
  ...rowSeq(),
  fidelity_id: text().primaryKey(),
  mas_employee_id: text().references(() => employees.employee_id, employeeRef),
  mas_name: text(),
  collection_id: text(),
  remittance_id: text(),
  transaction_type: text(),
  incentive_amount: money("incentive_amount"),
  fidelity_amount: money("fidelity_amount"),
  transaction_date: day("transaction_date"),
  status: text(),
  notes: text(),
  ...encoder(),
  /**
   * On an "Opening Balance (old system)" row: its amount by year as the old Fidelity Bond sheet had it, e.g.
   * {"2022-2023": 930.7, "2024": 7989.7, "2025": 8331.6, "2026": 3985.1} (owner, December 4, 2026; the Fidelity Bond
   * summary in lib/fidelity-summary.ts; filled by scripts/fidelity-old-years-20261204.mts). Last, so the Sheets-style
   * reads of 'Fidelity'!A:O are unchanged.
   */
  year_amounts: jsonb().$type<Record<string, number>>(),
}, (t) => [index("fidelity_employee_idx").on(t.mas_employee_id)]).enableRLS();

export const commissions = pgTable("commissions", {
  ...rowSeq(),
  commission_id: text().primaryKey(),
  employee_id: text().references(() => employees.employee_id, employeeRef),
  employee_name: text(),
  period_from: day("period_from"),
  period_to: day("period_to"),
  gross_incentive: money("gross_incentive"),
  fidelity_deduction: money("fidelity_deduction"),
  net_commission: money("net_commission"),
  status: text(),
  paid_at: moment("paid_at"),
  reference_number: text(),
  remarks: text(),
  ...encoder(),
}).enableRLS();

// ---------------------------------------------------------------- attendance and payroll

export const attendance = pgTable("attendance", {
  ...rowSeq(),
  attendance_id: text().primaryKey(),
  /** Empty on the calendar's own rows (declared non-working days), which the app calls employee "SYSTEM" (migration 0038). */
  employee_id: text().references(() => employees.employee_id, employeeRef),
  attendance_date: day("attendance_date").notNull(),
  branch: text(),
  scheduled_time_in: text(),
  scheduled_time_out: text(),
  time_in: text(),
  time_out: text(),
  worked_hours: doublePrecision(),
  overtime_hours: doublePrecision(),
  attendance_status: text(),
  late_minutes: integer(),
  undertime_minutes: integer(),
  leave_type: text(),
  leave_approval_status: text(),
  notes: text(),
  created_at: moment("created_at"),
  updated_at: moment("updated_at"),
  ...encoder(),
  updated_by_user_id: text(),
  updated_by_employee_id: text(),
  updated_by_name: text(),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
}, (t) => [index("attendance_branch_id_idx").on(t.branch_id), index("attendance_employee_date_idx").on(t.employee_id, t.attendance_date)]).enableRLS();

/**
 * Where each clock-in was made, compared with the branch's saved location (lib/clock-in-location.ts, migration 0027).
 * One row per attendance record (its time-in). result: Inside, Outside, No location (refused or unavailable on the
 * device) or Not set (the branch has no saved location, so nothing was checked). HR reviews Outside and No location:
 * Accepted keeps the day Present; Absent changes the attendance record to Absent.
 */
export const clock_in_checks = pgTable("clock_in_checks", {
  ...rowSeq(),
  attendance_id: text().primaryKey(),
  employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  attendance_date: day("attendance_date").notNull(),
  branch_id: text().references(() => branches.branch_id, employeeRef),
  branch: text(),
  result: text().notNull(),
  latitude: doublePrecision(),
  longitude: doublePrecision(),
  accuracy_m: doublePrecision(),
  distance_m: doublePrecision(),
  radius_m: integer(),
  device_note: text(),
  /** Result "Other branch" (owner, November 9, 2026): the other assigned branch the clock-in was made at. */
  other_branch: text(),
  checked_at: moment("checked_at").notNull(),
  review_status: text(),
  review_note: text(),
  reviewed_by_name: text(),
  reviewed_at: moment("reviewed_at"),
}, (t) => [index("clock_in_checks_date_idx").on(t.attendance_date)]).enableRLS();

export const leave_requests = pgTable("leave_requests", {
  ...rowSeq(),
  leave_request_id: text().primaryKey(),
  employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  leave_type: text(),
  start_date: day("start_date"),
  end_date: day("end_date"),
  reason: text(),
  approval_status: text(),
  reviewed_by: text(),
  reviewed_at: moment("reviewed_at"),
  created_at: moment("created_at"),
  updated_at: moment("updated_at"),
  ...encoder(),
}, (t) => [index("leave_requests_employee_idx").on(t.employee_id)]).enableRLS();

export const pay_profiles = pgTable("pay_profiles", {
  ...rowSeq(),
  employee_id: text().primaryKey().references(() => employees.employee_id, employeeRef),
  base_type: text(),
  base_rate: money("base_rate"),
  commission_eligible: boolean().notNull().default(false),
  hours_per_day: doublePrecision(),
  overtime_multiplier: doublePrecision(),
  status: text(),
  notes: text(),
  updated_at: moment("updated_at"),
  ...encoder(),
}).enableRLS();

export const payroll_runs = pgTable("payroll_runs", {
  ...rowSeq(),
  payroll_id: text().primaryKey(),
  period_from: day("period_from"),
  period_to: day("period_to"),
  pay_date: day("pay_date"),
  status: text(),
  settings_json: jsonb(),
  employee_count: integer(),
  gross_total: money("gross_total"),
  deductions_total: money("deductions_total"),
  net_total: money("net_total"),
  prepared_by_user_id: text(),
  prepared_by_name: text(),
  prepared_at: moment("prepared_at"),
  approved_by_user_id: text(),
  approved_by_name: text(),
  approved_at: moment("approved_at"),
  paid_at: moment("paid_at"),
  cash_account: text(),
  payment_reference: text(),
  cash_transaction_id: text(),
  branch: text(),
  void_reason: text(),
  remarks: text(),
  updated_at: moment("updated_at"),
  ...encoder(),
  /** Links filled by the database from the names (trigger fill_links, migration 0013); hidden from the Sheets layer. */
  branch_id: text().references(() => branches.branch_id, employeeRef),
}, (t) => [index("payroll_runs_branch_id_idx").on(t.branch_id)]).enableRLS();

export const payroll_lines = pgTable("payroll_lines", {
  ...rowSeq(),
  payroll_line_id: text().primaryKey(),
  payroll_id: text().notNull().references(() => payroll_runs.payroll_id),
  employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  employee_name: text(),
  roles: text(),
  base_type: text(),
  base_rate: money("base_rate"),
  daily_rate: money("daily_rate"),
  hourly_rate: money("hourly_rate"),
  days_paid: doublePrecision(),
  leave_days: doublePrecision(),
  absent_days: doublePrecision(),
  base_pay: money("base_pay"),
  overtime_hours: doublePrecision(),
  overtime_pay: money("overtime_pay"),
  late_minutes: integer(),
  late_deduction: money("late_deduction"),
  undertime_minutes: integer(),
  undertime_deduction: money("undertime_deduction"),
  absence_deduction: money("absence_deduction"),
  commission: money("commission"),
  commission_ids: text(),
  earned_incentive_reference: text(),
  line_status: text(),
  ...encoder(),
}, (t) => [index("payroll_lines_payroll_idx").on(t.payroll_id)]).enableRLS();

export const payroll_adjustments = pgTable("payroll_adjustments", {
  ...rowSeq(),
  adjustment_id: text().primaryKey(),
  payroll_id: text().notNull().references(() => payroll_runs.payroll_id),
  employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  kind: text(),
  category: text(),
  amount: money("amount"),
  reason: text(),
  status: text(),
  ...encoder(),
  /**
   * Company program deductions (owner, October 24, 2026; migration 0028): the program deducted for, and the Collection
   * that put the deducted money on the employee's member account, linked by Finance once the Entry Clerk encoded it.
   * Until linked the deduction is listed on Payroll as waiting for a Collection.
   */
  program_id: text().references(() => programs.program_id),
  collection_id: text().references(() => collections.collection_id, { onDelete: "set null" }),
  collection_linked_at: moment("collection_linked_at"),
  collection_linked_by: text(),
}, (t) => [index("payroll_adjustments_payroll_idx").on(t.payroll_id),
  // One Collection settles one deduction.
  uniqueIndex("payroll_adjustments_collection_key").on(t.collection_id).where(sql`${t.collection_id} is not null`)]).enableRLS();

// ---------------------------------------------------------------- reports, audits, corrections

export const report_remarks = pgTable("report_remarks", {
  ...rowSeq(),
  remark_id: text().primaryKey(),
  date_from: day("date_from"),
  date_to: day("date_to"),
  report_type: text(),
  scope: text(),
  comment: text(),
  created_at: moment("created_at"),
  ...encoder(),
}).enableRLS();

export const report_notes = pgTable("report_notes", {
  ...rowSeq(),
  note_key: text().primaryKey(),
  employee_id: text().references(() => employees.employee_id, employeeRef),
  period_kind: text(),
  period_start: day("period_start"),
  pending_cash: money("pending_cash"),
  specific_remarks: text(),
  pending_transactions: text(),
  other_comments: text(),
  updated_at: moment("updated_at"),
  updated_by: text(),
  /** Cash Beg the clerk typed for this report (the cash actually received); blank = zero (owner, October 13, 2026). */
  cash_beg: money("cash_beg"),
  cash_beg_reason: text(),
  cash_beg_updated_at: moment("cash_beg_updated_at"),
  cash_beg_updated_by: text(),
}).enableRLS();

/**
 * Company sales targets per year ("2026") or quarter ("2026-Q3"), set on the executive dashboard (lib/company-targets.ts).
 * Until October 9, 2026 they were meant for a Google Sheets tab that never existed, so none had been saved.
 */
export const company_targets = pgTable("company_targets", {
  ...rowSeq(),
  target_id: text().primaryKey(),
  period_type: text(),
  gross_sales_target: money("gross_sales_target"),
  new_accounts_target: integer(),
  notes: text(),
  ...encoder(),
}).enableRLS();

/** Daily, Weekly, Monthly and Yearly Audits share one layout. */
const periodAudit = (name: string) => pgTable(name, {
  ...rowSeq(),
  audit_id: text().primaryKey(),
  report_date: day("report_date"),
  employee_id: text().references(() => employees.employee_id, employeeRef),
  employee_name: text(),
  status: text(),
  figures_json: jsonb(),
  findings: text(),
  result: text(),
  approved_by_user_id: text(),
  approved_by_name: text(),
  approved_at: moment("approved_at"),
  reopen_reason: text(),
  /** An Administrator let the clerk change their approved report again (lib/daily-audit.ts allowClerkEdit). */
  clerk_edit_allowed_by_name: text(),
  clerk_edit_allowed_at: moment("clerk_edit_allowed_at"),
  clerk_edit_reason: text(),
  /**
   * Weekly and monthly reports the clerk submits (owner, October 30, 2026; lib/report-periods.ts): the period's last day
   * (report_date is its first), the month a monthly is for ("2026-10"), and Submitted or Returned with who and why.
   */
  end_date: day("end_date"),
  month_label: text(),
  submission: text(),
  submitted_at: moment("submitted_at"),
  submitted_by_name: text(),
  returned_at: moment("returned_at"),
  returned_by_name: text(),
  return_reason: text(),
  updated_at: moment("updated_at"),
  ...encoder(),
}, (t) => [index(`${name}_employee_date_idx`).on(t.employee_id, t.report_date)]).enableRLS();
export const daily_audits = periodAudit("daily_audits");
export const weekly_audits = periodAudit("weekly_audits");
export const monthly_audits = periodAudit("monthly_audits");
export const yearly_audits = periodAudit("yearly_audits");

export const record_corrections = pgTable("record_corrections", {
  ...rowSeq(),
  correction_id: text().primaryKey(),
  module: text(),
  record_id: text(),
  reason: text(),
  before_json: jsonb(),
  after_json: jsonb(),
  corrected_at: moment("corrected_at"),
  ...encoder(),
}, (t) => [index("record_corrections_record_idx").on(t.record_id)]).enableRLS();

/**
 * Cells the sheet-to-database copy could not convert, such as a date typed with a 3-digit year. The field is left blank
 * in its table and the original text is kept here until someone corrects the record and marks it resolved.
 */
export const copy_exceptions = pgTable("copy_exceptions", {
  ...rowSeq(),
  exception_id: text().primaryKey(),
  table_name: text().notNull(),
  record_id: text().notNull(),
  column_name: text().notNull(),
  original_text: text(),
  reason: text().notNull(),
  copied_at: moment("copied_at").notNull().defaultNow(),
  resolved_at: moment("resolved_at"),
  resolved_by_employee_id: text(),
  resolved_by_name: text(),
}, (t) => [index("copy_exceptions_open_idx").on(t.table_name, t.record_id).where(sql`${t.resolved_at} is null`)]).enableRLS();

/**
 * Written by the audit trigger (db/migrations, audit_row_change) on every update and delete of the tables above, with
 * the user the app named for the transaction. Rows copied from the old Audit Log sheet keep their original fields.
 */
export const audit_log = pgTable("audit_log", {
  ...rowSeq(),
  audit_id: text().primaryKey().default(sql`gen_random_uuid()::text`),
  logged_at: moment("logged_at").notNull().defaultNow(),
  action: text().notNull(),
  table_name: text().notNull(),
  record_id: text(),
  row_number: integer(),
  changes_json: jsonb(),
  user_id: text(),
  employee_id: text(),
  user_name: text(),
}, (t) => [
  index("audit_log_record_idx").on(t.table_name, t.record_id),
  index("audit_log_logged_at_idx").on(t.logged_at),
  // The Audit Log page reads only the newest rows (by row_seq).
  index("audit_log_row_seq_idx").on(t.row_seq),
]).enableRLS();


/**
 * Notices to Explain issued to employees. A notice is in force for 90 days from the date issued (expires_on); three or
 * more in force at once make the employee subject to suspension (lib/nte.ts). Withdrawn notices no longer count.
 * The employee sees their own notices in My Notices, confirms receipt and writes their explanation.
 */
export const notices_to_explain = pgTable("notices_to_explain", {
  ...rowSeq(),
  nte_id: text().primaryKey(),
  employee_id: text().notNull().references(() => employees.employee_id, employeeRef),
  issued_on: day("issued_on").notNull(),
  expires_on: day("expires_on").notNull(),
  reason: text().notNull(),
  details: text(),
  status: text().notNull().default("Active"),
  withdrawn_reason: text(),
  // The employee's side (My Notices, October 10, 2026): when they opened and confirmed receipt, and their written explanation.
  acknowledged_at: moment("acknowledged_at"),
  explanation: text(),
  explained_at: moment("explained_at"),
  // An administrator marked the explanation as read (it then leaves the number on Employees); a revised explanation clears it.
  reviewed_at: moment("reviewed_at"),
  reviewed_by_name: text(),
  ...encoder(),
}, (t) => [index("notices_to_explain_employee_idx").on(t.employee_id, t.expires_on)]).enableRLS();

// System Updates (owner, November 12, 2026; lib/system-updates.ts): IT writes what changed, with steps that each open a
// page, and announces it; everyone it is for gets a pop-up once (closable after 5 seconds) and can read it on /updates.
export const system_updates = pgTable("system_updates", {
  ...rowSeq(),
  update_id: text().primaryKey(),
  title: text().notNull(),
  // The short text of the pop-up.
  summary: text(),
  // [{ text, path }]: what to do, and the page it happens on ("" when none).
  steps: jsonb("steps"),
  // Role names it is for (lowercase); empty or null: everyone.
  audience: jsonb("audience"),
  status: text().notNull().default("Draft"),
  announced_at: moment("announced_at"),
  announced_by_name: text(),
  created_at: moment("created_at"),
  updated_at: moment("updated_at"),
  ...encoder(),
}, (t) => [index("system_updates_status_idx").on(t.status, t.announced_at)]).enableRLS();

// Who has seen each announced update (closed its pop-up or opened it on /updates).
export const system_update_views = pgTable("system_update_views", {
  update_id: text().notNull().references(() => system_updates.update_id, { onDelete: "cascade" }),
  user_id: text().notNull().references(() => users.user_id, { onDelete: "cascade" }),
  seen_at: moment("seen_at"),
  opened_at: moment("opened_at"),
}, (t) => [primaryKey({ columns: [t.update_id, t.user_id] })]).enableRLS();
