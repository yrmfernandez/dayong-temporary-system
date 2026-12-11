"use client";

import { isSalaryDeduction } from "@/lib/salary-deduction";
import { alertDialog, confirmDialog, promptDialog } from "@/components/app-dialog";
import { SALE_CHECK_REMINDER } from "@/lib/entry-check-reminder";
import { readApiResponse } from "@/lib/api-response";
import { isSamePerson } from "@/lib/member-identity";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import type { ReactNode } from "react";
import {
  ChevronDown,
  ChevronUp,
  Plus,
  Trash2,
  TriangleAlert,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { useSubmissionBranches } from "@/components/submission-branches";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SearchSelect } from "@/components/ui/search-select";

import type { ProgramStanding } from "@/lib/account-data";
import { cashOnSpotAmount, defaultNewSaleAmount, fixedNewSaleAmount } from "@/lib/program-amount-lock";
import { monthlyPay } from "@/lib/program-payment-limit.mjs";
import { useDeclaredNonWorkingDays } from "@/lib/use-work-calendar";
import { AlreadySavedNote } from "@/components/already-saved-note";
import type { AlreadySaved } from "@/lib/submission-already-saved";
import { ControlTotalField } from "@/components/control-total-field";
import { PaidByField } from "@/components/paid-by-field";
import { splitParts } from "@/lib/payment-parts";
import { PendingCashBox, usePendingCash } from "@/components/pending-cash-box";
import { HandoverSaveBar, MarkRemittedDialog, useHandover, type HandoverTarget } from "@/components/mark-remitted-dialog";
import { handoverCountOn } from "@/lib/handover-rules";
import { EntryFigures } from "@/components/entry-figures";
import { BACKDATE_REASON_MIN, cashCountsProblem, cashCountTotal, cleanCashCounts, controlTotalDifference, controlTotalProblem, expectedCash, type CashCounts, varianceLabel, INCOMPLETE_APPLICATION_MESSAGE, isIncompleteApplicationNumber, lateCheckDay, needsBackdateReason, nextApplicationNumber, PAYMENT_REFERENCE_MAX, paymentReferenceProblem } from "@/lib/entry-controls";
import { CARRY_START } from "@/lib/cash-carry";
import { blockingDateProblem, dateWarnings } from "@/lib/date-checks";
import { formatDeadline, manilaNow } from "@/lib/remittance-deadline";
import { scrollPageToTop } from "@/lib/scroll-top";
import { returnedBatchUrl, useFormDraft } from "@/lib/use-form-draft";
import { useSeenRejections } from "@/lib/use-seen-rejections";
import { RemittanceSummary } from "@/components/remittance-summary";
import { calculateSaleIncentive, CASH_ON_SPOT_RATE, NO_INCENTIVE_REASON_MIN, tiersForBranch, withoutIncentive } from "@/lib/remittance";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { Textarea } from "@/components/ui/textarea";

import type {
  Address,
  Beneficiary,
  Member,
  NewSale,
  Program,
  ProgramEnrollment,
} from "@/lib/types";
import { useLiveRefresh } from "@/lib/use-live-refresh";
import { ClearingPicker } from "@/components/clearing-picker";
import { ParkedDrafts } from "@/components/parked-drafts";
import { ReceiptPhotosPicker, uploadBatchPhotos, type PickedPhoto } from "@/components/receipt-photos-picker";
import { ReturnedRemittedField, typedRemitted, type ReturnedRemitted } from "@/components/returned-remitted-field";
import { useParkedDrafts } from "@/lib/use-parked-drafts";
import { DATE_REMITTED_REASON_MIN } from "@/lib/clearing-kinds";
import { enterToNextField } from "@/lib/enter-to-next";
import { formatDate as showDate, formatDateTime as showDateTime } from "@/lib/date-format";
import { manilaToday } from "@/lib/manila-date";
import { formatPeso, toCents } from "@/lib/money";

type ProgramApiResponse = {
  success: boolean;
  programs?: Program[];
  message?: string;
};

type MemberSearchResponse = {
  success: boolean;
  members?: Member[];
  message?: string;
};

type BranchApiResponse = {
  success: boolean;
  branches?: Array<{
    id: string;
    name: string;
    territory?: string;
    status: "active" | "inactive";
  }>;
  message?: string;
};

function createId(prefix: string) {
  return `${prefix}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)
    .toUpperCase()}`;
}

function formatContactNumber(value: string) {
  let digits = value.replace(/\D/g, "");
  if (digits.startsWith("63")) digits = `0${digits.slice(2)}`;
  digits = digits.slice(0, 11);
  return [digits.slice(0, 4), digits.slice(4, 7), digits.slice(7, 11)].filter(Boolean).join(" ");
}

function validContactNumber(value: string | undefined) {
  return /^09\d{9}$/.test(String(value ?? "").replace(/\D/g, ""));
}

// What a phone's keyboard does on each kind of field (owner, November 5, 2026): capitals for text, digits for numbers,
// Next on the Enter key, and no suggestions from the MAS's own details.
const nameField = { autoCapitalize: "characters", autoComplete: "off", autoCorrect: "off", enterKeyHint: "next" } as const;
const phoneField = { type: "tel", inputMode: "tel", autoComplete: "off", enterKeyHint: "next" } as const;

/** True when a form value is missing or only spaces; drafts and loaded members may lack a field. */
const blank = (value: unknown) => !String(value ?? "").trim();

function emptyAddress(): Address {
  return {
    houseBlockLot: "",
  };
}

function emptyClaimant() {
  return {
    completeName: "",
    contactNumber: "",
    sameAsMemberAddress: false,
    sameAsMemberContact: false,
    address: emptyAddress(),
  };
}

function emptyMember(): Member {
  return {
    id: "",
    phMemberNumber: "",
    name: {
      surname: "",
      firstName: "",
      middleName: "",
      nameExtension: "",
    },
    birthdate: "",
    birthplace: "",
    gender: "",
    age: null,
    civilStatus: "",
    contactNumber: "",
    address: emptyAddress(),
    claimant: emptyClaimant(),
  };
}

function emptyProgram(): ProgramEnrollment {
  return {
    id: createId("ENR"),
    memberId: "",
    programId: "",
    programCode: "",
    dateEnrolled: "",
    modeOfPayment: "",
    withRegistrationFee: false,
    registrationAmount: 0,
    amountPaid: 0,
    programTerms: "",
    branch: "",
    mas: "",
  };
}

function emptyBeneficiary(): Beneficiary {
  return {
    id: createId("BEN"),
    surname: "",
    firstName: "",
    middleName: "",
    age: null,
    birthdate: "",
    relationship: "",
  };
}

function emptyNewSale(
  branch = "",
  mas = "",
): NewSale {
  return {
    id: createId("SALE"),
    member: emptyMember(),
    beneficiaries: [],
    program: {
      ...emptyProgram(),
      branch,
      mas,
    },
    applicationNumber: "",
    orDate: "",
    doiTime: manilaNow().time,
    dateRemitted: "",
  };
}

function calculateAge(
  birthdate: string,
): number | null {
  if (!birthdate) return null;

  const birth = new Date(`${birthdate}T00:00:00Z`);
  const today = new Date(`${manilaToday()}T00:00:00Z`);

  let age =
    today.getUTCFullYear() -
    birth.getUTCFullYear();

  const monthDifference =
    today.getUTCMonth() -
    birth.getUTCMonth();

  if (
    monthDifference < 0 ||
    (monthDifference === 0 &&
      today.getUTCDate() < birth.getUTCDate())
  ) {
    age--;
  }

  return age >= 0 ? age : null;
}

function birthdateFromAge(age: number): string {
  const [year, month, day] = manilaToday().split("-").map(Number);
  const birthYear = year - age;
  // February 29 becomes February 28 when the birth year is not a leap year.
  const lastDay = new Date(Date.UTC(birthYear, month, 0)).getUTCDate();
  return `${String(birthYear).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(Math.min(day, lastDay)).padStart(2, "0")}`;
}

function updateAddress(
  address: Address,
  field: keyof Address,
  value: string,
): Address {
  return {
    ...address,
    [field]: value,
  };
}

/**
 * The New Sales form. `clerk` (New Sales page): the Entry Clerk encodes a batch, or reviews and saves a MAS submission
 * from the Submitted by MAS tab. `mas` (Submit New Sales page): the MAS fills only the sale cards; branch and MAS are
 * their own, Date Enrolled is the day they submit, and the clerk of the branch adds the batch details when saving.
 */
/** A MAS submission as /api/sale-submissions returns it (lib/sale-submissions.ts). */
type SubmissionSummary = {
  id: string; branchId: string; branch: string; masEmployeeId: string; mas: string; status: "Submitted" | "Remitted" | "Rejected" | "Returned" | "Saved"; sales: NewSale[]; saleCount: number; totalAmount: number;
  submittedAt: string; returnReason: string; reviewedByName: string;
  /** 3:00 PM the next working day after the earliest application date; Remitted: the handover recorded (clearingId, "YYYY-MM-DD HH:MM"). */
  incentiveDeadline: string; clearingId: string; remittedAt: string; remittedByName: string;
  /** Rejected: the MAS has seen it, so it no longer counts on the sidebar. */
  rejectionSeen: boolean;
  /** Saved: the Fidelity the clerk recorded with this batch. */
  fidelity?: number;
  /** The clerk's list: sales already saved another way (lib/submission-already-saved.ts). */
  alreadySaved?: AlreadySaved;
};
type MasProfile = { employeeId: string; name: string; branches: Array<{ id: string; name: string }> };
/** A Returned batch open on the form (owner, November 6, 2026): corrected in place, keeping IDs and receipt photos. */
type ReturnedEdit = { ids: string[]; branch: string; person: string; personEmployeeId: string; returnReason: string; encodedOn: string; paymentReference: string; masChoices: Array<{ id: string; name: string; cleared: boolean }>; branchChoices: string[]; remitted: ReturnedRemitted };

export function NewSalesForm({ mode = "clerk" }: { mode?: "clerk" | "mas" }) {
  const masMode = mode === "mas";
  // Birthdates cannot be in the future.
  const today = manilaToday();
  const [branch, setBranch] = useState("");
  // Late dates skip Sundays and the branch's declared non-working days, as the server does (lib/working-days.ts).
  const offDays = useDeclaredNonWorkingDays();
  // Judged from the Date Remitted when it was changed with a reason (that reason covers the late encoding; lib/entry-controls.ts).
  const isLateDate = (date: string) => needsBackdateReason(date, returnedEdit?.encodedOn || lateCheckDay(dateRemitted, dateRemittedChanged || submissionId ? dateRemittedReason : ""), { days: offDays, branch });
  const [mas, setMas] = useState("");
  const [masStaff, setMasStaff] = useState<Array<{ employeeId: string; fullName: string; branchIds:string[] }>>([]);
  const [dateRemitted, setDateRemitted] = useState("");
  // The MAS submission the clerk is reviewing, or the MAS is editing: saving marks it Saved; submitting updates it.
  const [submissionId, setSubmissionId] = useState("");
  // How many sales the opened batch had: the MAS may add more the same day, and the save of an older copy is refused.
  const [submissionCount, setSubmissionCount] = useState<number | undefined>(undefined);
  const [returnedEdit, setReturnedEdit] = useState<ReturnedEdit | null>(null);
  // The returned batch's Total amount remitted (owner, December 11, 2026; components/returned-remitted-field.tsx).
  const [remittedTotal, setRemittedTotal] = useState("");
  // The Clearing entry the batch was filled from (components/clearing-picker.tsx).
  const [clearingId, setClearingId] = useState("");
  // The Date Remitted starts on the clearing day; moved off it (encoding delayed by meetings and the like), it needs a
  // reason (owner, October 13, 2026; lib/clearing.ts dateRemittedReasonProblem). A MAS submission has no clearing pick.
  const [clearedDate, setClearedDate] = useState("");
  const [dateRemittedReason, setDateRemittedReason] = useState("");
  const dateRemittedChanged = Boolean(clearedDate && dateRemitted && dateRemitted !== clearedDate);
  const [tab, setTab] = useState<"encode" | "submitted">("encode");
  const [masProfile, setMasProfile] = useState<MasProfile | null>(null);
  // Clerk: submissions waiting in their branches. MAS: their own submissions.
  const [submissionList, setSubmissionList] = useState<SubmissionSummary[]>([]);
  const submissionBranches = useSubmissionBranches(submissionList);
  const [submissionError, setSubmissionError] = useState("");
  const [submissionRevision, setSubmissionRevision] = useState(0);
  const [handoverTarget, setHandoverTarget] = useState<HandoverTarget | null>(null);

  // The first sale starts expanded, so its form is ready to fill in.
  const [initialSale] = useState(emptyNewSale);
  const [sales, setSales] = useState<NewSale[]>([initialSale]);
  // The remittance method is the batch's, as on Collections (owner, October 16, 2026): every sale of the batch is paid
  // the same way and goes on one remittance. A cash method needs no receipt photo.
  const [paymentMethods, setPaymentMethods] = useState<Array<{ name: string; isCash: boolean }>>([]);
  const [paymentMethod, setPaymentMethod] = useState("");
  // The reference no. of a bank or e-wallet batch (owner, November 27, 2026): required; it goes to Bank Deposits.
  const [paymentReference, setPaymentReference] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/remittance-methods", { cache: "no-store", signal: controller.signal })
      .then((response) => response.json())
      .then((result) => {
        const active: Array<{ name: string; isCash: boolean }> = (result.methods ?? []).filter((method: { status: string }) => method.status === "active");
        setPaymentMethods(active);
        setPaymentMethod((current) => current || active.find((method) => method.isCash)?.name || active[0]?.name || "");
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  // A method marked cash, or named Cash, as the server counts it (cashMethodNames in lib/entry-batches.ts).
  const allCash = Boolean(paymentMethods.find((method) => method.name === paymentMethod)?.isCash) || paymentMethod.trim().toLowerCase() === "cash";
  // Counted at Mark remitted (from December 1, 2026): the handover gives the method and reference; no cash count here.
  const handover = useHandover(masMode ? "" : clearingId, (loaded) => { setPaymentMethod(loaded.method); setPaymentReference(loaded.reference); });

  const [expandedSales, setExpandedSales] =
    useState<Record<string, boolean>>(() => ({ [initialSale.id]: true }));
  const saleRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const [scrollTargetSaleId, setScrollTargetSaleId] =
    useState("");

  const [memberSearchResults, setMemberSearchResults] =
    useState<Record<string, Member[]>>({});

  const [memberSearchTerms, setMemberSearchTerms] =
    useState<Record<string, string>>({});

  // Suspended or forfeited programs of each existing member on the form, keyed by member ID. A warning only: the
  // encoder confirms with the member before adding another program.
  const [memberStandings, setMemberStandings] =
    useState<Record<string, { programs: ProgramStanding[]; error: string }>>({});
  const requestedStandings = useRef(new Set<string>());

  // Remittance penalty on this New Sales batch: charged to the MAS (their own money), added to the remittance.
  const [penalty, setPenalty] = useState("");
  // The total written on the MAS's turnover sheet; short or over still saves, recorded with the batch.
  const [controlTotal, setControlTotal] = useState("");
  // Optional note kept with a short or over turnover sheet (lib/turnover-variance.ts).
  const [controlTotalNote, setControlTotalNote] = useState("");
  // Cash batch: the pieces of each bill and coin counted (owner, November 27, 2026); the total is the cash counted.
  const [cashCounts, setCashCounts] = useState<CashCounts>({});
  const [penaltyNote, setPenaltyNote] = useState("");
  const penaltyAmount = Math.max(0, Math.round((Number(penalty) || 0) * 100) / 100);
  // Fidelity for this batch: the MAS's own money handed over to save, added to the remittance. No limit; zero is allowed.
  const [fidelity, setFidelity] = useState("");
  // Paid by for the Fidelity and penalty (owner, December 2, 2026; lib/payment-parts.ts): "" = same as the remittance.
  const [paidBy, setPaidBy] = useState({ fidelity: "", fidelityReference: "", penalty: "", penaltyReference: "" });
  const fidelityAmount = Math.max(0, Math.round((Number(fidelity) || 0) * 100) / 100);

  // The unsaved form survives leaving the page (e.g. to Collections) and coming back.
  const draftSnapshot = { branch, mas, dateRemitted, clearingId, clearedDate, dateRemittedReason, sales, expandedSales, penalty, penaltyNote, fidelity, submissionId, submissionCount, paymentMethod, paymentReference };
  type SalesDraft = typeof draftSnapshot;
  const restoreDraft = (draft: Partial<SalesDraft>) => {
      setSubmissionId(draft.submissionId ?? "");
      setSubmissionCount(draft.submissionCount);
      setBranch(draft.branch ?? "");
      setMas(draft.mas ?? "");
      setDateRemitted(draft.dateRemitted ?? "");
      setClearingId(draft.clearingId ?? "");
      setClearedDate(draft.clearedDate ?? "");
      setDateRemittedReason(draft.dateRemittedReason ?? "");
      if (Array.isArray(draft.sales) && draft.sales.length) setSales(draft.sales);
      setExpandedSales(draft.expandedSales ?? {});
      setPenalty(draft.penalty ?? "");
      setPenaltyNote(draft.penaltyNote ?? "");
      setFidelity(draft.fidelity ?? "");
      if (draft.paymentMethod) setPaymentMethod(draft.paymentMethod);
      setPaymentReference(draft.paymentReference ?? "");
    };
  useFormDraft(masMode ? "mas-sales" : "new-sales", draftSnapshot, restoreDraft, returnedBatchUrl);
  // Batches set aside to finish later (owner, October 14, 2026; lib/use-parked-drafts.ts).
  const parked = useParkedDrafts<SalesDraft>(masMode ? "mas-sales" : "new-sales");

  const [programs, setPrograms] = useState<
    Program[]
  >([]);

  // A program whose New Sale amount is locked always charges its fixed amount, whatever a saved draft holds.
  // The sale's program: by ID, since two programs can share a code (DS-320 and D-320 are both 320); by code for older drafts.
  const programOf = (sale: (typeof sales)[number]) => (sale.program.programId && programs.find((item) => item.id === sale.program.programId)) || programs.find((item) => item.code === sale.program.programCode);
  const lockedProgram = (sale: (typeof sales)[number]) => { const program = programOf(sale); return program && !program.newSaleAmountEditable && !program.flexible ? program : null; };
  // Cash on spot (owner, November 26, 2026): the whole program is paid now, its Total amount payable, at a 20% MAS incentive.
  // Only a program with a Total amount payable takes it; a registration fee is added to it (lib/program-amount-lock.ts).
  const cashOnSpotFull = (sale: (typeof sales)[number]) => { const program = programOf(sale); return program ? cashOnSpotAmount(program) : 0; };
  const cashOnSpotOn = (sale: (typeof sales)[number]) => sale.cashOnSpot === true && cashOnSpotFull(sale) > 0;
  const amountPaidOf = (sale: (typeof sales)[number]) => { if (cashOnSpotOn(sale)) return cashOnSpotFull(sale); const locked = lockedProgram(sale); return locked ? fixedNewSaleAmount(locked) : Number(sale.program.amountPaid) || 0; };
  const totalPaid = sales.reduce((sum, sale) => sum + Math.round(amountPaidOf(sale) * 100), 0) / 100;

  const [branches, setBranches] = useState<
    NonNullable<BranchApiResponse["branches"]>
  >([]);

  // Each sale's MAS incentive and company share, by the same rule the server saves (lib/remittance.ts).
  // A branch's own incentive tiers replace the program's base tiers there.
  const branchId = branches.find((item) => item.name === branch)?.id ?? "";
  // Clerk saves only; a MAS submission has no No incentive choice.
  const noIncentiveOn = (sale: (typeof sales)[number]) => !masMode && sale.noIncentive === true && !cashOnSpotOn(sale);
  const quoteSaleAt = (sale: NewSale, atBranchId: string) => {
    const program = programOf(sale);
    if (!program) return null;
    return calculateSaleIncentive({ basePay: program.basePay, flexible: program.flexible, maxMonthlyPayment: program.maxMonthlyPayment, registrationFeeRequired: program.registrationFeeRequired, saleIncentiveType: program.saleIncentiveType ?? "", saleIncentiveAmount: program.saleIncentiveAmount ?? 0, incentiveTiers: tiersForBranch(program.incentiveTiers ?? [], atBranchId), cashOnSpot: cashOnSpotOn(sale) }, amountPaidOf(sale));
  };
  // My submissions (MAS, owner December 1, 2026): each submission's incentive and what to remit, by the same rule at
  // its own branch; null while the programs load or when a sale cannot be priced.
  const quoteSubmission = (submission: SubmissionSummary): SubmissionQuote | null => {
    let incentive = 0, remittance = 0;
    const perSale: Array<{ incentive: number; remittance: number }> = [];
    for (const sale of submission.sales) {
      try {
        const quote = quoteSaleAt(sale, submission.branchId);
        if (!quote) return null;
        incentive += Math.round(quote.incentive * 100); remittance += Math.round(quote.remittance * 100);
        perSale.push({ incentive: quote.incentive, remittance: quote.remittance });
      } catch { return null; }
    }
    return { incentive: incentive / 100, remittance: remittance / 100, perSale };
  };
  const saleQuotes = sales.map((sale) => {
    const program = programOf(sale);
    if (!program) return null;
    try {
      const quote = quoteSaleAt(sale, branchId)!;
      // No incentive (owner, October 20, 2026): remitted whole, as the server saves it.
      if (!noIncentiveOn(sale)) return quote;
      const kept = withoutIncentive(amountPaidOf(sale), quote.remittance);
      return { ...quote, incentive: 0, remittance: kept.remittance, basis: ["No incentive on this sale: the whole amount is remitted"] };
    } catch (error) {
      return { incentive: 0, remittance: 0, rule: "", basis: [], error: error instanceof Error ? error.message : "The incentive could not be calculated." };
    }
  });
  const quoteProblem = saleQuotes.find((quote) => quote && "error" in quote) as { error: string } | undefined;
  const quotesReady = saleQuotes.every(Boolean) && !quoteProblem;
  const totalSaleRemittance = quotesReady ? saleQuotes.reduce((sum, quote) => sum + Math.round((quote?.remittance ?? 0) * 100), 0) / 100 : null;
  // The net total checked against the turnover sheet: company remittance plus Fidelity (the summary's Total remittance).
  const saleTotalDue = totalSaleRemittance === null ? null : Math.round((totalSaleRemittance + fidelityAmount) * 100) / 100;
  // Cash batch (owner, November 27, 2026): the clerk types the cash counted, compared with total remittance + penalty.
  // Pending cash of this MAS the clerk already holds (owner, December 2, 2026; lib/pending-cash.ts): not counted again.
  // A cash batch takes cash pending; a bank or e-wallet batch bank or e-wallet pending (owner, December 3, 2026).
  const pending = usePendingCash({ enabled: !masMode && !handover && !returnedEdit, branch, masEmployeeId: masStaff.find((staff) => staff.fullName === mas)?.employeeId ?? "", kind: "New Sales", batchTotal: saleTotalDue, cash: allCash });
  const cashDueAll = expectedCash(saleTotalDue, penaltyAmount);
  // Fidelity or penalty paid by GCash or bank is not in the cash counted (lib/payment-parts.ts).
  const parts = splitParts({ remittance: totalSaleRemittance ?? 0, method: paymentMethod || "Cash", reference: paymentReference, fidelity: fidelityAmount, fidelityPaidBy: handover ? "" : paidBy.fidelity, fidelityReference: paidBy.fidelityReference, penalty: penaltyAmount, penaltyPaidBy: handover ? "" : paidBy.penalty, penaltyReference: paidBy.penaltyReference },
    (name) => paymentMethods.find((method) => method.name.toLowerCase() === name.toLowerCase())?.isCash ?? name.toLowerCase() === "cash");
  const cashDue = cashDueAll === null ? null : Math.round((cashDueAll - pending.total - parts.nonCashExtras) * 100) / 100;
  const allowZeroCount = allCash && pending.total > 0;
  const checkedTotal = allCash ? cashDue : saleTotalDue;
  // Each sale's amount paid and net, so a short or over names its likely cause (components/control-total-field.tsx).
  const causeRows = sales.map((sale, index) => ({ label: `Sale #${index + 1}`, collected: amountPaidOf(sale), net: saleQuotes[index]?.remittance ?? 0, months: 1 }));
  const enteredTotal = allCash ? (cashCountTotal(cashCounts) ? String(cashCountTotal(cashCounts)) : "") : controlTotal;

  const [programLoading, setProgramLoading] =
    useState(true);

  const [programError, setProgramError] =
    useState("");

  const [saveMessage, setSaveMessage] =
    useState("");

  const [saving, setSaving] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  // The review sits below the cards: without this a tap on Preview Sales seems to do nothing on a phone.
  const previewRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (showPreview) previewRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [showPreview]);
  // The batch's receipt photos (clerk save only): at least one, as many as needed (owner, October 14, 2026); none needed
  // when the batch is paid in cash (October 16, 2026).
  const [receiptPhotos, setReceiptPhotos] = useState<PickedPhoto[]>([]);

  useEffect(() => {
    if (masMode) return;
    const loadMasStaff = async () => {
      const response = await fetch("/api/mas", { cache: "no-store" });
      const result = await response.json();
      if (response.ok && result.success) setMasStaff(result.staff ?? []);
    };
    void loadMasStaff();
  }, [masMode]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(`/api/sale-submissions?view=${masMode ? "mine" : "review"}`, { cache: "no-store" });
        const result = await response.json();
        if (!response.ok || !result.success) throw new Error(result.message || "Unable to load MAS submissions.");
        if (cancelled) return;
        setSubmissionList(result.submissions ?? []);
        setSubmissionError("");
        // A MAS encodes for themselves; with one branch it is chosen for them.
        if (masMode && result.profile) {
          const profile = result.profile as MasProfile;
          setMasProfile(profile);
          setMas(profile.name);
          if (profile.branches.length === 1) setBranch(profile.branches[0].name);
        }
      } catch (error) {
        if (!cancelled) setSubmissionError(error instanceof Error ? error.message : "Unable to load MAS submissions.");
      }
    })();
    return () => { cancelled = true; };
  }, [masMode, submissionRevision]);
  // Live updates: a clerk sees new MAS submissions, and a MAS sees returned ones, without reloading (lib/use-live-refresh.ts).
  useLiveRefresh(["sale_submissions"], () => setSubmissionRevision((value) => value + 1));

  useEffect(() => {
    if (!scrollTargetSaleId) return;

    saleRefs.current[scrollTargetSaleId]?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
    // eslint-disable-next-line react-hooks/set-state-in-effect -- clears the one-shot scroll request once it has run
    setScrollTargetSaleId("");
  }, [sales, scrollTargetSaleId]);

  useEffect(() => {
    const loadBranches = async () => {
      try {
        const response = await fetch("/api/branches", {
          cache: "no-store",
        });
        const result =
          (await response.json()) as BranchApiResponse;

        if (!response.ok || !result.success) {
          throw new Error(
            result.message || "Unable to load branches.",
          );
        }

        setBranches(result.branches ?? []);
      } catch (error) {
        console.error("Branch loading error:", error);
        setBranches([]);
      }
    };

    void loadBranches();
  }, []);

  /*
   * =========================================================
   * LOAD PROGRAMS FROM GOOGLE SHEETS THROUGH API
   * =========================================================
   *
   * IMPORTANT:
   * Load BOTH Active and Inactive programs.
   *
   * The filtering is intentionally NOT done here.
   * The Programs API should return all programs.
   */
  useEffect(() => {
    let cancelled = false;

    const loadPrograms = async () => {
      setProgramLoading(true);
      setProgramError("");

      try {
        const response = await fetch(
          "/api/programs",
          {
            method: "GET",
            cache: "no-store",
          },
        );

        const result =
          (await response.json()) as ProgramApiResponse;

        if (!response.ok || !result.success) {
          throw new Error(
            result.message ||
              "Unable to load programs.",
          );
        }

        /*
         * DO NOT FILTER BY STATUS HERE.
         *
         * We want both Active and Inactive programs.
         */
        const loadedPrograms =
          Array.isArray(result.programs)
            ? result.programs
            : [];

        if (!cancelled) {
          setPrograms(loadedPrograms);
        }
      } catch (error: unknown) {
        console.error(
          "Program loading error:",
          error,
        );

        if (!cancelled) {
          setPrograms([]);

          setProgramError(
            error instanceof Error
              ? error.message
              : "Unable to load programs.",
          );
        }
      } finally {
        if (!cancelled) {
          setProgramLoading(false);
        }
      }
    };

    void loadPrograms();

    return () => {
      cancelled = true;
    };
  }, []);

  /*
   * Only active programs are offered for a New Sale (owner, November 27, 2026: an inactive program is no longer sold, but
   * its existing accounts are still collected). A card that already carries an inactive program (a returned MAS
   * submission) still shows it, marked Inactive, so the clerk can see it and choose an active one; the server refuses it.
   */
  const isActiveProgram = (program: (typeof programs)[number]) => String(program.status ?? "").trim().toLowerCase() === "active";
  const availablePrograms = programs.filter(isActiveProgram);
  const programChoices = (sale: (typeof sales)[number]) => { const current = programOf(sale); return current && !isActiveProgram(current) ? [current, ...availablePrograms] : availablePrograms; };

  /*
   * =========================================================
   * UPDATE SALE
   * =========================================================
   */
  const updateSale = (
    saleId: string,
    updater: (sale: NewSale) => NewSale,
  ) => {
    setSales((current) =>
      current.map((sale) =>
        sale.id === saleId
          ? updater(sale)
          : sale,
      ),
    );
  };

  /*
   * =========================================================
   * MEMBER SEARCH
   * =========================================================
   */
  const searchMember = useCallback(async (
    saleId: string,
    surname: string,
  ) => {
    if (!surname) {
      return;
    }

    try {
      const response = await fetch(
        `/api/members?search=${encodeURIComponent(
          surname,
        )}`,
        {
          method: "GET",
          cache: "no-store",
        },
      );

      const result =
        (await response.json()) as MemberSearchResponse;

      if (!response.ok || !result.success) {
        throw new Error(
          result.message ||
            "Unable to search member.",
        );
      }

      const normalizedSurname = surname.toLowerCase();
      const matches = (result.members ?? []).filter(
        (candidate) =>
          candidate.name.surname
            .trim()
            .toLowerCase()
            .includes(normalizedSurname),
      );

      setMemberSearchTerms((current) => ({
        ...current,
        [saleId]: surname,
      }));

      setMemberSearchResults((current) => ({
        ...current,
        [saleId]: matches,
      }));
    } catch (error: unknown) {
      console.error(
        "Member search error:",
        error,
      );

    }
  }, []);

  const surnameSearches = JSON.stringify(
    sales.map((sale) => [
      sale.id,
      sale.member.name.surname.trim(),
    ]),
  );

  useEffect(() => {
    const searches = JSON.parse(
      surnameSearches,
    ) as Array<[string, string]>;

    const timers = searches.map(([saleId, surname]) => {

      if (surname.length < 2) {
        return undefined;
      }

      return window.setTimeout(() => {
        void searchMember(saleId, surname);
      }, 400);
    });

    return () => {
      timers.forEach((timer) => {
        if (timer !== undefined) {
          window.clearTimeout(timer);
        }
      });
    };
  }, [searchMember, surnameSearches]);

  const existingMemberIds = [...new Set(sales.map((sale) => sale.member.id).filter(Boolean))].sort().join("|");

  useEffect(() => {
    for (const memberId of existingMemberIds.split("|").filter(Boolean)) {
      if (requestedStandings.current.has(memberId)) continue;
      requestedStandings.current.add(memberId);
      void fetch(`/api/members/standing?memberId=${encodeURIComponent(memberId)}`, { cache: "no-store" })
        .then(async (response) => {
          const result = (await response.json()) as { success: boolean; programs?: ProgramStanding[]; message?: string };
          if (!response.ok || !result.success) throw new Error(result.message || "Unable to check this member's accounts.");
          setMemberStandings((current) => ({ ...current, [memberId]: { programs: result.programs ?? [], error: "" } }));
        })
        .catch((error: unknown) => setMemberStandings((current) => ({ ...current, [memberId]: { programs: [], error: error instanceof Error ? error.message : "Unable to check this member's accounts." } })));
    }
  }, [existingMemberIds]);

  const dismissMemberChoices = (saleId: string) => {
    setMemberSearchResults((current) => {
      const remaining = { ...current };
      delete remaining[saleId];
      return remaining;
    });

    setMemberSearchTerms((current) => {
      const remaining = { ...current };
      delete remaining[saleId];
      return remaining;
    });
  };

  const selectExistingMember = (
    saleId: string,
    member: Member,
  ) => {
    updateSale(saleId, (current) => {
      const filled = fillFromRecord(current.member, member);
      return {
        ...current,
        member: {
          ...filled,
          id: member.id,
          phMemberNumber: member.phMemberNumber,
          age: calculateAge(filled.birthdate),
          recordName: { surname: member.name.surname, firstName: member.name.firstName },
        },
        program: {
          ...current.program,
          memberId: member.id,
        },
      };
    });

    dismissMemberChoices(saleId);
  };

  /*
   * Same person check (owner, October 23, 2026): members were registered twice because the clerk typed a member who
   * already exists instead of picking them. Once a new member's surname and first name are typed, members with the same
   * surname and a similar first name are looked up (lib/member-records.ts similarFirstNames); unless the typed middle initial or birthdate says otherwise, a pop-up shows the member's
   * details and the clerk answers Yes (the sale uses the existing member) or No (a different person, not asked again).
   */
  const declinedMatches = useRef<Record<string, Set<string>>>({});
  const askingSameName = useRef(new Set<string>());
  const checkSameName = async (saleId: string, surname: string, firstName: string, middleName: string, birthdate: string) => {
    if (askingSameName.current.has(saleId)) return;
    askingSameName.current.add(saleId);
    try {
      const response = await fetch(`/api/members?sameName=1&surname=${encodeURIComponent(surname)}&firstName=${encodeURIComponent(firstName)}`, { cache: "no-store" });
      const result = (await response.json()) as MemberSearchResponse;
      if (!response.ok || !result.success) return;
      const declined = declinedMatches.current[saleId] ?? new Set<string>();
      declinedMatches.current[saleId] = declined;
      const initial = (value: string) => value.trim().charAt(0).toLowerCase();
      const candidates = (result.members ?? []).filter((member) => !declined.has(member.id)
        && !(middleName && member.name.middleName && initial(middleName) !== initial(member.name.middleName))
        && !(birthdate && member.birthdate && birthdate !== member.birthdate));
      for (const member of candidates) {
        const programNames = ((member as Member & { programIds?: string[] }).programIds ?? []).map((id) => programs.find((item) => item.id === id)?.name || id);
        const details = [
          `Name: ${[member.name.surname, [member.name.firstName, member.name.middleName, member.name.nameExtension].filter(Boolean).join(" ")].join(", ")}`,
          member.phMemberNumber && `PH/Member: ${member.phMemberNumber}`,
          member.birthdate && `Birthdate: ${showDate(member.birthdate)}`,
          member.gender && `Gender: ${member.gender}`,
          member.contactNumber && `Contact: ${member.contactNumber}`,
          member.address.houseBlockLot && `Address: ${member.address.houseBlockLot}`,
          programNames.length ? `Programs: ${programNames.join(", ")}` : "",
        ].filter(Boolean).join("\n");
        const same = await confirmDialog(`A member with the same surname and a similar first name is already registered. Is this the same person?\n\n${details}`, {
          title: "This member may already exist", confirmLabel: "Yes, same person", cancelLabel: "No, a different person", requireChoice: true,
        });
        if (same) { selectExistingMember(saleId, member); return; }
        declined.add(member.id);
      }
    } catch (error: unknown) {
      console.error("Same member check error:", error);
    } finally {
      askingSameName.current.delete(saleId);
    }
  };
  const sameNameChecks = JSON.stringify(sales.filter((sale) => !sale.member.id).map((sale) => [
    sale.id, sale.member.name.surname.trim(), sale.member.name.firstName.trim(), sale.member.name.middleName.trim(), sale.member.birthdate,
  ]));
  useEffect(() => {
    const checks = JSON.parse(sameNameChecks) as Array<[string, string, string, string, string]>;
    const timers = checks.filter(([, surname, firstName]) => surname.length >= 2 && firstName.length >= 2)
      .map(([saleId, surname, firstName, middleName, birthdate]) => window.setTimeout(() => void checkSameName(saleId, surname, firstName, middleName, birthdate), 700));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs when a new member's name or birthdate changes
  }, [sameNameChecks]);

  // The encoder picked the wrong person: keep what is typed, but register it as a new member instead.
  const unlinkExistingMember = (saleId: string) => {
    updateSale(saleId, (current) => ({
      ...current,
      member: { ...current.member, id: "", phMemberNumber: "", recordName: undefined },
      program: { ...current.program, memberId: "" },
    }));
  };

  /*
   * =========================================================
   * SALES
   * =========================================================
   */
  const addSale = () => {
    // The next application number and the same application date as the last sale (owner, October 19, 2026: forms are
    // encoded in order, mostly of one day); both can be changed, and the sale after follows the changed ones.
    const last = sales.at(-1);
    const newSale = {
      ...emptyNewSale(
        branch,
        mas,
      ),
      applicationNumber: nextApplicationNumber(last?.applicationNumber ?? ""),
      orDate: last?.orDate ?? "",
    };

    setSales((current) => [
      ...current,
      newSale,
    ]);

    setExpandedSales(() => ({
      ...Object.fromEntries(
        sales.map((sale) => [sale.id, false]),
      ),
      [newSale.id]: true,
    }));
    setScrollTargetSaleId(newSale.id);
  };

  const removeSale = (
    saleId: string,
  ) => {
    if (sales.length === 1) return;

    setSales((current) =>
      current.filter(
        (sale) => sale.id !== saleId,
      ),
    );

    setExpandedSales((current) => {
      const updated = {
        ...current,
      };

      delete updated[saleId];

      return updated;
    });
  };

  const toggleSale = (
    saleId: string,
  ) => {
    const isOpen = expandedSales[saleId] ?? true;

    if (!isOpen) {
      setScrollTargetSaleId(saleId);
    }

    setExpandedSales((current) => {
      const currentlyOpen = current[saleId] ?? true;

      if (currentlyOpen) {
        return {
          ...current,
          [saleId]: false,
        };
      }

      return Object.fromEntries(
        sales.map((sale) => [
          sale.id,
          sale.id === saleId,
        ]),
      );
    });
  };

  /*
   * =========================================================
   * ADDRESS
   * =========================================================
   */
  const updateMemberAddress = (
    saleId: string,
    field: keyof Address,
    value: string,
  ) => {
    updateSale(saleId, (sale) => {
      const memberAddress =
        updateAddress(
          sale.member.address,
          field,
          value,
        );

      const claimantAddress =
        sale.member.claimant
          .sameAsMemberAddress
          ? memberAddress
          : sale.member.claimant.address;

      return {
        ...sale,

        member: {
          ...sale.member,

          address: memberAddress,

          claimant: {
            ...sale.member.claimant,
            address: claimantAddress,
          },
        },
      };
    });
  };

  const toggleClaimantAddress = (
    saleId: string,
    checked: boolean,
  ) => {
    updateSale(saleId, (sale) => ({
      ...sale,

      member: {
        ...sale.member,

        claimant: {
          ...sale.member.claimant,

          sameAsMemberAddress:
            checked,

          address: checked
            ? {
                ...sale.member.address,
              }
            : {
                ...sale.member.claimant
                  .address,
              },
        },
      },
    }));
  };

  /*
   * =========================================================
   * BENEFICIARIES
   * =========================================================
   */
  const addBeneficiary = (
    saleId: string,
  ) => {
    updateSale(saleId, (sale) => ({
      ...sale,

      beneficiaries: [
        ...sale.beneficiaries,
        emptyBeneficiary(),
      ],
    }));
  };

  const removeBeneficiary = (
    saleId: string,
    beneficiaryId: string,
  ) => {
    updateSale(saleId, (sale) => ({
      ...sale,

      beneficiaries:
        sale.beneficiaries.filter(
          (beneficiary) =>
            beneficiary.id !==
            beneficiaryId,
        ),
    }));
  };

  const updateBeneficiary = (
    saleId: string,
    beneficiaryId: string,
    field: keyof Beneficiary,
    value: string,
  ) => {
    updateSale(saleId, (sale) => ({
      ...sale,

      beneficiaries:
        sale.beneficiaries.map(
          (beneficiary) =>
            beneficiary.id ===
            beneficiaryId
              ? {
                  ...beneficiary,

                  [field]:
                    field === "age"
                      ? value
                        ? Number(value)
                        : null
                      : value,
                }
              : beneficiary,
        ),
    }));
  };

  /*
   * =========================================================
   * RESET
   * =========================================================
   */
  // Set aside / resume (owner, October 14, 2026): the form starts over completely for the next batch; resuming a draft
  // sets the open batch aside first, so nothing is lost.
  const batchHasWork = Boolean(clearingId || submissionId) || sales.some((sale) => sale.member.name.surname.trim() || sale.applicationNumber.trim());
  const draftLabel = () => `${mas || "No MAS"} · ${branch || "no branch"} · ${sales.filter((sale) => sale.member.name.surname.trim()).length} sale(s)`;
  const clearBatch = () => {
    const firstSale = emptyNewSale("", "");
    setBranch(""); setMas(""); setDateRemitted(""); setClearingId(""); setClearedDate(""); setDateRemittedReason("");
    setSales([firstSale]); setExpandedSales({ [firstSale.id]: true }); setPenalty(""); setPenaltyNote(""); setFidelity(""); setPaidBy({ fidelity: "", fidelityReference: "", penalty: "", penaltyReference: "" });
    setShowPreview(false); setSubmissionId(""); setSaveMessage(""); setReceiptPhotos([]);
  };
  const parkBatch = () => {
    if (!batchHasWork) return;
    parked.park(draftLabel(), draftSnapshot);
    clearBatch();
    setSaveMessage("Batch set aside. Resume it from Drafts.");
  };
  const resumeBatch = (id: string) => {
    const data = parked.swap(id, batchHasWork ? { label: draftLabel(), data: draftSnapshot } : undefined);
    if (!data) return;
    clearBatch();
    restoreDraft(data);
    setSaveMessage(batchHasWork ? "Draft resumed; the batch you had open was set aside." : "Draft resumed.");
  };

  const resetForm = () => {
    const firstSale = emptyNewSale(
      branch,
      mas,
    );

    setSales([firstSale]);

    setExpandedSales({
      [firstSale.id]: true,
    });
    setShowPreview(false);
    setSubmissionId("");
    setReceiptPhotos([]);
  };

  /*
   * =========================================================
   * SAVE
   * =========================================================
   */
  /** The first problem in the sale cards, or "" (the same checks for a clerk's save and a MAS's submit). */
  const saleCardProblem = (): string => {
    for (const [index, sale] of sales.entries()) {
      const onSale = `Sale #${index + 1}:`;
      if (
        blank(sale.member.name?.surname)
      ) {
        return `${onSale} Member surname is required.`;
      }

      if (!validContactNumber(sale.member.contactNumber) || !validContactNumber(sale.member.claimant?.contactNumber)) {
        return `${onSale} Member and claimant contact numbers must use the Philippine mobile format 09XX XXX XXXX.`;
      }

      if (
        blank(sale.program.programCode)
      ) {
        return `${onSale} Please select a program.`;
      }

      if (
        blank(sale.member.address?.houseBlockLot)
      ) {
        return `${onSale} Complete Address is required.`;
      }

      if ((sale.beneficiaries ?? []).some((beneficiary) =>
        blank(beneficiary.surname) ||
        blank(beneficiary.firstName) ||
        blank(beneficiary.relationship)
      )) {
        return `${onSale} Each beneficiary needs a surname, first name, and relationship.`;
      }

      if (blank(sale.applicationNumber)) {
        return `${onSale} Application Number is required.`;
      }

      if (isIncompleteApplicationNumber(sale.applicationNumber)) {
        return `${onSale} Application Number: ${INCOMPLETE_APPLICATION_MESSAGE}`;
      }

      if (!sale.orDate) {
        return `${onSale} Application Date is required.`;
      }
    }

    // A repeated Application Number is a double entry; the server also checks every earlier sale.
    const applicationKey = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]/g, "");
    const repeated = sales.findIndex((sale, index) => sales.findIndex((other) => applicationKey(other.applicationNumber) === applicationKey(sale.applicationNumber)) !== index);
    if (repeated >= 0) {
      return `Sale #${repeated + 1}: Application Number ${sales[repeated].applicationNumber.trim()} is already used in this batch.`;
    }

    const impossible = masMode ? -1 : sales.findIndex((sale) => blockingDateProblem({ receiptDate: sale.orDate, receiptLabel: "application date", dateRemitted, today: manilaNow().date }));
    if (impossible >= 0) {
      return `Sale #${impossible + 1}: ${blockingDateProblem({ receiptDate: sales[impossible].orDate, receiptLabel: "application date", dateRemitted, today: manilaNow().date })}`;
    }

    const noReason = sales.findIndex((sale) => noIncentiveOn(sale) && (sale.noIncentiveReason ?? "").trim().length < NO_INCENTIVE_REASON_MIN);
    if (noReason >= 0) return `Sale #${noReason + 1}: give the reason it earns no incentive.`;

    const late = sales.findIndex((sale) => isLateDate(sale.orDate) && (sale.backdateReason ?? "").trim().length < BACKDATE_REASON_MIN);
    if (late >= 0) {
      return `Sale #${late + 1}: the application date is more than one working day old. Enter the reason it is being encoded late.`;
    }

    return "";
  };

  /** Shows a problem from saleCardProblem and opens its sale, so the field to fix is on screen however long the batch is. */
  const showSaleProblem = (problem: string) => {
    setSaveMessage(problem);
    const sale = sales[Number(/^Sale #(\d+):/.exec(problem)?.[1]) - 1];
    if (!sale) return;
    setExpandedSales((current) => ({ ...current, [sale.id]: true }));
    setScrollTargetSaleId(sale.id);
  };

  /** Preview Sales. A MAS is told what is missing now, on the sale itself, rather than after the review. */
  const previewSales = async () => {
    if (masMode) {
      const problem = saleCardProblem() || quoteProblem?.error || "";
      if (problem) { showSaleProblem(problem); return; }
      setSaveMessage("");
    } else {
      await alertDialog(SALE_CHECK_REMINDER, { title: "Check every sale before saving", warning: true, confirmLabel: "I have checked every sale" });
    }
    setShowPreview(true);
  };

  /** MAS: sends the sale cards to the Entry Clerk of the branch (a new submission, or an update of the one being edited). */
  const submitToClerk = async () => {
    setSaveMessage("");
    const chosen = masProfile?.branches.find((item) => item.name === branch);
    if (!chosen) {
      setSaveMessage(masProfile?.branches.length ? "Choose your branch." : "You are not assigned to an active branch. Ask HR to assign you.");
      setShowPreview(false);
      return;
    }
    const problem = saleCardProblem() || quoteProblem?.error || "";
    if (problem) {
      showSaleProblem(problem);
      return;
    }
    setSaving(true);
    try {
      const response = await fetch("/api/sale-submissions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ submissionId, branchId: chosen.id, sales }),
      });
      const result = await readApiResponse(response);
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to submit the sales.");
      resetForm();
      setSaveMessage(result.message || "Submitted to the branch clerk.");
      setSubmissionRevision((value) => value + 1);
      scrollPageToTop();
    } catch (error: unknown) {
      // No answer from the server ("Failed to fetch": the connection dropped). The sales may have been saved before it
      // dropped, so the list is reloaded; submitting the same cards again is safe, as they are never added twice.
      const dropped = error instanceof TypeError;
      if (dropped) setSubmissionRevision((value) => value + 1);
      setSaveMessage(dropped ? "The connection dropped before the server answered. Check My Submissions below: if these sales are there, they were submitted. If not, press Submit again; the same sales are never added twice." : error instanceof Error ? error.message : "Unable to submit the sales.");
    } finally {
      setSaving(false);
    }
  };

  /** Loads a submission into the form: the clerk to review and save it, the MAS to edit and submit it again. */
  // `asNew`: a MAS submits a rejected batch's sales again, as a new submission.
  const openSubmission = async (submission: SubmissionSummary, asNew = false) => {
    const hasWork = sales.some((sale) => sale.member.name.surname.trim() || sale.applicationNumber.trim());
    if (hasWork && submission.id !== submissionId && !await confirmDialog("Replace the sales on the form with this submission? Unsaved changes on the form are lost.")) return;
    const cards = submission.sales.length ? submission.sales : [emptyNewSale(submission.branch, submission.mas)];
    setBranch(submission.branch);
    setMas(submission.mas);
    setSales(cards);
    // A MAS works on a phone: one card open at a time, not every long card.
    setExpandedSales(Object.fromEntries(cards.map((sale, index) => [sale.id, !masMode || index === 0])));
    setSubmissionId(asNew ? "" : submission.id);
    setSubmissionCount(asNew ? undefined : submission.saleCount);
    // Marked remitted: saved under the handover recorded then, so its time decides the incentive (as on Collections).
    if (!masMode) {
      const clearedOn = submission.clearingId ? submission.remittedAt.slice(0, 10) : "";
      setClearingId(submission.clearingId); setClearedDate(clearedOn); setDateRemittedReason("");
      if (clearedOn) setDateRemitted(clearedOn);
    }
    setShowPreview(false);
    setSaveMessage(!masMode && submission.clearingId ? `Marked remitted at ${submission.remittedAt.slice(11)} by ${submission.remittedByName || "the clerk"}: it is saved under that handover.` : "");
    setTab("encode");
    scrollPageToTop();
  };

  /**
   * Clerk: the MAS hands the cash over. Records a Clearing for the MAS (New Sales) now, whose time decides the incentive;
   * the details can be typed later. Already cleared today: asks whether it is the same cash or a new handover.
   */
  const markRemitted = async (submission: SubmissionSummary) => {
    // From December 1, 2026: one window for the whole handover, New Sales and Collections, with the method and the count.
    if (handoverCountOn(manilaNow().date)) { setHandoverTarget({ employeeId: submission.masEmployeeId, branchId: submission.branchId, mas: submission.mas, branch: submission.branch, batchId: submission.id }); return; }
    if (!await confirmDialog(`Mark ${submission.mas}'s New Sales remitted now (${submission.saleCount} sale${submission.saleCount === 1 ? "" : "s"}, ${formatPeso(submission.totalAmount)} collected)? Only once the cash is in your hands: this time decides the incentive.`)) return;
    const send = (handover = "") => fetch("/api/sale-submissions", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "remit", id: submission.id, handover }) })
      .then(async (response) => ({ response, result: await response.json() }));
    let { response, result } = await send();
    if (response.status === 409 && result.code === "ALREADY_CLEARED") {
      const handover = await confirmDialog(`${result.message}

Is this cash part of that handover?`) ? "same"
        : await confirmDialog("Record it as a new handover of cash now?") ? "new" : "";
      if (!handover) return;
      ({ response, result } = await send(handover));
    }
    if (!response.ok || !result.success) { setSubmissionError(result.message || "Unable to mark it remitted."); return; }
    setSubmissionError(""); setSaveMessage(result.message);
    setSubmissionRevision((value) => value + 1);
  };

  /** Clerk: rejects a batch that should not be saved at all; mistakes are corrected on the form instead. */
  const rejectSubmission = async (submission: SubmissionSummary) => {
    const reason = (await promptDialog(`Why reject ${submission.mas}'s New Sales? Only for a batch that should not be saved (for example the cash was not remitted); fix mistakes with Review instead. ${submission.mas} sees the reason and can submit those sales again.`, { required: true }))?.trim();
    if (!reason) return;
    const response = await fetch("/api/sale-submissions", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: submission.id, reason }) });
    const result = await response.json();
    if (!response.ok || !result.success) { setSubmissionError(result.message || "Unable to reject the submission."); return; }
    if (submission.id === submissionId) resetForm();
    setSubmissionRevision((value) => value + 1);
  };

  // Any unexpected error must show on screen; otherwise the button appears to do nothing.
  /** Saves a Returned batch in place (lib/batch-edit.ts) and goes back to My Entries, where it is resubmitted. */
  const saveReturnedEdit = async (edit: ReturnedEdit) => {
    const stays = new Set(sales.map((sale) => sale.id));
    const details = (sale: NewSale) => ({
      surname: sale.member.name.surname, firstName: sale.member.name.firstName, middleName: sale.member.name.middleName, nameExtension: sale.member.name.nameExtension, birthdate: sale.member.birthdate, birthplace: sale.member.birthplace,
      gender: sale.member.gender, civilStatus: sale.member.civilStatus, contactNumber: sale.member.contactNumber, address: sale.member.address.houseBlockLot,
      claimantName: sale.member.claimant.completeName, claimantContact: sale.member.claimant.contactNumber, claimantSameAddress: sale.member.claimant.sameAsMemberAddress, claimantAddress: sale.member.claimant.address.houseBlockLot,
      programId: programOf(sale)?.id ?? sale.program.programId, beneficiaries: sale.beneficiaries.map((item) => ({ surname: item.surname, firstName: item.firstName, middleName: item.middleName, birthdate: item.birthdate, relationship: item.relationship })),
    });
    // Sent only when changed, so a batch whose entries were fixed keeps working as before.
    const remitted = typedRemitted(remittedTotal);
    if (edit.remitted.editable && remitted === null) { setSaveMessage("Enter the total amount remitted: what the MAS handed over for this batch."); return; }
    const remittedChanged = edit.remitted.editable && remitted !== null && toCents(remitted) !== toCents(edit.remitted.amount);
    setSaving(true);
    try {
      const masEmployeeId = edit.masChoices.find((item) => item.name === mas)?.id ?? edit.personEmployeeId;
      const response = await fetch("/api/my-entries/batch", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
        ids: edit.ids, masEmployeeId, branch, dateRemitted, dateRemittedReason: dateRemittedChanged ? dateRemittedReason.trim() : "", paymentMethod, paymentReference: edit.paymentReference, collectedBy: "MAS",
        penalty: penaltyAmount, penaltyNote: penaltyAmount > 0 ? penaltyNote.trim() : "", fidelity: fidelityAmount, fidelityPaidBy: paidBy.fidelity, fidelityReference: paidBy.fidelityReference, penaltyPaidBy: paidBy.penalty, penaltyReference: paidBy.penaltyReference,
        entries: [...sales.map((sale) => ({ id: sale.id, applicationNumber: sale.applicationNumber, orDate: sale.orDate, amount: amountPaidOf(sale), backdateReason: sale.backdateReason ?? "", doiTime: sale.doiTime ?? "",
          noIncentive: noIncentiveOn(sale), noIncentiveReason: noIncentiveOn(sale) ? (sale.noIncentiveReason ?? "").trim() : "", cashOnSpot: cashOnSpotOn(sale), sale: details(sale) })),
          ...edit.ids.filter((id) => !stays.has(id)).map((id) => ({ id, remove: true }))],
        ...(remittedChanged ? { remittedTotal: remitted } : {}),
      }) });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to save the batch.");
      // A new photo also sends the batch back for approval (app/api/receipt-photos/route.ts).
      const uploaded = receiptPhotos.length ? await uploadBatchPhotos(sales.map((sale) => sale.id), receiptPhotos) : null;
      window.sessionStorage.setItem("dayong:my-entries-message", uploaded?.problem ? `${result.message} ${uploaded.problem} Add the receipt photo in My Entries.` : uploaded ? `${result.message} Receipt photo added, so the batch went back for approval.` : result.message);
      window.location.assign("/my-entries");
    } catch (error) {
      setSaveMessage(error instanceof Error ? error.message : "Unable to save the batch.");
      setSaving(false);
    }
  };

  /** A returned batch moved to another branch: the MAS it can go to there. The MAS stays when they work there too. */
  const loadReturnedMasChoices = async (edit: ReturnedEdit, branchName: string) => {
    try {
      const response = await fetch(`/api/my-entries/batch?ids=${encodeURIComponent(edit.ids.join(","))}&branch=${encodeURIComponent(branchName)}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to list the MAS of that branch.");
      const choices: ReturnedEdit["masChoices"] = result.batch.masChoices ?? [];
      setReturnedEdit((current) => current ? { ...current, masChoices: choices } : current);
      if (!choices.some((item) => item.name === mas)) {
        setMas("");
        setSales((cards) => cards.map((sale) => ({ ...sale, program: { ...sale.program, mas: "" } })));
      }
    } catch (error) {
      setSaveMessage(error instanceof Error ? error.message : "Unable to list the MAS of that branch.");
    }
  };

  /** Opens a Returned batch on the form, from Edit batch in My Entries: every sale as saved. */
  const openReturned = async (ids: string[]) => {
    setTab("encode");
    setSaveMessage("Loading the returned batch...");
    try {
      const response = await fetch(`/api/my-entries/batch?ids=${encodeURIComponent(ids.join(","))}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.message || "Unable to open the batch.");
      const batch = result.batch;
      if (batch.kind !== "New Sale") throw new Error("This batch is Collections. Open it from My Entries.");
      type Saved = { id: string; memberNumber: string; program: string; orDate: string; amount: number; backdateReason: string; noIncentiveReason: string; cashOnSpot?: boolean; applicationNumber: string; doiTime: string;
        sale: { surname: string; firstName: string; middleName: string; nameExtension: string; birthdate: string; birthplace: string; gender: string; civilStatus: string; contactNumber: string; address: string; claimantName: string; claimantContact: string; claimantSameAddress: boolean; claimantAddress: string; programId: string;
          beneficiaries: Array<{ surname: string; firstName: string; middleName: string; birthdate: string; relationship: string }> } };
      const cards: NewSale[] = (batch.entries as Saved[]).map((entry) => {
        const blankSale = emptyNewSale(batch.branch, batch.person), details = entry.sale, program = programs.find((item) => item.id === details.programId);
        return { ...blankSale, id: entry.id, applicationNumber: entry.applicationNumber, orDate: entry.orDate, doiTime: entry.doiTime, backdateReason: entry.backdateReason, noIncentive: Boolean(entry.noIncentiveReason), noIncentiveReason: entry.noIncentiveReason, cashOnSpot: entry.cashOnSpot === true, dateRemitted: batch.dateRemitted,
          member: { ...blankSale.member, phMemberNumber: entry.memberNumber, name: { surname: details.surname, firstName: details.firstName, middleName: details.middleName, nameExtension: details.nameExtension }, birthdate: details.birthdate, birthplace: details.birthplace, gender: details.gender, age: calculateAge(details.birthdate), civilStatus: details.civilStatus,
            contactNumber: details.contactNumber, address: { houseBlockLot: details.address }, claimant: { ...blankSale.member.claimant, completeName: details.claimantName, contactNumber: details.claimantContact, sameAsMemberAddress: details.claimantSameAddress, address: { houseBlockLot: details.claimantAddress } } },
          beneficiaries: details.beneficiaries.map((item) => ({ ...emptyBeneficiary(), ...item, age: calculateAge(item.birthdate) })),
          program: { ...blankSale.program, programId: details.programId, programCode: program?.code ?? entry.program, dateEnrolled: entry.orDate, withRegistrationFee: Boolean(program?.registrationFeeRequired), registrationAmount: program?.registrationAmount ?? 0, amountPaid: entry.amount } };
      });
      setBranch(batch.branch); setMas(batch.person); setDateRemitted(batch.dateRemitted); setClearedDate(batch.dateRemitted); setClearingId(""); setDateRemittedReason("");
      setPaymentMethod(batch.paymentMethod); setPenalty(batch.penalty > 0 ? String(batch.penalty) : ""); setPenaltyNote(batch.penaltyNote); setFidelity(batch.fidelity > 0 ? String(batch.fidelity) : ""); setPaidBy(batch.paidBy ?? { fidelity: "", fidelityReference: "", penalty: "", penaltyReference: "" });
      setSales(cards);
      setExpandedSales(Object.fromEntries(cards.map((sale, index) => [sale.id, index === 0])));
      setReturnedEdit({ ids, branch: batch.branch, person: batch.person, personEmployeeId: batch.personEmployeeId, returnReason: batch.returnReason, encodedOn: batch.encodedOn, paymentReference: batch.paymentReference, masChoices: batch.masChoices ?? [], branchChoices: batch.branchChoices ?? [], remitted: batch.remitted });
      setRemittedTotal(batch.remitted.amount.toFixed(2));
      setSaveMessage("");
    } catch (error) {
      setSaveMessage(error instanceof Error ? error.message : "Unable to open the batch.");
    }
  };

  const returnedOpened = useRef(false);
  useEffect(() => {
    const ids = masMode ? "" : new URLSearchParams(window.location.search).get("returned");
    if (!ids || returnedOpened.current || !programs.length || !paymentMethods.length) return;
    returnedOpened.current = true;
    void openReturned(ids.split(",").filter(Boolean));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [programs, paymentMethods]);

  const saveSales = async () => {
    try {
      await submitSales();
    } catch (error: unknown) {
      console.error("New Sales save error:", error);
      setSaving(false);
      setSaveMessage(error instanceof Error ? error.message : "Unable to save new sales.");
    }
  };

  const submitSales = async () => {
    setSaveMessage("");

    if (blank(branch)) {
      setSaveMessage(
        "Please select a branch.",
      );
      setShowPreview(false);
      return;
    }

    if (blank(mas)) {
      setSaveMessage(
        "Please select the Marketing Account Staff.",
      );
      return;
    }

    if (!dateRemitted) {
      setSaveMessage("Date Remitted is required.");
      return;
    }

    if (dateRemittedChanged && dateRemittedReason.trim().length < DATE_REMITTED_REASON_MIN) {
      setSaveMessage("The Date Remitted is not the day the MAS was cleared. Enter the reason it was changed.");
      return;
    }

    const cardProblem = saleCardProblem();
    if (cardProblem) {
      showSaleProblem(cardProblem);
      return;
    }

    // The turnover total belongs to the first save: a Returned batch is not compared with it again.
    if (!returnedEdit && handover?.closed) { setSaveMessage("This handover was already counted and closed. For more money, mark it remitted as a new handover."); return; }
    const controlProblem = returnedEdit || handover ? "" : ((allCash && cashCountsProblem(cashCounts)) || controlTotalProblem(enteredTotal, checkedTotal, allCash, allowZeroCount)) || (allCash && pending.problem) || parts.problem;
    if (controlProblem) {
      setSaveMessage(controlProblem);
      return;
    }

    if (Number(penalty) < 0) {
      setSaveMessage("The penalty must be zero or a positive amount.");
      return;
    }

    if (penaltyAmount > 0 && penaltyNote.trim().length < 3) {
      setSaveMessage("Explain what the penalty is for.");
      return;
    }

    if (quoteProblem) {
      setSaveMessage(quoteProblem.error);
      return;
    }

    if (Number(fidelity) < 0) {
      setSaveMessage("Fidelity must be zero or a positive amount.");
      return;
    }

    if (!masMode && !paymentMethod) {
      setSaveMessage("Remittance method is required.");
      return;
    }

    if (returnedEdit) { await saveReturnedEdit(returnedEdit); return; }

    // A batch paid in cash needs no photo (owner, October 16, 2026): it was counted at Clearing.
    if (!receiptPhotos.length && !allCash) {
      setSaveMessage("Add at least one receipt photo for this batch.");
      return;
    }
    const referenceProblem = allCash || handover ? "" : paymentReferenceProblem(paymentReference, paymentMethod);
    if (referenceProblem) {
      setSaveMessage(referenceProblem);
      document.getElementById("sales-payment-reference")?.focus();
      return;
    }

    setSaving(true);

    try {
      const preparedSales =
        sales.map((sale) => {
          const selectedProgram = programOf(sale);

          return {
            memberNumber: sale.member.phMemberNumber,
            existingMember: Boolean(sale.member.id),
            surname: sale.member.name.surname,
            firstName: sale.member.name.firstName,
            middleName: sale.member.name.middleName,
            nameExtension: sale.member.name.nameExtension,
            birthdate: sale.member.birthdate,
            birthplace: sale.member.birthplace,
            gender: sale.member.gender,
            age: String(calculateAge(sale.member.birthdate) ?? ""),
            civilStatus: sale.member.civilStatus,
            contactNumber: sale.member.contactNumber,
            addressHouse: sale.member.address.houseBlockLot,
            claimantName: sale.member.claimant.completeName,
            claimantContact: sale.member.claimant.contactNumber,
            claimantSameAsMember: sale.member.claimant.sameAsMemberAddress,
            claimantAddressHouse: sale.member.claimant.address.houseBlockLot,
            applicationNo: sale.applicationNumber,
            orNumber: "",
            orDate: sale.orDate,
            backdateReason: sale.backdateReason ?? "",
            noIncentive: noIncentiveOn(sale),
            noIncentiveReason: noIncentiveOn(sale) ? (sale.noIncentiveReason ?? "").trim() : "",
            cashOnSpot: cashOnSpotOn(sale),
            paymentMethod: masMode ? sale.program.modeOfPayment : paymentMethod,
            registrationFee: sale.program.withRegistrationFee ? "Yes" : "No",
            registrationAmount: String(sale.program.registrationAmount),
            amountPaid: String(amountPaidOf(sale)),
            // The application date is the date enrolled (DOI) (owner, October 9, 2026).
            doi: sale.orDate || sale.program.dateEnrolled,
            doiTime: sale.doiTime || manilaNow().time,
            programId: selectedProgram?.id ?? "",
            programTerms: sale.program.programTerms,
            beneficiaries: sale.beneficiaries,
          };
        });

      const response = await fetch(
        "/api/sales",
        {
          method: "POST",

          headers: {
            "Content-Type":
              "application/json",
          },

          body: JSON.stringify({
            branch,
            mas,
            dateRemitted,
            dateRemittedReason: dateRemittedChanged || submissionId ? dateRemittedReason.trim() : "",
            // The handover picked in From Clearing: its time decides the incentive (lib/clearing.ts).
            clearingId: clearingId || undefined,
            sales:
              preparedSales,
            penalty: penaltyAmount,
            penaltyNote: penaltyAmount > 0 ? penaltyNote.trim() : "",
            fidelityAmount,
            fidelityPaidBy: paidBy.fidelity, fidelityReference: paidBy.fidelityReference, penaltyPaidBy: paidBy.penalty, penaltyReference: paidBy.penaltyReference,
            ...(allCash ? { cashCounted: cashCountTotal(cashCounts), cashCount: cleanCashCounts(cashCounts), pendingCash: pending.applied } : { controlTotal: Number(controlTotal), pendingCash: pending.applied }),
            controlTotalNote: controlTotalNote.trim(),
            paymentReference: allCash ? "" : paymentReference.trim(),
            submissionId: submissionId || undefined,
            submissionCount: submissionId ? submissionCount : undefined,
          }),
        },
      );

      const result =
        await response.json();

      if (
        !response.ok ||
        !result.success
      ) {
        throw new Error(
          result.message ||
            "Unable to save new sales.",
        );
      }

      // Attach every receipt photo to the saved sales; the first one sends a bank or e-wallet batch to Pending Approval.
      const photos = receiptPhotos;
      const uploaded = await uploadBatchPhotos((result.savedSales ?? []).map((saved: { saleId: string }) => saved.saleId), photos);
      const turnover = controlTotalDifference(enteredTotal, checkedTotal, allCash, allowZeroCount);
      const savedText = `${sales.length} ${sales.length === 1 ? "new sale" : "new sales"} saved${result.varianceId && turnover ? ` (${allCash ? "cash counted" : "turnover sheet"} ${varianceLabel(turnover).toLowerCase()}, recorded as ${result.varianceId}; its slip goes to Discrepancy)` : ""}`;
      setSaveMessage(uploaded.problem
        ? `${savedText}; ${uploaded.saved} of ${photos.length} receipt photo(s) attached. ${uploaded.problem} Add the rest in My Entries.`
        : `${savedText}${uploaded.saved ? ` with ${uploaded.saved} receipt photo(s)` : ""}.`);

      resetForm();
      if (submissionId) setSubmissionRevision((value) => value + 1);
      setPenalty("");
      setControlTotal("");
      setCashCounts({});
      setPaymentReference("");
      setControlTotalNote("");
      setPenaltyNote("");
      setFidelity("");
      setPaidBy({ fidelity: "", fidelityReference: "", penalty: "", penaltyReference: "" });
    } catch (error: unknown) {
      console.error(
        "New Sales save error:",
        error,
      );

      setSaveMessage(
        error instanceof Error
          ? error.message
          : "Unable to save new sales.",
      );
    } finally {
      setSaving(false);
    }
  };

  // The MAS's tab count: batches still open, and those needing them (rejected and not yet seen, or sent back to fix).
  const openSubmissions = submissionList.filter((item) => item.status === "Submitted" || item.status === "Remitted").length;
  const needsAttention = submissionList.filter((item) => item.status === "Returned" || (item.status === "Rejected" && !item.rejectionSeen)).length;

  return (
    // Enter moves to the next field (lib/enter-to-next.ts).
    <div className="mx-auto max-w-6xl space-y-5" onKeyDown={enterToNextField}>
      {/* =====================================================
          HEADER
      ====================================================== */}
      {/* On a phone the top bar already names a MAS's page, and the form needs the room. */}
      <div className={masMode ? "hidden md:block" : undefined}>
        <h1 className="text-2xl font-bold tracking-tight">
          {masMode ? "Submit New Sales" : "New Sales"}
        </h1>

        <p className="text-sm text-muted-foreground">
          {masMode
            ? "Fill in each sale card and submit. The Entry Clerk of your branch reviews and saves them."
            : "Register a new member or add a new program to an existing member."}
        </p>
      </div>

      {!masMode && !returnedEdit && (
        <div role="tablist" aria-label="New Sales" className="inline-flex rounded-lg border bg-muted/40 p-1">
          <button type="button" role="tab" aria-selected={tab === "encode"} className={`rounded-md px-4 py-1.5 text-sm font-medium ${tab === "encode" ? "bg-background shadow-sm" : "text-muted-foreground"}`} onClick={() => setTab("encode")}>Encode</button>
          <button type="button" role="tab" aria-selected={tab === "submitted"} className={`rounded-md px-4 py-1.5 text-sm font-medium ${tab === "submitted" ? "bg-background shadow-sm" : "text-muted-foreground"}`} onClick={() => setTab("submitted")}>
            Submitted by MAS{submissionList.length ? <Badge className="ml-2">{submissionList.length}</Badge> : null}
          </button>
        </div>
      )}

      {returnedEdit && (
        <div className="flex flex-col gap-2 rounded-xl border border-red-300 bg-red-50 p-4 text-sm dark:border-red-900 dark:bg-red-950/30 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p className="font-medium">Editing the returned batch of {returnedEdit.person} ({returnedEdit.branch})</p>
            {returnedEdit.returnReason && <p className="text-red-700 dark:text-red-300">Returned: {returnedEdit.returnReason}</p>}
            <p className="text-xs text-muted-foreground">Change anything on these sales here, or remove one. Saved sales keep their receipt photos. New sales are encoded as their own batch.</p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={() => window.location.assign("/my-entries")}>Stop editing</Button>
        </div>
      )}

      {/* MAS (owner, November 4, 2026): kept at the top of the screen, so My submissions is one tap away however long the cards run. */}
      {masMode && (
        <div role="tablist" aria-label="Submit New Sales" className="sticky-below-topbar sticky z-20 grid grid-cols-2 gap-1 rounded-lg border bg-muted p-1">
          {([["encode", "New sales"], ["submitted", "My submissions"]] as const).map(([value, label]) => <button key={value} type="button" role="tab" aria-selected={tab === value}
            className={`min-h-10 rounded-md px-3 text-sm font-medium ${tab === value ? "bg-background shadow-sm" : "text-muted-foreground"}`} onClick={() => { setTab(value); scrollPageToTop(); }}>
            {label}{value === "submitted" && openSubmissions + needsAttention ? <Badge variant={needsAttention ? "destructive" : "default"} className="ml-2">{openSubmissions + needsAttention}</Badge> : null}
          </button>)}
        </div>
      )}

      {submissionError && <p role="alert" className="text-sm text-destructive">{submissionError}</p>}

      {/* MAS: the submissions the clerk sent back first thing on the page; on the form, messages are in the save bar. */}
      {masMode && saveMessage && tab === "submitted" && <p role="status" className="rounded-lg border bg-muted/40 p-3 text-sm">{saveMessage}</p>}
      {masMode && <ReturnedSubmissions submissions={submissionList.filter((item) => item.status === "Returned" && item.id !== submissionId)} onOpen={(submission) => void openSubmission(submission)} />}

      {masMode && tab === "submitted" ? (
        <MySubmissions submissions={submissionList} activeId={submissionId} quoteOf={quoteSubmission} onOpen={(submission, asNew) => void openSubmission(submission, asNew)} />
      ) : tab === "submitted" ? (
        <><MarkRemittedDialog target={handoverTarget} onClose={() => setHandoverTarget(null)} onDone={(text) => { setHandoverTarget(null); setSubmissionError(""); setSaveMessage(text); setSubmissionRevision((value) => value + 1); }} />
        <SubmissionList submissions={submissionBranches.shown} branchPicker={submissionBranches.picker} activeId={submissionId} onOpen={(submission) => void openSubmission(submission)} onRemit={(submission) => void markRemitted(submission)} onReject={(submission) => void rejectSubmission(submission)} onRefresh={() => setSubmissionRevision((value) => value + 1)} onClosed={(text) => { setSubmissionError(""); setSaveMessage(text); setSubmissionRevision((value) => value + 1); }} /></>
      ) : (<>
      {submissionId && (
        <div className="flex flex-col gap-2 rounded-xl border border-primary/30 bg-primary/5 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
          <p>{masMode
            ? "Editing a submission you sent. Submit again when it is fixed."
            : `Reviewing a submission from ${mas} (${branch}). Check every sale and correct anything wrong (a MAS submission is not sent back), add the Date Remitted and the control total, then save. Everything can be changed except the MAS${clearingId ? "; marked remitted, it stays in this branch" : ", also the branch (one of theirs)"}.`}</p>
          <Button type="button" variant="outline" size="sm" onClick={resetForm}>{masMode ? "Stop editing" : "Stop reviewing"}</Button>
        </div>
      )}

      {/* =====================================================
          BATCH INFORMATION
      ====================================================== */}
      {masMode ? (
        <Card>
          <CardContent className="grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4 md:pt-2">
            <div className={`space-y-1 md:space-y-2 ${masProfile && masProfile.branches.length > 1 ? "col-span-2 md:col-span-1" : ""}`}>
              <Label>Branch *</Label>
              {masProfile && masProfile.branches.length > 1
                ? <SearchSelect aria-label="Branch" value={branch} placeholder="Choose your branch" options={masProfile.branches.map((item) => ({ value: item.name, label: item.name }))} onValueChange={setBranch} />
                : <p className="text-sm font-medium md:rounded-md md:border md:bg-muted/30 md:px-3 md:py-2 md:font-normal">{branch || "No branch assigned"}</p>}
            </div>
            <div className="space-y-1 md:space-y-2">
              <Label><span className="md:hidden">MAS</span><span className="hidden md:inline">Marketing Account Staff</span></Label>
              <p className="text-sm font-medium md:rounded-md md:border md:bg-muted/30 md:px-3 md:py-2 md:font-normal">{mas || "Loading..."}</p>
            </div>
            <div className="hidden space-y-2 md:block">
              <Label>Submitted on</Label>
              <p className="rounded-md border bg-muted/30 px-3 py-2 text-sm">{showDate(today)}; each sale&apos;s date enrolled is its application date</p>
            </div>
          </CardContent>
        </Card>
      ) : (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">
            Batch Information
          </CardTitle>
        </CardHeader>

        <CardContent className="space-y-4">
          {!returnedEdit && <ParkedDrafts drafts={parked.drafts} canPark={batchHasWork} onPark={parkBatch} onResume={resumeBatch} onDelete={parked.remove} />}
          {!returnedEdit && <ClearingPicker kind="New Sales" value={clearingId} disabled={Boolean(submissionId)} onPick={(clearing) => {
            setClearingId(clearing.id); setBranch(clearing.branch); setMas(clearing.employeeName); setDateRemitted(clearing.clearedDate); setClearedDate(clearing.clearedDate); setDateRemittedReason("");
            setSales((current) => current.map((sale) => ({ ...sale, program: { ...sale.program, branch: clearing.branch, mas: clearing.employeeName } })));
          }} />}
          <div className="grid gap-4 md:grid-cols-3">
            {/* Branch */}
            <div className="space-y-2">
              <Label>
                Branch *
              </Label>

              {/* A MAS submission not yet marked remitted can move to another branch of the same MAS (owner, November 11, 2026). */}
              {/* A returned batch can also move to another branch (owner, November 11, 2026); its MAS list follows the branch. */}
              <SearchSelect aria-label="Branch" value={branch} disabled={returnedEdit ? false : !submissionId || Boolean(clearingId)} placeholder="From Clearing"
                options={returnedEdit
                  ? returnedEdit.branchChoices.map((name) => ({ value: name, label: name, description: branches.find((item) => item.name === name)?.territory || "Unassigned territory" }))
                  : branches.filter((item) => item.status === "active" && (!submissionId || item.name === branch || Boolean(masStaff.find((staff) => staff.fullName === mas)?.branchIds.includes(item.id)))).map((item) => ({ value: item.name, label: item.name, description: item.territory || "Unassigned territory" }))}
                onValueChange={(selected) => { if (selected === branch) return; setBranch(selected); setSales((current) => current.map((sale) => ({ ...sale, program: { ...sale.program, branch: selected } }))); if (returnedEdit) void loadReturnedMasChoices(returnedEdit, selected); }}/>
              {returnedEdit && branch !== returnedEdit.branch && <p className="text-xs text-amber-800">Moving the batch from {returnedEdit.branch} to {branch}: its MAS must work there and be cleared for New Sales on the Date Remitted.</p>}
              {submissionId && !clearingId && <p className="text-xs text-muted-foreground">Submitted for this branch; change it if the MAS picked the wrong one of their branches.</p>}
            </div>

            {/* MAS */}
            <div className="space-y-2">
              <Label>
                Marketing Account Staff *
              </Label>

              <SearchSelect aria-label="Marketing Account Staff" value={mas} placeholder="From Clearing" disabled={!returnedEdit} options={returnedEdit ? returnedEdit.masChoices.map((item) => ({ value: item.name, label: item.name, description: item.cleared ? "Cleared on the Date Remitted" : "Not cleared on the Date Remitted" })) : masStaff.filter((staff) => { const branchId=branches.find((item) => item.name === branch)?.id; return Boolean(branchId && staff.branchIds.includes(branchId)); }).map((staff) => ({ value: staff.fullName, label: staff.fullName, description: staff.employeeId }))} onValueChange={(selected) => { setMas(selected); setSales((current) => current.map((sale) => ({...sale,program:{...sale.program,mas:selected}}))); }}/>
            </div>

            {/* Date Remitted */}
            <div className="space-y-2">
              <Label>
                Date Remitted *
              </Label>

              {/* Starts on the clearing day and can be changed with a reason (owner, October 13, 2026). A MAS submission has
                  no clearing pick, so its date is typed in. */}
              <Input
                type="date"
                aria-label="Date Remitted"
                value={dateRemitted}
                max={manilaNow().date}
                disabled={!submissionId && !clearedDate}
                onChange={(event) =>
                  setDateRemitted(event.target.value)
                }
              />

              <p className="text-xs text-muted-foreground">
                {submissionId ? "The day this MAS was cleared for New Sales." : "Starts on the day the receipts were cleared; Branch and MAS come from Clearing."}
              </p>

              {(dateRemittedChanged || Boolean(submissionId)) && (
                <div className="space-y-1">
                  <Label className="text-xs text-amber-800">{submissionId ? "Reason, if the Date Remitted is not the day the MAS was cleared" : "Why was the Date Remitted changed? *"}</Label>
                  <Input aria-label="Reason for changing the Date Remitted" value={dateRemittedReason} maxLength={300} onChange={(event) => setDateRemittedReason(event.target.value)} placeholder="e.g. Remitted on this day; encoding delayed by a meeting" />
                  {!submissionId && <p className="text-xs text-muted-foreground">Cleared on {clearedDate}. The reason is kept with every sale of the batch.</p>}
                </div>
              )}
            </div>
          </div>
        </CardContent>
      </Card>
      )}

      {/* =====================================================
          SALES
      ====================================================== */}
      <div className="space-y-4">
        {sales.map(
          (sale, index) => {
            const expanded =
              expandedSales[sale.id] ??
              true;

            const selectedProgram = programOf(sale);

            const matchingMembers =
              memberSearchResults[sale.id] ?? [];

            const searchedSurname =
              memberSearchTerms[sale.id]
                ?.trim()
                .toLowerCase();

            const currentSurname =
              sale.member.name.surname
                .trim()
                .toLowerCase();

            const showMemberChoices =
              currentSurname.length >= 2 &&
              searchedSurname === currentSurname &&
              matchingMembers.length > 0;

            return (
              <div
                key={sale.id}
                ref={(element) => {
                  saleRefs.current[sale.id] = element;
                }}
                className={masMode ? "scroll-mt-14" : undefined}
              >
              <Card className="receipt-entry-card">
                <CardHeader className={expanded ? "border-b" : undefined}>
                  <div className="flex items-center justify-between gap-2 md:gap-4">
                    {/* The whole heading folds the sale: the arrow alone is a small target on a phone. */}
                    <div className="flex min-w-0 flex-1 cursor-pointer items-center gap-x-3 gap-y-1 max-md:flex-wrap" onClick={() => toggleSale(sale.id)}>
                      <Badge variant="secondary">
                        Sale #{index + 1}
                      </Badge>

                      {sale.member
                        .phMemberNumber && (
                        <span className="text-sm text-muted-foreground">
                          PH/Member:{" "}
                          {
                            sale.member
                              .phMemberNumber
                          }
                        </span>
                      )}

                      {/* A folded sale shows what was typed, so the clerk can check it without opening it. */}
                      {!expanded && (
                        <span className="truncate text-sm max-md:w-full max-md:whitespace-normal">
                          <strong>{[sale.member.name.surname, sale.member.name.firstName].filter(Boolean).join(", ") || "No name yet"}</strong>
                          <span className="text-muted-foreground"> · {programOf(sale)?.name || sale.program.programCode || "no program"} · {formatPeso(amountPaidOf(sale))} · App {sale.applicationNumber || "—"}{saleQuotes[index] && !("error" in saleQuotes[index]!) ? ` · Incentive ${formatPeso(saleQuotes[index]!.incentive)} · Remittance ${formatPeso(saleQuotes[index]!.remittance)}` : ""}</span>
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-1">
                      {sales.length >
                        1 && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          aria-label={`Remove Sale #${index + 1}`}
                          onClick={async () => {
                            // A MAS fills the cards on a phone: one stray tap must not lose a typed sale.
                            if (masMode && (sale.member.name.surname.trim() || sale.program.programCode) && !await confirmDialog(`Remove Sale #${index + 1}? What was typed on it is lost.`)) return;
                            removeSale(sale.id);
                          }}
                        >
                          <Trash2 className="size-4" />
                        </Button>
                      )}

                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        aria-label={`${expanded ? "Fold" : "Open"} Sale #${index + 1}`}
                        aria-expanded={expanded}
                        onClick={() =>
                          toggleSale(
                            sale.id,
                          )
                        }
                      >
                        {expanded ? (
                          <ChevronUp className="size-4" />
                        ) : (
                          <ChevronDown className="size-4" />
                        )}
                      </Button>
                    </div>
                  </div>
                </CardHeader>

                {expanded && (
                  <CardContent className="space-y-6 pt-5">
                    {/* A. APPLICATION AND PROGRAM: the receipt fields come first, side by side (October 9, 2026). */}
                    <section className="space-y-3">
                      <h2 className="font-semibold">A. Application and Program</h2>
                      <div className="grid gap-3 md:grid-cols-4">
                        <div className="space-y-2">
                          <Label>
                            Application No. *
                          </Label>

                          <Input
                            value={
                              sale.applicationNumber
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  applicationNumber:
                                    event
                                      .target
                                      .value,
                                }),
                              )
                            }
                            autoCapitalize="characters"
                            autoComplete="off"
                            autoCorrect="off"
                            enterKeyHint="next"
                            placeholder="Application number"
                          />
                        </div>
                        <div className="space-y-2">
                          <div className="grid grid-cols-2 gap-2 md:grid-cols-1">
                          <div className="space-y-2">
                          <Label>
                            Application Date *
                          </Label>

                          <Input
                            type="date"
                            value={
                              sale.orDate
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  orDate:
                                    event
                                      .target
                                      .value,
                                }),
                              )
                            }
                          />
                          </div>
                          {/* The DOI time (owner, October 19, 2026): some programs need it; the encoding time unless changed. */}
                          <div className="space-y-2">
                          <Label htmlFor={`${sale.id}-doi-time`}>DOI time</Label>
                          <Input id={`${sale.id}-doi-time`} type="time" value={sale.doiTime ?? ""} onChange={(event) => updateSale(sale.id, (current) => ({ ...current, doiTime: event.target.value }))} />
                          </div>
                          </div>
                          <p className="text-xs text-muted-foreground">The application date is also the date enrolled (DOI). The time is when it is encoded; change it when the member enrolled at another time. Left blank, the time of saving is used.</p>
                          {dateWarnings({ receiptDate: sale.orDate, receiptLabel: "application date", dateRemitted, today: manilaNow().date }).map((warning) => <p key={warning} className="text-xs font-medium text-amber-800">⚠ {warning}</p>)}
                          {isLateDate(sale.orDate) && (
                            <div className="space-y-1">
                              <Label className="text-xs text-amber-800">Reason for the late entry *</Label>
                              <Input value={sale.backdateReason ?? ""} onChange={(event) => updateSale(sale.id, (current) => ({ ...current, backdateReason: event.target.value }))} placeholder="e.g. Application turned over late by the MAS" />
                              <p className="text-xs text-muted-foreground">The application date is more than one working day old. Administrators review late entries.</p>
                            </div>
                          )}
                        </div>
                        <div className="space-y-2 md:col-span-2">
                          <Label>
                            Program Type *
                          </Label>

                          <SearchSelect
                            aria-label="Program Type"
                            value={programOf(sale)?.id ?? ""}
                            disabled={programLoading || availablePrograms.length === 0}
                            placeholder={programLoading ? "Loading programs..." : "Search program code or name"}
                            options={programChoices(sale).map((program) => ({ value: program.id, label: `${program.name && program.name !== program.code ? `${program.code} - ${program.name}` : program.code}${isActiveProgram(program) ? "" : " (Inactive)"}` }))}
                            onValueChange={(id) => {
                              const chosen = availablePrograms.find((program) => program.id === id);
                              updateSale(sale.id, (current) => ({
                                ...current,
                                program: {
                                  ...current.program,
                                  programId: chosen?.id ?? "",
                                  programCode: chosen?.code ?? "",
                                  withRegistrationFee: Boolean(chosen?.registrationFeeRequired),
                                  registrationAmount: chosen?.registrationFeeRequired ? chosen.registrationAmount : 0,
                                  amountPaid: chosen && !chosen.newSaleAmountEditable ? defaultNewSaleAmount(chosen) : chosen?.registrationFeeRequired ? chosen.registrationAmount : 0,
                                },
                              }));
                            }}
                          />

                          {programLoading && (
                            <p className="text-xs text-muted-foreground">
                              Loading programs...
                            </p>
                          )}

                          {!programLoading &&
                            programError && (
                              <p className="text-xs text-destructive">
                                {programError}
                              </p>
                            )}

                          {!programLoading &&
                            !programError &&
                            availablePrograms.length ===
                              0 && (
                              <p className="text-xs text-destructive">
                                No active program found.
                              </p>
                            )}
                          {selectedProgram && (
                            <p className="text-xs text-muted-foreground">
                              {selectedProgram.name} · base pay ₱{Number(monthlyPay(selectedProgram)).toLocaleString("en-PH", { minimumFractionDigits: 2 })}</p>
                          )}
                          {selectedProgram && !isActiveProgram(selectedProgram) && (
                            <p className="text-xs text-destructive">
                              {selectedProgram.name} is inactive: it takes no new sales. Choose an active program. Its existing accounts are still collected.
                            </p>
                          )}
                        </div>
                      </div>
                      {/* MAS: what this sale earns them and what they hand over, as soon as the program and amount are in. */}
                      {masMode && saleQuotes[index] && !("error" in saleQuotes[index]!) && <dl className="grid grid-cols-3 gap-2 rounded-md bg-muted/40 p-2 text-center text-sm">
                        <div><dt className="text-[11px] text-muted-foreground">Collect</dt><dd className="font-semibold tabular-nums">{formatPeso(amountPaidOf(sale))}</dd></div>
                        <div><dt className="text-[11px] text-muted-foreground">Your incentive</dt><dd className="font-semibold tabular-nums text-emerald-700 dark:text-emerald-400">{formatPeso(saleQuotes[index]!.incentive)}</dd></div>
                        <div><dt className="text-[11px] text-muted-foreground">To remit</dt><dd className="font-semibold tabular-nums">{formatPeso(saleQuotes[index]!.remittance)}</dd></div>
                      </dl>}
                      {/* The clerk checks each sale on its card (owner, November 5, 2026). */}
                      {!masMode && saleQuotes[index] && !("error" in saleQuotes[index]!) && <div className="rounded-md bg-muted/40 p-2"><EntryFigures account="NS" nop={selectedProgram?.registrationFeeRequired ? "Registration" : "1"} collected={amountPaidOf(sale)} incentive={saleQuotes[index]!.incentive} remittance={saleQuotes[index]!.remittance} basis={saleQuotes[index]!.basis} incentiveLabel="MAS incentive" /></div>}
                      {/* The clerk sees this in the totals card; a MAS has no totals card, so it shows on the sale. */}
                      {masMode && saleQuotes[index] && "error" in saleQuotes[index]! && <p role="alert" className="text-sm text-destructive">Your incentive cannot be worked out: {(saleQuotes[index] as { error: string }).error} Ask the office.</p>}
                      {/* CASH ON SPOT (owner, November 26, 2026): the member pays the whole program now; the MAS keeps 20%. */}
                      {selectedProgram && <div className={`rounded-md border px-3 py-2 text-sm ${cashOnSpotOn(sale) ? "border-emerald-300 bg-emerald-50 dark:border-emerald-900 dark:bg-emerald-950/30" : ""}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button type="button" size="sm" variant={cashOnSpotOn(sale) ? "default" : "outline"} aria-pressed={cashOnSpotOn(sale)} disabled={!cashOnSpotFull(sale)}
                            onClick={() => updateSale(sale.id, (current) => cashOnSpotOn(current) ? { ...current, cashOnSpot: false } : { ...current, cashOnSpot: true, noIncentive: false })}>{cashOnSpotOn(sale) ? "Cash on spot ✓" : "Cash on spot"}</Button>
                          <span className="text-xs text-muted-foreground">{!cashOnSpotFull(sale)
                            ? "This program has no Total amount payable in Programs, so it cannot be paid in full here."
                            : cashOnSpotOn(sale)
                              ? `The member pays ${selectedProgram.name} in full now (${formatPeso(cashOnSpotFull(sale))}); the account is Fully Paid and the MAS incentive is ${CASH_ON_SPOT_RATE}%. Click again to undo.`
                              : `Click when the member pays the whole program now (${formatPeso(cashOnSpotFull(sale))}); the MAS incentive is ${CASH_ON_SPOT_RATE}%.`}</span>
                        </div>
                      </div>}
                      {/* NO INCENTIVE (owner, October 20, 2026): this one sale earns the MAS nothing; it is remitted whole. */}
                      {!masMode && !cashOnSpotOn(sale) && <div className={`rounded-md border px-3 py-2 text-sm ${noIncentiveOn(sale) ? "border-red-300 bg-red-50 dark:border-red-900 dark:bg-red-950/30" : ""}`}>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button type="button" size="sm" variant={noIncentiveOn(sale) ? "destructive" : "outline"} aria-pressed={noIncentiveOn(sale)} onClick={() => updateSale(sale.id, (current) => ({ ...current, noIncentive: !noIncentiveOn(current) }))}>{noIncentiveOn(sale) ? "No incentive ✓" : "No incentive"}</Button>
                          <span className="text-xs text-muted-foreground">{noIncentiveOn(sale) ? "The MAS earns no incentive on this sale; the whole amount is remitted. Click again to undo." : "Click when the MAS should not earn an incentive on this sale."}</span>
                        </div>
                        {noIncentiveOn(sale) && <div className="mt-2 space-y-1">
                          <Label className="text-xs text-red-800 dark:text-red-300">Reason for no incentive *</Label>
                          <Input maxLength={300} value={sale.noIncentiveReason ?? ""} onChange={(event) => updateSale(sale.id, (current) => ({ ...current, noIncentiveReason: event.target.value }))} placeholder="e.g. Walk-in member, not brought in by the MAS" />
                        </div>}
                      </div>}
                      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                      <div className="col-span-2 space-y-2 md:col-span-1">
                        <Label>
                          Amount Paid *
                        </Label>

                        <Input
                          type="number"
                          inputMode="decimal"
                          enterKeyHint="next"
                          min="0"
                          readOnly={Boolean(lockedProgram(sale)) || cashOnSpotOn(sale)}
                          className={lockedProgram(sale) || cashOnSpotOn(sale) ? "bg-muted/50" : undefined}
                          value={
                            amountPaidOf(sale) ||
                            ""
                          }
                          onWheel={(event) => event.currentTarget.blur()}
                          onChange={(event) =>
                            updateSale(
                              sale.id,
                              (current) => ({
                                ...current,

                                program: {
                                  ...current.program,

                                  amountPaid:
                                    Number(
                                      event
                                        .target
                                        .value,
                                    ) || 0,
                                },
                              }),
                            )
                          }
                          placeholder="0.00"
                        />
                        {cashOnSpotOn(sale) && <p className="text-xs text-muted-foreground">Cash on spot: the program&apos;s Total amount payable{selectedProgram?.registrationFeeRequired ? " plus the registration" : ""}.</p>}
                        {!cashOnSpotOn(sale) && lockedProgram(sale) && <p className="text-xs text-muted-foreground">Fixed by the program{lockedProgram(sale)?.registrationFeeRequired ? " (registration amount)" : " (first month's base pay)"}. An administrator can allow editing in Programs.</p>}
                      </div>
                        <div className="space-y-2">
                          <Label>
                            Registration Fee *
                          </Label>

                          <Select
                            value={
                              sale.program
                                .withRegistrationFee
                                ? "yes"
                                : "no"
                            }
                            disabled
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue placeholder="Registration fee" />
                            </SelectTrigger>

                            <SelectContent>
                              <SelectItem value="yes">
                                Yes
                              </SelectItem>

                              <SelectItem value="no">
                                No
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        </div>
                        <div className="space-y-2">
                          <Label>
                            Registration Amount
                          </Label>

                          <Input
                            type="number"
                            min="0"
                            value={
                              sale.program
                                .registrationAmount ||
                              ""
                            }
                            disabled
                            onWheel={(event) => event.currentTarget.blur()}
                            placeholder="0.00"
                          />
                        </div>
                      </div>
                    </section>

                    <Separator />

                    {/* PERSONAL DATA */}
                    <section className="space-y-4">
                      <div>
                        <h2 className="font-semibold">
                          B. Personal Data
                        </h2>

                        <p className="text-sm text-muted-foreground">
                          Member information.
                        </p>
                      </div>

                      {sale.member.id && (
                        <div className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-primary/30 bg-primary/5 p-3 text-sm">
                          <p>
                            <span className="font-semibold">Existing member {sale.member.phMemberNumber}{sale.member.birthdate ? `, born ${showDate(sale.member.birthdate)}` : ""}.</span>{" "}
                            Details below come from their record. Any change you make here updates the member&apos;s record when this batch is saved.
                          </p>
                          <Button type="button" size="sm" variant="outline" onClick={() => unlinkExistingMember(sale.id)}>
                            Not this member
                          </Button>
                        </div>
                      )}

                      {/* Another person typed over the picked member (owner, November 19, 2026): the save refuses it too. */}
                      {sale.member.id && sale.member.recordName && !isSamePerson(sale.member.recordName, sale.member.name) && (
                        <p role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm text-destructive">
                          <span className="font-semibold">This is no longer member {sale.member.phMemberNumber} ({[sale.member.recordName.surname, sale.member.recordName.firstName].filter(Boolean).join(", ")}).</span>{" "}
                          If this is another person, press <strong>Not this member</strong> so a new member is registered. If it is the same person and the name on record is wrong, it is corrected in Members first. It cannot be saved like this.
                        </p>
                      )}

                      {sale.member.id && (
                        <MemberStandingWarning
                          standing={memberStandings[sale.member.id]}
                        />
                      )}

                      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
                        <div className="col-span-2 space-y-2 md:col-span-1">
                          <Label>
                            Surname *
                          </Label>

                          <Input
                            value={
                              sale.member
                                .name
                                .surname
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    name: {
                                      ...current
                                        .member
                                        .name,

                                      surname:
                                        event
                                          .target
                                          .value,
                                    },
                                  },
                                }),
                              )
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                dismissMemberChoices(sale.id);
                              }
                            }}
                            onBlur={() =>
                              window.setTimeout(
                                () =>
                                  dismissMemberChoices(
                                    sale.id,
                                  ),
                                150,
                              )
                            }
                            {...nameField}
                            placeholder="Surname"
                          />

                          {showMemberChoices && (
                            <div className="max-h-64 space-y-1 overflow-y-auto overscroll-contain rounded-md border bg-muted/30 p-2">
                              <p className="px-1 text-xs text-muted-foreground">
                                Select the existing member to load their details.
                              </p>

                              {matchingMembers.map(
                                (member) => (
                                  <Button
                                    key={member.id}
                                    type="button"
                                    variant="ghost"
                                    className="h-auto w-full justify-start px-2 py-2 text-left"
                                    onMouseDown={(event) =>
                                      event.preventDefault()
                                    }
                                    onClick={() =>
                                      selectExistingMember(
                                        sale.id,
                                        member,
                                      )
                                    }
                                  >
                                    <span className="flex min-w-0 flex-col">
                                      <span className="truncate">
                                        {[
                                          member.name.surname,
                                          member.name.firstName,
                                          member.name.middleName,
                                          member.name.nameExtension,
                                        ]
                                          .filter(Boolean)
                                          .join(", ")}
                                      </span>

                                      {member.phMemberNumber && (
                                        <span className="text-xs font-normal text-muted-foreground">
                                          PH/Member: {member.phMemberNumber}
                                        </span>
                                      )}
                                    </span>
                                  </Button>
                                ),
                              )}
                            </div>
                          )}
                        </div>

                        <div className="col-span-2 space-y-2 md:col-span-1">
                          <Label>
                            First Name *
                          </Label>

                          <Input
                            value={
                              sale.member
                                .name
                                .firstName
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    name: {
                                      ...current
                                        .member
                                        .name,

                                      firstName:
                                        event
                                          .target
                                          .value,
                                    },
                                  },
                                }),
                              )
                            }
                            {...nameField}
                            placeholder="First Name"
                          />
                        </div>

                        <div className="space-y-2">
                          <Label>
                            Middle Name
                          </Label>

                          <Input
                            value={
                              sale.member
                                .name
                                .middleName
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    name: {
                                      ...current
                                        .member
                                        .name,

                                      middleName:
                                        event
                                          .target
                                          .value,
                                    },
                                  },
                                }),
                              )
                            }
                            {...nameField}
                            placeholder="Middle Name"
                          />
                        </div>

                        <div className="space-y-2">
                          <Label>
                            Name Extension
                          </Label>

                          <Input
                            value={
                              sale.member
                                .name
                                .nameExtension
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    name: {
                                      ...current
                                        .member
                                        .name,

                                      nameExtension:
                                        event
                                          .target
                                          .value,
                                    },
                                  },
                                }),
                              )
                            }
                            {...nameField}
                            placeholder="Jr., Sr., III"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-2 gap-3 md:grid-cols-4 md:gap-4">
                        <div className="col-span-2 space-y-2 md:col-span-1">
                          <Label>
                            Birthdate *
                          </Label>

                          <Input
                            type="date"
                            max={today}
                            value={
                              sale.member
                                .birthdate
                            }
                            onChange={(event) => {
                              const birthdate =
                                event.target
                                  .value;

                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    birthdate,

                                    age: calculateAge(
                                      birthdate,
                                    ),
                                  },
                                }),
                              );
                            }}
                          />
                        </div>

                        <div className="col-span-2 space-y-2 md:col-span-1">
                          <Label>
                            Birthplace
                          </Label>

                          <Input
                            value={
                              sale.member
                                .birthplace
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    birthplace:
                                      event
                                        .target
                                        .value,
                                  },
                                }),
                              )
                            }
                            {...nameField}
                            placeholder="Birthplace"
                          />
                        </div>

                        <div className="space-y-2">
                          <Label>
                            Gender *
                          </Label>

                          <Select
                            value={
                              sale.member
                                .gender
                            }
                            onValueChange={(
                              value,
                            ) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    gender:
                                      value ?? "",
                                  },
                                }),
                              )
                            }
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue placeholder="Select gender" />
                            </SelectTrigger>

                            <SelectContent>
                              <SelectItem value="male">
                                Male
                              </SelectItem>

                              <SelectItem value="female">
                                Female
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        </div>

                        <div className="space-y-2">
                          <Label>
                            Age
                          </Label>

                          <Input
                            type="number"
                            min={0}
                            max={Number(today.slice(0, 4)) - 100}
                            step={1}
                            value={
                              calculateAge(
                                sale.member.birthdate,
                              ) ?? ""
                            }
                            onChange={(event) => {
                              const value = event.target.value;
                              const age = value === "" ? null : Number(value);
                              if (age !== null && (!Number.isInteger(age) || age < 0 || age > Number(today.slice(0, 4)) - 100)) return;
                              updateSale(sale.id, (current) => ({
                                ...current,
                                member: {
                                  ...current.member,
                                  age,
                                  birthdate: age === null ? "" : birthdateFromAge(age),
                                },
                              }));
                            }}
                            inputMode="numeric"
                            enterKeyHint="next"
                            placeholder="Auto"
                          />
                        </div>
                      </div>

                      <div className="grid gap-4 md:grid-cols-2">
                        <div className="space-y-2">
                          <Label>
                            Civil Status *
                          </Label>

                          <Select
                            value={
                              sale.member
                                .civilStatus
                            }
                            onValueChange={(
                              value,
                            ) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    civilStatus:
                                      value ?? "",
                                  },
                                }),
                              )
                            }
                          >
                            <SelectTrigger className="w-full">
                              <SelectValue placeholder="Select status" />
                            </SelectTrigger>

                            <SelectContent>
                              <SelectItem value="single">
                                Single
                              </SelectItem>

                              <SelectItem value="married">
                                Married
                              </SelectItem>

                              <SelectItem value="widow">
                                Widow
                              </SelectItem>

                              <SelectItem value="separated">
                                Separated
                              </SelectItem>

                              <SelectItem value="live-in">
                                Live in
                              </SelectItem>

                              <SelectItem value="others">
                                Others
                              </SelectItem>
                            </SelectContent>
                          </Select>
                        </div>

                        <div className="space-y-2">
                          <Label>
                            Contact Number *
                          </Label>

                          <Input
                            value={
                              sale.member
                                .contactNumber
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    contactNumber: formatContactNumber(event.target.value),
                                    claimant: {
                                      ...current.member.claimant,
                                      contactNumber: current.member.claimant.sameAsMemberContact
                                        ? formatContactNumber(event.target.value)
                                        : current.member.claimant.contactNumber,
                                    },
                                  },
                                }),
                              )
                            }
                            {...phoneField}
                            placeholder="09XXXXXXXXX"
                          />
                        </div>
                      </div>

                      <div className="space-y-4">
                        <div>
                          <Label>
                            Present Address *
                          </Label>

                          <p className="text-sm text-muted-foreground">
                            Enter the complete address in one line.
                          </p>
                        </div>

                        <div className="grid gap-4">
                          {(
                            [
                              ["houseBlockLot","Complete Address *"],
                            ] as const
                          ).map(
                            ([field, label]) => (
                              <div
                                key={field}
                                className="space-y-2"
                              >
                                <Label>
                                  {label}
                                </Label>

                                <Input
                                  value={
                                    sale
                                      .member
                                      .address[
                                      field
                                    ]
                                  }
                                  onChange={(
                                    event,
                                  ) =>
                                    updateMemberAddress(
                                      sale.id,
                                      field,
                                      event
                                        .target
                                        .value,
                                    )
                                  }
                                  {...nameField}
                                  placeholder={
                                    label
                                  }
                                />
                              </div>
                            ),
                          )}
                        </div>
                      </div>
                    </section>

                    <Separator />

                    {/* BENEFICIARIES */}
                    <section className="space-y-4">
                      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
                        <div>
                          <h2 className="font-semibold">
                            C. Beneficiaries
                          </h2>

                          <p className="text-sm text-muted-foreground">
                            If applicable and
                            eligible for the
                            program.
                          </p>
                        </div>

                        <Button
                          type="button"
                          variant="outline"
                          onClick={() =>
                            addBeneficiary(
                              sale.id,
                            )
                          }
                        >
                          <Plus className="mr-2 size-4" />
                          Add Beneficiary
                        </Button>
                      </div>

                      {sale.beneficiaries.map(
                        (
                          beneficiary,
                          beneficiaryIndex,
                        ) => (
                          <div
                            key={
                              beneficiary.id
                            }
                            className="rounded-lg border p-3 md:p-4"
                          >
                            <div className="mb-4 flex items-center justify-between">
                              <p className="font-medium">
                                Beneficiary{" "}
                                {beneficiaryIndex +
                                  1}
                              </p>

                              <Button
                                type="button"
                                variant="ghost"
                                size="icon"
                                aria-label={`Remove Beneficiary ${beneficiaryIndex + 1}`}
                                onClick={() =>
                                  removeBeneficiary(
                                    sale.id,
                                    beneficiary.id,
                                  )
                                }
                              >
                                <Trash2 className="size-4" />
                              </Button>
                            </div>

                            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 md:gap-4">
                              <Input
                                className="col-span-2 md:col-span-1"
                                {...nameField}
                                placeholder="Surname"
                                value={
                                  beneficiary.surname
                                }
                                onChange={(
                                  event,
                                ) =>
                                  updateBeneficiary(
                                    sale.id,
                                    beneficiary.id,
                                    "surname",
                                    event
                                      .target
                                      .value,
                                  )
                                }
                              />

                              <Input
                                className="col-span-2 md:col-span-1"
                                {...nameField}
                                placeholder="First Name"
                                value={
                                  beneficiary.firstName
                                }
                                onChange={(
                                  event,
                                ) =>
                                  updateBeneficiary(
                                    sale.id,
                                    beneficiary.id,
                                    "firstName",
                                    event
                                      .target
                                      .value,
                                  )
                                }
                              />

                              <Input
                                {...nameField}
                                placeholder="Middle Name"
                                value={
                                  beneficiary.middleName
                                }
                                onChange={(
                                  event,
                                ) =>
                                  updateBeneficiary(
                                    sale.id,
                                    beneficiary.id,
                                    "middleName",
                                    event
                                      .target
                                      .value,
                                  )
                                }
                              />

                              <Input
                                type="number"
                                inputMode="numeric"
                                enterKeyHint="next"
                                placeholder="Age"
                                value={
                                  beneficiary.age ??
                                  ""
                                }
                                onChange={(
                                  event,
                                ) =>
                                  updateBeneficiary(
                                    sale.id,
                                    beneficiary.id,
                                    "age",
                                    event
                                      .target
                                      .value,
                                  )
                                }
                              />

                              {/* The other fields show their name inside; an empty date field on a phone shows nothing. */}
                              <div className="col-span-2 space-y-1 md:col-span-1 md:space-y-0">
                              <Label htmlFor={`${beneficiary.id}-birthdate`} className="md:sr-only">Birthdate</Label>
                              <Input
                                id={`${beneficiary.id}-birthdate`}
                                type="date"
                                max={today}
                                value={
                                  beneficiary.birthdate
                                }
                                onChange={(
                                  event,
                                ) =>
                                  updateBeneficiary(
                                    sale.id,
                                    beneficiary.id,
                                    "birthdate",
                                    event
                                      .target
                                      .value,
                                  )
                                }
                              />
                              </div>

                              <Input
                                className="col-span-2 md:col-span-1"
                                {...nameField}
                                placeholder="Relationship"
                                value={
                                  beneficiary.relationship
                                }
                                onChange={(
                                  event,
                                ) =>
                                  updateBeneficiary(
                                    sale.id,
                                    beneficiary.id,
                                    "relationship",
                                    event
                                      .target
                                      .value,
                                  )
                                }
                              />
                            </div>
                          </div>
                        ),
                      )}
                    </section>

                    <Separator />

                    {/* CLAIMANT */}
                    <section className="space-y-5">
                      <div>
                        <h2 className="font-semibold">
                          D. Claimant Information
                        </h2>

                        <p className="text-sm text-muted-foreground">
                          The person authorized
                          to claim the
                          member&apos;s benefits.
                        </p>
                      </div>

                      <div className="grid gap-4 md:grid-cols-2">
                        <div className="space-y-2">
                          <Label>
                            Complete Name *
                          </Label>

                          <Input
                            value={
                              sale.member
                                .claimant
                                .completeName
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    claimant: {
                                      ...current
                                        .member
                                        .claimant,

                                      completeName:
                                        event
                                          .target
                                          .value,
                                    },
                                  },
                                }),
                              )
                            }
                            {...nameField}
                            placeholder="Complete name of claimant"
                          />
                        </div>

                        <div className="space-y-2">
                          <Label>
                            Contact Number *
                          </Label>

                          <Input
                            disabled={sale.member.claimant.sameAsMemberContact ?? false}
                            value={
                              sale.member
                                .claimant
                                .contactNumber
                            }
                            onChange={(event) =>
                              updateSale(
                                sale.id,
                                (current) => ({
                                  ...current,

                                  member: {
                                    ...current.member,

                                    claimant: {
                                      ...current
                                        .member
                                        .claimant,

                                      contactNumber: formatContactNumber(event.target.value),
                                    },
                                  },
                                }),
                              )
                            }
                            {...phoneField}
                            placeholder="09XXXXXXXXX"
                          />
                          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium max-md:min-h-11">
                            <input
                              type="checkbox"
                              checked={sale.member.claimant.sameAsMemberContact ?? false}
                              onChange={(event) => {
                                const checked = event.target.checked;
                                updateSale(sale.id, (current) => ({
                                  ...current,
                                  member: {
                                    ...current.member,
                                    claimant: {
                                      ...current.member.claimant,
                                      sameAsMemberContact: checked,
                                      contactNumber: checked
                                        ? current.member.contactNumber
                                        : current.member.claimant.contactNumber,
                                    },
                                  },
                                }));
                              }}
                              className="size-4 rounded border-input"
                            />
                            Same with member
                          </label>
                        </div>
                      </div>

                      <div className="space-y-4">
                        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-center">
                          <div>
                            <Label>
                              Address *
                            </Label>
                          </div>

                          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium max-md:min-h-11">
                            <input
                              type="checkbox"
                              checked={
                                sale.member
                                  .claimant
                                  .sameAsMemberAddress
                              }
                              onChange={(event) =>
                                toggleClaimantAddress(
                                  sale.id,
                                  event
                                    .target
                                    .checked,
                                )
                              }
                              className="size-4 rounded border-input"
                            />

                            Same as Member&apos;s
                            Address
                          </label>
                        </div>

                        <div className="grid gap-4">
                          {(
                            [
                              ["houseBlockLot","Complete Address"],
                            ] as const
                          ).map(
                            ([field, label]) => (
                              <div
                                key={field}
                                className="space-y-2"
                              >
                                <Label>
                                  {label}
                                </Label>

                                <Input
                                  value={
                                    sale
                                      .member
                                      .claimant
                                      .address[
                                      field
                                    ]
                                  }
                                  disabled={
                                    sale
                                      .member
                                      .claimant
                                      .sameAsMemberAddress
                                  }
                                  onChange={(
                                    event,
                                  ) =>
                                    updateSale(
                                      sale.id,
                                      (current) => ({
                                        ...current,

                                        member: {
                                          ...current.member,

                                          claimant: {
                                            ...current
                                              .member
                                              .claimant,

                                            address:
                                              updateAddress(
                                                current
                                                  .member
                                                  .claimant
                                                  .address,
                                                field,
                                                event
                                                  .target
                                                  .value,
                                              ),
                                          },
                                        },
                                      }),
                                    )
                                  }
                                  {...nameField}
                                  placeholder={
                                    label
                                  }
                                />
                              </div>
                            ),
                          )}
                        </div>
                      </div>
                    </section>

                    <Separator />

                    {/* E. NOTES */}
                    <section className="space-y-2">
                      <div className="space-y-2">
                        <Label>
                          Notes
                        </Label>

                        <Textarea
                          value={
                            sale.program
                              .programTerms
                          }
                          onChange={(event) =>
                            updateSale(
                              sale.id,
                              (current) => ({
                                ...current,

                                program: {
                                  ...current.program,

                                  programTerms:
                                    event
                                      .target
                                      .value,
                                },
                              }),
                            )
                          }
                          placeholder="Optional notes about this enrollment"
                        />
                      </div>
                    </section>
                  </CardContent>
                )}
              </Card>
              </div>
            );
          },
        )}
      </div>

      {/* ADD SALE */}
      {!returnedEdit && <Button
        type="button"
        variant="outline"
        className="w-full border-dashed"
        onClick={addSale}
      >
        <Plus className="mr-2 size-4" />
        Add New Sale
      </Button>}

      {/* PENALTY AND FIDELITY (optional) and the totals; the control total and Save are in the bar below. */}
      {!masMode && <Card>
        <CardContent className="space-y-3 pt-5">
          <div className="max-w-sm space-y-1">
            <Label htmlFor="sales-remittance-method">Remittance method (whole batch) *</Label>
            <select id="sales-remittance-method" className="h-9 w-full rounded-md border bg-background px-3 text-sm" value={paymentMethod} disabled={Boolean(handover)} onChange={(event) => { setPaymentMethod(event.target.value); setPaymentReference(""); }}>
              {!paymentMethods.length && <option value="">Loading...</option>}
              {paymentMethods.map((method) => <option key={method.name} value={method.name}>{method.name}</option>)}
            </select>
            <p className="text-xs text-muted-foreground">{handover ? "Set at Mark remitted for the whole handover. " : ""}{allCash ? "Cash: no receipt photo needed." : "Not cash: add the receipt photo of the transfer below."}</p>
          </div>
          {/* Salary deduction (lib/salary-deduction.ts): paid from payroll, no reference. */}
          {!allCash && isSalaryDeduction(paymentMethod) && <p className="max-w-sm text-xs text-muted-foreground">Salary deduction: the employee&apos;s program is paid from their salary in Payroll. Not cash in your report, no reference, and Finance approves the slip.</p>}
          {!allCash && paymentMethod && !returnedEdit && !isSalaryDeduction(paymentMethod) && <div className="max-w-sm space-y-1">
            <Label htmlFor="sales-payment-reference">{paymentMethod} reference no. *</Label>
            <Input id="sales-payment-reference" maxLength={PAYMENT_REFERENCE_MAX} value={paymentReference} disabled={Boolean(handover)} placeholder="Transaction / deposit slip number" aria-required onChange={(event) => setPaymentReference(event.target.value)} />
            <p className="text-xs text-muted-foreground">Required, with its number. From {showDate(CARRY_START)} the batch is recorded by itself in the report&apos;s Bank Deposits with this reference and the MAS.</p>
          </div>}
          <div className="grid gap-3 lg:grid-cols-2">
          <fieldset className={`space-y-2 rounded-lg border p-3 ${penaltyAmount > 0 ? "border-red-300 bg-red-50/60 dark:border-red-900 dark:bg-red-950/20" : ""}`}>
            <legend className="px-1 text-sm font-medium">Remittance penalty (optional)</legend>
            <div className="grid gap-3 sm:grid-cols-[160px_1fr]">
              <div className="space-y-1">
                <Label htmlFor="sales-penalty-amount">Penalty amount</Label>
                <Input id="sales-penalty-amount" type="number" min="0" step="0.01" value={penalty} placeholder="0.00" onChange={(event) => setPenalty(event.target.value)} />
              </div>
              <div className="space-y-1">
                <Label htmlFor="sales-penalty-note">What is the penalty for?{penaltyAmount > 0 ? " *" : ""}</Label>
                <Input id="sales-penalty-note" maxLength={300} value={penaltyNote} disabled={penaltyAmount <= 0} placeholder={penaltyAmount > 0 ? "e.g. Late turnover of new sales" : "Enter a penalty amount first"} onChange={(event) => setPenaltyNote(event.target.value)} />
              </div>
            </div>
            {penaltyAmount > 0 && !masMode && !handover && <PaidByField id="sales-penalty-paid-by" part="Penalty" value={paidBy.penalty} onChange={(value) => setPaidBy({ ...paidBy, penalty: value })} reference={paidBy.penaltyReference} onReferenceChange={(value) => setPaidBy({ ...paidBy, penaltyReference: value })} methods={paymentMethods} batchMethod={paymentMethod} />}
            <p className="text-xs text-muted-foreground">Charged to the MAS, paid from their own money, and added to this batch&apos;s New Sales remittance. Members are not charged.</p>
          </fieldset>
          <fieldset className={`space-y-2 rounded-lg border p-3 ${fidelityAmount > 0 ? "border-emerald-300 bg-emerald-50/60 dark:border-emerald-900 dark:bg-emerald-950/20" : ""}`}>
            <legend className="px-1 text-sm font-medium">Fidelity</legend>
            <div className="grid gap-3 sm:grid-cols-[160px_1fr] sm:items-end">
              <div className="space-y-1">
                <Label htmlFor="sales-fidelity-amount">Fidelity amount</Label>
                <Input id="sales-fidelity-amount" type="number" min="0" step="0.01" value={fidelity} placeholder="0.00" onWheel={(event) => event.currentTarget.blur()} onChange={(event) => setFidelity(event.target.value)} />
              </div>
              <p className="text-xs text-muted-foreground">The MAS&apos;s own money for their Fidelity savings (zero is allowed); added to the remittance, incentives unchanged.</p>
            </div>
            {fidelityAmount > 0 && !masMode && !handover && <PaidByField id="sales-fidelity-paid-by" part="Fidelity" value={paidBy.fidelity} onChange={(value) => setPaidBy({ ...paidBy, fidelity: value })} reference={paidBy.fidelityReference} onReferenceChange={(value) => setPaidBy({ ...paidBy, fidelityReference: value })} methods={paymentMethods} batchMethod={paymentMethod} />}
          </fieldset>
          </div>
          {quoteProblem && <p role="alert" className="text-sm text-destructive">{quoteProblem.error}</p>}
          <RemittanceSummary collected={totalPaid} remittance={totalSaleRemittance} fidelity={fidelityAmount} penalty={penaltyAmount} penaltyNote={penaltyNote.trim()} incentiveNote="From each program's New Sale incentive, or its month-1 MAS tier when there is no registration fee." />
        </CardContent>
      </Card>}

      {showPreview && <div ref={previewRef} className={`rounded-xl border border-primary/30 bg-primary/5 p-4 ${masMode ? "scroll-mt-14" : ""}`}><p className="font-semibold">{masMode ? "Review before submitting" : "Review before saving"}</p><div className="mt-3 grid gap-3 md:grid-cols-2">{sales.map((sale, index) => { const program = programOf(sale); return <div key={sale.id} className="rounded-lg border bg-background p-3 text-sm"><strong>Sale {index + 1}: {[sale.member.name.firstName, sale.member.name.surname].filter(Boolean).join(" ") || "Unnamed member"}</strong><p>{program?.name || "No program"} · {new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(amountPaidOf(sale))}{cashOnSpotOn(sale) ? " · Cash on spot (paid in full)" : ""}</p><p>MAS incentive {new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(saleQuotes[index]?.incentive ?? 0)} · remit {new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(saleQuotes[index]?.remittance ?? 0)}</p><p>APP {sale.applicationNumber || "—"} · DOI {showDate(sale.orDate) || "—"}{sale.doiTime ? ` ${sale.doiTime}` : ""}</p><p>Registration {sale.program.withRegistrationFee ? new Intl.NumberFormat("en-PH", { style: "currency", currency: "PHP" }).format(sale.program.registrationAmount) : "None"}</p>{sale.program.programTerms && <p className="mt-1 text-muted-foreground">Notes: {sale.program.programTerms}</p>}{Boolean(sale.member.id && memberStandings[sale.member.id]?.programs.length) && <p className="mt-1 flex items-center gap-1 font-medium text-amber-700"><TriangleAlert className="size-3.5" />Existing member has {memberStandings[sale.member.id].programs.map((program) => `${program.programName} ${program.standing.toLowerCase()}`).join(", ")}.</p>}</div>; })}</div><p className="mt-3 font-medium">Total amount collected: {formatPeso(totalPaid)}{!masMode && saleTotalDue !== null ? ` · Total remittance: ${formatPeso(saleTotalDue)}` : ""}</p>{!masMode && (() => { const turnover = controlTotalDifference(enteredTotal, checkedTotal, allCash, allowZeroCount); return turnover ? <p className="font-semibold text-amber-700">{allCash ? "Cash counted" : "Turnover sheet"} {varianceLabel(turnover).toLowerCase()}: this batch saves and its slip goes to Discrepancy.</p> : null; })()}</div>}

      {/* RECEIPT PHOTOS: at least one required, as many as needed (owner, October 14, 2026); not for a MAS submit. */}
      {returnedEdit && <p className="text-xs text-muted-foreground">The batch keeps its receipt photos. Add one only for a receipt that changed; a new photo sends the batch back for approval.</p>}
      {!masMode && <ReceiptPhotosPicker photos={receiptPhotos} onChange={setReceiptPhotos} kind="sale" optional={allCash || Boolean(returnedEdit)} />}

      {/* SAVE BAR (October 9, 2026): fixed to the bottom of the screen with the totals, the control total and Save, so a
          batch is finished without scrolling to the end of the page. */}
      <div className="sticky bottom-0 z-20 max-h-[40dvh] overflow-y-auto rounded-t-xl border bg-card p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_12px_rgba(0,0,0,0.08)]">
        <div className={`flex flex-col gap-2 lg:flex-row lg:items-center lg:gap-3 ${(allCash || handover) && !masMode && !returnedEdit ? "lg:flex-wrap" : ""}`}>
          <div className="min-w-0 flex-1 text-sm">
            {/* MAS on a phone: three short columns, as on Submit Collections, so the bar leaves the form its room. */}
            {masMode ? <dl className="grid grid-cols-3 gap-2 text-center md:flex md:flex-wrap md:items-baseline md:gap-x-4 md:gap-y-1 md:text-left">
              <div><dt className="text-[11px] text-muted-foreground md:inline md:text-sm">Collected ({sales.length} {sales.length === 1 ? "sale" : "sales"})</dt> <dd className="font-bold tabular-nums md:inline md:text-lg">{formatPeso(totalPaid)}</dd></div>
              <div><dt className="text-[11px] text-muted-foreground md:inline md:text-sm">Your incentive</dt> <dd className="font-bold tabular-nums text-emerald-700 md:inline dark:text-emerald-400">{totalSaleRemittance === null ? "—" : formatPeso(Math.round((totalPaid - totalSaleRemittance) * 100) / 100)}</dd></div>
              <div><dt className="text-[11px] text-muted-foreground md:inline md:text-sm">To remit</dt> <dd className="font-bold tabular-nums md:inline">{totalSaleRemittance === null ? "—" : formatPeso(totalSaleRemittance)}</dd></div>
            </dl> : <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
              <span>Total amount collected <strong className="text-lg tabular-nums">{formatPeso(totalPaid)}</strong></span>
              <span className="text-muted-foreground">Total remittance <strong className="tabular-nums text-foreground">{saleTotalDue === null ? "pending" : formatPeso(saleTotalDue)}</strong></span>
              <span className="text-muted-foreground">{sales.length} {sales.length === 1 ? "sale" : "sales"}</span>
            </p>}
            <p className={`truncate text-muted-foreground ${masMode ? "hidden md:block" : ""}`}>{branch || "Branch not selected"} · {mas || "MAS not selected"}</p>
            {saveMessage && <p role="status" className="mt-1 font-medium">{saveMessage}</p>}
          </div>
          {/* Its own line under the totals and buttons, so the totals keep their width (owner, December 1, 2026). */}
          {!masMode && returnedEdit && <ReturnedRemittedField id="sales-returned-remitted" value={remittedTotal} onChange={setRemittedTotal} remitted={returnedEdit.remitted} totalRemittance={saleTotalDue} />}
          {!masMode && !returnedEdit && handover && <HandoverSaveBar handover={handover} className="lg:order-last lg:basis-full" />}
          {!masMode && !returnedEdit && !handover && <PendingCashBox pending={pending} mas={mas} />}
          {!masMode && !returnedEdit && !handover && (
            <ControlTotalField id="sales-control-total" allowZero={allowZeroCount} title="The net total the MAS wrote on the turnover sheet: amount paid less MAS incentives, plus Fidelity. Not the total collections, and not copied from the summary." value={controlTotal} onChange={setControlTotal} note={controlTotalNote} onNoteChange={setControlTotalNote} totalRemittance={checkedTotal} cash={allCash} counts={cashCounts} onCountsChange={setCashCounts}
              fidelity={fidelityAmount} penalty={penaltyAmount} onFidelityChange={setFidelity} rows={causeRows} />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="outline" className="max-md:h-11" disabled={saving} onClick={async () => {
              if (returnedEdit) { window.location.assign("/my-entries"); return; }
              // Reviewing, a MAS goes back to the cards; Cancel would clear them.
              if (masMode && showPreview) { setShowPreview(false); return; }
              // A MAS fills the cards on a phone: one stray tap must not wipe them.
              if (masMode && batchHasWork && !await confirmDialog(submissionId ? "Stop editing this submission? Your changes on the form are lost." : "Clear every sale card on the form?")) return;
              resetForm();
            }}>{masMode && showPreview ? "Back to edit" : "Cancel"}</Button>
            <Button type="button" className="max-md:h-11 max-md:flex-1 max-md:text-base" onClick={() => { if (showPreview) { void (masMode ? submitToClerk() : saveSales()); return; } void previewSales(); }} disabled={saving}>
              {saving ? (masMode ? "Submitting..." : "Saving...") : showPreview ? (masMode ? "Confirm and Submit" : "Confirm and Save") : "Preview Sales"}
            </Button>
          </div>
        </div>
      </div>
      </>)}
    </div>
  );
}

const submittedAt = (value: string) => value ? showDateTime(value) : "";
const memberNames = (submission: SubmissionSummary) => submission.sales.map((sale) => [sale.member?.name?.firstName, sale.member?.name?.surname].filter(Boolean).join(" ") || "Unnamed member").join(", ");

/** Clerk: MAS submissions waiting in their branches. */
/**
 * Clerk: New Sales the MAS submitted in their branches, oldest first. As on Collections (owner, November 3, 2026):
 * Mark remitted when the cash is handed over, Review to correct and save, Reject only a batch that should not be saved.
 */
function SubmissionList({ submissions, branchPicker, activeId, onOpen, onRemit, onReject, onRefresh, onClosed }: { submissions: SubmissionSummary[]; branchPicker: ReactNode; activeId: string; onOpen: (submission: SubmissionSummary) => void; onRemit: (submission: SubmissionSummary) => void; onReject: (submission: SubmissionSummary) => void; onRefresh: () => void; onClosed: (message: string) => void }) {
  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between gap-2">
        <CardTitle className="text-base">Submitted by MAS</CardTitle>
        <Button type="button" variant="outline" size="sm" onClick={onRefresh}>Refresh</Button>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-xs text-muted-foreground">Only you can change a submission: correct anything wrong with Review, then save; it is not sent back to the MAS. When the MAS hands the cash over, press <strong>Mark remitted</strong> at once: that time decides the incentive (kept if by the deadline shown, 3:00 PM the next working day after the application date), so the details can be typed later. <strong>Reject</strong> only a batch that should not be saved at all, before Mark remitted.</p>
        {branchPicker}
        {!submissions.length && <p className="text-sm text-muted-foreground">No submissions waiting in your branches.</p>}
        {submissions.map((submission) => {
          const late = Boolean(submission.incentiveDeadline && submission.remittedAt > submission.incentiveDeadline);
          return (
            <div key={submission.id} className={`flex flex-col gap-3 rounded-lg border p-3 sm:flex-row sm:items-center sm:justify-between ${submission.id === activeId ? "border-primary bg-primary/5" : ""}`}>
              <div className="min-w-0 text-sm">
                <p className="font-semibold">{submission.mas} · {submission.branch}</p>
                <p className="text-muted-foreground">{submission.saleCount} sale{submission.saleCount === 1 ? "" : "s"} · {formatPeso(submission.totalAmount)} · submitted {submittedAt(submission.submittedAt)}</p>
                {submission.status === "Remitted"
                  ? <p className={`font-medium ${late ? "text-amber-700" : "text-emerald-700"}`}>Remitted {submittedAt(submission.remittedAt)}{submission.remittedByName ? ` (${submission.remittedByName})` : ""}{submission.incentiveDeadline ? (late ? " · after the deadline: incentive forfeited" : " · in time: incentive kept") : ""} · details still to save</p>
                  : submission.incentiveDeadline && <p className="text-muted-foreground">Not yet remitted · incentive kept if received by {formatDeadline(submission.incentiveDeadline)}</p>}
                <p className="truncate">{memberNames(submission)}</p>
                <AlreadySavedNote id={submission.id} mas={submission.mas} found={submission.alreadySaved} endpoint="/api/sale-submissions" onDone={onClosed} />
              </div>
              <div className="flex shrink-0 flex-wrap gap-2">
                {submission.status === "Submitted" && <Button type="button" size="sm" onClick={() => onRemit(submission)}>Mark remitted</Button>}
                <Button type="button" size="sm" variant={submission.status === "Remitted" ? "default" : "outline"} onClick={() => onOpen(submission)}>{submission.id === activeId ? "Continue review" : submission.status === "Remitted" ? "Review and save" : "Review"}</Button>
                {submission.status === "Submitted" && <Button type="button" size="sm" variant="outline" className="text-destructive" onClick={() => onReject(submission)}>Reject</Button>}
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

/** MAS: submissions the clerk sent back, with what to fix, at the top of the page so they are not missed. */
function ReturnedSubmissions({ submissions, onOpen }: { submissions: SubmissionSummary[]; onOpen: (submission: SubmissionSummary) => void }) {
  if (!submissions.length) return null;
  return (
    <div role="alert" className="space-y-2 rounded-xl border border-red-300 bg-red-50 p-3 text-sm dark:border-red-900 dark:bg-red-950/30">
      <p className="flex items-center gap-2 font-semibold text-red-800 dark:text-red-300"><TriangleAlert className="size-4" />{submissions.length === 1 ? "1 submission was" : `${submissions.length} submissions were`} returned to you to fix</p>
      {submissions.map((submission) => (
        <div key={submission.id} className="flex flex-col gap-2 rounded-lg border bg-background p-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="min-w-0">
            <p className="truncate font-medium">{memberNames(submission)}</p>
            <p className="text-muted-foreground">{submission.saleCount} sale{submission.saleCount === 1 ? "" : "s"} · {formatPeso(submission.totalAmount)} · {submission.branch}</p>
            <p className="font-medium text-destructive">To fix: {submission.returnReason}{submission.reviewedByName ? ` (${submission.reviewedByName})` : ""}</p>
          </div>
          <Button type="button" className="h-11 shrink-0" onClick={() => onOpen(submission)}>Fix and resubmit</Button>
        </div>
      ))}
    </div>
  );
}

/**
 * MAS: their submissions. Once sent only the clerk changes one (marks it remitted when the cash is handed over, corrects
 * and saves it, or rejects it with a reason); rejected sales can be submitted again, and one returned before November 3,
 * 2026 can still be fixed and sent again.
 * Organised (owner, November 16, 2026): what is not yet handed over on top, then sections To fix, With the clerk,
 * Rejected and Saved (the latest few, more on request), a filter by section and a search by member or APP#; each
 * submission opens to its sales, as Submit Collections does.
 */
type SubmissionGroup = "fix" | "clerk" | "rejected" | "saved";
const SUBMISSION_GROUPS: Array<{ key: SubmissionGroup; title: string; note: string }> = [
  { key: "fix", title: "To fix", note: "Sent back by the clerk: fix them and submit again." },
  { key: "clerk", title: "With the clerk", note: "Waiting for the cash, or received and being encoded." },
  { key: "rejected", title: "Rejected", note: "Not saved. These sales can be submitted again." },
  { key: "saved", title: "Saved", note: "Checked and saved by the clerk." },
];
const groupOf = (status: SubmissionSummary["status"]): SubmissionGroup =>
  status === "Returned" ? "fix" : status === "Submitted" || status === "Remitted" ? "clerk" : status === "Rejected" ? "rejected" : "saved";
const saleName = (sale: NewSale) => [sale.member?.name?.firstName, sale.member?.name?.surname].filter(Boolean).join(" ") || "Unnamed member";
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const SAVED_SHOWN = 5;

type SubmissionQuote = { incentive: number; remittance: number; perSale: Array<{ incentive: number; remittance: number }> };
function MySubmissions({ submissions, activeId, quoteOf, onOpen }: { submissions: SubmissionSummary[]; activeId: string; quoteOf: (submission: SubmissionSummary) => SubmissionQuote | null; onOpen: (submission: SubmissionSummary, asNew: boolean) => void }) {
  const seenRef = useSeenRejections("/api/sale-submissions", submissions.filter((submission) => submission.status === "Rejected" && !submission.rejectionSeen).map((submission) => submission.id).join(","));
  const [show, setShow] = useState<SubmissionGroup | "">("");
  const [search, setSearch] = useState("");
  const [allSaved, setAllSaved] = useState(false);
  if (!submissions.length) return <p className="p-4 text-center text-sm text-muted-foreground">No submissions yet.</p>;
  const clock = manilaNow();
  const now = `${clock.date} ${clock.time}`;
  const tone = { Submitted: "secondary", Remitted: "default", Rejected: "destructive", Returned: "destructive", Saved: "default" } as const;
  const label = { Submitted: "Not yet remitted", Remitted: "Remitted: being encoded", Rejected: "Rejected", Returned: "Returned", Saved: "Saved by the clerk" } as const;

  // The cash still in hand: submitted, not yet received by the clerk.
  const waiting = submissions.filter((submission) => submission.status === "Submitted");
  const waitingTotal = Math.round(waiting.reduce((sum, submission) => sum + submission.totalAmount, 0) * 100) / 100;
  // A submission past its deadline is remitted whole, with no incentive.
  const figures = (submission: SubmissionSummary) => {
    const quote = quoteOf(submission);
    if (!quote) return null;
    const forfeited = submission.status === "Submitted" ? Boolean(submission.incentiveDeadline) && now > submission.incentiveDeadline
      : submission.status === "Remitted" || submission.status === "Saved" ? Boolean(submission.incentiveDeadline && submission.remittedAt && submission.remittedAt > submission.incentiveDeadline) : false;
    return forfeited ? { ...quote, incentive: 0, remittance: submission.totalAmount, forfeited } : { ...quote, forfeited };
  };
  const waitingFigures = waiting.map(figures);
  const waitingReady = waitingFigures.every(Boolean);
  const waitingRemit = Math.round(waitingFigures.reduce((sum, item) => sum + (item?.remittance ?? 0), 0) * 100) / 100;
  const waitingIncentive = Math.round(waitingFigures.reduce((sum, item) => sum + (item?.incentive ?? 0), 0) * 100) / 100;
  const nextDeadline = waiting.map((submission) => submission.incentiveDeadline).filter((deadline) => deadline && deadline >= now).sort()[0] ?? "";
  const anyLate = waiting.some((submission) => submission.incentiveDeadline && now > submission.incentiveDeadline);

  const needle = search.trim().toLowerCase();
  const matches = (submission: SubmissionSummary) => !needle || submission.sales.some((sale) => `${saleName(sale)} ${sale.applicationNumber ?? ""}`.toLowerCase().includes(needle));
  const counts = Object.fromEntries(SUBMISSION_GROUPS.map(({ key }) => [key, submissions.filter((submission) => groupOf(submission.status) === key).length])) as Record<SubmissionGroup, number>;
  const sections = SUBMISSION_GROUPS
    .filter(({ key }) => !show || show === key)
    .map((group) => ({ ...group, items: submissions.filter((submission) => groupOf(submission.status) === group.key && matches(submission)) }))
    .filter((group) => group.items.length);

  const card = (submission: SubmissionSummary) => {
    const pastDeadline = submission.status === "Submitted" && Boolean(submission.incentiveDeadline) && now > submission.incentiveDeadline;
    const late = Boolean(submission.incentiveDeadline && submission.remittedAt > submission.incentiveDeadline);
    const money = submission.status === "Rejected" ? null : figures(submission);
    return (
      <li key={submission.id} className={`space-y-2 rounded-lg border p-3 text-sm ${submission.id === activeId ? "border-primary bg-primary/5" : submission.status === "Submitted" ? (pastDeadline ? "border-amber-400 dark:border-amber-700" : "border-primary/40") : ""}`}>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="truncate font-semibold">{memberNames(submission)}</p>
            <p className="text-xs text-muted-foreground">{plural(submission.saleCount, "sale")} · <span className="font-medium text-foreground tabular-nums">{formatPeso(submission.totalAmount)}</span> · {submission.branch} · sent {submittedAt(submission.submittedAt)}</p>
          </div>
          <Badge variant={tone[submission.status]} className="shrink-0">{label[submission.status]}</Badge>
        </div>
        {money && <dl className="grid grid-cols-3 gap-2 rounded-md bg-muted/40 p-2 text-center">
          <div><dt className="text-[11px] text-muted-foreground">Collected</dt><dd className="font-semibold tabular-nums">{formatPeso(submission.totalAmount)}</dd></div>
          <div><dt className="text-[11px] text-muted-foreground">Your incentive</dt><dd className={`font-semibold tabular-nums ${money.forfeited ? "text-amber-700 line-through dark:text-amber-400" : "text-emerald-700 dark:text-emerald-400"}`}>{formatPeso(money.forfeited ? (quoteOf(submission)?.incentive ?? 0) : money.incentive)}</dd></div>
          <div><dt className="text-[11px] text-muted-foreground">To remit</dt><dd className="font-semibold tabular-nums">{formatPeso(money.remittance)}</dd></div>
          {money.forfeited && <p className="col-span-3 text-xs font-medium text-amber-700 dark:text-amber-400">Deadline passed: no incentive, the whole amount is remitted.</p>}
        </dl>}
        {submission.status === "Submitted" && <p className={pastDeadline ? "font-medium text-amber-700 dark:text-amber-400" : "text-muted-foreground"}>
          {submission.incentiveDeadline ? (pastDeadline ? `The ${formatDeadline(submission.incentiveDeadline)} deadline has passed: if you have not handed over the cash yet, the whole amount is remitted.` : <>Hand the cash to the clerk by <strong className="text-foreground">{formatDeadline(submission.incentiveDeadline)}</strong> to keep the incentive.</>) : "Hand the cash to the clerk."} Only the clerk can change it now.
        </p>}
        {submission.status === "Remitted" && submission.remittedAt && <p className={`font-medium ${late ? "text-amber-700 dark:text-amber-400" : "text-emerald-700 dark:text-emerald-400"}`}>Received by {submission.remittedByName || "the clerk"} on {submittedAt(submission.remittedAt)}{submission.incentiveDeadline ? (late ? ": after the deadline, the incentive is forfeited." : ": in time, you keep your incentive.") : "."}</p>}
        {submission.status === "Rejected" && <p className="font-medium text-destructive">Rejected{submission.reviewedByName ? ` by ${submission.reviewedByName}` : ""}: {submission.returnReason}</p>}
        {submission.status === "Returned" && <p className="font-medium text-destructive">To fix: {submission.returnReason}{submission.reviewedByName ? ` (${submission.reviewedByName})` : ""}</p>}
        {submission.status === "Saved" && submission.reviewedByName && <p className="text-xs text-muted-foreground">Checked and saved by {submission.reviewedByName}</p>}
        {(submission.fidelity ?? 0) > 0 && <p className="font-medium text-emerald-700 dark:text-emerald-400">Fidelity {formatPeso(submission.fidelity ?? 0)} added with this batch: your own savings.</p>}
        {submission.sales.length > 0 && <details className="rounded-md border">
          <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium">See the {plural(submission.sales.length, "sale")}</summary>
          <ul className="divide-y border-t">
            {submission.sales.map((sale, index) => { const each = money && !money.forfeited ? money.perSale[index] : undefined; return <li key={`${submission.id}-${index}`} className="flex items-baseline justify-between gap-2 px-3 py-2">
              <span className="min-w-0"><span className="block break-words font-medium">{saleName(sale)}</span>{sale.applicationNumber && <span className="text-xs text-muted-foreground">APP {sale.applicationNumber}</span>}</span>
              <span className="shrink-0 text-right"><span className="block font-semibold tabular-nums">{formatPeso(Number(sale.program?.amountPaid) || 0)}</span>
                {each && <span className="block text-xs tabular-nums"><span className="text-emerald-700 dark:text-emerald-400">Incentive {formatPeso(each.incentive)}</span> · To remit {formatPeso(each.remittance)}</span>}</span>
            </li>; })}
          </ul>
        </details>}
        {submission.status === "Returned" && <Button type="button" className="h-11 w-full sm:w-auto" onClick={() => onOpen(submission, false)}>{submission.id === activeId ? "Editing" : "Fix and resubmit"}</Button>}
        {submission.status === "Rejected" && <Button type="button" variant="outline" className="h-11 w-full sm:w-auto" onClick={() => onOpen(submission, true)}>Submit again</Button>}
      </li>
    );
  };

  return (
    <div ref={seenRef} className="space-y-3">
      {/* WHAT TO HAND OVER: every submission the clerk has not yet received. */}
      {waiting.length > 0 ? <Card className={anyLate ? "border-amber-400 dark:border-amber-700" : "border-primary/40"}>
        <CardContent className="space-y-1 p-4 text-center">
          <p className="text-sm text-muted-foreground">Collected, not yet handed over to the clerk</p>
          <p className="text-3xl font-bold tabular-nums">{formatPeso(waitingTotal)}</p>
          {waitingReady && <dl className="mx-auto grid max-w-sm grid-cols-2 gap-2 pt-1">
            <div><dt className="text-xs text-muted-foreground">To remit to the clerk</dt><dd className="text-lg font-bold tabular-nums">{formatPeso(waitingRemit)}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Your incentive</dt><dd className="text-lg font-bold tabular-nums text-emerald-700 dark:text-emerald-400">{formatPeso(waitingIncentive)}</dd></div>
          </dl>}
          <p className="text-xs text-muted-foreground">{plural(waiting.length, "submission")} not yet remitted</p>
          {nextDeadline && <p className="text-xs text-muted-foreground">Next deadline: <strong className="text-foreground">{formatDeadline(nextDeadline)}</strong></p>}
          {anyLate && <p className="text-xs font-medium text-amber-700 dark:text-amber-400">A deadline has passed: for that submission the whole amount is remitted, with no incentive.</p>}
        </CardContent>
      </Card> : <p className="rounded-lg border bg-muted/40 p-3 text-center text-sm text-muted-foreground">Nothing to hand over: the clerk has received every submission.</p>}

      <Card>
        <CardHeader className="space-y-3 pb-3">
          <CardTitle className="text-lg">My submissions</CardTitle>
          <div role="group" aria-label="Show" className="flex flex-wrap gap-1.5">
            {([["", "All", submissions.length], ...SUBMISSION_GROUPS.map(({ key, title }) => [key, title, counts[key]] as const)] as const).filter(([key, , count]) => !key || count > 0).map(([key, title, count]) => (
              <button key={key || "all"} type="button" aria-pressed={show === key} onClick={() => setShow(key as SubmissionGroup | "")}
                className={`min-h-9 rounded-full border px-3 text-sm ${show === key ? "border-primary bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-muted"}`}>
                {title} <span className="tabular-nums">{count}</span>
              </button>
            ))}
          </div>
          <Input type="search" aria-label="Search submissions" placeholder="Search member or APP#" value={search} onChange={(event) => setSearch(event.target.value)} />
        </CardHeader>
        <CardContent className="space-y-5">
          {!sections.length && <p className="text-center text-sm text-muted-foreground">No submission matches.</p>}
          {sections.map((section) => {
            // Saved ones pile up: the latest few, the rest on request (a search shows every match).
            const limited = section.key === "saved" && !allSaved && !needle && section.items.length > SAVED_SHOWN;
            const items = limited ? section.items.slice(0, SAVED_SHOWN) : section.items;
            return (
              <section key={section.key} aria-label={section.title} className="space-y-2">
                <div>
                  <h3 className="text-sm font-semibold">{section.title} <span className="font-normal text-muted-foreground">({section.items.length})</span></h3>
                  <p className="text-xs text-muted-foreground">{section.note}</p>
                </div>
                <ul className="space-y-2">{items.map(card)}</ul>
                {section.key === "saved" && !needle && section.items.length > SAVED_SHOWN && (
                  <Button type="button" variant="outline" className="h-11 w-full" onClick={() => setAllSaved((value) => !value)}>{allSaved ? "Show fewer" : `Show ${plural(section.items.length - SAVED_SHOWN, "older saved submission")}`}</Button>
                )}
              </section>
            );
          })}
          <p className="text-center text-xs text-muted-foreground">Your latest 50 submissions.</p>
        </CardContent>
      </Card>
    </div>
  );
}

const longDate = (value: string) => value ? showDate(value) : "";

/** Warns when an existing member already has suspended or forfeited programs. It does not block the sale. */
function MemberStandingWarning({ standing }: { standing?: { programs: ProgramStanding[]; error: string } }) {
  if (!standing) return <p className="text-sm text-muted-foreground">Checking this member&apos;s existing programs...</p>;
  if (standing.error) return <p className="text-sm text-amber-700">Could not check this member&apos;s existing programs: {standing.error}</p>;
  if (!standing.programs.length) return null;
  return <div role="alert" className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
    <p className="flex items-center gap-2 font-semibold"><TriangleAlert className="size-4" />This member has programs that are not in good standing</p>
    <ul className="mt-2 list-disc space-y-1 pl-5">
      {standing.programs.map((program) => <li key={program.enrollmentId}>
        <span className="font-medium">{program.programName}</span>: {program.standing.toLowerCase()}{program.since ? ` since ${longDate(program.since)}` : ""}{program.amountDue ? ` · ${formatPeso(program.amountDue)} due` : ""}
      </li>)}
    </ul>
    <p className="mt-2">Confirm with the member before adding a new program. Suspended accounts need a Waiver payment in Collections.</p>
  </div>;
}

/**
 * Fills the form from the member on record. A blank on record keeps what the encoder already typed; everything the
 * record has replaces it, and the encoder can still edit it before saving.
 */
function fillFromRecord<T>(current: T, record: T): T {
  if (record === null || record === undefined) return current;
  if (typeof record === "string") return (record.trim() ? record : current) as T;
  if (typeof record === "object" && !Array.isArray(record)) {
    const typed = (current ?? {}) as Record<string, unknown>, stored = record as Record<string, unknown>;
    return Object.fromEntries([...new Set([...Object.keys(typed), ...Object.keys(stored)])].map((key) => [key, fillFromRecord(typed[key], stored[key])])) as T;
  }
  return record;
}
