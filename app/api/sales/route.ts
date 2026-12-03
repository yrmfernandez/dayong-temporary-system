import { cashMethodNames, isCashMethod } from "@/lib/entry-batches";
import { batchPaidBy, getPaymentMethods } from "@/lib/remittance-methods";
import { applyPendingCash, pendingCashAsked } from "@/lib/pending-cash";
import { refuseOnDayOff } from "@/lib/day-off";
import { clearedEmployee, clearingProblem, dateRemittedReasonProblem, pickedClearingProblem, waitingBatchProblem } from "@/lib/clearing";
import { submitCashAfterSave } from "@/lib/remittance-workflow";
import { userWithPageAccess } from "@/lib/auth-server";
import { cashOnSpotProblem, fixedNewSaleAmount } from "@/lib/program-amount-lock";
import { cashCountNote, cashCountsProblem, cashCountTotal, type CashCounts, checkBackdate, controlTotalProblem, DOI_TIME_MESSAGE, expectedCash, INCOMPLETE_APPLICATION_MESSAGE, isDoiTime, isIncompleteApplicationNumber, lateCheckDay, lateEntryReason, paymentReferenceProblem } from "@/lib/entry-controls";
import { recordBatchTransfer } from "@/lib/clerk-cash";
import { blockingDateProblem } from "@/lib/date-checks";
import { loadWorkCalendar } from "@/lib/work-calendar";
import { manilaNow } from "@/lib/remittance-deadline";
import { getEncoder, withEncoder } from "@/lib/encoder-context";
import { toCents } from "@/lib/money";
import type { SessionUser } from "@/lib/auth";
import { markSubmissionSaved, reviewableSubmission, waitingSaleSubmissionProblem } from "@/lib/sale-submissions";
import { NextResponse } from "next/server";

import { getBranches, getPrograms } from "@/lib/google-sheets-data";
import { addBeneficiaries, addMember, addMemberProgram, addSale, findMemberByNumber, findMemberProgramEnrollment, updateMemberDetails, type MemberDetails, type MemberSheetData, type MemberProgramSheetData, type SaleSheetData } from "@/lib/member-records";
import { getEmployees } from "@/lib/employees";
import { ageRestrictionError } from "@/lib/program-age";

import { currentDb, inTransaction, isUniqueViolation, schema } from "@/lib/db";
import { eq } from "drizzle-orm";
import { recordTurnoverVariance, TURNOVER_NOTE_MAX, varianceLabel } from "@/lib/turnover-variance";
import { handoverForSave, settleHandover } from "@/lib/mas-handover";
import { calculateSaleIncentive, noIncentiveReasonOf, tiersForBranch, withoutIncentive } from "@/lib/remittance";
import { newSalesDoubleEntry, personKey } from "@/lib/duplicate-entries";
import { anotherPersonProblem } from "@/lib/member-identity";
import { manilaToday } from "@/lib/manila-date";
import { recordFullPayment } from "@/lib/full-payments";
import { phoneKey } from "@/lib/match-keys";


type SalePayload = {
  branch: string;
  mas: string;
  dateRemitted: string;
  /** Why the Date Remitted is not the day the MAS was cleared (lib/clearing.ts dateRemittedReasonProblem). */
  dateRemittedReason?: string;
  /** The clearing (handover) picked in From Clearing, kept on each sale (lib/clearing.ts); blank for a MAS submission. */
  clearingId?: string;
  sales: SalePayloadItem[];
  /** The total written on the MAS's turnover sheet. Short or over still saves and is recorded (lib/turnover-variance.ts). */
  controlTotal?: number | string;
  /** Cash batch (owner, November 27, 2026): the cash the clerk counted, in place of the control total. */
  cashCounted?: number | string;
  /** The pieces of each bill and coin counted, e.g. { "1000": 3, "500": 1 }; the cash counted is worked out from them. */
  cashCount?: CashCounts;
  /** Optional: what the clerk knows about a short or over turnover sheet. */
  controlTotalNote?: string;
  /** Optional remittance penalty on the batch, charged to the MAS, with what it is for. */
  penalty?: number;
  penaltyNote?: string;
  /** Fidelity for this batch: the MAS's own money, added to the total remittance. No limit; zero is allowed. */
  fidelityAmount?: number;
  /** Set when the clerk saves a MAS submission (lib/sale-submissions.ts); it is marked Saved in the same transaction. */
  submissionId?: string;
  /** How many sales the batch had when the clerk opened it; more now (the MAS added to it the same day) refuses the save. */
  submissionCount?: number;
  /** Required when the batch's remittance method is not cash (owner, November 27, 2026); kept on its Bank Deposits record. */
  paymentReference?: string;
};

type SalePayloadItem = {
  memberNumber: string;
  existingMember: boolean;

  surname: string;
  firstName: string;
  middleName: string;
  nameExtension: string;
  birthdate: string;
  birthplace: string;
  gender: string;
  age: string;
  civilStatus: string;
  contactNumber: string;

  addressHouse: string;

  claimantName: string;
  claimantContact: string;
  claimantSameAsMember: boolean;

  claimantAddressHouse: string;

  applicationNo: string;
  orDate: string;
  /** Required when the application date is more than a day old (lib/entry-controls.ts). */
  backdateReason?: string;
  /** No incentive for the MAS on this sale, and why (owner, October 20, 2026). */
  noIncentive?: boolean;
  noIncentiveReason?: string;
  /** Cash on spot (owner, November 26, 2026): the member paid the whole program now; the MAS keeps 20% (lib/remittance.ts). */
  cashOnSpot?: boolean;

  paymentMethod: string;
  registrationFee: string;
  registrationAmount: string;
  amountPaid: string;

  doi: string;
  /** HH:MM (24-hour), the time of the DOI; the time it is saved when left out (owner, October 19, 2026). */
  doiTime?: string;
  programId: string;
  programTerms: string;
  beneficiaries?: Array<{
    id?: string;
    surname: string;
    firstName: string;
    middleName: string;
    birthdate: string;
    age: number | null;
    relationship: string;
  }>;
};

function createId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)
    .toUpperCase()}`;
}

// Generated member numbers keep the PH-######## format but always increase, so two new members saved in the same
// millisecond (in one batch, or by two users) never share a number.
const numbering = globalThis as typeof globalThis & { dayongLastMemberNumber?: number };
function nextMemberNumber() {
  const candidate = Number(Date.now().toString().slice(-8));
  numbering.dayongLastMemberNumber = Math.max(candidate, (numbering.dayongLastMemberNumber ?? 0) + 1) % 100_000_000;
  return `PH-${String(numbering.dayongLastMemberNumber).padStart(8, "0")}`;
}

/** Compares Philippine mobile numbers regardless of spaces, dashes, or a +63 prefix; blank when no usable number. */

/** What the save says about the handover: still waiting for its other batches, or counted and matching. */
function handoverNote(settled: { waiting: number } | null) {
  if (!settled) return "";
  return settled.waiting ? ` The handover is worked out when its other batch${settled.waiting === 1 ? " is" : "es are"} saved (${settled.waiting} still to save).` : " The handover matches: everything handed over is accounted for.";
}

export const POST = withEncoder(async function POST(request: Request) {
  // Day Off locks the day's entries (lib/day-off.ts).
  const dayOff = await refuseOnDayOff();
  if (dayOff) return dayOff;
  const user = await userWithPageAccess("/new-sales");
  if (!user) return NextResponse.json({ success: false, message: "You do not have access to New Sales." }, { status: 403 });
  // Nobody encodes from the 3:00 PM cutoff until midnight.
  return saveSales(request, user);
});

async function saveSales(request: Request, user: SessionUser) {
  try {
    const body =
      (await request.json()) as SalePayload;

    if (!body.branch?.trim()) {
      return NextResponse.json(
        {
          success: false,
          message: "Branch is required.",
        },
        { status: 400 },
      );
    }

    if (!body.mas?.trim()) {
      return NextResponse.json(
        {
          success: false,
          message:
            "Marketing Account Staff is required.",
        },
        { status: 400 },
      );
    }

    const submissionId = String(body.submissionId ?? "").trim();
    // The branch a MAS submission is saved in; the clerk may move it to another branch of the MAS (November 11, 2026).
    let submissionBranch: { id: string; name: string } | undefined;
    if (submissionId) {
      try { submissionBranch = (await reviewableSubmission(user, submissionId, body.branch, body.mas, String(body.clearingId ?? ""))).savedBranch; }
      catch (error) { return NextResponse.json({ success: false, message: error instanceof Error ? error.message : "The MAS submission cannot be saved." }, { status: 400 }); }
    }

    if (!body.dateRemitted?.trim()) {
      return NextResponse.json(
        {
          success: false,
          message: "Date Remitted is required.",
        },
        { status: 400 },
      );
    }

    const [branches, employees, programs] = await Promise.all([
      getBranches(),
      getEmployees(),
      getPrograms(),
    ]);
    const selectedBranch = branches.find(
      (branch) => branch.name === body.branch.trim() && branch.status === "active",
    );
    // The MAS is chosen by name; when two active employees of the branch share it, the one in Clearing is meant.
    const sameName = employees.filter(
      (employee) =>
        employee.name.trim().toLowerCase() === body.mas.trim().toLowerCase() &&
        employee.status.toLowerCase() === "active" &&
        selectedBranch &&
        employee.branchIds.includes(selectedBranch.id),
    );
    const clearingId = String(body.clearingId ?? "").trim();
    const clearedId = selectedBranch && sameName.length > 1 ? await clearedEmployee(sameName.map((employee) => employee.id), selectedBranch.name, body.dateRemitted.trim(), "New Sales") : "";
    const selectedStaff = sameName.find((employee) => employee.id === clearedId) ?? sameName[0];
    // The handover picked in From Clearing must be this MAS's, branch's and kind's (two handovers a day, October 29, 2026).
    const pickedProblem = clearingId && selectedBranch && selectedStaff ? await pickedClearingProblem(clearingId, selectedStaff.id, selectedBranch.name, body.dateRemitted.trim(), "New Sales") : "";
    if (pickedProblem) return NextResponse.json({ success: false, message: pickedProblem }, { status: 400 });
    // Encoding follows Clearing: the MAS must be cleared for this branch on the Date Remitted.
    const notCleared = selectedBranch && selectedStaff ? await clearingProblem(selectedStaff.id, selectedStaff.name, selectedBranch.name, body.dateRemitted.trim(), "New Sales") : "";
    if (notCleared) return NextResponse.json({ success: false, message: notCleared }, { status: 400 });
    // No second batch while one for the same MAS and day is waiting for approval (double entries; lib/clearing.ts).
    // A MAS batch is exempt: it is saved once, and two of them can share a handover (owner, November 4, 2026).
    const waiting = !submissionId && selectedBranch && selectedStaff ? await waitingBatchProblem(selectedStaff.id, selectedStaff.name, selectedBranch.name, body.dateRemitted.trim(), "New Sales", clearingId) : "";
    if (waiting) return NextResponse.json({ success: false, message: waiting }, { status: 400 });
    // A Date Remitted moved off the clearing day (encoding delayed by meetings and the like) needs a reason, kept on each sale.
    const dateRemittedReason = String(body.dateRemittedReason ?? "").trim().slice(0, 300);
    const reasonProblem = selectedBranch && selectedStaff ? await dateRemittedReasonProblem(selectedStaff.id, selectedBranch.name, body.dateRemitted.trim(), dateRemittedReason, "New Sales") : "";
    if (reasonProblem) return NextResponse.json({ success: false, message: reasonProblem }, { status: 400 });
    if (!selectedBranch || !selectedStaff) {
      return NextResponse.json(
        { success: false, message: "Select an active employee assigned to the selected branch." },
        { status: 400 },
      );
    }

    // A remittance penalty is charged to the MAS (their own money), recorded once on this batch, separate from the remittance.
    const penalty = Math.round((Number(body.penalty) || 0) * 100) / 100;
    const penaltyNote = typeof body.penaltyNote === "string" ? body.penaltyNote.trim() : "";
    if (!Number.isFinite(penalty) || penalty < 0) return NextResponse.json({ success: false, message: "The penalty must be zero or a positive amount." }, { status: 400 });
    if (penalty > 0 && penaltyNote.length < 3) return NextResponse.json({ success: false, message: "Explain what the penalty is for (at least 3 characters)." }, { status: 400 });
    if (penaltyNote.length > 300) return NextResponse.json({ success: false, message: "The penalty note must be 300 characters or fewer." }, { status: 400 });
    const fidelity = Math.round((Number(body.fidelityAmount) || 0) * 100) / 100;
    if (!Number.isFinite(fidelity) || fidelity < 0) return NextResponse.json({ success: false, message: "Fidelity must be zero or a positive amount." }, { status: 400 });

    if (
      !Array.isArray(body.sales) ||
      body.sales.length === 0
    ) {
      return NextResponse.json(
        {
          success: false,
          message: "At least one sale is required.",
        },
        { status: 400 },
      );
    }

    // Counted at Mark remitted (lib/mas-handover.ts, from December 1, 2026): every sale takes the handover's method and
    // reference, and its short or over is worked out once, when its last batch is saved; no cash count or turnover total.
    let handover: Awaited<ReturnType<typeof handoverForSave>> = null;
    try { handover = await handoverForSave(clearingId); }
    catch (error) { return NextResponse.json({ success: false, message: error instanceof Error ? error.message : "The handover cannot take this batch." }, { status: 400 }); }
    if (handover) for (const sale of body.sales) if (sale) sale.paymentMethod = handover.method;

    // A member's or claimant's contact number may not be any employee's number (e.g. the MAS's own phone).
    const employeeContacts = new Map(employees.map((employee) => [phoneKey(employee.contact), employee] as const).filter(([key]) => key));
    for (const [index, sale] of body.sales.entries()) {
      for (const [label, contact] of [["Member", sale?.contactNumber], ["Claimant", sale?.claimantContact]] as const) {
        const employee = employeeContacts.get(phoneKey(contact));
        if (employee) return NextResponse.json({ success: false, message: `Sale #${index + 1}: ${label} contact number ${String(contact).trim()} belongs to employee ${employee.name} (${employee.id}). Use the member's or claimant's own number.` }, { status: 400 });
      }
    }

    // Double entries: an Application Number used before, or a person already on record registered again as new.
    const doubleEntry = await newSalesDoubleEntry(body.sales.filter(Boolean));
    if (doubleEntry) return NextResponse.json({ success: false, duplicate: true, message: doubleEntry }, { status: 409 });
    // A sale in a MAS batch still waiting is saved through that batch, or the batch stays waiting for good (November 20, 2026).
    const inWaitingBatch = await waitingSaleSubmissionProblem(body.sales.filter(Boolean).map((sale, index) => ({
      applicationNo: String(sale.applicationNo ?? ""), memberNumber: sale.existingMember ? String(sale.memberNumber ?? "") : "", programId: String(sale.programId ?? ""), label: `Sale #${index + 1}`,
    })), submissionId);
    if (inWaitingBatch) return NextResponse.json({ success: false, message: inWaitingBatch }, { status: 400 });

    /*
     * =====================================================
     * STEP 1: PRE-FLIGHT VALIDATION
     * =====================================================
     *
     * Nothing is written to the database during this step.
     *
     * We first make sure:
     *
     * - Existing members actually exist.
     * - The selected program is not already enrolled.
     * - The same member/program is not repeated
     *   inside this batch.
     */

    type PreparedSale = {
      sale: SalePayloadItem;
      memberId: string;
      memberNumber: string;
      isNewMember: boolean;
      /** A later program for a new member registered earlier in this batch: the member row is created once. */
      sharesNewMember?: boolean;
    };

    const preparedSales: PreparedSale[] = [];

    const batchPrograms = new Set<string>();

    // New members registered in this batch, by person, so one new member can enroll in several programs at once.
    const batchNewMembers = new Map<string, { memberId: string; memberNumber: string }>();

    for (
      let index = 0;
      index < body.sales.length;
      index++
    ) {
      const sale = body.sales[index];

      const saleNumber = index + 1;

      if (!sale) {
        return NextResponse.json(
          {
            success: false,
            message:
              `Sale #${saleNumber} is missing.`,
          },
          { status: 400 },
        );
      }

      const programId =
        sale.programId?.trim() ?? "";

      if (!programId) {
        return NextResponse.json(
          {
            success: false,
            message:
              `Sale #${saleNumber}: Program is required.`,
          },
          { status: 400 },
        );
      }

      const selectedProgram = programs.find(
        (program) => program.id === programId && program.status === "active",
      );
      if (!selectedProgram) {
        return NextResponse.json(
          { success: false, message: `Sale #${saleNumber}: Select an active program.` },
          { status: 400 },
        );
      }
      // Age-restricted programs: check the member's age today. An existing member's corrected birthdate is saved to their
      // record with this sale, so it applies; a blank one keeps the stored birthdate.
      const memberBirthdate = sale.existingMember && !sale.birthdate?.trim()
        ? (await findMemberByNumber(sale.memberNumber?.trim() ?? ""))?.birthdate ?? ""
        : sale.birthdate;
      const ageError = ageRestrictionError(selectedProgram, memberBirthdate, manilaToday());
      if (ageError) {
        return NextResponse.json(
          { success: false, message: `Sale #${saleNumber}: ${ageError}` },
          { status: 400 },
        );
      }
      sale.registrationFee = selectedProgram.registrationFeeRequired ? "Yes" : "No";
      sale.registrationAmount = String(
        selectedProgram.registrationFeeRequired ? selectedProgram.registrationAmount : 0,
      );

      for (const beneficiary of sale.beneficiaries ?? []) {
        if (!beneficiary.surname?.trim() || !beneficiary.firstName?.trim() || !beneficiary.relationship?.trim()) {
          return NextResponse.json(
            { success: false, message: `Sale #${saleNumber}: Each beneficiary needs a surname, first name, and relationship.` },
            { status: 400 },
          );
        }
      }

      if (!sale.applicationNo?.trim()) {
        return NextResponse.json(
          { success: false, message: `Sale #${saleNumber}: Application Number is required.` },
          { status: 400 },
        );
      }
      if (isIncompleteApplicationNumber(sale.applicationNo)) {
        return NextResponse.json({ success: false, message: `Sale #${saleNumber}: ${INCOMPLETE_APPLICATION_MESSAGE}` }, { status: 400 });
      }
      // The DOI time: some programs need the hour of enrollment; the encoding time by default.
      sale.doiTime = String(sale.doiTime ?? "").trim() || manilaNow().time;
      if (!isDoiTime(sale.doiTime)) {
        return NextResponse.json({ success: false, message: `Sale #${saleNumber}: ${DOI_TIME_MESSAGE}` }, { status: 400 });
      }

      if (
        !sale.addressHouse?.trim()
      ) {
        return NextResponse.json(
          {
            success: false,
            message:
              `Sale #${saleNumber}: Complete Address is required.`,
          },
          { status: 400 },
        );
      }

      /*
       * Existing member
       */
      if (sale.existingMember) {
        const memberNumber =
          sale.memberNumber?.trim() ?? "";

        if (!memberNumber) {
          return NextResponse.json(
            {
              success: false,
              message:
                `Sale #${saleNumber}: Existing member number is required.`,
            },
            { status: 400 },
          );
        }

        const existingMember =
          await findMemberByNumber(
            memberNumber,
          );

        if (!existingMember) {
          return NextResponse.json(
            {
              success: false,
              message:
                `Sale #${saleNumber}: Member ${memberNumber} could not be found.`,
            },
            { status: 409 },
          );
        }

        // The typed person must be this member: their details are written onto the record below (lib/member-identity.ts;
        // November 19, 2026, another person typed over a picked member replaced him).
        const anotherPerson = anotherPersonProblem(existingMember.memberNumber, existingMember, { surname: sale.surname, firstName: sale.firstName });
        if (anotherPerson) {
          return NextResponse.json({ success: false, message: `Sale #${saleNumber}: ${anotherPerson}` }, { status: 400 });
        }

        /*
         * IMPORTANT:
         *
         * Use the actual Member ID from the
         * Members sheet.
         *
         * Do NOT create:
         * MEM-${memberNumber}
         */
        const memberProgramKey =
          `${existingMember.memberNumber}::${programId}`;

        /*
         * Check duplicate inside this batch.
         */
        if (
          batchPrograms.has(
            memberProgramKey,
          )
        ) {
          return NextResponse.json(
            {
              success: false,
              message:
                `Sale #${saleNumber}: This member is already included in this batch for the selected program.`,
              duplicate: true,
              memberNumber:
                existingMember.memberNumber,
              programId,
            },
            { status: 409 },
          );
        }

        /*
         * Check duplicate already stored.
         */
        const existingEnrollment =
          await findMemberProgramEnrollment(
            existingMember.memberNumber,
            programId,
          );

        if (existingEnrollment) {
          return NextResponse.json(
            {
              success: false,
              message:
                `Sale #${saleNumber}: Member ${existingMember.memberNumber} is already enrolled in program ${programId}.`,
              duplicate: true,
              memberNumber:
                existingMember.memberNumber,
              programId,
              enrollmentId:
                existingEnrollment.enrollmentId,
            },
            { status: 409 },
          );
        }

        batchPrograms.add(
          memberProgramKey,
        );

        preparedSales.push({
          sale,
          memberId:
            existingMember.memberId,
          memberNumber:
            existingMember.memberNumber,
          isNewMember: false,
        });

        continue;
      }

      /*
       * New member
       */
      const memberNumber =
        sale.memberNumber?.trim() ?? "";

      /*
       * New members should not silently reuse
       * an existing member number.
       *
       * If a member number was supplied, verify
       * that it does not already exist.
       */
      if (memberNumber) {
        const existingMember =
          await findMemberByNumber(
            memberNumber,
          );

        if (existingMember) {
          return NextResponse.json(
            {
              success: false,
              message:
                `Sale #${saleNumber}: Member number ${memberNumber} already exists. Please use the existing member option.`,
              duplicate: true,
              memberNumber,
            },
            { status: 409 },
          );
        }
      }

      // The same new person on an earlier sale in this batch: enroll them in this program too, under that member.
      const person = personKey(sale);
      const sameNewMember = person ? batchNewMembers.get(person) : undefined;

      /*
       * Generate the new member number.
       */
      let generatedMemberNumber = sameNewMember?.memberNumber || memberNumber;
      if (!generatedMemberNumber) {
        // Never reuse a number: skip any already on record or already given out.
        do generatedMemberNumber = nextMemberNumber();
        while (await findMemberByNumber(generatedMemberNumber));
      }

      const memberId =
        sameNewMember?.memberId ?? createId("MEM");
      if (person && !sameNewMember) batchNewMembers.set(person, { memberId, memberNumber: generatedMemberNumber });

      const memberProgramKey =
        `${generatedMemberNumber}::${programId}`;

      /*
       * Check duplicate inside this batch.
       */
      if (
        batchPrograms.has(
          memberProgramKey,
        )
      ) {
        return NextResponse.json(
          {
            success: false,
            message:
              `Sale #${saleNumber}: This member is already enrolled in this program earlier in this batch.`,
            duplicate: true,
            memberNumber:
              generatedMemberNumber,
            programId,
          },
          { status: 409 },
        );
      }

      batchPrograms.add(
        memberProgramKey,
      );

      preparedSales.push({
        sale,
        memberId,
        memberNumber:
          generatedMemberNumber,
        isNewMember: true,
        sharesNewMember: Boolean(sameNewMember),
      });
    }

    /*
     * What the MAS keeps from each sale and what the company is owed (lib/remittance.ts calculateSaleIncentive).
     * The batch's Fidelity is the MAS's own money: it leaves these incentives untouched and is added to the remittance.
     */
    // Late application dates need a reason; the control total is checked once the remittances are calculated below.
    // Late application dates skip Sundays and the branch's declared non-working days (lib/working-days.ts).
    const calendar = await loadWorkCalendar(selectedBranch?.name ?? "");
    for (const [index, prepared] of preparedSales.entries()) {
      const dateProblem = blockingDateProblem({ receiptDate: String(prepared.sale.orDate ?? "").trim(), receiptLabel: "application date", dateRemitted: String(body.dateRemitted ?? "").trim(), today: manilaNow().date });
      if (dateProblem) return NextResponse.json({ success: false, message: `Sale #${index + 1}: ${dateProblem}` }, { status: 400 });
      // Judged from the Date Remitted when it was changed with a reason, which already explains the late encoding.
      try { checkBackdate(String(prepared.sale.orDate ?? "").trim(), String(prepared.sale.backdateReason ?? ""), `Sale #${index + 1}`, lateCheckDay(String(body.dateRemitted ?? "").trim(), dateRemittedReason), calendar); }
      catch (error) { return NextResponse.json({ success: false, message: error instanceof Error ? error.message : "Enter the reason for the late date." }, { status: 400 }); }
    }
    const quotes: Array<{ incentive: number; remittance: number; forfeited: number; noIncentiveReason: string; cashOnSpot: boolean }> = [];
    for (const [index, prepared] of preparedSales.entries()) {
      const program = programs.find((item) => item.id === prepared.sale.programId?.trim());
      const amountPaid = Number(prepared.sale.amountPaid);
      if (!program || !Number.isFinite(amountPaid) || amountPaid < 0) return NextResponse.json({ success: false, message: `Sale #${index + 1}: Enter a valid amount paid.` }, { status: 400 });
      // Cash on spot (owner, November 26, 2026): the whole program is paid now, its Total amount payable, whatever the lock.
      const cashOnSpot = prepared.sale.cashOnSpot === true;
      const fullPaymentProblem = cashOnSpot ? cashOnSpotProblem(program, amountPaid) : "";
      if (fullPaymentProblem) return NextResponse.json({ success: false, message: `Sale #${index + 1}: ${fullPaymentProblem}` }, { status: 400 });
      if (cashOnSpot && prepared.sale.noIncentive === true) return NextResponse.json({ success: false, message: `Sale #${index + 1}: choose Cash on spot or No incentive, not both.` }, { status: 400 });
      // Programs whose New Sale amount is locked accept only their fixed amount.
      // A flexible program takes any amount from its minimum (plus any registration fee).
      if (!cashOnSpot && program.flexible && Math.round(amountPaid * 100) < Math.round(fixedNewSaleAmount(program) * 100)) {
        return NextResponse.json({ success: false, message: `Sale #${index + 1}: ${program.name} needs at least ${fixedNewSaleAmount(program).toLocaleString("en-PH", { style: "currency", currency: "PHP" })} (the minimum monthly payment).` }, { status: 400 });
      }
      if (!cashOnSpot && !program.flexible && !program.newSaleAmountEditable && Math.round(amountPaid * 100) !== Math.round(fixedNewSaleAmount(program) * 100)) {
        return NextResponse.json({ success: false, message: `Sale #${index + 1}: ${program.name} has a fixed amount of ${fixedNewSaleAmount(program).toLocaleString("en-PH", { style: "currency", currency: "PHP" })}. Ask an administrator to allow editing in Programs if this receipt is different.` }, { status: 400 });
      }
      // A branch's own incentive tiers replace the program's base tiers there.
      // No incentive (owner, October 20, 2026): the MAS earns nothing on this sale; it is remitted whole.
      let noIncentiveReason = "";
      try { noIncentiveReason = noIncentiveReasonOf(prepared.sale.noIncentive, prepared.sale.noIncentiveReason, `Sale #${index + 1}`); }
      catch (error) { return NextResponse.json({ success: false, message: error instanceof Error ? error.message : "Give the reason it earns no incentive." }, { status: 400 }); }
      try {
        const quote = calculateSaleIncentive({ ...program, incentiveTiers: tiersForBranch(program.incentiveTiers, selectedBranch?.id ?? ""), cashOnSpot }, amountPaid);
        const kept = noIncentiveReason ? withoutIncentive(amountPaid, quote.remittance) : { remittance: quote.remittance, forfeited: 0 };
        quotes.push({ incentive: Math.round((amountPaid - kept.remittance) * 100) / 100, remittance: kept.remittance, forfeited: kept.forfeited, noIncentiveReason, cashOnSpot });
      }
      catch (error) { return NextResponse.json({ success: false, message: `Sale #${index + 1}: ${error instanceof Error ? error.message : "The incentive could not be calculated."}` }, { status: 400 }); }
    }
    // The batch's total remittance (server calculation, plus Fidelity) is compared with the net total on the turnover
    // sheet. Short or over still saves; the difference is recorded below with the batch (lib/turnover-variance.ts).
    const totalRemittance = (quotes.reduce((sum, quote) => sum + Math.round(quote.remittance * 100), 0) + Math.round(fidelity * 100)) / 100;
    // Cash batch (owner, November 27, 2026): the cash counted, compared with total remittance + penalty; recorded as
    // control total = counted − penalty (lib/entry-controls.ts). A page opened before still sends the control total.
    const cashNames = await cashMethodNames();
    // Counted by denomination (cashCount): the total is worked out from the pieces, not taken from the page.
    const cashCount = !handover && (body.cashCount !== undefined || body.cashCounted !== undefined) && body.sales.every((sale) => isCashMethod(String(sale.paymentMethod ?? ""), cashNames));
    const countsProblem = cashCount && body.cashCount !== undefined ? cashCountsProblem(body.cashCount) : "";
    if (countsProblem) return NextResponse.json({ success: false, message: countsProblem }, { status: 400 });
    // Bank or e-wallet batch (owner, November 27, 2026): the reference no. is required and goes to Bank Deposits with the
    // batch (lib/clerk-cash.ts recordBatchTransfer, from December 1, 2026).
    const transferMethod = body.sales.every((sale) => isCashMethod(String(sale.paymentMethod ?? ""), cashNames)) ? "" : String(body.sales[0]?.paymentMethod ?? "").trim();
    const paymentReference = handover ? handover.reference : String(body.paymentReference ?? "").trim();
    const referenceProblem = transferMethod ? paymentReferenceProblem(paymentReference, transferMethod) : "";
    if (referenceProblem) return NextResponse.json({ success: false, message: referenceProblem }, { status: 400 });
    const counted = body.cashCount !== undefined ? cashCountTotal(body.cashCount) : Number(body.cashCounted);
    // Pending cash of this MAS the clerk already holds (owner, December 2, 2026; lib/pending-cash.ts): that part of the
    // batch is not counted again, so the cash counted is compared with the rest. Checked and linked in the save below.
    const pendingAsked = cashCount ? pendingCashAsked((body as { pendingCash?: unknown }).pendingCash) : 0;
    // Bank or e-wallet pending of this MAS (owner, December 3, 2026): checked once the batch method is known below.
    const pendingTyped = cashCount ? 0 : pendingCashAsked((body as { pendingCash?: unknown }).pendingCash);
    // Paid by for the Fidelity and penalty (owner, December 2, 2026; lib/payment-parts.ts).
    const batchMethodName = transferMethod || String(body.sales[0]?.paymentMethod ?? "").trim() || "Cash";
    const batchMethod = (await getPaymentMethods()).find((item) => item.name.toLowerCase() === batchMethodName.toLowerCase()) ?? { id: "", name: batchMethodName, isCash: !transferMethod, requiresReference: false, status: "active" as const };
    let paidBy: Awaited<ReturnType<typeof batchPaidBy>>;
    try { paidBy = await batchPaidBy(body as unknown as Record<string, unknown>, { method: batchMethod, reference: paymentReference, remittance: (toCents(totalRemittance) - toCents(fidelity)) / 100, fidelity, penalty, handover: Boolean(handover) }); }
    catch (error) { return NextResponse.json({ success: false, message: error instanceof Error ? error.message : "Check how the Fidelity and penalty were paid." }, { status: 400 }); }
    // A cash batch counts only its cash parts: Fidelity or penalty paid by GCash or bank is not in the cash.
    const expectedNow = (toCents(expectedCash(totalRemittance, penalty) ?? 0) - toCents(pendingAsked) - toCents(paidBy.split.nonCashExtras)) / 100;
    const controlProblem = handover ? "" : cashCount ? controlTotalProblem(counted, expectedNow, true, pendingAsked > 0) : controlTotalProblem(body.controlTotal, totalRemittance);
    if (controlProblem) return NextResponse.json({ success: false, message: controlProblem }, { status: 400 });
    const controlTotal = cashCount ? (toCents(totalRemittance) + toCents(counted || 0) - toCents(expectedNow)) / 100 : Math.round(Number(body.controlTotal) * 100) / 100;
    const typedNote = typeof body.controlTotalNote === "string" ? body.controlTotalNote.trim() : "";
    const controlNote = cashCount ? cashCountNote(counted || 0, penalty, typedNote, body.cashCount) : typedNote;
    if (controlNote.length > TURNOVER_NOTE_MAX) return NextResponse.json({ success: false, message: `The turnover note must be ${TURNOVER_NOTE_MAX} characters or fewer.` }, { status: 400 });
    let variance: { id: string; difference: number } | null = null;
    let settled: Awaited<ReturnType<typeof settleHandover>> = null;

    /*
     * =====================================================
     * STEP 2: ALL CHECKS PASSED
     * =====================================================
     *
     * Only now do we start writing data, all in one transaction: the batch saves completely or not at all. Unique
     * rules in the database (member number, Application Number, one enrollment per member and program) stop a racing
     * save that passed the checks above at the same moment.
     */

    const savedSales: Array<{
      memberId: string;
      memberNumber: string;
      enrollmentId: string;
      saleId: string;
    }> = [];

    await inTransaction(async () => {
      for (const prepared of preparedSales) {
        const {
          sale,
          memberId,
          memberNumber,
          isNewMember,
          sharesNewMember,
        } = prepared;

        const details: MemberDetails = {
          surname: sale.surname, firstName: sale.firstName, middleName: sale.middleName, nameExtension: sale.nameExtension,
          birthdate: sale.birthdate, birthplace: sale.birthplace, gender: sale.gender, age: sale.age, civilStatus: sale.civilStatus,
          contactNumber: sale.contactNumber, addressHouse: sale.addressHouse, claimantName: sale.claimantName, claimantContact: sale.claimantContact,
          claimantSameAsMember: sale.claimantSameAsMember ? "Yes" : "No", claimantAddressHouse: sale.claimantAddressHouse,
        };
        // An existing member's details as confirmed or corrected on this sale become their current record.
        if (!isNewMember) await updateMemberDetails(memberId, details);

        /*
         * Create Members row only for a new member, once per person in the batch.
         */
        if (isNewMember && !sharesNewMember) {
          const memberData: MemberSheetData = {
            memberId,
            memberNumber,

            surname: sale.surname,
            firstName: sale.firstName,
            middleName: sale.middleName,
            nameExtension: sale.nameExtension,

            birthdate: sale.birthdate,
            birthplace: sale.birthplace,
            gender: sale.gender,
            age: sale.age,
            civilStatus: sale.civilStatus,
            contactNumber:
              sale.contactNumber,

            addressHouse:
              sale.addressHouse,

            claimantName:
              sale.claimantName,
            claimantContact:
              sale.claimantContact,
            claimantSameAsMember:
              sale.claimantSameAsMember
                ? "Yes"
                : "No",

            claimantAddressHouse:
              sale.claimantAddressHouse,

            status: "Active",
          };

          await addMember(
            memberData,
          );
        }

        /*
         * Create Member Programs row.
         */
        const enrollmentId =
          createId("ENR");

        const memberProgramData: MemberProgramSheetData =
          {
            enrollmentId,
            memberId,
            memberNumber,

            programId:
              sale.programId,
            doi: sale.doi,
            doiTime: sale.doiTime,

            branch:
              body.branch.trim(),
            mas:
              body.mas.trim(),

            paymentMethod:
              sale.paymentMethod,
            registrationFee:
              sale.registrationFee,
            registrationAmount:
              sale.registrationAmount,
            amountPaid:
              sale.amountPaid,

            programTerms:
              sale.programTerms,

            status: "Active",
            dateCreated:
              new Date().toISOString(),
          };

        await addMemberProgram(
          memberProgramData,
        );

        /*
         * Create Sales row.
         */
        const saleId =
          createId("SALE");

        const saleData: SaleSheetData = {
          saleId,
          dateCreated:
            new Date().toISOString(),

          branch:
            body.branch.trim(),
          mas:
            body.mas.trim(),
          dateRemitted:
            body.dateRemitted.trim(),

          memberNumber,

          surname:
            sale.surname,
          firstName:
            sale.firstName,
          middleName:
            sale.middleName,
          nameExtension:
            sale.nameExtension,

          birthdate:
            sale.birthdate,
          birthplace:
            sale.birthplace,
          gender:
            sale.gender,
          age:
            sale.age,
          civilStatus:
            sale.civilStatus,
          contactNumber:
            sale.contactNumber,

          addressHouse:
            sale.addressHouse,

          claimantName:
            sale.claimantName,
          claimantContact:
            sale.claimantContact,
          claimantSameAsMember:
            sale.claimantSameAsMember
              ? "Yes"
              : "No",

          claimantAddressHouse:
            sale.claimantAddressHouse,

          programId:
            sale.programId,
          doi:
            sale.doi,
          doiTime:
            sale.doiTime,

          paymentMethod:
            sale.paymentMethod,
          registrationFee:
            sale.registrationFee,
          registrationAmount:
            sale.registrationAmount,
          amountPaid:
            sale.amountPaid,

          programTerms:
            sale.programTerms,

          applicationNo:
            sale.applicationNo,
          orNumber: "",
          orDate:
            sale.orDate,
          backdateReason: lateEntryReason(String(sale.orDate ?? "").trim(), String(sale.backdateReason ?? "").trim().slice(0, 300), dateRemittedReason, manilaNow().date, calendar),
          dateRemittedReason,
          clearingId,
          // Typed by the Entry Clerk on a bank or e-wallet batch (owner, November 27, 2026).
          paymentReference: transferMethod ? paymentReference : "",
        };

        const quote = quotes[savedSales.length];
        await addSale(
          saleData,
          selectedStaff.id,
          savedSales.length === 0 ? { amount: penalty, note: penaltyNote } : undefined,
          { ...quote, fidelity: savedSales.length === 0 ? fidelity : 0 },
        );

        await addBeneficiaries(memberId, saleId, sale.beneficiaries ?? []);

        savedSales.push({
          memberId,
          memberNumber,
          enrollmentId,
          saleId,
        });
      }
      // submissionCount: the sales on the batch when the clerk opened it; the MAS may have added more today since.
      if (submissionId) await markSubmissionSaved(submissionId, savedSales.map((saved) => saved.saleId), submissionBranch, body.submissionCount);
      if (savedSales[0] && (paidBy.fidelityPaidBy || paidBy.penaltyPaidBy)) await currentDb().update(schema.sales).set({ fidelity_paid_by: paidBy.fidelityPaidBy || null, fidelity_reference: paidBy.fidelityReference || null, penalty_paid_by: paidBy.penaltyPaidBy || null, penalty_reference: paidBy.penaltyReference || null }).where(eq(schema.sales.sale_id, savedSales[0].saleId));
      const bankPendingAsked = !handover && !batchMethod.isCash ? pendingTyped : 0;
      const pendingUsed = !handover && (pendingAsked > 0 || bankPendingAsked > 0) ? await applyPendingCash({ employeeId: getEncoder().employeeId, branch: body.branch.trim(), masEmployeeId: selectedStaff.id, batch: "New Sales", entryIds: savedSales.map((saved) => saved.saleId), applied: (body as { pendingCash?: unknown }).pendingCash, batchTotal: totalRemittance, cash: pendingAsked > 0 }) : { total: 0, note: "" };
      // The bank or e-wallet pending taken is already in Bank Deposits (its line's record or its handover's): left out here.
      let held = bankPendingAsked > 0 ? toCents(pendingUsed.total) : 0;
      if (!handover) for (const transfer of paidBy.split.transfers) {
        const off = Math.min(held, toCents(transfer.amount)); held -= off;
        if (toCents(transfer.amount) - off > 0) await recordBatchTransfer({ kind: "New Sales", branch: body.branch.trim(), mas: body.mas.trim(), method: transfer.method, reference: transfer.reference, amount: (toCents(transfer.amount) - off) / 100, entryIds: savedSales.map((saved) => saved.saleId), parts: transfer.parts });
      }
      if (handover) {
        settled = await settleHandover({ clearingId, kind: "New Sales", entryIds: savedSales.map((saved) => saved.saleId), branch: body.branch.trim(), mas: body.mas.trim(), accountableEmployeeId: selectedStaff.id, dateRemitted: body.dateRemitted.trim(), batchTotal: totalRemittance });
        variance = settled?.variance ?? null;
      } else {
        variance = await recordTurnoverVariance({ kind: "New Sales", entryIds: savedSales.map((saved) => saved.saleId), branch: body.branch.trim(), mas: body.mas.trim(), accountableEmployeeId: selectedStaff.id, dateRemitted: body.dateRemitted.trim(), controlTotal, systemTotal: totalRemittance, note: [controlNote, pendingUsed.note].filter(Boolean).join(" | "),
        context: { fidelity, penalty, cash: cashCount, controlTotal: cashCount ? undefined : controlTotal, rows: quotes.map((quote, index) => ({ label: `Sale #${index + 1}`, collected: Math.round((quote.remittance + quote.incentive) * 100) / 100, net: quote.remittance, months: 1 })) } });
      }
    });

    // Cash on spot (owner, November 26, 2026): the account is paid in full by its New Sale, so its full payment is recorded
    // now (dated the application date, with a certificate number to release) instead of waiting for the nightly status
    // sync. After the save, so a branch without a certificate prefix never stops it; the nightly sync tries again.
    const fullPaymentNotes: string[] = [];
    for (const [index, saved] of savedSales.entries()) {
      if (!quotes[index]?.cashOnSpot) continue;
      const sale = preparedSales[index].sale;
      try { await inTransaction((tx) => recordFullPayment(tx, { enrollmentId: saved.enrollmentId, paidOn: String(sale.orDate ?? "").trim() || manilaToday(), total: Number(sale.amountPaid), source: "Receipts" })); }
      catch (error) { fullPaymentNotes.push(`Sale #${index + 1}: Fully Paid not recorded yet (${error instanceof Error ? error.message : "unknown error"}); the nightly status update records it.`); }
    }

    // Paid in cash: straight to Pending Approval (lib/entry-batches.ts); other methods wait for the receipt photo.
    const slips = await submitCashAfterSave(savedSales.map((saved) => saved.saleId));
    const recorded = variance as { id: string; difference: number } | null;
    return NextResponse.json({
      success: true,
      message:
        `All new sales were saved successfully.${recorded ? ` ${handover ? "Handover count" : cashCount ? "Cash count" : "Turnover sheet"} ${varianceLabel(recorded.difference).toLowerCase()} (${recorded.id}); the slip goes to Discrepancy.` : handoverNote(settled)}${slips.length ? ` Cash sent for approval: ${slips.join(", ")}.` : " Attach the receipt photo in My Entries to send them for approval."}${fullPaymentNotes.length ? ` ${fullPaymentNotes.join(" ")}` : ""}`,
      savedSales,
      slips,
      varianceId: recorded?.id,
    });
  } catch (error: unknown) {
    const conflict = isUniqueViolation(error, "sales_application_key_unique") ? "An Application Number in this batch was just recorded by another save."
      : isUniqueViolation(error, "members_member_number_key") ? "A member number in this batch was just used by another save."
      : isUniqueViolation(error, "member_programs_member_program_key") ? "A member in this batch was just enrolled in the same program by another save."
      : "";
    if (conflict) return NextResponse.json({ success: false, duplicate: true, message: `${conflict} Nothing was saved; check the batch and try again.` }, { status: 409 });
    console.error(
      "Sales API error:",
      error,
    );

    const message =
      error instanceof Error
        ? error.message
        : "Unable to save sales.";

    return NextResponse.json(
      {
        success: false,
        message,
      },
      { status: 500 },
    );
  }
}
