// Pages an administrator can grant to a role in Roles → Page access. Dashboard and Settings are always allowed.
export const pageCatalog: Array<{ group: string; pages: Array<{ href: string; label: string }> }> = [
  { group: "Operations", pages: [
    { href: "/todays-entries", label: "Today's Entries" },
    { href: "/clearing", label: "Clearing (receipts checked; required before encoding)" },
    { href: "/my-entries", label: "My Entries (receipt photos)" },
    { href: "/new-sales", label: "New Sales" },
    { href: "/mas-sales", label: "Submit New Sales (MAS, reviewed by the branch clerk)" },
    { href: "/collections", label: "Collections" },
    { href: "/mas-collections", label: "Submit Collections (MAS, reviewed by the branch clerk)" },
    { href: "/remittances", label: "Remittances" },
    { href: "/mam", label: "MAM" },
  ] },
  { group: "Finance", pages: [
    { href: "/cash-transactions", label: "Cash Transactions" },
    { href: "/expenses", label: "Expenses" },
    { href: "/vendor-payables", label: "Vendor Payables" },
    { href: "/commissions", label: "Commissions" },
    { href: "/payroll", label: "Payroll" },
    { href: "/fidelity", label: "Fidelity" },
  ] },
  { group: "Reports", pages: [
    { href: "/reports", label: "Reports (own encoding, daily to yearly)" },
    { href: "/columnar", label: "Columnar (New Sales and Collections by remittance date, by MAS; Entry Clerks their branches, Administrators and Finance every branch)" },
    { href: "/company-reports", label: "Company Reports (every branch)" },
    { href: "/mas-report", label: "MAS Report (each MAS's New Sales and Collections in a branch; a MAS-Officer sees the branches they are officer of)" },
    { href: "/soa", label: "Statement of Account" },
    { href: "/audit", label: "Audits" },
    { href: "/admin-reports", label: "Report Review" },
    { href: "/history", label: "Audit Log" },
    { href: "/exceptions", label: "Exceptions (administrators)" },
  ] },
  { group: "Inventory", pages: [
    { href: "/inventory", label: "Inventory (own list; Administrators and Finance see every clerk's; Entry Clerks and Finance always have it)" },
  ] },
  { group: "Deceased Members", pages: [
    { href: "/deceased-members", label: "Deceased Members (encode own records; Administrators and Finance see every record; Entry Clerks and Finance always have it)" },
  ] },
  { group: "Incident Reports", pages: [
    { href: "/incident-reports", label: "Incident Reports (report incidents in own branch; Administrators, HR, Finance and IT handle every report; they and Entry Clerks always have it)" },
  ] },
  { group: "People", pages: [
    { href: "/employees", label: "Employees" },
    { href: "/attendance", label: "My Attendance" },
    { href: "/attendance-reviews", label: "Attendance Review" },
    { href: "/attendance-tracking", label: "Attendance Tracking" },
    { href: "/leave-requests", label: "Leave Requests" },
    { href: "/leave-approvals", label: "Leave Approvals" },
  ] },
  { group: "Master Data", pages: [
    { href: "/members", label: "Members" },
    { href: "/programs", label: "Programs" },
    { href: "/branches", label: "Branches" },
    { href: "/master-data", label: "Master Data" },
  ] },
  { group: "Administration", pages: [
    { href: "/user-accounts", label: "User Accounts" },
    { href: "/roles", label: "Roles" },
    { href: "/entry-corrections", label: "Edit / Corrections (edit entries, move members between MAS and programs)" },
    { href: "/dropouts", label: "Dropouts (clerk requests dropping a member's program; Administrators, HR and IT approve)" },
    { href: "/search-records", label: "Search Records (OR number, dates, contact, member, program; filters combined)" },
    { href: "/member-corrections", label: "Member Corrections (fix coverage, move receipts, merge, split, insert missing receipts and New Sales)" },
    { href: "/fully-paid", label: "Fully Paid (fully paid accounts, certificates and their release)" },
  ] },
];

export const pageCatalogRoutes = pageCatalog.flatMap((group) => group.pages.map((page) => page.href));
