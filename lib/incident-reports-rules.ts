import { DECEASED_FILE_ACCEPT, DECEASED_FILE_TYPES, MAX_DECEASED_FILE_BYTES } from "@/lib/deceased-members-rules";

/**
 * Incident Reports (owner, December 4, 2026): the lists and limits shared by the page and the server
 * (lib/incident-reports.ts). Labels are saved as written here; "Other" is saved with its typed text.
 */
export const INCIDENT_CATEGORIES = [
  "Broken or damaged equipment",
  "Building or facility damage",
  "Power, water or internet outage",
  "Theft or loss",
  "Accident or injury",
  "Security (break-in, threat)",
  "Member or customer complaint",
  "Staff conduct",
  "Fire, flood or storm",
  "Other",
] as const;

/** How serious it is: Minor (can wait), Major (affects the work), Urgent (needs action today). */
export const INCIDENT_SEVERITIES = ["Minor", "Major", "Urgent"] as const;
export type IncidentSeverity = (typeof INCIDENT_SEVERITIES)[number];
export const INCIDENT_SEVERITY_HINTS: Record<IncidentSeverity, string> = {
  Minor: "Can wait; work goes on",
  Major: "Affects the work of the office",
  Urgent: "Needs action today (danger, office cannot open)",
};

/** Open, then In progress, then Resolved (owner, December 4, 2026). Moved by Administrators, HR, Finance and IT. */
export const INCIDENT_PROGRESS = ["Open", "In progress", "Resolved"] as const;
export type IncidentProgress = (typeof INCIDENT_PROGRESS)[number];

/** Files: the same kinds and 4 MB limit as Deceased Members (Vercel's request limit is 4.5 MB); up to 20 a report. */
export const INCIDENT_FILE_TYPES = DECEASED_FILE_TYPES;
export const INCIDENT_FILE_ACCEPT = DECEASED_FILE_ACCEPT;
export const MAX_INCIDENT_FILE_BYTES = MAX_DECEASED_FILE_BYTES;
export const MAX_INCIDENT_FILES = 20;

export type IncidentFile = { id: string; name: string; type: string; size: number; uploadedAt: string; uploadedBy: string; uploadedById: string };
export type IncidentNote = { id: string; body: string; progressTo: IncidentProgress | ""; byHandler: boolean; by: string; at: string };

export type IncidentReport = {
  id: string; employeeId: string; employeeName: string; branch: string;
  category: string; categoryOther: string; severity: IncidentSeverity; title: string;
  occurredOn: string; occurredTime: string; location: string; description: string;
  peopleInvolved: string; actionTaken: string; estimatedCost: number | null;
  progress: IncidentProgress; resolution: string; handledBy: string; handledAt: string; resolvedAt: string;
  /** A handler changed or wrote on it after the clerk last opened it. */
  unseenUpdate: boolean;
  status: "Active" | "Removed"; removedReason: string; removedAt: string; addedAt: string; updatedAt: string;
  files: IncidentFile[]; notes: IncidentNote[];
};

/** The category in words: the label, or what was typed for Other. */
export const categoryLabel = (report: Pick<IncidentReport, "category" | "categoryOther">) =>
  report.category === "Other" ? report.categoryOther || "Other" : report.category;
