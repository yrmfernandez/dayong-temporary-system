import {
  Award, BadgeCheck, BarChart3, Building2, CalendarCheck, CalendarClock, ChartNoAxesColumnIncreasing, ClipboardCheck,
  ClipboardList, CreditCard, FilePen, UserRoundCog, FileWarning, Database, FilePlus2, FileSearch, FileText, HandCoins, History,
  LayoutDashboard, Banknote, Boxes, Columns3, Flower2, Megaphone, Siren, SearchCheck, UserMinus, Camera, PiggyBank, Receipt, ReceiptText, ScrollText, TriangleAlert, ShieldCheck, UserCog, Users, Wallet,
  type LucideIcon,
} from "lucide-react";

import { canAccessPath, canMonitorFidelity, isAdministratorRole, isFinanceFamilyRole, keepsColumnar, keepsDeceasedRecords, keepsIncidentReports, keepsInventory, type AccessContext } from "@/lib/access-control";

export type NavItem = { name: string; href: string; icon: LucideIcon; children?: NavItem[] };
export type NavSection = { title: string; items: NavItem[] };

// Every page appears here once so labels and icons stay consistent across role workspaces.
const page = {
  dashboard: { name: "Dashboard", href: "/", icon: LayoutDashboard },
  newSales: { name: "New Sales", href: "/new-sales", icon: FilePlus2 },
  // A MAS submits sale cards here; an Entry Clerk of the branch reviews and saves them (lib/sale-submissions.ts).
  masSales: { name: "Submit New Sales", href: "/mas-sales", icon: FilePlus2 },
  // A MAS submits the members they collected from; an Entry Clerk of the branch reviews and saves them (lib/collection-submissions.ts).
  masCollections: { name: "Submit Collections", href: "/mas-collections", icon: Receipt },
  collections: { name: "Collections", href: "/collections", icon: Receipt },
  remittances: { name: "Remittances", href: "/remittances", icon: Wallet },
  mam: { name: "MAM", href: "/mam", icon: BarChart3 },
  expenses: { name: "Expenses", href: "/expenses", icon: CreditCard },
  cash: { name: "Cash Transactions", href: "/cash-transactions", icon: HandCoins },
  payables: { name: "Vendor Payables", href: "/vendor-payables", icon: FileText },
  commissions: { name: "Commissions", href: "/commissions", icon: CreditCard },
  payroll: { name: "Payroll", href: "/payroll", icon: Banknote },
  fidelity: { name: "Fidelity", href: "/fidelity", icon: PiggyBank },
  myFidelity: { name: "My Fidelity", href: "/fidelity/me", icon: PiggyBank },
  // Daily, Weekly, Monthly and Yearly are tabs on the Reports page.
  reports: { name: "Reports", href: "/reports", icon: ChartNoAxesColumnIncreasing },
  // Every branch's figures for a period (app/company-reports/page.tsx); Reports is the user's own encoding report.
  companyReports: { name: "Company Reports", href: "/company-reports", icon: BarChart3 },
  userReports: { name: "Report Review", href: "/admin-reports", icon: FileSearch },
  soa: { name: "Statement of Account", href: "/soa", icon: ScrollText },
  dailyAudit: { name: "Audits", href: "/audit", icon: ClipboardCheck },
  members: { name: "Members", href: "/members", icon: Users },
  myMembers: { name: "My Members", href: "/members", icon: Users },
  employees: { name: "Employees", href: "/employees", icon: Users },
  attendanceReview: { name: "Attendance Review", href: "/attendance-reviews", icon: ClipboardCheck },
  attendanceTracking: { name: "Attendance Tracking", href: "/attendance-tracking", icon: CalendarClock },
  leaveApprovals: { name: "Leave Approvals", href: "/leave-approvals", icon: CalendarCheck },
  attendance: { name: "My Attendance", href: "/attendance", icon: CalendarCheck },
  leaveRequests: { name: "Leave Requests", href: "/leave-requests", icon: ClipboardList },
  // Every employee's own Notices to Explain (lib/nte.ts).
  myNotices: { name: "My Notices", href: "/my-notices", icon: FileWarning },
  programs: { name: "Programs", href: "/programs", icon: Database },
  branches: { name: "Branches", href: "/branches", icon: Building2 },
  masterData: { name: "Master Data", href: "/master-data", icon: Database },
  userAccounts: { name: "User Accounts", href: "/user-accounts", icon: UserCog },
  roles: { name: "Roles", href: "/roles", icon: ShieldCheck },
  auditLog: { name: "Audit Log", href: "/history", icon: History },
  // Edit / Corrections: IT and Administrators edit New Sales and Collections (remitted too) and move members between
  // MAS and programs (app/entry-corrections/page.tsx).
  entryCorrections: { name: "Edit / Corrections", href: "/entry-corrections", icon: FilePen },
  // Member Corrections: IT and Administrators fix coverage, move receipts, merge, split and insert missing receipts and New Sales (app/member-corrections).
  memberCorrections: { name: "Member Corrections", href: "/member-corrections", icon: UserRoundCog },
  // A clerk asks to drop a member's program; Administrators, HR and IT approve (lib/dropouts.ts).
  dropouts: { name: "Dropouts", href: "/dropouts", icon: UserMinus },
  // Any record by OR number, dates, contact, member or program, with filters combined (lib/record-search.ts).
  searchRecords: { name: "Search Records", href: "/search-records", icon: SearchCheck },
  // Fully Paid accounts and their certificates (owner, October 27, 2026; app/fully-paid).
  fullyPaid: { name: "Fully Paid", href: "/fully-paid", icon: Award },
  todaysEntries: { name: "Today's Entries", href: "/todays-entries", icon: ReceiptText },
  exceptions: { name: "Exceptions", href: "/exceptions", icon: TriangleAlert },
  myEntries: { name: "My Entries", href: "/my-entries", icon: Camera },
  clearing: { name: "Clearing", href: "/clearing", icon: BadgeCheck },
  // What changed in the system, announced by IT, with a guide per update (lib/system-updates.ts, November 12, 2026).
  updates: { name: "System Updates", href: "/updates", icon: Megaphone },
  // A MAS-Officer's report of the MAS of their branch (owner, November 16, 2026; lib/mas-report.ts).
  masReport: { name: "MAS Report", href: "/mas-report", icon: ClipboardCheck },
  // Each Entry Clerk's inventory; Administrators and Finance see every clerk's (owner, November 26, 2026; lib/inventory.ts).
  inventory: { name: "Inventory", href: "/inventory", icon: Boxes },
  // Entry Clerks encode deceased members; Administrators and Finance see every record (owner, November 26, 2026; lib/deceased-members.ts).
  deceased: { name: "Deceased Members", href: "/deceased-members", icon: Flower2 },
  // Entry Clerks report incidents in their branch office; Administrators, HR, Finance and IT handle them (owner, December 4, 2026; lib/incident-reports.ts).
  incidents: { name: "Incident Reports", href: "/incident-reports", icon: Siren },
  // New Sales and Collections by remittance date, grouped by MAS, with each MAS's Fidelity (owner, December 4, 2026; lib/columnar.ts).
  columnar: { name: "Columnar", href: "/columnar", icon: Columns3 },
} satisfies Record<string, NavItem>;

/** The pages a System Update step can open: every page once, by name (lib/system-updates.ts). */
export function navPageChoices() {
  const seen = new Set<string>();
  return Object.values(page).filter((item) => !seen.has(item.href) && seen.add(item.href)).map((item) => ({ name: item.name, href: item.href }))
    .concat([{ name: "Settings", href: "/settings" }]).sort((a, b) => a.name.localeCompare(b.name));
}

// Personal self-service. MAS lists My Fidelity under My Portfolio instead.
const myHr: NavSection = { title: "My HR", items: [page.attendance, page.leaveRequests, page.myFidelity, page.myNotices, page.updates] };
const masHr: NavSection = { title: "My HR", items: [page.attendance, page.leaveRequests, page.myNotices, page.updates] };

/**
 * Sidebar workspace per role. Sections follow each role's daily workflow:
 * the work they do most often first, oversight next, reference lookups and
 * personal self-service last. Settings and Sign Out live in the sidebar footer.
 */
const workspaces: Record<string, NavSection[]> = {
  administrator: [
    { title: "Overview", items: [page.dashboard, page.todaysEntries, page.exceptions] },
    { title: "Operations", items: [page.clearing, page.newSales, page.masSales, page.collections, page.masCollections, page.myEntries, page.remittances, page.mam] },
    { title: "Finance", items: [page.cash, page.expenses, page.payables, page.commissions, page.payroll, page.fidelity] },
    { title: "Reports", items: [page.reports, page.columnar, page.companyReports, page.masReport, page.soa, page.dailyAudit, page.userReports] },
    { title: "People", items: [page.employees, page.attendanceReview, page.attendanceTracking, page.leaveApprovals] },
    { title: "Master Data", items: [page.members, page.searchRecords, page.dropouts, page.fullyPaid, page.deceased, page.programs, page.branches] },
    { title: "Administration", items: [page.userAccounts, page.roles, page.auditLog, page.entryCorrections, page.memberCorrections] },
    { title: "Inventory", items: [page.inventory] },
    { title: "Incidents", items: [page.incidents] },
    myHr,
  ],
  executive: [
    { title: "Overview", items: [page.dashboard] },
    { title: "Reports", items: [page.companyReports, page.userReports, page.masReport, page.mam, page.soa] },
    { title: "Directory", items: [page.members, page.searchRecords] },
    { title: "People", items: [page.attendanceTracking] },
    { title: "My HR", items: [page.attendance, page.myNotices, page.updates] },
  ],
  finance: [
    { title: "Overview", items: [page.dashboard] },
    { title: "Cash", items: [page.clearing, page.remittances, page.cash] },
    { title: "Payables", items: [page.payroll, page.commissions, page.expenses, page.payables] },
    { title: "Monitoring", items: [page.mam, page.columnar, page.fidelity, page.dailyAudit, page.attendanceTracking, page.auditLog] },
    { title: "Directory", items: [page.members, page.searchRecords, page.fullyPaid, page.deceased, page.programs] },
    { title: "Inventory", items: [page.inventory] },
    { title: "Incidents", items: [page.incidents] },
    myHr,
  ],
  "entry clerk": [
    { title: "Overview", items: [page.dashboard, page.todaysEntries] },
    { title: "Encoding", items: [page.clearing, page.newSales, page.collections, page.myEntries, page.remittances] },
    // Fidelity: everyone's, view only (owner, November 24, 2026); their own stays under My HR as My Fidelity.
    { title: "Reports", items: [page.reports, page.columnar, page.fidelity] },
    { title: "Members", items: [page.members, page.searchRecords, page.dropouts, page.deceased] },
    { title: "Inventory", items: [page.inventory] },
    { title: "Incidents", items: [page.incidents] },
    { title: "Lookup", items: [page.programs, page.branches] },
    myHr,
  ],
  hr: [
    { title: "Overview", items: [page.dashboard, page.todaysEntries] },
    { title: "People", items: [page.employees, page.attendanceReview, page.attendanceTracking, page.leaveApprovals] },
    { title: "Audit", items: [page.dailyAudit, page.dropouts] },
    { title: "Incidents", items: [page.incidents] },
    { title: "Directory", items: [page.branches] },
    myHr,
  ],
  // IT runs the system: its dashboard is system health, then access control, configuration, and the audit trail.
  it: [
    // IT writes and announces System Updates (lib/system-updates.ts).
    { title: "System", items: [{ ...page.dashboard, name: "System Health" }, page.updates] },
    { title: "Access Control", items: [page.userAccounts, page.roles, page.employees] },
    { title: "Configuration", items: [page.branches, page.programs, page.masterData] },
    { title: "Monitoring", items: [page.auditLog, page.entryCorrections, page.memberCorrections, page.dropouts, page.searchRecords, page.fullyPaid] },
    { title: "Incidents", items: [page.incidents] },
    { ...myHr, items: myHr.items.filter((item) => item.href !== "/updates") },
  ],
  mas: [
    { title: "Overview", items: [page.dashboard] },
    { title: "My Portfolio", items: [page.masSales, page.masCollections, page.myMembers, page.mam, page.myFidelity] },
    { title: "Reference", items: [page.programs, page.branches, page.masterData] },
    masHr,
  ],
};
// MAS-Officer (owner, November 16, 2026): the MAS workspace, with the report of their branch's MAS.
workspaces["mas officer"] = [
  ...workspaces.mas.slice(0, 2),
  { title: "Officer", items: [page.masReport] },
  ...workspaces.mas.slice(2),
];

const roleAliases: Record<string, string> = {
  administrator: "administrator", admin: "administrator",
  ceo: "executive", president: "executive",
  finance: "finance",
  "entry clerk": "entry clerk",
  "hr officer": "hr", hr: "hr",
  "it clerk": "it", it: "it",
  mas: "mas",
  "mas-officer": "mas officer", "mas officer": "mas officer",
};

export const normalizeRole = (role: string) => role.trim().toLowerCase();

/** The role's own workspace; Finance-named roles (e.g. Finance-Auditor) share Finance's. Null for other custom roles. */
function knownWorkspace(role: string) {
  const name = normalizeRole(role);
  const alias = roleAliases[name] ?? (isFinanceFamilyRole(name) ? "finance" : "");
  return alias ? workspaces[alias] : null;
}

export function workspaceFor(role: string) {
  return knownWorkspace(role) ?? workspaces.mas;
}

export const routeMatches = (pathname: string, href: string) => pathname === href || (href !== "/" && pathname.startsWith(`${href}/`));

// Reversed so the first (generic) label wins where two entries share a route, e.g. Members / My Members.
const pagesByHref = new Map<string, NavItem>(Object.values(page).reverse().map((item) => [item.href, item]));

// The administrator workspace lists every page, so its sections say where each page belongs.
const adminSections = workspaces.administrator;
const adminSectionOf = (href: string) => adminSections.find((section) => section.items.some((item) => item.href === href));

/**
 * Places a page granted outside the role's usual workspace where it belongs: in the role's section that already holds
 * related pages (Programs joins Members in "Directory"), else the role's section of the same name, else a new section
 * named as in the administrator workspace, before My HR. Only pages no workspace lists fall back to "More".
 */
function placeGrantedPage(sections: NavSection[], item: NavItem) {
  const home = adminSectionOf(item.href);
  const related = new Set(home?.items.map((sibling) => sibling.href) ?? []);
  const title = home?.title ?? "More";
  const target = sections.find((section) => section.items.some((existing) => related.has(existing.href)))
    ?? sections.find((section) => section.title === title);
  if (target) { target.items.push(item); return; }
  const personal = sections.findIndex((section) => section.title === "My HR");
  sections.splice(personal >= 0 && title !== "My HR" ? personal : sections.length, 0, { title, items: [item] });
}

/**
 * The active role's workspace, minus any page the server would refuse for this session.
 * When an administrator configured the role's page access, only those pages show, and granted
 * pages outside the role's usual workspace join the section where they belong.
 */
export function visibleNavigation(role: string, access: AccessContext): NavSection[] {
  const configured = isAdministratorRole(role) ? undefined : access.rolePages?.[normalizeRole(role)];
  // Inventory stays for Entry Clerks, Finance and Administrators even when their pages were configured before it existed.
  // My Notices always shows (November 28, 2026): every employee may open their own Notices to Explain (alwaysAllowed in
  // lib/access-control.ts), but roles whose pages were saved in Roles without it ticked (Entry Clerk, Finance, MAS and
  // most others on production) lost it from the sidebar.
  const inRole = (href: string) => !configured || href === "/" || href === "/updates" || href === "/my-notices" || (href === "/inventory" && keepsInventory(access)) || (href === "/deceased-members" && keepsDeceasedRecords(access)) || (href === "/incident-reports" && keepsIncidentReports(access)) || (href === "/columnar" && keepsColumnar(access)) || configured.some((route) => routeMatches(href, route));
  // Fidelity (everyone's) only for those who monitor it: for the rest, the Fidelity page every employee has by default
  // only opens My Fidelity, so a Fidelity item in their menu led there (November 24, 2026).
  const allowed = (item: NavItem) => canAccessPath(access, item.href) && inRole(item.href) && (item.href !== "/fidelity" || canMonitorFidelity(access));
  // A custom role with its pages ticked in Roles (e.g. an auditor role) gets them grouped as in the administrator
  // workspace, not squeezed into the MAS layout (owner, October 15, 2026).
  const base = knownWorkspace(role) ?? (configured ? adminSections : workspaces.mas);
  const sections = base
    .map((section) => ({
      ...section,
      items: section.items.filter(allowed).map((item) => item.children ? { ...item, children: item.children.filter(allowed) } : item),
    }))
    .filter((section) => section.items.length);
  if (!configured) return sections;
  const shown = new Set(sections.flatMap((section) => section.items.map((item) => item.href)));
  const extra = configured.filter((href) => !shown.has(href) && href !== "/settings").map((href) => pagesByHref.get(href)).filter((item): item is NavItem => Boolean(item) && allowed(item!));
  const placed = sections.map((section) => ({ ...section, items: [...section.items] }));
  for (const item of extra) placeGrantedPage(placed, item);
  return placed;
}

export function isInWorkspace(role: string, pathname: string, access?: AccessContext) {
  if (pathname === "/settings") return true;
  const sections = access ? visibleNavigation(role, access) : workspaceFor(role);
  return sections.some((section) => section.items.some((item) => routeMatches(pathname, item.href)));
}

/** Section and page labels for the top bar breadcrumb. */
export function locatePage(pathname: string, sections: NavSection[]) {
  if (pathname === "/settings") return { section: "Account", title: "Settings" };
  const active = activeHref(pathname, sections);
  for (const section of sections) {
    for (const item of section.items) {
      const child = item.children?.find((entry) => entry.href === active);
      if (child) return { section: item.name, title: `${child.name} Report` };
      if (item.href === active) return { section: section.title, title: item.name };
    }
  }
  return { section: "Dayong", title: "Workspace" };
}

/** The most specific nav href for this path, so /fidelity/me highlights My Fidelity, not Fidelity. */
export function activeHref(pathname: string, sections: NavSection[]) {
  const hrefs = sections.flatMap((section) => section.items.flatMap((item) => [item.href, ...(item.children ?? []).map((child) => child.href)]));
  return hrefs
    .filter((href) => href === "/" ? pathname === "/" : routeMatches(pathname, href))
    .sort((a, b) => b.length - a.length)[0] ?? "";
}
