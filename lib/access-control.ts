export type AccessContext = {
  roleNames: string[];
  permissions: {
    manageUsers: boolean;
    manageAttendance: boolean;
    viewAttendanceReports: boolean;
  };
  /** Pages configured in Roles → Page access, keyed by lowercase role name. Absent means the role uses its defaults. */
  rolePages?: Record<string, string[]>;
  /** In a sidebar workspace, the user's real roles: a page must be allowed by both (lib/workspace-session.ts). */
  realAccess?: AccessContext;
};

// Default page access for roles whose page access has not been configured in the Roles sheet.
// New Sales, Collections and Reports are the Entry Clerk's daily operations, so no other role receives them by default.
const roleRoutes: Record<string, string[]> = {
  administrator: ["*"],
  admin: ["*"],
  // The executive workspace is the analytics dashboard, Company Reports, Report Review, MAM, Statements of Account, Members, and attendance; it does not receive the shared employee pages.
  ceo: ["/", "/company-reports", "/admin-reports", "/mas-report", "/mam", "/soa", "/members", "/search-records", "/attendance-tracking", "/attendance", "/settings"],
  president: ["/", "/company-reports", "/admin-reports", "/mas-report", "/mam", "/soa", "/members", "/search-records", "/attendance-tracking", "/attendance", "/settings"],
  "hr officer": ["/", "/todays-entries", "/audit", "/dropouts", "/employees", "/branches", "/attendance", "/attendance-reviews", "/attendance-tracking", "/leave-requests", "/leave-approvals", "/incident-reports", "/settings"],
  hr: ["/", "/todays-entries", "/audit", "/dropouts", "/employees", "/branches", "/attendance", "/attendance-reviews", "/attendance-tracking", "/leave-requests", "/leave-approvals", "/incident-reports", "/settings"],
  finance: ["/", "/audit", "/members", "/search-records", "/fully-paid", "/clearing", "/remittances", "/mam", "/programs", "/expenses", "/cash-transactions", "/vendor-payables", "/commissions", "/payroll", "/fidelity", "/history", "/inventory", "/deceased-members", "/incident-reports", "/columnar", "/attendance", "/attendance-tracking", "/leave-requests", "/settings"],
  "entry clerk": ["/", "/todays-entries", "/clearing", "/my-entries", "/new-sales", "/members", "/search-records", "/dropouts", "/collections", "/remittances", "/attendance", "/leave-requests", "/reports", "/columnar", "/inventory", "/deceased-members", "/incident-reports", "/settings"],
  // IT builds and runs the system: accounts, roles, configuration, and the audit trail.
  "it clerk": ["/", "/user-accounts", "/roles", "/employees", "/branches", "/programs", "/master-data", "/history", "/entry-corrections", "/member-corrections", "/dropouts", "/search-records", "/fully-paid", "/incident-reports", "/settings"],
  it: ["/", "/user-accounts", "/roles", "/employees", "/branches", "/programs", "/master-data", "/history", "/entry-corrections", "/member-corrections", "/dropouts", "/search-records", "/fully-paid", "/incident-reports", "/settings"],
  mas: ["/", "/mas-sales", "/mas-collections", "/members", "/remittances", "/mam", "/fidelity", "/attendance", "/leave-requests", "/master-data", "/settings"],
  // A Collector submits the collections of the MAS whose members they collected (Submit Collections, November 3, 2026),
  // and their own New Sales (owner, November 4, 2026), also from their MAS workspace, which needs the page here too.
  collector: ["/", "/mas-sales", "/mas-collections", "/members", "/remittances", "/mam", "/fidelity", "/attendance", "/leave-requests", "/master-data", "/settings"],
  // MAS-Officer (owner, November 16, 2026): a MAS who also heads the MAS of a branch; the MAS pages plus MAS Report.
  "mas-officer": ["/", "/mas-sales", "/mas-collections", "/members", "/remittances", "/mam", "/fidelity", "/attendance", "/leave-requests", "/master-data", "/mas-report", "/settings"],
};
roleRoutes["mas officer"] = roleRoutes["mas-officer"];

// Every signed-in employee's shared workspace, added to roles that still use default access.
const employeeRoutes = ["/programs", "/branches", "/master-data", "/members", "/mam", "/fidelity", "/attendance", "/leave-requests"];
export const executiveRoles = ["ceo", "president"];
// Always reachable so nobody is locked out of their dashboard or password change, nor kept from seeing a Notice to
// Explain issued to them (My Notices shows only their own).
const alwaysAllowed = ["/", "/settings", "/my-notices", "/updates"];

export const normalizeRoleName = (role: string) => role.trim().toLowerCase();
export const isAdministratorRole = (role: string) => ["administrator", "admin"].includes(normalizeRoleName(role));
export const itRoles = ["it clerk", "it"];
export const hrRoles = ["hr officer", "hr"];
/**
 * Roles named after Finance, such as "Finance-Auditor" (owner, October 15, 2026), use the Finance workspace and
 * dashboard and may read what Finance reads; changing money (payroll, Fidelity payouts) stays with Finance itself.
 */
export const isFinanceFamilyRole = (role: string) => { const name = normalizeRoleName(role); return name === "finance" || /^finance[\s-]/.test(name); };

/**
 * Who sees every employee's Fidelity (view only; paying out stays with Finance): Administrators, the CEO and President,
 * Finance roles, and Entry Clerks (owner, November 24, 2026). Everyone else has only My Fidelity (/fidelity/me). The
 * page, the API and the sidebar all ask here. A tick of Fidelity in Roles does not grant it: every employee has that
 * page by default (for My Fidelity) and the Roles editor pre-fills it, so the tick was on for MAS, Entry Clerk and IT
 * Clerk without anyone choosing it, and it let them load everyone's Fidelity from the API.
 */
export const canMonitorFidelity = (context: Pick<AccessContext, "roleNames">) =>
  context.roleNames.some((role) => { const name = normalizeRoleName(role); return isAdministratorRole(role) || executiveRoles.includes(name) || isFinanceFamilyRole(role) || name === "entry clerk"; });
/**
 * Inventory (owner, November 26, 2026): each Entry Clerk lists their own; Administrators and Finance roles see every
 * clerk's (view only). These roles always have the page, even when their pages were configured in Roles before it
 * existed; anyone else needs it ticked in Roles and then keeps a list of their own (lib/inventory.ts).
 */
export const canOverseeInventory = (context: Pick<AccessContext, "roleNames">) => context.roleNames.some((role) => isAdministratorRole(role) || isFinanceFamilyRole(role));
export const keepsInventory = (context: Pick<AccessContext, "roleNames">) => canOverseeInventory(context) || context.roleNames.some((role) => normalizeRoleName(role) === "entry clerk");
/**
 * Deceased Members (owner, November 26, 2026): Entry Clerks encode them; Administrators and Finance roles see every
 * record (view only). Like Inventory, these roles always have the page; anyone else needs it ticked in Roles and then
 * encodes records of their own (lib/deceased-members.ts).
 */
export const canOverseeDeceased = canOverseeInventory;
export const keepsDeceasedRecords = keepsInventory;
/**
 * Incident Reports (owner, December 4, 2026): Entry Clerks report what happened in their branch office (something
 * broken, an outage, a theft, an accident); Administrators, HR, Finance and IT handle every report (Open, In progress,
 * Resolved). These roles always have the page, even when their pages were configured in Roles before it existed; anyone
 * else needs it ticked in Roles and then files reports of their own (lib/incident-reports.ts).
 */
export const canHandleIncidents = (context: Pick<AccessContext, "roleNames">) => context.roleNames.some((role) => {
  const name = normalizeRoleName(role);
  return isAdministratorRole(role) || isFinanceFamilyRole(role) || hrRoles.includes(name) || itRoles.includes(name);
});
/**
 * Columnar (owner, December 4, 2026): New Sales and Collections by remittance date, grouped by MAS. Entry Clerks see
 * every entry of their branches; Administrators and Finance roles every branch (lib/columnar.ts). These roles always have
 * the page, even when their pages were configured in Roles before it existed.
 */
export const columnarEveryBranch = (context: Pick<AccessContext, "roleNames">) => context.roleNames.some((role) => isAdministratorRole(role) || isFinanceFamilyRole(role));
export const keepsColumnar = (context: Pick<AccessContext, "roleNames">) => columnarEveryBranch(context) || context.roleNames.some((role) => normalizeRoleName(role) === "entry clerk");
export const keepsIncidentReports = (context: Pick<AccessContext, "roleNames">) => canHandleIncidents(context) || context.roleNames.some((role) => normalizeRoleName(role) === "entry clerk");
/** MAS-Officer, written "MAS-Officer" or "MAS Officer" (owner, November 16, 2026). */
export const isMasOfficerRole = (role: string) => /^mas[\s-]+officer$/.test(normalizeRoleName(role));
/** A MAS, including a MAS-Officer: sells, collects and has members like any MAS. */
export const isMasFamilyRole = (role: string) => normalizeRoleName(role) === "mas" || isMasOfficerRole(role);
/**
 * MAS Report branches (owner, November 16, 2026): a MAS-Officer is kept to the branches where they are officer unless
 * they also hold a role that oversees every branch; someone without MAS-Officer reached the page through such a role or
 * a page grant in Roles, and sees every branch (lib/mas-report.ts).
 */
export function masReportSeesEveryBranch(roleNames: string[]) {
  const oversees = roleNames.some((role) => {
    const name = normalizeRoleName(role);
    return isAdministratorRole(name) || executiveRoles.includes(name) || isFinanceFamilyRole(name) || hrRoles.includes(name) || itRoles.includes(name);
  });
  return oversees || !roleNames.some(isMasOfficerRole);
}
export const hasRole = (context: Pick<AccessContext, "roleNames">, names: string[]) => context.roleNames.some((role) => names.includes(normalizeRoleName(role)) || isAdministratorRole(role));

/**
 * Job-specific management rights. `manage_users` still grants all of them, but it also approves remittances and voids
 * finance records, so IT and HR receive only the part of it their work needs.
 */
// Sign-in accounts, roles and the audit trail: IT's job.
export const canManageAccountsFor = (context: AccessContext) => context.permissions.manageUsers || hasRole(context, itRoles);
// The employee register: HR hires, IT sets up access.
export const canManageEmployeesFor = (context: AccessContext) => context.permissions.manageUsers || hasRole(context, [...itRoles, ...hrRoles]);
// Branches, programs and incentive tiers: system configuration kept by IT.
export const canManageConfigurationFor = (context: AccessContext) => context.permissions.manageUsers || hasRole(context, itRoles);

// Entry Corrections (owner, October 15, 2026): fixing what an Entry Clerk typed wrong on a New Sale or Collection,
// remitted ones included, is IT's and the Administrators' job.
export const canCorrectEntriesFor = (context: AccessContext) => context.permissions.manageUsers || hasRole(context, itRoles);
/** In a correction, only an Administrator confirms that an OR number really has no letter (owner, October 28, 2026). */
export const canConfirmOrWithoutLetterFor = (context: Pick<AccessContext, "roleNames" | "permissions">) => context.permissions.manageUsers || context.roleNames.some(isAdministratorRole);

/** Pages a role receives when its page access has not been configured. Used to pre-fill the Roles editor. */
export function defaultRoutesForRole(role: string) {
  const name = normalizeRoleName(role), routes = roleRoutes[name] ?? [];
  if (routes.includes("*")) return ["*"];
  return [...new Set([...alwaysAllowed, ...routes, ...(executiveRoles.includes(name) ? [] : employeeRoutes)])];
}

/**
 * True when Roles → Page access ticks this page for one of the user's roles (Administrators have every page). Pages
 * every employee has by default (e.g. Fidelity, for My Fidelity) do not count, so a tick is a deliberate grant.
 */
export function pageTicked(context: Pick<AccessContext, "roleNames" | "rolePages">, pathname: string) {
  return context.roleNames.some((role) => isAdministratorRole(role) || (context.rolePages?.[normalizeRoleName(role)] ?? []).some((route) => routeMatches(pathname, route)));
}

function routeMatches(pathname: string, route: string) {
  return pathname === route || (route !== "/" && pathname.startsWith(`${route}/`));
}

export function routesForRole(role: string, context: Pick<AccessContext, "rolePages">) {
  const name = normalizeRoleName(role);
  // Administrators always keep every page so access can never be configured away from them.
  if (isAdministratorRole(name)) return ["*"];
  const configured = context.rolePages?.[name];
  return configured ? [...new Set([...alwaysAllowed, ...configured])] : defaultRoutesForRole(name);
}

export function accessibleRoutes(context: AccessContext) {
  const names = context.roleNames.map(normalizeRoleName).filter(Boolean);
  const perRole = names.map((role) => routesForRole(role, context));
  if (perRole.some((routes) => routes.includes("*"))) return ["*"];
  const routes = new Set([...alwaysAllowed, ...perRole.flat()]);
  // Action permissions need their pages; these match the APIs that accept each permission.
  if (context.permissions.manageUsers) ["/employees", "/user-accounts", "/roles", "/history", "/programs", "/branches"].forEach((route) => routes.add(route));
  if (context.permissions.manageAttendance) ["/attendance", "/attendance-reviews", "/attendance-tracking", "/leave-requests", "/leave-approvals"].forEach((route) => routes.add(route));
  if (context.permissions.viewAttendanceReports) ["/attendance-reviews", "/attendance-tracking"].forEach((route) => routes.add(route));
  // MAS Report for the CEO and President (owner, December 2, 2026), every branch (masReportSeesEveryBranch), even when
  // their pages were set in Roles before it was added.
  if (names.some((role) => executiveRoles.includes(role))) routes.add("/mas-report");
  return [...routes];
}

/**
 * An Entry Clerk's MAS workspace (the virtual MAS, lib/workspace-session.ts) has Submit New Sales and Submit Collections
 * (owner, November 28, 2026): an Entry Clerk also sells and collects as a MAS, though the Entry Clerk role itself has
 * neither page. Other roles' MAS workspace still opens only what their own role opens.
 */
const clerkMasPages = ["/mas-sales", "/mas-collections"];
const isEntryClerkVirtualMas = (context: AccessContext) => Boolean(context.realAccess)
  && context.roleNames.length === 1 && normalizeRoleName(context.roleNames[0]) === "mas"
  && !context.realAccess!.roleNames.some((role) => isMasFamilyRole(role) || normalizeRoleName(role) === "collector")
  && context.realAccess!.roleNames.some((role) => normalizeRoleName(role) === "entry clerk");

export function canAccessPath(context: AccessContext, pathname: string): boolean {
  const clerkAsMas = isEntryClerkVirtualMas(context) && clerkMasPages.some((route) => routeMatches(pathname, route));
  if (context.realAccess && !clerkAsMas && !canAccessPath(context.realAccess, pathname)) return false;
  if (routeMatches(pathname, "/inventory") && keepsInventory(context)) return true;
  if (routeMatches(pathname, "/deceased-members") && keepsDeceasedRecords(context)) return true;
  if (routeMatches(pathname, "/incident-reports") && keepsIncidentReports(context)) return true;
  if (routeMatches(pathname, "/columnar") && keepsColumnar(context)) return true;
  const routes = accessibleRoutes(context);
  return routes.includes("*") || routes.some((route) => routeMatches(pathname, route));
}

export type DashboardKind = "admin" | "executive" | "hr" | "finance" | "entry" | "it" | "mas" | "collector";

function kindOfRole(role: string): DashboardKind | null {
  const name = normalizeRoleName(role);
  if (isAdministratorRole(name)) return "admin";
  if (executiveRoles.includes(name)) return "executive";
  if (isFinanceFamilyRole(name)) return "finance";
  if (hrRoles.includes(name)) return "hr";
  if (itRoles.includes(name)) return "it";
  if (name === "entry clerk") return "entry";
  if (name === "collector") return "collector";
  // A MAS-Officer's dashboard is the MAS dashboard (their own members); MAS Report is its own page.
  if (isMasFamilyRole(name)) return "mas";
  return null;
}

/**
 * The dashboard for the workspace the user chose in the sidebar, when they really hold that role; otherwise their most
 * senior role. Every employee may also use the MAS workspace, except users whose only roles are executive.
 */
export function dashboardKind(user: Pick<AccessContext, "roleNames">, preferredRole = ""): DashboardKind {
  const roles = user.roleNames.map(normalizeRoleName);
  const preferred = normalizeRoleName(preferredRole);
  const executiveOnly = roles.length > 0 && roles.every((role) => executiveRoles.includes(role));
  if (preferred && (roles.includes(preferred) || (preferred === "mas" && !executiveOnly))) {
    const kind = kindOfRole(preferred);
    if (kind) return kind;
  }
  const order: DashboardKind[] = ["admin", "executive", "finance", "hr", "it", "entry", "collector", "mas"];
  const held = roles.map(kindOfRole).filter((kind): kind is DashboardKind => Boolean(kind));
  return order.find((kind) => held.includes(kind)) ?? "mas";
}
