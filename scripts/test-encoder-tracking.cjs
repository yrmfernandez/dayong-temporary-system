const assert = require('node:assert/strict');
const { before, beforeEach, test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

// Execute the actual TS routes/data helpers with an in-memory Sheets transport.
// No credentials, network calls, or production rows are used by these tests.
process.env.AUTH_SECRET ||= 'test-secret-for-session-tokens-only';
// Modules that moved to PostgreSQL run against PGlite: a real PostgreSQL inside this process, built from the same
// migration files as Supabase and emptied before every test. No network and no staging data.
let pglite;
before(async () => {
  const { PGlite } = require('@electric-sql/pglite');
  const { drizzle } = require('drizzle-orm/pglite');
  const { migrate } = require('drizzle-orm/pglite/migrator');
  // pg_trgm: Search Records keeps each collection's text in search.collection_text with a trigram index (migration 0050).
  const { pg_trgm } = require('@electric-sql/pglite/contrib/pg_trgm');
  pglite = new PGlite({ extensions: { pg_trgm } });
  const db = drizzle(pglite);
  await migrate(db, { migrationsFolder: path.resolve('db/migrations') });
  globalThis.dayongTestDb = db;
  // Tests about other rules treat every MAS as cleared; the Clearing test below switches this off (lib/clearing.ts).
  globalThis.dayongClearingNotRequired = true;
  // Receipt photo files: an in-memory stand-in for Supabase Storage.
  globalThis.dayongTestStorage = new Map();
});
beforeEach(async () => {
  const { rows } = await pglite.query("select string_agg(format('%I', tablename), ', ') as names from pg_tables where schemaname = 'public'");
  await pglite.exec(`truncate ${rows[0].names} restart identity cascade`);
  await pglite.exec('truncate search.collection_text');
  globalThis.dayongTestStorage.clear();
});
/**
 * The signed-in clerk of harness() as an employee, as on production: from December 1, 2026 a bank or e-wallet batch
 * records a Bank Deposits row, which must point to an employee. For tests that save such a batch.
 */
const seedClerk = () => seed('employees', [{ employee_id: 'DPE-0001', full_name: '=encoder' }], { skipExisting: true });
/** A cash count confirmed by Finance: from December 1, 2026 a report's audit is saved or approved only after one (lib/daily-audit.ts). */
const seedConfirmedCount = (employeeId = 'DPE-0001', branch = 'BR-1', date = '2026-12-01') => seed('cash_counts', [{ count_id: `CNT-${employeeId}-${branch}`, employee_id: employeeId, branch, count_date: date, amount: 0, status: 'Confirmed' }], { skipExisting: true });
/** Inserts rows (objects keyed by column name) into a database table. */
async function seed(table, rows, { skipExisting = false } = {}) {
  for (const row of rows) {
    const columns = Object.keys(row);
    const values = columns.map((column) => row[column] !== null && typeof row[column] === 'object' ? JSON.stringify(row[column]) : row[column]);
    await pglite.query(`insert into "${table}" (${columns.map((column) => `"${column}"`).join(', ')}) values (${columns.map((_, index) => `$${index + 1}`).join(', ')})${skipExisting ? ' on conflict do nothing' : ''}`, values);
  }
}
/** Programs and the accountable employee a New Sale links to in the database (the sheets still list them for the form). */
async function seedSaleLinks(programs = [['DP-1', 'Program']], employee = ['DPE-0002', 'MAS']) {
  await seed('programs', programs.map(([program_id, program_name]) => ({ program_id, program_name, base_pay: 350 })), { skipExisting: true });
  await seed('employees', [{ employee_id: employee[0], full_name: employee[1] }], { skipExisting: true });
}
const count = async (table) => (await query(`select count(*)::int as n from "${table}"`))[0].n;

/*
 * Master data (branches, employees and their branches, programs, incentive tiers, remittance methods) moved to the
 * database, but many tests describe it as sheet rows (h.rows). Before each route call the harness copies those rows
 * into PGlite: only rows that changed since the last copy, so a row the code itself saved or edited is never
 * overwritten, and rows a test removed from h.rows are removed. A link to an employee, branch or program a test never
 * set up gets a placeholder row, as the sheets had no such checks.
 */
const cell = (row, index) => { const value = row?.[index]; return value === undefined || value === null || String(value).trim() === '' ? null : typeof value === 'string' ? value.trim() : value; };
const flag = (value) => value === true || /^(true|yes|1)$/i.test(String(value ?? '').trim());
const number = (value) => { const parsed = Number(value); return value === null || value === undefined || String(value).trim() === '' || !Number.isFinite(parsed) ? null : parsed; };
const MASTER_TABS = [
  ['Branches', 'branches', 'branch_id', (r) => ({ branch_id: cell(r, 0), branch_name_code: cell(r, 1) ?? cell(r, 0), territory: cell(r, 2), barangay: cell(r, 3), city_municipality: cell(r, 4), province: cell(r, 5), country: cell(r, 6), postal_code: cell(r, 7), contact_number: cell(r, 8), email: cell(r, 9), status: r.length >= 13 ? (cell(r, 12) ?? 'active') : 'active' })],
  ['Employees', 'employees', 'employee_id', (r) => ({ employee_id: cell(r, 0), full_name: cell(r, 1) ?? cell(r, 0), primary_branch: cell(r, 2), operational_roles: cell(r, 3), employment_status: cell(r, 4), contact_number: cell(r, 5) === null ? null : String(cell(r, 5)), email: cell(r, 6) })],
  ['Programs', 'programs', 'program_id', (r) => ({ program_id: cell(r, 0), program_code: cell(r, 1) === null ? null : String(cell(r, 1)), program_name: cell(r, 2) ?? cell(r, 0), base_pay: number(r[3]), status: cell(r, 4), description: cell(r, 5), registration_fee_required: flag(r[10]), registration_amount: number(r[11]), pay_balance_total: number(r[12]), age_restricted: flag(r[13]), min_age: number(r[14]), max_age: number(r[15]), new_sale_incentive_type: cell(r, 16), new_sale_incentive_amount: number(r[17]), category_id: cell(r, 18), new_sale_amount_editable: flag(r[19]), collection_amount_editable: flag(r[20]) })],
  ['Employee Branches', 'employee_branches', 'assignment_id', (r) => ({ assignment_id: cell(r, 0), employee_id: cell(r, 1), branch_id: cell(r, 2), clerk_duty: r[3] !== 'mas only', mas_duty: r[3] !== 'clerk only' })],
  ['Program Incentives', 'program_incentives', 'incentive_id', (r) => ({ incentive_id: cell(r, 0), program_id: cell(r, 1), role: cell(r, 2), from_month: number(r[3]), to_month: number(r[4]), incentive_type: cell(r, 5), mark_up: number(r[6]), incentive_amount: number(r[7]), branch_id: cell(r, 12) })],
  ['Receipt Photos', 'receipt_photos', 'photo_id', (r) => ({ photo_id: cell(r, 0), entry_ids: cell(r, 1) ?? '', mime_type: 'image/webp', storage_path: `test/${cell(r, 0)}.webp` })],
  ['Remittance Methods', 'remittance_methods', 'remittance_method_id', (r) => ({ remittance_method_id: cell(r, 0), method_name: cell(r, 1), is_cash: flag(r[2]), requires_reference: flag(r[3]), status: cell(r, 4) })],
];
async function upsert(table, key, row) {
  const columns = Object.keys(row);
  const values = columns.map((column) => row[column]);
  const updates = columns.filter((column) => column !== key).map((column) => `"${column}" = excluded."${column}"`).join(', ');
  await pglite.query(`insert into "${table}" (${columns.map((column) => `"${column}"`).join(', ')}) values (${columns.map((_, index) => `$${index + 1}`).join(', ')}) on conflict ("${key}") do ${updates ? `update set ${updates}` : 'nothing'}`, values);
}
async function placeholder(table, key, id, extra) {
  if (id) await pglite.query(`insert into "${table}" ("${key}", ${Object.keys(extra).map((column) => `"${column}"`).join(', ')}) values ($1, ${Object.keys(extra).map((_, index) => `$${index + 2}`).join(', ')}) on conflict do nothing`, [id, ...Object.values(extra)]);
}
async function syncMasterData(rows, synced, load) {
  // Setup data is not an edit by the code under test, so the audit trigger (and link checks) are off while it is copied.
  await pglite.query("set session_replication_role = replica");
  try {
    await copyMasterData(rows, synced);
    // Sales and Collections rows given as sheet rows are loaded through the database-backed Sheets API, positionally.
    for (const tab of ['Roles', 'Sales', 'Collections', 'Users', 'User Roles', 'Remittances', 'Remittance Collections', 'Attendance', 'Audit Log']) {
      const data = (rows[tab] ?? []).slice(1).filter((row) => row && row.length);
      const signature = JSON.stringify(data);
      // Unchanged since the last copy, or never given (and never copied): nothing to do.
      if (synced.get(`tab|${tab}`) === signature || (!data.length && !synced.has(`tab|${tab}`))) continue;
      await pglite.query(`delete from "${tab.toLowerCase().replace(/ /g, "_")}"`);
      // Repeated OR or application numbers (tests of duplicate checks) load flagged, as the October copy did.
      const keyColumn = tab === 'Collections' ? 8 : tab === 'Sales' ? 28 : -1;
      const seen = new Set();
      const extras = data.map((row) => { if (keyColumn < 0) return {}; const key = String(row[keyColumn] ?? '').toUpperCase().replace(/[^A-Z0-9]/g, ''); const repeat = Boolean(key) && seen.has(key); if (key) seen.add(key); return { legacy_duplicate: repeat }; });
      if (data.length) await load('lib/sheets-on-db.ts').appendSheetRows(tab, data, extras);
      synced.set(`tab|${tab}`, signature);
    }
    // Collections copied above skip triggers (replica), so their search text (search.collection_text, written by a
    // trigger in production) is filled here.
    await pglite.query("delete from search.collection_text t where not exists (select 1 from collections c where c.collection_id = t.collection_id)");
    await pglite.query("insert into search.collection_text select c.collection_id, c::text from collections c on conflict (collection_id) do update set search_text = excluded.search_text");
    // Slips are saved in the database now (upgrade #6): the accountable employees that test rows name exist, as they do in
    // production (collections and sales already require them there).
    await pglite.query(`insert into employees (employee_id, full_name)
      select id, id from (select accountable_employee_id as id from collections union select accountable_employee_id from sales union select accountable_employee_id from remittances) ids
      where coalesce(id, '') <> '' on conflict do nothing`);
  } finally { await pglite.query("set session_replication_role = origin"); }
}
async function copyMasterData(rows, synced) {
  for (const [tab, table, key, convert] of MASTER_TABS) {
    const current = new Map();
    for (const raw of (rows[tab] ?? []).slice(1)) { const row = convert(raw); if (row[key]) current.set(String(row[key]), row); }
    for (const [id, row] of current) {
      const signature = JSON.stringify(row);
      if (synced.get(`${table}|${id}`) === signature) continue;
      if (table === 'employee_branches') { await placeholder('employees', 'employee_id', row.employee_id, { full_name: row.employee_id }); await placeholder('branches', 'branch_id', row.branch_id, { branch_name_code: row.branch_id }); }
      if (table === 'program_incentives') { await placeholder('programs', 'program_id', row.program_id, { program_name: row.program_id }); await placeholder('branches', 'branch_id', row.branch_id, { branch_name_code: row.branch_id }); }
      await upsert(table, key, row);
      synced.set(`${table}|${id}`, signature);
    }
    for (const entry of [...synced.keys()].filter((item) => item.startsWith(`${table}|`))) {
      const id = entry.slice(table.length + 1);
      if (current.has(id)) continue;
      synced.delete(entry);
      await pglite.query(`delete from "${table}" where "${key}" = $1`, [id]).catch(() => undefined);
    }
  }
}
const query = async (text, params) => (await pglite.query(text, params)).rows;
// Bank deposits and report notes live in the database (lib/clerk-cash.ts, upgrade #6 phase 2); tests give them in the old
// column order and these put them there.
const depositRow = (row) => ({ deposit_id: row[0], deposit_date: row[1] || null, employee_id: row[2] || null, employee_name: row[3] || null, branch: row[4] || null, bank_account_name: row[5] || null, amount: row[6] === '' ? null : row[6], transfer_type: row[7] || null, mas: row[8] || null, remarks: row[9] || null, status: row[10] || null, void_reason: row[11] || null, created_at: row[12] || null });
const noteRow = (row) => ({ note_key: row[0], employee_id: row[1] || null, period_kind: row[2] || null, period_start: row[3] || null, pending_cash: row[4] === '' || row[4] === undefined ? null : row[4], specific_remarks: row[5] || null, pending_transactions: row[6] || null, other_comments: row[7] || null, updated_at: row[8] || null, updated_by: row[9] || null, cash_beg: row[10] === '' || row[10] === undefined ? null : row[10], cash_beg_reason: row[11] || null, cash_beg_updated_at: row[12] || null, cash_beg_updated_by: row[13] || null });
const seedDeposits = async (rows) => { await seed('employees', [...new Set(rows.map((row) => row[2]).filter(Boolean))].map((id) => ({ employee_id: id, full_name: id })), { skipExisting: true }); await seed('bank_deposits', rows.map(depositRow)); };
const seedNotes = (rows) => seed('report_notes', rows.map(noteRow));
// Remittance slips, their links and the items' status, as saved (lib/remittance-workflow.ts saves by ID since upgrade #6).
const slipOf = async (id) => (await query(`select remittance_id as id, branch, mas, date_remitted::text as date, status, encoded_by_name, gross_collection::float8 as expected, total_remittance::float8 as actual, difference::float8 as difference,
    accountable_employee_id, collection_count, decision_by_user_id, decision_by_employee_id, decision_by_name, remarks, rejection_reason, fidelity_amount::float8 as fidelity, remittance_type as type, time_remitted, cash_count
  from remittances where remittance_id = $1`, [id]))[0];
const lastSlip = async () => slipOf((await query('select remittance_id from remittances order by row_seq desc limit 1'))[0]?.remittance_id ?? '');
const linksOf = (id) => query('select collection_id, amount::float8 as amount from remittance_collections where remittance_id = $1 order by row_seq', [id]);
const collectionState = async (id) => (await query('select remittance_status as status, linked_remittance_id as slip, remittance_amount::float8 as share, forfeited_incentive::float8 as forfeited from collections where collection_id = $1', [id]))[0];
const saleState = async (id) => (await query('select remittance_status as status, linked_remittance_id as slip, mas_incentive::float8 as incentive, remittance_amount::float8 as share, forfeited_incentive::float8 as forfeited from sales where sale_id = $1', [id]))[0];

/** A member with one program account, the minimum other rows link to. */
async function seedAccount({ enrollment = 'ENR-1', member = 'MEM-1', memberNumber = 'PH-1', program = 'DP-1', programName = 'Program', basePay = 350, payBalanceTotal = null, doi = null, branch = 'BR-1', mas = 'MAS-2', surname = 'Santos', firstName = 'Ana', accountStatus = null } = {}) {
  await seed('members', [{ member_id: member, member_number: memberNumber, surname, first_name: firstName }]);
  await seed('programs', [{ program_id: program, program_name: programName, base_pay: basePay, pay_balance_total: payBalanceTotal }]);
  await seed('member_programs', [{ enrollment_id: enrollment, member_id: member, member_number: memberNumber, program_id: program, doi, branch, mas, status: 'Active', account_status: accountStatus }]);
}

// Headers added by npm run sheets:remittance-deadline, which Remittances requires.
function deadlineHeaders(h) {
  for (const [title, index, name] of [['Collections', 38, 'forfeited_incentive'], ['Sales', 43, 'forfeited_incentive'], ['Remittances', 26, 'time_remitted'], ['Remittances', 27, 'cash_count']]) {
    const rows = h.rows[title] ?? (h.rows[title] = [[]]);
    rows[0] = [...(rows[0] ?? [])];
    rows[0][index] = name;
  }
}

function harness(user = { userId: 'USR-1', employeeId: 'DPE-0001', name: '=encoder', roleNames: ['Entry Clerk'], permissions: {} }) {
  const cache = new Map();
  const writes = [];
  const rows = {};
  let missingHeaders = false;
  const titles = ['Member programs', 'Members', 'Programs', 'Collections', 'Remittances', 'Remittance Collections', 'Sales', 'Beneficiaries', 'Branches', 'Employees', 'Employee Branches', 'Users', 'User Roles', 'Roles', 'Program Incentives', 'Receipt Photos', 'Bank Deposits', 'Report Notes', 'Attendance'];
  const sheets = { spreadsheets: {
    get: async () => ({ data: { sheets: titles.map((title, sheetId) => ({ properties: { title, sheetId } })) } }),
    batchUpdate: async (params) => { writes.push(params); return { data: {} }; },
    values: {
    batchGet: async ({ ranges }) => ({ data: { valueRanges: ranges.map((range) => {
      const title = range.split('!')[0].replace(/^'|'$/g, '');
      return { values: rows[range] ?? rows[title] ?? [[]] };
    }) } }),
    get: async ({ range }) => {
      if (range === "'Member programs'!S1") return { data: { values: [['Account Status']] } };
      if (/^'?Branches'?!A:M$/.test(range)) return { data: { values: rows.Branches ?? [[]] } };
      if (/^'?Roles'?!A:[GL]$/.test(range)) return { data: { values: rows.Roles ?? [[]] } };
      if (/^'?Users'?!A:(?:B|G|H|Z)$/.test(range)) return { data: { values: rows.Users ?? [[]] } };
      if (range.startsWith("'Receipt Photos'")) return { data: { values: rows['Receipt Photos'] ?? [[]] } };
      if (range.startsWith("'Bank Deposits'")) return { data: { values: rows['Bank Deposits'] ?? [[]] } };
      if (range.startsWith("'Report Notes'")) return { data: { values: rows['Report Notes'] ?? [[]] } };
      if (range.startsWith("'System Settings'")) return { data: { values: rows['System Settings'] ?? [[]] } };
      if (range === 'Expenses!V1:W1' || range === 'Sales!AO1:AQ1') return { data: { values: rows[range] ?? [[]] } };
      if (/!A:ZZ$/.test(range)) return { data: { values: rows[range.split('!')[0].replace(/^'|'$/g, '')] ?? [[]] } };
      const schema = load('lib/encoder-schema.ts').getEncoderSheet(range);
      return { data: { values: /1:.*1$/.test(range)
        ? [missingHeaders ? [] : load('lib/encoder-schema.ts').trackingHeaders(schema.title)]
        : (rows[schema.title] ?? [[]]) } };
    },
    append: async (params) => { writes.push(params); return { data: {} }; },
    update: async (params) => { writes.push(params); return { data: {} }; },
    batchUpdate: async (params) => { writes.push(params); return { data: {} }; },
  } } };
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    const loadedModule = { exports: {} };
    cache.set(file, loadedModule);
    const source = ts.transpileModule(fs.readFileSync(path.resolve(file), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    const localRequire = (name) => {
      if (name === '@/lib/auth-server') {
        // Page and job permissions use the real access rules against the test session.
        const access = load('lib/access-control.ts');
        const withRoles = () => user && { roleNames: [], ...user, permissions: { manageUsers: false, manageAttendance: false, viewAttendanceReports: false, ...user.permissions } };
        return {
          getSessionUser: async () => user,
          getRealSessionUser: async () => user,
          canManageUsers: async () => Boolean(user?.permissions?.manageUsers),
          canManageAttendance: async () => Boolean(user?.permissions?.manageAttendance),
          canManageAccounts: async () => Boolean(user && access.canManageAccountsFor(withRoles())),
          canManageEmployees: async () => Boolean(user && access.canManageEmployeesFor(withRoles())),
          canManageConfiguration: async () => Boolean(user && access.canManageConfigurationFor(withRoles())),
          userWithPageAccess: async (...paths) => user && paths.some((path) => access.canAccessPath(withRoles(), path)) ? user : null,
        };
      }
      if (name === '@/lib/google-sheets') return { sheets, GOOGLE_SHEET_ID: 'test', withWriteLock: (key, work) => work(), readingFresh: (work) => work(), sheetsStats: () => ({}) };
      if (name === 'next/server') return { NextResponse: Response };
      // Imports that name their extension (e.g. "@/lib/program-payment-limit.mjs") are loaded as written.
      const withExtension = (target) => (/\.m?[jt]s$/.test(target) ? target : `${target}.ts`);
      if (name.startsWith('@/')) return load(withExtension(name.slice(2)));
      if (name.startsWith('./')) return load(withExtension(path.posix.join(path.posix.dirname(file), name)));
      return require(name);
    };
    new Function('require', 'module', 'exports', source)(localRequire, loadedModule, loadedModule.exports);
    return loadedModule.exports;
  }
  const synced = new Map();
  const sync = () => syncMasterData(rows, synced, load);
  // Route handlers (GET, POST, …) copy the master data rows into the database first; lib modules call h.sync() themselves.
  const loadForTest = (file) => {
    const loaded = load(file);
    if (!file.startsWith('app/')) return loaded;
    return Object.fromEntries(Object.entries(loaded).map(([name, value]) => [name, typeof value === 'function' && /^(GET|POST|PUT|PATCH|DELETE)$/.test(name) ? async (...args) => { await sync(); return value(...args); } : value]));
  };
  return { load: loadForTest, sync, rows, writes, setUser: (value) => { user = value; }, missingHeaders: () => { missingHeaders = true; } };
}

function request(body = {}) {
  return new Request('http://localhost/api/test', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
}

test('employee registration is independent of login and records its encoder', async () => {
  const h = harness(null);
  const route = h.load('app/api/employees/route.ts');
  assert.equal((await route.GET()).status, 401);
  assert.equal((await route.POST(request({}))).status, 401);
  h.setUser({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: {} });
  assert.equal((await route.POST(request({}))).status, 403);
  h.setUser({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: { manageUsers: true } });
  h.rows.Employees = [[], ['DPE-0002', 'Ana', 'North', 'MAS', 'active']];
  h.rows.Users = [[], ['U1', 'DPE-0005']];
  h.rows.Branches = [[], ['BR-1', 'South', 'DDO 1', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Roles = [[], ['R1', 'MAS', '', '', '', '', 'active'], ['R2', 'Collector', '', '', '', '', 'active']];
  const response = await route.POST(request({ employeeId: 'MD-2099-0101', name: '=Staff', branchIds: ['BR-1'], roles: ['Collector', 'MAS'], dateHired: '2026-09-25', encodedBy: 'spoof' }));
  assert.equal(response.status, 201);
  const registered = await response.json();
  assert.equal(registered.employee.id, 'MD-2099-0101');
  // Registration saves the employee and their branch in the database, and creates the sign-in account (Users and
  // User Roles rows, still in the sheets).
  const [employee] = await query("select * from employees where employee_id = 'MD-2099-0101'");
  assert.equal(employee.full_name, '=Staff', 'stored as typed; the database never evaluates formulas');
  assert.equal(employee.primary_branch, 'South', 'a single assigned branch is the primary branch');
  assert.deepEqual([employee.encoded_by_user_id, employee.employment_status, employee.operational_roles], ['U1', 'active', 'Collector, MAS']);
  assert.deepEqual((await query("select branch_id from employee_branches where employee_id = 'MD-2099-0101'")).map((row) => row.branch_id), ['BR-1']);
  const [account] = await query("select user_id, status, role_id from users where employee_id = 'MD-2099-0101'");
  assert.equal(account.status, 'active', 'the sign-in account is saved with the employee');
  assert.deepEqual((await query('select role_id from user_roles where user_id = $1 order by role_id', [account.user_id])).map((row) => row.role_id), ['R1', 'R2']);
  // An administrator or IT registering the employee receives the account's one-time password to hand over.
  assert.equal(registered.account.created, true);
  assert.match(registered.account.oneTimePassword, /^[a-z2-9]{4}-[a-z2-9]{4}-[a-z2-9]{4}$/);
  const [userRow] = await query("select user_id, employee_id, password_hash from users where employee_id = 'MD-2099-0101'");
  assert.equal(userRow.user_id, 'USR-0001');
  const opened = await h.load('lib/passwords.ts').checkPassword(registered.account.oneTimePassword, userRow.password_hash);
  assert.deepEqual(opened, { matches: true, oneTime: true, expired: false }, 'the account opens with its one-time password');
  assert.equal(await h.load('lib/passwords.ts').checkPassword('password12345', userRow.password_hash).then((result) => result.matches), false, 'the shared default password is never issued');
  assert.deepEqual((await query("select user_id, role_id from user_roles where user_id = 'USR-0001' order by role_id")).map((row) => [row.user_id, row.role_id]), [['USR-0001', 'R1'], ['USR-0001', 'R2']], 'each employee role is the same account role');
  // Collector is an ordinary role, so a Collector-only employee gets an account too.
  h.rows.Branches.push(['BR-2', 'North', 'DDO 1', '', '', '', '', '', '', '', '', '', 'active']);
  const collector = await (await route.POST(request({ employeeId: 'MD-2099-0102', name: 'Col Lector', branchIds: ['BR-1', 'BR-2'], primaryBranchId: 'BR-2', roles: ['Collector'] }))).json();
  assert.equal(collector.account.created, true);
  // A role added later on the Roles page is offered at registration and gets an account the same way.
  h.rows.Roles.push(['R3', 'Cashier', '', '', '', '', 'active']);
  assert.ok((await (await route.GET()).json()).operationalRoles.includes('Cashier'));
  const cashier = await (await route.POST(request({ employeeId: 'MD-2099-0105', name: 'Cash Ier', branchIds: ['BR-1'], roles: ['Cashier'] }))).json();
  assert.equal(cashier.account.created, true);
  assert.equal((await (await route.POST(request({ employeeId: 'MD-2099-0106', name: 'Made Up', branchIds: ['BR-1'], roles: ['Not A Role'] }))).json()).message, 'One or more operational roles are invalid.');
  // The primary branch must be chosen from the assigned branches.
  assert.match((await (await route.POST(request({ employeeId: 'MD-2099-0103', name: 'Two Branches', branchIds: ['BR-1', 'BR-2'], roles: ['MAS'] }))).json()).message, /Choose the primary branch/);
  assert.match((await (await route.POST(request({ employeeId: 'MD-2099-0104', name: 'Wrong Primary', branchIds: ['BR-1'], primaryBranchId: 'BR-2', roles: ['MAS'] }))).json()).message, /one of the assigned branches/);
  assert.equal((await route.POST(request({ name: 'Bad', branchIds: ['BR-X'], roles: ['Invented'] }))).status, 400);
  const data = await (await route.GET()).json();
  assert.equal(data.employees[0].name, 'Ana');
  assert.equal('passwordHash' in data.employees[0], false);
});

test('employee status updates and deletion protect linked login accounts', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: { manageUsers: true } });
  const route = h.load('app/api/employees/route.ts');
  h.rows.Employees = [[], ['DPE-0002', 'Ana', 'North', 'MAS, Collector', 'active']];
  h.rows.Users = [[]];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  let response = await route.PATCH(request({ employeeId: 'DPE-0002', status: 'resigned' }));
  assert.equal(response.status, 200);
  assert.equal((await query("select employment_status from employees where employee_id = 'DPE-0002'"))[0].employment_status, 'resigned');
  // A linked sign-in account blocks the delete.
  h.rows.Users = [[], ['USR-2', 'DPE-0002']];
  response = await route.DELETE(request({ employeeId: 'DPE-0002' }));
  assert.equal(response.status, 400);
  assert.match((await response.json()).message, /linked user account/);
  h.rows.Users = [[]];
  response = await route.DELETE(request({ employeeId: 'DPE-0002' }));
  assert.equal(response.status, 200);
  assert.deepEqual([await count('employees'), await count('employee_branches')], [0, 0], 'the employee and their branch assignments are gone');
});

test('user account edits preserve the primary role and save updated roles', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: { manageUsers: true } });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-2', 'DPE-0002', 'Ana', 'hash', 'Active', '', 'ROLE-ENTRY-CLERK']];
  h.rows.Roles = [[], ['ROLE-ENTRY-CLERK', 'Entry Clerk', '', '', '', '', 'active'], ['ROLE-MAS', 'MAS', '', '', '', '', 'active']];
  h.rows['User Roles'] = [[]];
  const route = h.load('app/api/user-accounts/route.ts');
  const loaded = await (await route.GET()).json();
  assert.deepEqual(loaded.accounts[0].roleIds, ['ROLE-ENTRY-CLERK']);
  const response = await route.PATCH(request({ id: 'USR-2', status: 'active', roleIds: ['ROLE-ENTRY-CLERK', 'ROLE-MAS'], password: '' }));
  assert.equal(response.status, 200, JSON.stringify(await response.json()));
  assert.deepEqual(await query("select status, role_id from users where user_id = 'USR-2'"), [{ status: 'active', role_id: 'ROLE-ENTRY-CLERK' }], 'the primary role is kept');
  assert.deepEqual((await query("select role_id from user_roles where user_id = 'USR-2' order by role_id")).map((row) => row.role_id), ['ROLE-ENTRY-CLERK', 'ROLE-MAS'], 'the roles are replaced as a set');
});

test('expense entries follow the company form: account, attachments, approver, and page access', async () => {
  const h = harness({ userId: 'U3', employeeId: 'DPE-0003', name: 'finance', roleNames: ['Finance'], permissions: {} });
  const route = h.load('app/api/expenses/route.ts');
  const entry = { branch: 'BALIOK', date: '2026-09-30', category: 'Others', categoryOther: 'Parking', amount: 150, attachments: ['Receipt', 'Voucher', 'Other'], attachmentOther: 'Gate pass', receiptNumber: 'OR-77', description: 'Client visit parking', approvedBy: 'CEO/President', remarks: '', photos: [{ dataUrl: `data:image/jpeg;base64,${'A'.repeat(4000)}`, width: 600, height: 800 }] };
  // A photo of the receipt is required (October 21, 2026); a refused expense saves no photo.
  const noPhoto = await route.POST(request({ ...entry, photos: [] }));
  assert.equal(noPhoto.status, 400);
  assert.match((await noPhoto.json()).message, /Attach a photo of the receipt/);
  assert.equal(globalThis.dayongTestStorage.size, 0);
  const saved = await route.POST(request(entry));
  assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
  const [row] = await query(`select category, description, paid_by, attachments, approved_by, encoded_by_employee_id from expenses where expense_id = '${(await saved.json()).id}'`);
  assert.deepEqual(Object.values(row), ['Others: Parking', 'Client visit parking', 'Cash on Hand', 'Voucher, Receipt, Other: Gate pass', 'CEO/President', 'DPE-0003'], 'paid from defaults to Cash on Hand; the encoder is kept');
  assert.equal(globalThis.dayongTestStorage.size, 1, 'only the saved expense keeps a photo');
  assert.equal((await route.POST(request({ ...entry, category: 'Snacks' }))).status, 400, 'only listed accounts are accepted');
  assert.equal((await route.POST(request({ ...entry, approvedBy: 'Other', approvedByOther: '' }))).status, 400, 'an Other approver must be named');
  h.setUser({ userId: 'U8', employeeId: 'DPE-0008', name: 'mas', roleNames: ['MAS'], permissions: {} });
  assert.equal((await route.POST(request(entry))).status, 403, 'MAS cannot post expenses');
});

test('statement of account lists the new sale and every collection with running totals, for administrators only', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  await seedAccount({ programName: 'DS-320', basePay: 320, payBalanceTotal: 19200, doi: '2026-06-15', branch: 'MINTAL', mas: 'Maria', accountStatus: 'U' });
  await query("update members set member_contact = '0917', address = 'Mintal, Davao City' where member_id = 'MEM-1'");
  await seed('collections', [{ collection_id: 'COL-1', collection_batch_id: 'CBT-1', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', mas: 'Maria', or_number: 'OR-100', or_date: '2026-07-10', amount_collected: 640, month_from: '2026-07', month_to: '2026-08', nop_from: 2, nop_to: 3, status: 'Posted' }]);
  // ₱320 month 1 plus a ₱500 registration fee.
  await seed('sales', [{ sale_id: 'SAL-1', member_number: 'PH-1', program_id: 'DP-1', amount_paid: 820, registration_amount: 500, application_no: 'APP-1', or_date: '2026-06-15' }]);
  const route = h.load('app/api/soa/route.ts');
  const list = await (await route.GET(new Request('http://localhost/api/soa'))).json();
  assert.deepEqual(list.accounts.map((item) => [item.id, item.memberName, item.programName]), [['ENR-1', 'Santos, Ana', 'DS-320']]);
  const response = await route.GET(new Request('http://localhost/api/soa?account=ENR-1'));
  const { statement } = await response.json();
  assert.equal(response.status, 200);
  assert.equal(statement.member.name, 'Ana Santos');
  assert.equal(statement.member.address, 'Mintal, Davao City');
  assert.deepEqual(statement.newSale.amount, 820);
  assert.deepEqual(statement.history.map((row) => [row.orNumber, row.monthFrom, row.monthTo, row.nopFrom, row.nopTo, row.runningTotal]), [['OR-100', '2026-07', '2026-08', 2, 3, 640]]);
  assert.equal(statement.summary.totalPaid, 960, 'latest NOP 3 × ₱320; the registration fee is not counted');
  assert.equal(statement.summary.monthsPaid, 3);
  assert.equal(statement.summary.nextNop, 4);
  assert.equal(statement.summary.nextMonth, '2026-09');
  assert.equal(statement.summary.remainingBalance, 18240, 'pay-the-balance total less Total paid (₱19,200 − ₱960)');
  // A flexible program has no fixed monthly amount: every amount paid is added up.
  await query("update programs set flexible = true where program_id = 'DP-1'");
  const flexible = (await (await route.GET(new Request('http://localhost/api/soa?account=ENR-1'))).json()).statement;
  assert.equal(flexible.summary.totalPaid, 1460, 'flexible: the New Sale and every collection');
  await query("update programs set flexible = false where program_id = 'DP-1'");
  h.setUser({ userId: 'U3', employeeId: 'DPE-0003', name: 'finance', roleNames: ['Finance'], permissions: {} });
  assert.equal((await route.GET(new Request('http://localhost/api/soa'))).status, 403);
});

test('IT manages ordinary accounts and roles but cannot hand out administrator power', async () => {
  const h = harness({ userId: 'U9', employeeId: 'DPE-0009', name: 'it', roleNames: ['IT Clerk'], permissions: {} });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-2', 'DPE-0002', 'Ana', 'hash', 'active', '', 'ROLE-MAS'], ['USR-1', 'DPE-0001', 'Boss', 'hash', 'active', '', 'ROLE-ADMIN']];
  h.rows.Roles = [[], ['ROLE-ADMIN', 'Administrator', '', 'TRUE', 'TRUE', 'TRUE', 'active'], ['ROLE-MAS', 'MAS', '', 'FALSE', '', '', 'active'], ['ROLE-ENTRY', 'Entry Clerk', '', 'FALSE', '', '', 'active']];
  h.rows['User Roles'] = [[], ['USR-2', 'ROLE-MAS'], ['USR-1', 'ROLE-ADMIN']];
  const accounts = h.load('app/api/user-accounts/route.ts');
  assert.equal((await accounts.GET()).status, 200, 'IT can open User Accounts without the manage_users flag');
  assert.equal((await accounts.PATCH(request({ id: 'USR-2', status: 'active', roleIds: ['ROLE-ENTRY'] }))).status, 200, 'IT can change an ordinary account');
  assert.equal((await accounts.PATCH(request({ id: 'USR-2', status: 'active', roleIds: ['ROLE-ADMIN'] }))).status, 403, 'IT cannot grant Administrator');
  assert.equal((await accounts.PATCH(request({ id: 'USR-1', status: 'inactive', roleIds: ['ROLE-MAS'] }))).status, 403, "IT cannot demote an administrator's account");
  assert.equal((await accounts.DELETE(request({ id: 'USR-1' }))).status, 403, "IT cannot delete an administrator's account");
  const roles = h.load('app/api/roles/route.ts');
  assert.equal((await roles.PATCH(request({ id: 'ROLE-MAS', name: 'MAS', manageUsers: true }))).status, 403, 'IT cannot turn on manage users');
  assert.equal((await roles.PATCH(request({ id: 'ROLE-ADMIN', name: 'Administrator', manageUsers: true }))).status, 403, 'IT cannot edit the Administrator role');
});

test('master-data CRUD updates programs and blocks deleting referenced records', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: { manageUsers: true } });
  const route = h.load('app/api/programs/route.ts');
  h.rows.Programs = [[], ['DP-0001', 'P1', 'Plan One', 350, 'active', '']];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-0001', 'MAS', 1, 12, 'percentage', 50, 30]];
  await seedAccount({ enrollment: 'MP-1', program: 'DP-0001' });
  const input = { code: 'P1', name: 'Plan Updated', basePay: 400, status: 'active', description: '', incentiveTiers: [{ role: 'MAS', fromMonth: 1, toMonth: 12, incentiveType: 'percentage', markUp: 50, incentiveAmount: 30 }] };
  const updated = await route.PUT(new Request('http://localhost/api/programs?id=DP-0001', { method: 'PUT', body: JSON.stringify(input), headers: { 'Content-Type': 'application/json' } }));
  assert.equal(updated.status, 200);
  const [program] = await query("select program_name, base_pay from programs where program_id = 'DP-0001'");
  assert.deepEqual([program.program_name, Number(program.base_pay)], ['Plan Updated', 400]);
  assert.deepEqual((await query("select role, from_month, to_month from program_incentives where program_id = 'DP-0001'")), [{ role: 'MAS', from_month: 1, to_month: 12 }], 'the tiers are replaced, not added');
  const deleted = await route.DELETE(new Request('http://localhost/api/programs?id=DP-0001', { method: 'DELETE' }));
  assert.equal(deleted.status, 400);
  assert.match((await deleted.json()).error, /member enrollments/i);
});

test('a program form left open cannot write its older values over a newer edit', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: { manageUsers: true } });
  const route = h.load('app/api/programs/route.ts');
  const { programSnapshot } = h.load('lib/program-snapshot.ts');
  h.rows.Programs = [[], ['DP-0001', 'P1', 'Plan One', 350, 'active', '']];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-0001', 'MAS', 1, 12, 'percentage', 50, 30]];
  await h.sync();
  // Two people open the same program: both forms remember it as it is now.
  const programs = await (await route.GET()).json();
  const opened = programSnapshot(programs.programs.find((program) => program.id === 'DP-0001'));
  const tiers = [{ role: 'MAS', fromMonth: 1, toMonth: 12, incentiveType: 'percentage', markUp: 50, incentiveAmount: 30 }];
  const put = (body) => route.PUT(new Request('http://localhost/api/programs?id=DP-0001', { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
  const first = await put({ code: 'P1', name: 'Plan One', basePay: 350, status: 'active', description: '', registrationFeeRequired: true, registrationAmount: 500, incentiveTiers: tiers, expectedSnapshot: opened });
  assert.equal(first.status, 200, 'the first save goes through');
  const second = await put({ code: 'P1', name: 'Plan One renamed', basePay: 350, status: 'active', description: '', registrationFeeRequired: false, incentiveTiers: tiers, expectedSnapshot: opened });
  assert.equal(second.status, 409, 'the form opened before that save is refused');
  assert.match((await second.json()).error, /changed by someone else/);
  const [row] = await query("select program_name, registration_fee_required, registration_amount from programs where program_id = 'DP-0001'");
  assert.deepEqual([row.program_name, row.registration_fee_required, Number(row.registration_amount)], ['Plan One', true, 500], 'the first edit is kept');
});

test('programs bulk edit sets only the chosen settings on every selected program, all or nothing', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: { manageUsers: true } });
  const route = h.load('app/api/programs/route.ts');
  h.rows.Programs = [[], ['DP-0001', 'P1', 'Plan One', 350, 'active', ''], ['DP-0002', 'P2', 'Plan Two', 200, 'active', ''], ['DP-0003', 'P3', 'Plan Three', 500, 'active', '']];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-0001', 'MAS', 1, 12, 'percentage', 50, 30]];
  await h.sync();
  await seed('program_categories', [{ category_id: 'CAT-1', category_name: 'Funeral Services', status: 'active' }]);
  const patch = (body) => route.PATCH(new Request('http://localhost/api/programs', { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
  const ok = await patch({ ids: ['DP-0001', 'DP-0002'], changes: { categoryId: 'CAT-1', collectionAmountEditable: true, flexible: true } });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).updated, 2);
  const rows = await query("select program_id, program_name, base_pay, category_id, collection_amount_editable, flexible from programs order by program_id");
  assert.deepEqual(rows.map((row) => [row.program_id, row.program_name, Number(row.base_pay), row.category_id, row.collection_amount_editable, row.flexible]), [
    ['DP-0001', 'Plan One', 350, 'CAT-1', true, true], ['DP-0002', 'Plan Two', 200, 'CAT-1', true, true], ['DP-0003', 'Plan Three', 500, null, false, false],
  ], 'names and base pay stay; the unselected program is untouched');
  assert.equal((await query("select count(*)::int as n from program_incentives where program_id = 'DP-0001'"))[0].n, 1, 'incentive tiers are not touched');
  // A monthly maximum of 300 is below Plan One's 350 base pay: nothing is saved, and the error names the program.
  const failed = await patch({ ids: ['DP-0001', 'DP-0002'], changes: { maxMonthlyPayment: 300 } });
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /^P1: /);
  assert.deepEqual((await query("select max_monthly_payment from programs where program_id = 'DP-0002'"))[0].max_monthly_payment, null, 'Plan Two was not saved either');
  assert.equal((await patch({ ids: [], changes: { status: 'inactive' } })).status, 400);
  h.setUser({ userId: 'U2', employeeId: 'DPE-0002', name: 'mas', roleNames: ['MAS'], permissions: {} });
  assert.equal((await patch({ ids: ['DP-0001'], changes: { status: 'inactive' } })).status, 403);
});

test('every application table announces its changes for live updates, and saves never depend on it', async () => {
  harness();
  const [tables] = await query("select count(*)::int as n from pg_tables where schemaname = 'public' and tablename <> 'audit_log'");
  const [triggers] = await query("select count(distinct tgrelid)::int as n from pg_trigger where tgname = 'notify_table_change' and not tgisinternal");
  assert.equal(triggers.n, tables.n, 'one statement trigger per table (audit_log excluded)');
  // PGlite has no Supabase realtime schema: the trigger does nothing and the write goes through.
  await seed('program_categories', [{ category_id: 'CAT-LIVE', category_name: 'Live', status: 'active' }]);
  assert.equal((await query("select count(*)::int as n from program_categories where category_id = 'CAT-LIVE'"))[0].n, 1);
});

test('collection links follow name changes and stay empty for unknown names', async () => {
  harness();
  await seedAccount();
  await seed('branches', [{ branch_id: 'BR-9', branch_name_code: 'Toril' }]);
  await seed('employees', [{ employee_id: 'DPE-0009', full_name: 'Ana Reyes' }]);
  const [enrollment] = await query('select enrollment_id, member_id, program_id from member_programs limit 1');
  await seed('collections', [{ collection_id: 'COL-L1', collection_batch_id: 'CBT-L', enrollment_id: enrollment.enrollment_id, member_id: enrollment.member_id, program_id: enrollment.program_id, branch: ' toril ', mas: 'ANA REYES', amount_collected: 350, status: 'Posted' }]);
  const links = async () => (await query("select branch_id, mas_employee_id from collections where collection_id = 'COL-L1'"))[0];
  assert.deepEqual(await links(), { branch_id: 'BR-9', mas_employee_id: 'DPE-0009' }, 'case and spaces are ignored');
  await query("update collections set mas = 'DTO' where collection_id = 'COL-L1'");
  assert.deepEqual(await links(), { branch_id: 'BR-9', mas_employee_id: null }, 'a name that matches no employee leaves the link empty');
  await query("update collections set mas = 'Lito Cruz' where collection_id = 'COL-L1'");
  assert.equal((await links()).mas_employee_id, null);
  await seed('employees', [{ employee_id: 'DPE-0010', full_name: 'Lito Cruz' }]);
  assert.equal((await links()).mas_employee_id, 'DPE-0010', 'registering the employee links collections waiting under that name');
  await query("update branches set branch_id = 'BR-10' where branch_id = 'BR-9'");
  assert.equal((await links()).branch_id, 'BR-10', 'a changed branch ID follows through');
});

test('renaming a branch or employee updates every copy of the name, logged once', async () => {
  harness();
  await seedAccount();
  await seed('branches', [{ branch_id: 'BR-7', branch_name_code: 'Mintal' }]);
  await seed('employees', [{ employee_id: 'DPE-0007', full_name: 'Rosa Lim' }, { employee_id: 'DPE-0008', full_name: 'Twin Name' }, { employee_id: 'DPE-0009', full_name: 'Twin Name' }]);
  const [enrollment] = await query('select enrollment_id, member_id, program_id from member_programs limit 1');
  await query("update member_programs set branch = 'Mintal', mas = 'Rosa Lim' where enrollment_id = $1", [enrollment.enrollment_id]);
  await seed('collections', [
    { collection_id: 'COL-R1', collection_batch_id: 'CBT-R', enrollment_id: enrollment.enrollment_id, member_id: enrollment.member_id, program_id: enrollment.program_id, branch: 'Mintal', mas: 'Rosa Lim', accountable_employee_id: 'DPE-0007', accountable_name: 'Rosa Lim', amount_collected: 350, status: 'Posted' },
    { collection_id: 'COL-R2', collection_batch_id: 'CBT-R', enrollment_id: enrollment.enrollment_id, member_id: enrollment.member_id, program_id: enrollment.program_id, branch: 'Mintal', mas: 'Twin Name', original_mas: 'Twin Name', amount_collected: 350, status: 'Posted' },
  ]);
  const auditBefore = (await query('select count(*)::int as n from audit_log'))[0].n;
  await query("update branches set branch_name_code = 'Mintal Proper' where branch_id = 'BR-7'");
  await query("update employees set full_name = 'Rosa Lim-Santos' where employee_id = 'DPE-0007'");
  const rows = await query("select collection_id, branch, mas, accountable_name, branch_id, mas_employee_id from collections where collection_id in ('COL-R1', 'COL-R2') order by collection_id");
  assert.deepEqual(rows.map((row) => [row.branch, row.mas, row.accountable_name, row.branch_id, row.mas_employee_id]), [
    ['Mintal Proper', 'Rosa Lim-Santos', 'Rosa Lim-Santos', 'BR-7', 'DPE-0007'], ['Mintal Proper', 'Twin Name', null, 'BR-7', 'DPE-0008'],
  ], 'collections follow both renames and keep their links');
  assert.deepEqual((await query('select branch, mas from member_programs where enrollment_id = $1', [enrollment.enrollment_id]))[0], { branch: 'Mintal Proper', mas: 'Rosa Lim-Santos' }, 'the enrollment follows too, so its collections still match it');
  assert.deepEqual((await query("select action, table_name from audit_log order by row_seq")).slice(auditBefore).map((row) => row.table_name), ['branches', 'employees'], 'each rename is logged once, the copies are not');
  // Two employees shared "Twin Name": renaming one changes only the copies linked to that employee by ID.
  await query("update employees set full_name = 'Twin One' where employee_id = 'DPE-0008'");
  assert.deepEqual((await query("select mas, original_mas from collections where collection_id = 'COL-R2'"))[0], { mas: 'Twin One', original_mas: 'Twin Name' }, 'the name-only copy is left alone when the old name was shared');
});

test('sales, enrollments and attendance link to branch and MAS records, and late registrations link waiting rows', async () => {
  harness();
  await seedAccount();
  await seed('branches', [{ branch_id: 'BR-5', branch_name_code: 'Calinan' }]);
  await seed('employees', [{ employee_id: 'DPE-0005', full_name: 'Mila Cruz' }]);
  const [enrollment] = await query('select enrollment_id from member_programs limit 1');
  await query("update member_programs set branch = 'CALINAN', mas = 'Mila Cruz' where enrollment_id = $1", [enrollment.enrollment_id]);
  assert.deepEqual((await query('select branch_id, mas_employee_id from member_programs where enrollment_id = $1', [enrollment.enrollment_id]))[0], { branch_id: 'BR-5', mas_employee_id: 'DPE-0005' });
  await seed('attendance', [{ attendance_id: 'ATT-L1', employee_id: 'DPE-0005', attendance_date: '2026-10-07', branch: 'Calinan' }]);
  assert.equal((await query("select branch_id from attendance where attendance_id = 'ATT-L1'"))[0].branch_id, 'BR-5');
  // A name with no employee yet stays unlinked, then links as soon as that employee is registered.
  await query("update member_programs set mas = 'New Hire' where enrollment_id = $1", [enrollment.enrollment_id]);
  assert.equal((await query('select mas_employee_id from member_programs where enrollment_id = $1', [enrollment.enrollment_id]))[0].mas_employee_id, null);
  await seed('employees', [{ employee_id: 'DPE-0006', full_name: 'New Hire' }]);
  assert.equal((await query('select mas_employee_id from member_programs where enrollment_id = $1', [enrollment.enrollment_id]))[0].mas_employee_id, 'DPE-0006');
});

test('Gross Sales breakdown lists the New Sales and posted collections behind the figure, for executives and Finance only', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'ceo', roleNames: ['CEO'], permissions: {} });
  await seedAccount();
  const [enrollment] = await query('select enrollment_id, member_id, program_id from member_programs limit 1');
  // 23:30 UTC on Oct 4 is 7:30 AM on Oct 5 in Manila: the sale counts on Oct 5.
  await seed('sales', [{ sale_id: 'SAL-G1', date_created: '2026-10-04T23:30:00Z', branch: 'BR-1', mas: 'mas', member_number: 'PH-1', program_id: enrollment.program_id, application_no: 'APP-G1', amount_paid: 350, penalty_amount: 50 },
    { sale_id: 'SAL-G2', date_created: '2026-09-30T05:00:00Z', branch: 'BR-1', program_id: enrollment.program_id, amount_paid: 999 }]);
  const collection = (id, orDate, status, amount) => ({ collection_id: id, collection_batch_id: 'CBT-G', enrollment_id: enrollment.enrollment_id, member_id: enrollment.member_id, program_id: enrollment.program_id, branch: 'BR-2', mas: 'mas', or_number: id, or_date: orDate, amount_collected: amount, status });
  await seed('collections', [collection('OR-G1', '2026-10-05', 'Posted', 700), collection('OR-G2', '2026-10-06', 'Voided', 300), collection('OR-G3', '2026-11-01', 'Posted', 200)]);
  const route = h.load('app/api/dashboard/gross-sales/route.ts');
  const get = async (query) => { const response = await route.GET(new Request(`http://localhost/api/dashboard/gross-sales?${query}`)); return { status: response.status, body: response.headers.get('content-type')?.includes('csv') ? await response.text() : await response.json() }; };
  const { status, body } = await get('from=2026-10-01&to=2026-10-31');
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual([body.totals.newSales, body.totals.penalties, body.totals.collections, body.totals.gross], [400, 50, 700, 1100], 'sale amount + penalty, posted collections only, inside the dates');
  assert.deepEqual(body.entries.map((row) => [row.kind, row.id, row.date]), [['Collection', 'OR-G1', '2026-10-05'], ['New Sale', 'SAL-G1', '2026-10-05']]);
  assert.deepEqual(body.branches.map((row) => [row.branch, row.total]), [['BR-2', 700], ['BR-1', 400]]);
  const filtered = (await get('from=2026-10-01&to=2026-10-31&kind=New%20Sale')).body;
  assert.deepEqual([filtered.filtered.count, filtered.filtered.total, filtered.totals.gross], [1, 400, 1100], 'filters narrow the list, not the overall total');
  assert.match((await get('from=2026-10-01&to=2026-10-31&format=csv')).body, /APP-G1/);
  h.setUser({ userId: 'U2', employeeId: 'DPE-0002', name: 'mas', roleNames: ['MAS'], permissions: {} });
  assert.equal((await get('from=2026-10-01&to=2026-10-31')).status, 403);
});

test('editing a member updates the copies on their sales, enrollments and collections; renames reach the login account', async () => {
  harness();
  await seedAccount();
  const [member] = await query('select member_id, member_number from members limit 1');
  await seed('sales', [{ sale_id: 'SAL-C1', member_number: member.member_number, surname: 'Old', first_name: 'Name', address: 'Old address', program_id: 'DP-1', amount_paid: 350 }]);
  const auditBefore = (await query('select count(*)::int as n from audit_log'))[0].n;
  await query("update members set surname = 'Santos', first_name = 'Ana', address = 'Blk 3, Toril', claimant_name = 'Pedro Santos', member_number = 'PH-NEW' where member_id = $1", [member.member_id]);
  assert.deepEqual((await query("select member_number, surname, first_name, address, claimant_name from sales where sale_id = 'SAL-C1'"))[0], { member_number: 'PH-NEW', surname: 'Santos', first_name: 'Ana', address: 'Blk 3, Toril', claimant_name: 'Pedro Santos' });
  assert.deepEqual([...new Set((await query('select member_number from member_programs where member_id = $1', [member.member_id])).map((row) => row.member_number))], ['PH-NEW']);
  assert.deepEqual((await query("select table_name from audit_log order by row_seq")).slice(auditBefore).map((row) => row.table_name), ['members'], 'one Audit Log entry, on the member');
  await seed('employees', [{ employee_id: 'DPE-0044', full_name: 'Joy Tan' }]);
  await seed('users', [{ user_id: 'U-44', employee_id: 'DPE-0044', full_name: 'Joy Tan', password_hash: 'x', status: 'active' }]);
  await query("update employees set full_name = 'Joy Tan-Reyes' where employee_id = 'DPE-0044'");
  assert.equal((await query("select full_name from users where user_id = 'U-44'"))[0].full_name, 'Joy Tan-Reyes', 'the login account shows the new name');
});

test('master-data CRUD blocks deleting assigned branches', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: { manageUsers: true } });
  const crud = h.load('lib/master-data-crud.ts');
  h.rows.Branches = [[], ['BR-0001', 'MATINA', 'METRO DAVAO 1']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-0001']];
  await h.sync();
  await assert.rejects(() => crud.deleteBranchRecord('BR-0001'), /assigned/i);
});

test('member directory filters, counts and pages in the database as the directory rules say', async () => {
  const h = harness({ userId: 'U1', roleNames: ['Finance'], permissions: {} });
  const route = h.load('app/api/members/directory/route.ts');
  const directory = async (query = '') => (await route.GET(new Request(`http://localhost/api/members/directory${query}`))).json();
  const ids = async (query) => (await directory(query)).members.map((member) => member.id);
  await seed('members', [
    { member_id: 'D1', member_number: 'PH-101', surname: 'Alba', first_name: 'Ana', member_contact: '09171234567', address: 'Mintal' },
    { member_id: 'D2', member_number: 'PH-102', surname: 'Bato', first_name: 'Ben', status: 'Deceased', died_on: '2026-03-10' },
    { member_id: 'D3', member_number: 'PH-103', surname: 'Cruz', first_name: 'Cy' },
    { member_id: 'D4', member_number: 'PH-104', surname: 'Diaz', first_name: 'Di' },
    { member_id: 'D5', member_number: 'PH-105', surname: 'Elio', first_name: 'Ed' },
  ]);
  await seed('programs', [{ program_id: 'P1', program_code: 'A', program_name: 'Program A' }]);
  await seed('member_programs', [
    { enrollment_id: 'E1', member_id: 'D1', member_number: 'PH-101', program_id: 'P1', doi: '2026-01-15', branch: ' North ', mas: 'MAS1' },
    { enrollment_id: 'E2', member_id: 'D2', member_number: 'PH-102', program_id: 'P1', doi: '2026-02-15', branch: 'North', mas: 'MAS1' },
    { enrollment_id: 'E3', member_id: 'D3', member_number: 'PH-103', program_id: 'P1', doi: '2026-03-15', branch: 'South', mas: 'MAS2', status: 'Deactivated', deactivated_on: '2026-04-01' },
    { enrollment_id: 'E4', member_id: 'D4', member_number: 'PH-104', program_id: 'P1', doi: '2026-04-15', branch: 'South', mas: 'MAS2', fully_paid_on: '2026-05-01' },
  ]);
  await seed('sales', [{ sale_id: 'S1', member_number: 'PH-101', program_id: 'P1', application_no: 'APP-5501' }]);
  const all = await directory();
  assert.deepEqual(all.members.map((member) => member.enrollments.map((enrollment) => enrollment.applicationNumber)), [['APP-5501'], [''], [''], [''], []], 'each program shows its New Sale APP# (November 18, 2026)');
  assert.deepEqual([all.total, all.matched, all.counts.active, all.counts.inactive, all.counts.deactivated, all.counts.dead, all.counts.alive], [5, 5, 1, 3, 1, 1, 4]);
  assert.deepEqual(all.members.map((member) => member.status), ['Active', 'Deceased', 'Inactive', 'Inactive', 'Inactive'], 'no program, or every program ended, is Inactive');
  assert.deepEqual(all.options.branches, ['North', 'South']);
  assert.deepEqual(all.options.statuses, ['Active', 'Deceased', 'Inactive']);
  assert.deepEqual(all.options.programs, [['P1', 'Program A']]);
  assert.deepEqual(await ids('?standing=deactivated'), ['D3']);
  assert.deepEqual(await ids('?standing=dead'), ['D2']);
  assert.deepEqual(await ids('?standing=inactive'), ['D3', 'D4', 'D5']);
  assert.deepEqual(await ids('?status=Active'), ['D1']);
  assert.deepEqual(await ids('?branch=North'), ['D1', 'D2'], 'spaces around a stored branch do not hide it');
  assert.deepEqual(await ids('?search=0917'), ['D1']);
  assert.deepEqual(await ids('?search=alba%20mintal'), ['D1']);
  assert.deepEqual(await ids('?dateField=doi&dateFrom=2026-02-01&dateTo=2026-03-31'), ['D2', 'D3']);
  assert.deepEqual(await ids('?dateField=dropped&dateTo=2026-04-01'), ['D3']);
  assert.deepEqual(await ids('?dateField=fullyPaid&dateFrom=2026-05-01'), ['D4']);
  assert.deepEqual(await ids('?dateField=died&dateFrom=2026-03-01&dateTo=2026-03-31'), ['D2']);
  assert.deepEqual(await ids('?dateField=doi&dateFrom=2026-03-01&branch=North'), [], 'the date and the branch must be on the same program');
  const past = await directory('?page=9');
  assert.deepEqual([past.page, past.pages, past.members.length], [1, 1, 5], 'a page past the end shows the last page');
});

test('member directory requires Members page access, joins accounts once, and filters the same enrollment', async () => {
  const h = harness(null);
  const route = h.load('app/api/members/directory/route.ts');
  const directory = (query = '') => route.GET(new Request(`http://localhost/api/members/directory${query}`));
  assert.equal((await directory()).status, 403);
  h.setUser({ userId: 'U2', roleNames: ['HR Officer'], permissions: {}, rolePages: { 'hr officer': ['/employees'] } });
  assert.equal((await directory()).status, 403, 'a role without the Members page cannot pull the directory');
  // Finance sees every member but does not encode; a MAS sees only their own (tested separately).
  h.setUser({ userId: 'U1', roleNames: ['Finance'], permissions: {} });
  await seed('members', [
    { member_id: 'M1', member_number: 'PH-001', surname: 'Santos', first_name: 'Ana', address: 'Blk 12, Mintal, Davao City', claimant_name: 'Pedro Santos', claimant_same_address: true, status: 'Active' },
    { member_id: 'M2', member_number: 'PH-002', surname: 'Cruz', first_name: 'Ben' },
  ]);
  await seed('programs', [{ program_id: 'P1', program_code: 'A', program_name: 'Program A' }, { program_id: 'P2', program_code: 'B', program_name: 'Program B' }]);
  await seed('member_programs', [
    { enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-001', program_id: 'P1', doi: '2026-01-01', branch: 'North', mas: 'MAS1' },
    { enrollment_id: 'E2', member_id: 'M1', member_number: 'PH-001', program_id: 'P2', doi: '2026-02-01', branch: 'South', mas: 'MAS2' },
  ]);
  const response = await directory();
  assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
  const { members, canAddMember, total, matched, pages, counts, options } = await response.json();
  assert.deepEqual([total, matched, pages, counts[''], counts.active], [2, 2, 1, 2, 1]);
  assert.deepEqual(options.branches, ['North', 'South']);
  // The server applies the filters, matching branch, MAS and program on the same enrollment.
  const ids = async (query) => (await (await directory(query)).json()).members.map((member) => member.id);
  assert.deepEqual(await ids('?branch=North&program=P2'), []);
  assert.deepEqual(await ids('?branch=South&mas=MAS2&program=P2'), ['M1']);
  assert.deepEqual(await ids('?search=ana%20santos'), ['M1']);
  assert.deepEqual(await ids('?sort=number&order=desc'), ['M2', 'M1']);
  assert.equal(canAddMember, false, 'only encoders are offered Add Member (New Sales)');
  assert.equal(members.length, 2);
  const ana = members.find((m) => m.id === 'M1');
  assert.equal(ana.enrollments.length, 2);
  assert.equal(ana.address, 'Blk 12, Mintal, Davao City');
  assert.equal(ana.claimantAddress, ana.address);
  assert.equal(ana.claimant, 'Pedro Santos');
  assert.equal(ana.status, 'Active');
  const { filterMemberDirectory, emptyDirectoryFilters, buildMemberDirectory } = h.load('lib/member-directory.ts');
  const filter = (values) => filterMemberDirectory(members, { ...emptyDirectoryFilters, ...values });
  assert.equal(filter({ branch: 'North', program: 'P2' }).length, 0);
  assert.equal(filter({ branch: 'South', mas: 'MAS2', program: 'P2' }).length, 1);
  ana.enrollments[0].accountStatus = 'U';
  ana.enrollments[1].accountStatus = '60D';
  ana.enrollments[1].temporarilySuspended = true;
  assert.equal(filter({ program: 'P1', accountStatus: '60D' }).length, 0);
  assert.equal(filter({ program: 'P2', accountStatus: '60D' }).length, 1);
  assert.equal(filter({ accountStatus: 'Suspended' }).length, 1);
  assert.equal(filter({ search: 'ana santos' }).length, 1);
  assert.equal(filter({ search: 'PH-002' })[0].enrollments.length, 0);
  assert.equal(filter({ status: 'Active', city: 'City', province: 'Province' }).length, 1);
  const record = { id: 'M1', number: 'PH-001', surname: 'Santos', firstName: 'Ana', middleName: '', nameExtension: '', birthdate: '', birthplace: '', gender: '', civilStatus: '', contact: '', address: '', status: '', claimant: '', claimantContact: '', claimantSameAddress: false, claimantAddress: '' };
  assert.throws(() => buildMemberDirectory([record, record], [], {}), /Duplicate member ID/);
  assert.equal(h.writes.length, 0);
});

test('attendance tracking lets Finance review one employee across a date range', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'finance', roleNames: ['Finance'], permissions: {} });
  h.rows.Employees = [[], ['MD-2099-0101', 'Ana Santos', 'MATINA', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'MD-2099-0101', 'BR-1']];
  h.rows.Branches = [[], ['BR-1', 'MATINA', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active']];
  const attendance = Array(18).fill(''); attendance[0] = 'ATT-1'; attendance[1] = 'MD-2099-0101'; attendance[2] = '2026-09-15'; attendance[3] = 'MATINA'; attendance[6] = '08:05:00'; attendance[7] = '17:00:00'; attendance[8] = 8.92; attendance[9] = 0; attendance[10] = 'Present'; attendance[11] = 5;
  h.rows.Attendance = [[], attendance];
  const route = h.load('app/api/attendance-tracking/route.ts');
  const response = await route.GET(new Request('http://localhost/api/attendance-tracking?from=2026-09-01&to=2026-09-30&employeeId=MD-2099-0101'));
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.employees[0].branches[0], 'MATINA · METRO DAVAO 1');
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].lateMinutes, 5);
});

test('attendance sheet lists every day and totals what payroll counts', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'finance', roleNames: ['Finance'], permissions: {} });
  const { attendanceSheet, sumSummaries } = h.load('lib/attendance-sheet.ts');
  const day = (date, values = {}) => ({ id: `ATT-${date}`, employeeId: 'E1', attendanceDate: date, branch: 'MATINA', scheduledTimeIn: '08:00', scheduledTimeOut: '17:00', timeIn: '', timeOut: '', workedHours: 0, overtimeHours: 0, status: 'Present', lateMinutes: 0, undertimeMinutes: 0, leaveType: '', leaveApprovalStatus: '', notes: '', createdAt: '', updatedAt: '', ...values });
  const records = [
    day('2026-10-02', { timeIn: '08:00', timeOut: '17:00' }),
    day('2026-10-03', { timeIn: '08:30', timeOut: '17:00', lateMinutes: 10 }),
    day('2026-10-04', { timeIn: '09:00', timeOut: '12:00', undertimeMinutes: 240 }),
    day('2026-10-06', { status: 'Absent', notes: 'Absent by system: no clock-in by 11:59 PM and not marked by management.' }),
    day('2026-10-09', { status: 'Leave', leaveType: 'Vacation', leaveApprovalStatus: 'Pending' }),
  ];
  const { days, summary } = attendanceSheet({
    employee: { branch: 'MATINA', dateHired: '2026-10-02' }, records,
    declaredDays: [{ date: '2026-10-05', allBranches: true, branchNames: [] }], from: '2026-10-01', to: '2026-10-10', today: '2026-10-08', payLeave: true,
  });
  assert.deepEqual(days.map((item) => item.status), ['Before hire', 'Present', 'Late', 'Present', 'Non-working day', 'Absent (system)', 'No record', 'Not clocked in', 'Leave', 'Upcoming']);
  assert.equal(days[3].restDayWork, true, 'worked on a Sunday');
  // Working days so far: Oct 2, 3, 6, 7 (Oct 1 before hire, Sunday, the declared day and today not counted).
  assert.equal(summary.scheduledDays, 4);
  assert.deepEqual([summary.present, summary.restDayWork, summary.lateDays, summary.lateMinutes, summary.undertimeDays, summary.undertimeMinutes], [3, 1, 1, 10, 1, 240]);
  assert.deepEqual([summary.absent, summary.systemAbsent, summary.noRecord, summary.approvedLeave, summary.otherLeave], [1, 1, 1, 0, 1]);
  assert.equal(summary.daysPayable, 3, 'present + approved leave, as payroll counts');
  assert.equal(summary.regularHours, 18.5);
  assert.equal(summary.attendanceRate, 50, 'two of four expected working days (the Sunday is extra)');
  assert.equal(sumSummaries([summary, summary]).present, 6);

  // The paper sheet's grid codes; a paper "P" (Present, no times) counts present, and paper time-ins are not flagged for a missing time-out.
  const { gridCell, PAPER_SHEET_NOTE } = h.load('lib/attendance-sheet.ts');
  assert.deepEqual(days.map((item) => gridCell(item).code), ['', '8:00', '8:30', '9:00', '', 'A', 'ND', '', 'L', '']);
  assert.equal(gridCell(days[2]).tone, 'late');
  assert.equal(gridCell(days[4]).tone, 'closed');
  const paper = attendanceSheet({
    employee: { branch: 'MATINA', dateHired: '' }, declaredDays: [], from: '2026-10-01', to: '2026-10-03', today: '2026-10-08',
    records: [day('2026-10-01', { notes: PAPER_SHEET_NOTE }), day('2026-10-02', { timeIn: '07:43', notes: `${PAPER_SHEET_NOTE} (time in only)` }), day('2026-10-03', { status: 'Day Off' })],
  });
  assert.deepEqual(paper.days.map((item) => gridCell(item).code), ['P', '7:43', 'RD']);
  assert.deepEqual([paper.summary.present, paper.summary.missingTimeOut, paper.summary.dayOff, paper.summary.daysPayable], [2, 0, 1, 2]);

  h.rows.Employees = [[], ['MD-2099-0101', 'Ana Santos', 'MATINA', 'MAS', 'active'], ['MD-2099-0102', 'Old Staff', 'MATINA', 'MAS', 'resigned']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'MD-2099-0101', 'BR-1']];
  h.rows.Branches = [[], ['BR-1', 'MATINA', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active']];
  const attendance = Array(18).fill(''); attendance[0] = 'ATT-1'; attendance[1] = 'MD-2099-0101'; attendance[2] = '2026-09-15'; attendance[3] = 'MATINA'; attendance[6] = '08:05:00'; attendance[7] = '17:00:00'; attendance[8] = 8.92; attendance[9] = 0; attendance[10] = 'Present'; attendance[11] = 5;
  h.rows.Attendance = [[], attendance];
  const route = h.load('app/api/attendance-sheet/route.ts');
  const all = await (await route.GET(new Request('http://localhost/api/attendance-sheet?from=2026-09-01&to=2026-09-30'))).json();
  assert.equal(all.success, true, JSON.stringify(all));
  assert.deepEqual(all.rows.map((row) => row.employee.id), ['MD-2099-0101'], 'resigned staff without attendance are left out');
  assert.equal(all.rows[0].summary.present, 1);
  assert.equal(all.rows[0].summary.lateMinutes, 5);
  assert.equal(all.rows[0].cells.length, 30, 'one grid cell per day');
  assert.equal(all.rows[0].cells[14].code, '8:05');
  const one = await (await route.GET(new Request('http://localhost/api/attendance-sheet?from=2026-09-01&to=2026-09-30&employeeId=MD-2099-0101'))).json();
  assert.equal(one.days.length, 30, 'every day of the range');
  assert.equal(one.days.find((item) => item.date === '2026-09-15').status, 'Late');
  h.setUser({ userId: 'U2', employeeId: 'MD-2099-0101', name: 'ana', roleNames: ['MAS'], permissions: {} });
  assert.equal((await route.GET(new Request('http://localhost/api/attendance-sheet?from=2026-09-01&to=2026-09-30'))).status, 403);
});

test('an employee sees a Notice to Explain issued to them, confirms receipt and explains; others never see it', async () => {
  const admin = { userId: 'USR-9', employeeId: 'MD-2099-0900', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } };
  const h = harness(admin);
  h.rows.Employees = [[], ['MD-2099-0900', 'Admin Person', 'BR-1', 'Administrator', 'active'], ['MD-2099-0901', 'Rina Cruz', 'BR-1', 'MAS', 'active'], ['MD-2099-0902', 'Other Person', 'BR-1', 'MAS', 'active']];
  const issued = await h.load('app/api/nte/route.ts').POST(request({ employeeId: 'MD-2099-0901', reason: 'Late remittance', details: 'Remitted two days late.' }));
  assert.equal(issued.status, 201, JSON.stringify(await issued.clone().json()));
  const { id } = await issued.json();
  const mine = h.load('app/api/nte/mine/route.ts');
  const counts = async () => h.load('lib/notifications.ts').getNotificationCounts({ ...employee, permissions: {} });
  const patch = (body) => mine.PATCH(new Request('http://localhost/api/nte/mine', { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
  const employee = { userId: 'USR-10', employeeId: 'MD-2099-0901', name: 'rina', roleNames: ['MAS'], permissions: {} };

  h.setUser(employee);
  let list = await (await mine.GET()).json();
  assert.deepEqual(list.notices.map((nte) => [nte.id, nte.reason, nte.acknowledgedAt]), [[id, 'Late remittance', '']]);
  assert.equal((await counts())['/my-notices'], 1);
  assert.equal((await patch({ id, action: 'acknowledge' })).status, 200);
  assert.equal((await patch({ id, action: 'explain', explanation: 'x' })).status, 400);
  assert.equal((await patch({ id, action: 'explain', explanation: 'The bank was closed on the due date.' })).status, 200);
  list = await (await mine.GET()).json();
  assert.ok(list.notices[0].acknowledgedAt && list.notices[0].explainedAt);
  assert.equal((await counts())['/my-notices'], undefined);

  // Another employee neither sees nor answers it.
  h.setUser({ ...employee, userId: 'USR-11', employeeId: 'MD-2099-0902' });
  assert.equal((await (await mine.GET()).json()).notices.length, 0);
  assert.equal((await patch({ id, action: 'explain', explanation: 'Not mine to answer.' })).status, 400);

  // The administrator reads the reply; a withdrawn notice can no longer be answered.
  h.setUser(admin);
  const all = await (await h.load('app/api/nte/route.ts').GET()).json();
  assert.equal(all.notices.find((nte) => nte.id === id).explanation, 'The bank was closed on the due date.');
  // The explanation shows as a number on Employees until an administrator marks it reviewed.
  const adminCounts = () => h.load('lib/notifications.ts').getNotificationCounts(admin);
  assert.equal((await adminCounts())['/employees'], 1);
  const reviewed = await h.load('app/api/nte/route.ts').PATCH(new Request('http://localhost/api/nte', { method: 'PATCH', body: JSON.stringify({ id, action: 'reviewed' }), headers: { 'Content-Type': 'application/json' } }));
  assert.equal(reviewed.status, 200, JSON.stringify(await reviewed.clone().json()));
  assert.equal((await adminCounts())['/employees'], undefined, 'reviewed explanations leave the number');
  assert.ok((await (await h.load('app/api/nte/route.ts').GET()).json()).notices.find((nte) => nte.id === id).reviewedAt);
  await h.load('app/api/nte/route.ts').PATCH(new Request('http://localhost/api/nte', { method: 'PATCH', body: JSON.stringify({ id, reason: 'Issued by mistake' }), headers: { 'Content-Type': 'application/json' } }));
  h.setUser(employee);
  assert.equal((await patch({ id, action: 'explain', explanation: 'A revised reply.' })).status, 400);
});

test('a member without a contact number gets the claimant contact, when it is a real number', () => {
  const { memberContactOrClaimant } = harness().load('lib/member-records.ts');
  assert.equal(memberContactOrClaimant('', '0917 123 4567'), '0917 123 4567');
  assert.equal(memberContactOrClaimant('09181112222', '0917 123 4567'), '09181112222', 'the member own number wins');
  assert.equal(memberContactOrClaimant('', 'N/A'), '');
  assert.equal(memberContactOrClaimant(' ', '0'), '');
});

test('an old-sheet receipt that was never priced moves to a program without tiers for its NOP and stays unpriced (PH-10212782)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  await seed('programs', [{ program_id: 'DP-210', program_name: 'D-210', base_pay: 250 }, { program_id: 'DP-250', program_name: 'D-250 FG', base_pay: 250 }]);
  await seed('program_incentives', [{ incentive_id: 'FG-MAS', program_id: 'DP-250', role: 'MAS', from_month: 13, to_month: 120, incentive_type: 'percentage', mark_up: 0, incentive_amount: 15 }]);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'S', first_name: 'A' }]);
  await seed('member_programs', [{ enrollment_id: 'E1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-210', doi: '2025-10-15', branch: 'BR-1', mas: 'M', status: 'Active' }]);
  await seed('collections', [{ collection_id: 'COL-LEG-1', collection_batch_id: 'CBT', enrollment_id: 'E1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-210', or_number: 'OR-1', or_date: '2026-09-05', amount_collected: 250, month_from: '2026-09', month_to: '2026-09', nop_from: 12, nop_to: 12, status: 'Posted' }]);
  const route = h.load('app/api/programs/transfer/route.ts');
  const response = await route.POST(request({ from: 'DP-210', to: 'DP-250', enrollmentIds: ['E1'], reason: 'Old sheet said 210' }));
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.unpriced, 1, 'listed as not priced');
  assert.deepEqual(await query("select program_id, remittance_amount from collections where collection_id = 'COL-LEG-1'"), [{ program_id: 'DP-250', remittance_amount: null }], 'moved, still unpriced');
});

test('Programs → Transfer members moves, merges or leaves each account', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  await seed('programs', [{ program_id: 'DP-OLD', program_name: 'D-300 (NEW)', base_pay: 300 }, { program_id: 'DP-NEW', program_name: 'D-300 (Bracketing)', base_pay: 300 }, { program_id: 'DP-400', program_name: 'D-400', base_pay: 400 }]);
  await seed('members', [1, 2, 3].map((n) => ({ member_id: `MEM-${n}`, member_number: `PH-${n}`, surname: `S${n}`, first_name: 'A' })));
  await seed('member_programs', [
    { enrollment_id: 'E1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-OLD', doi: '2026-06-15', branch: 'BR-1', mas: 'M', status: 'Active' },
    { enrollment_id: 'E2-OLD', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-OLD', doi: '2026-06-20', branch: 'BR-1', mas: 'M', status: 'Active' },
    { enrollment_id: 'E2-NEW', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-NEW', doi: '2026-06-10', branch: 'BR-1', mas: 'M', status: 'Active' },
    { enrollment_id: 'E3-OLD', member_id: 'MEM-3', member_number: 'PH-3', program_id: 'DP-OLD', doi: '2026-06-15', branch: 'BR-1', mas: 'M', status: 'Active' },
    { enrollment_id: 'E3-NEW', member_id: 'MEM-3', member_number: 'PH-3', program_id: 'DP-NEW', doi: '2026-06-15', branch: 'BR-1', mas: 'M', status: 'Active' },
  ]);
  const col = (id, enrollment, member, program, month, nop) => ({ collection_id: id, collection_batch_id: 'CBT', enrollment_id: enrollment, member_id: member, member_number: member.replace('MEM', 'PH'), program_id: program, or_number: id, or_date: `${month}-05`, amount_collected: 300, month_from: month, month_to: month, nop_from: nop, nop_to: nop, status: 'Posted', remittance_amount: 300 });
  await seed('collections', [
    col('C1', 'E1', 'MEM-1', 'DP-OLD', '2026-07', 2),
    col('C2a', 'E2-NEW', 'MEM-2', 'DP-NEW', '2026-07', 2), col('C2b', 'E2-NEW', 'MEM-2', 'DP-NEW', '2026-08', 3), col('C2c', 'E2-OLD', 'MEM-2', 'DP-OLD', '2026-09', 2),
    col('C3a', 'E3-NEW', 'MEM-3', 'DP-NEW', '2026-07', 2), col('C3b', 'E3-OLD', 'MEM-3', 'DP-OLD', '2026-07', 2),
  ]);
  const route = h.load('app/api/programs/transfer/route.ts');
  const options = await (await route.GET(new Request('http://localhost/api/programs/transfer?program=DP-OLD'))).json();
  assert.deepEqual(options.targets.map((item) => item.id), ['DP-NEW', 'DP-400'], 'any other program, whatever its pay');
  const targetsOnly = await (await route.GET(new Request('http://localhost/api/programs/transfer?targets=1&program=DP-OLD'))).json();
  assert.deepEqual([targetsOnly.targets.map((item) => item.id), targetsOnly.accounts], [['DP-NEW', 'DP-400'], undefined], 'Members -> Transfer lists only the programs');
  assert.equal(options.accounts.length, 3);
  const post = (body) => route.POST(request(body));
  const notWhole = await (await post({ from: 'DP-OLD', to: 'DP-400', all: true, reason: 'test' })).json();
  assert.deepEqual([notWhole.moved, notWhole.merged, notWhole.left.length], [0, 0, 3], 'P300 receipts are not whole P400 months: every account is left');
  assert.match(notWhole.left[0].why, /not a whole number of ₱400 months/);
  const missingTier = await (await post({ from: 'DP-OLD', to: 'DP-NEW', all: true, reason: 'Same plan' })).json();
  assert.match(missingTier.message, /Cannot recalculate incentives/);
  assert.equal((await query("select program_id from member_programs where enrollment_id='E1'"))[0].program_id, 'DP-OLD', 'a missing tier rolls back the program/account move');
  assert.equal((await query("select count(*)::int as n from member_programs where enrollment_id='E2-OLD'"))[0].n, 1, 'merged source account also survives rollback');
  await seed('program_incentives', [{ incentive_id: 'NEW-MAS', program_id: 'DP-NEW', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'fixed', mark_up: 0, incentive_amount: 75 }]);
  const response = await post({ from: 'DP-OLD', to: 'DP-NEW', all: true, removeWhenEmpty: true, reason: 'Same plan' });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  // Owner, October 16, 2026: a member whose target account already has payments is merged too (E3: both paid July).
  assert.deepEqual([result.moved, result.merged, result.left.map((item) => item.enrollmentId), result.removal], [1, 2, [], 'deleted']);
  const enrollments = await query("select enrollment_id, program_id, doi::text as doi from member_programs order by enrollment_id");
  assert.deepEqual(enrollments.map((row) => [row.enrollment_id, row.program_id]), [['E1', 'DP-NEW'], ['E2-NEW', 'DP-NEW'], ['E3-NEW', 'DP-NEW']], 'E2-OLD and E3-OLD merged away');
  assert.equal(enrollments.find((row) => row.enrollment_id === 'E2-NEW').doi, '2026-06-10', 'the earlier DOI is kept');
  const merged = await query("select collection_id, enrollment_id, nop_from from collections where member_id = 'MEM-2' order by month_from");
  assert.deepEqual(merged.map((row) => [row.collection_id, row.enrollment_id, row.nop_from]), [['C2a', 'E2-NEW', 2], ['C2b', 'E2-NEW', 3], ['C2c', 'E2-NEW', 4]], 'payments joined and numbered on from NOP 2');
  assert.deepEqual(await query("select collection_id, remittance_amount::float8 as share from collections where collection_id in ('C1','C2a','C2b','C2c') order by collection_id"), ['C1','C2a','C2b','C2c'].map(collection_id => ({collection_id, share:225})), 'moved and merged histories use target incentives');
  const both = await query("select collection_id, enrollment_id, nop_from, month_from from collections where member_id = 'MEM-3' order by nop_from");
  assert.deepEqual(both.map((row) => [row.collection_id, row.enrollment_id, row.nop_from, row.month_from]), [['C3a', 'E3-NEW', 2, '2026-07'], ['C3b', 'E3-NEW', 3, '2026-08']], 'both July payments joined, numbered on in OR-date order');
  assert.equal((await query("select count(*)::int as n from programs where program_id = 'DP-OLD'"))[0].n, 0, 'nothing uses the emptied program, so it is deleted');
  h.setUser({ userId: 'USR-1', employeeId: 'DPE-1', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await route.GET(new Request('http://localhost/api/programs/transfer?program=DP-NEW'))).status, 403, 'administrators only');
});

test('Transfer members to a program with a different pay counts each receipt again in the new monthly pay', async () => {
  await seedClerk();
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  await seed('programs', [{ program_id: 'DP-300', program_name: 'D-300', base_pay: 300 }, { program_id: 'DP-150', program_name: 'D-150', base_pay: 150 }, { program_id: 'DP-FLEX', program_name: 'D-210 HG', base_pay: 200, flexible: true }]);
  await seed('members', [1, 2, 3].map((n) => ({ member_id: `MEM-${n}`, member_number: `PH-${n}`, surname: `S${n}`, first_name: 'A' })));
  await seed('member_programs', [
    { enrollment_id: 'E1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-300', doi: '2026-06-15', branch: 'BR-1', mas: 'M', status: 'Active' },
    { enrollment_id: 'E2', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-300', doi: '2026-06-15', branch: 'BR-1', mas: 'M', status: 'Active' },
    { enrollment_id: 'E2-150', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-150', doi: '2026-05-15', branch: 'BR-1', mas: 'M', status: 'Active' },
    { enrollment_id: 'E3', member_id: 'MEM-3', member_number: 'PH-3', program_id: 'DP-300', doi: '2026-06-15', branch: 'BR-1', mas: 'M', status: 'Active' },
  ]);
  const col = (id, enrollment, member, program, month, nop, amount, months = 1) => ({ collection_id: id, collection_batch_id: 'CBT', enrollment_id: enrollment, member_id: member, member_number: member.replace('MEM', 'PH'), program_id: program, or_number: id, or_date: `${month}-05`, amount_collected: amount, month_from: month, month_to: `2026-${String(Number(month.slice(5)) + months - 1).padStart(2, '0')}`, nop_from: nop, nop_to: nop + months - 1, status: 'Posted' });
  await seed('collections', [
    col('C1a', 'E1', 'MEM-1', 'DP-300', '2026-07', 2, 300), col('C1b', 'E1', 'MEM-1', 'DP-300', '2026-08', 3, 600, 2),
    col('C2a', 'E2-150', 'MEM-2', 'DP-150', '2026-06', 2, 150), col('C2b', 'E2', 'MEM-2', 'DP-300', '2026-07', 2, 300),
    col('C3', 'E3', 'MEM-3', 'DP-300', '2026-07', 2, 450),
  ]);
  await seed('program_incentives', [{ incentive_id: '150-MAS', program_id: 'DP-150', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'fixed', mark_up: 0, incentive_amount: 50 }]);
  const route = h.load('app/api/programs/transfer/route.ts');
  const response = await route.POST(request({ from: 'DP-300', to: 'DP-150', all: true, reason: 'Wrong program' }));
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.deepEqual([result.moved, result.merged, result.left.map((item) => item.enrollmentId)], [2, 1, []], 'P450 is three P150 months, so E3 moves too');
  const rows = await query("select collection_id, enrollment_id, nop_from, nop_to, month_from, month_to, amount_collected::float8 as amount from collections order by collection_id");
  assert.deepEqual(rows.map((row) => [row.collection_id, row.enrollment_id, row.nop_from, row.nop_to, row.month_from, row.month_to, row.amount]), [
    ['C1a', 'E1', 2, 3, '2026-07', '2026-08', 300], ['C1b', 'E1', 4, 7, '2026-09', '2026-12', 600],
    ['C2a', 'E2-150', 2, 2, '2026-06', '2026-06', 150], ['C2b', 'E2-150', 3, 4, '2026-07', '2026-08', 300],
    ['C3', 'E3', 2, 4, '2026-07', '2026-09', 450],
  ], 'amounts kept; months = amount / new pay, numbered on by OR date from the DOI');
  // Paid through December 2026: ahead (ADV) before December, up to date (U) in December. It follows today's date, so
  // it is not checked later (the months themselves are checked above).
  const manilaMonth = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 7);
  if (manilaMonth <= '2026-12') assert.equal((await query("select account_status from member_programs where enrollment_id = 'E1'"))[0].account_status, manilaMonth < '2026-12' ? 'ADV' : 'U', 'paid through December');
  assert.equal((await query("select remittance_amount::float8 as share from collections where collection_id = 'C1b'"))[0].share, 400, 'incentives of the new program for four months');

  // Into a flexible program: a receipt keeps its months while each gets the minimum, else as many minimums as it holds;
  // a receipt below the minimum leaves its account.
  await seed('program_incentives', [{ incentive_id: 'FLEX-MAS', program_id: 'DP-FLEX', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'fixed', mark_up: 0, incentive_amount: 50 }]);
  const flex = await (await route.POST(request({ from: 'DP-150', to: 'DP-FLEX', all: true, reason: 'Flexible plan' }))).json();
  assert.deepEqual([flex.moved, flex.left.map((item) => item.enrollmentId)], [2, ['E2-150']], JSON.stringify(flex));
  assert.match(flex.left[0].why, /less than the ₱200 minimum/);
  const flexRows = await query("select collection_id, nop_from, nop_to, month_from, month_to from collections where enrollment_id in ('E1','E3') order by collection_id");
  assert.deepEqual(flexRows.map((row) => [row.collection_id, row.nop_from, row.nop_to, row.month_from, row.month_to]), [
    ['C1a', 2, 2, '2026-07', '2026-07'], ['C1b', 3, 5, '2026-08', '2026-10'], ['C3', 2, 3, '2026-07', '2026-08'],
  ]);
});

test('per-MAS report CVE: what each MAS was expected to collect in the period', async () => {
  const h = harness();
  const { duesIn, expectedByMas } = h.load('lib/mas-expected.ts');
  // Monthly dues on the DOI's day from the month after the DOI (the last day of a shorter month).
  assert.deepEqual(duesIn('2026-01-31', '2026-02-01', '2026-04-30'), ['2026-02-28', '2026-03-31', '2026-04-30']);
  assert.deepEqual(duesIn('2026-10-03', '2026-10-01', '2026-10-31'), [], 'the DOI month is the New Sale');
  assert.deepEqual(duesIn('2026-08-05', '2026-10-05', '2026-10-11'), ['2026-10-05'], 'a week holds the dues that fall in it');
  await seed('programs', [{ program_id: 'DP-1', program_name: 'P', base_pay: 300 }]);
  await seed('members', [1, 2, 3].map((n) => ({ member_id: `M${n}`, member_number: `PH-${n}`, surname: 'S', first_name: 'A' })));
  await seed('member_programs', [
    { enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-1', program_id: 'DP-1', doi: '2026-06-10', branch: 'BUHANGIN', mas: 'INTAS, BELLOSA', status: 'Active', account_status: 'U' },
    { enrollment_id: 'E2', member_id: 'M2', member_number: 'PH-2', program_id: 'DP-1', doi: '2026-09-20', branch: 'Buhangin', mas: 'Intas, Bellosa', status: 'Active', account_status: '60D' },
    { enrollment_id: 'E3', member_id: 'M3', member_number: 'PH-3', program_id: 'DP-1', doi: '2026-05-01', branch: 'BUHANGIN', mas: 'INTAS, BELLOSA', status: 'Active', account_status: 'Forfeited' },
  ]);
  const month = await expectedByMas('2026-10-01', '2026-10-31', ['BUHANGIN']);
  assert.deepEqual(month.get('intas, bellosa'), { accounts: 2, gross: 600 }, 'two open accounts due in October; the forfeited one is not expected');
  const year = await expectedByMas('2026-01-01', '2026-12-31', ['BUHANGIN']);
  assert.deepEqual(year.get('intas, bellosa'), { accounts: 2, gross: 300 * (6 + 3) }, 'yearly adds every month due (July–December and October–December)');
});

test('an open account of a member marked Deceased takes no collections and leaves statuses, CVE and counts; its statement stays', async () => {
  const h = harness();
  await seedAccount({ enrollment: 'ENR-DEAD', member: 'MEM-DEAD', memberNumber: 'PH-DEAD', doi: '2026-06-10', branch: 'BR-1', mas: 'MAS-2' });
  await seed('members', [{ member_id: 'MEM-LIVE', member_number: 'PH-LIVE', surname: 'Cruz', first_name: 'Ben' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-LIVE', member_id: 'MEM-LIVE', member_number: 'PH-LIVE', program_id: 'DP-1', doi: '2026-06-10', branch: 'BR-1', mas: 'MAS-2', status: 'Active' }]);
  const lookup = async () => { const response = await h.load('app/api/collections/route.ts').GET(new Request('http://localhost/api/collections?memberId=MEM-DEAD&programId=DP-1&branch=BR-1&mas=MAS-2')); return { status: response.status, body: await response.json() }; };
  const { accountReport, loadAccountData } = h.load('lib/account-data.ts');
  const { expectedByMas } = h.load('lib/mas-expected.ts');
  const ids = async (scope) => (await accountReport(scope)).rows.map((row) => row.id).sort();
  assert.equal((await lookup()).status, 200, 'alive: the account takes collections');
  assert.deepEqual((await expectedByMas('2026-10-01', '2026-10-31', ['BR-1'])).get('mas-2'), { accounts: 2, gross: 700 });

  // Marked Deceased by hand, with no Dropout: the account stays open but is left out like a deactivated one.
  await query("update members set status = 'Deceased' where member_id = 'MEM-DEAD'");
  const refused = await lookup();
  assert.equal(refused.status, 404);
  assert.match(refused.body.message, /member marked Deceased, takes no collections/);
  assert.deepEqual(await ids(), ['ENR-LIVE'], 'status sync, standing and Follow Up read accountReport');
  assert.deepEqual(await ids({ includeDeceased: true }), ['ENR-DEAD', 'ENR-LIVE']);
  assert.deepEqual((await expectedByMas('2026-10-01', '2026-10-31', ['BR-1'])).get('mas-2'), { accounts: 1, gross: 350 }, 'not expected to pay in CVE');
  assert.ok((await h.load('lib/statement-of-account.ts').listStatementAccounts()).some((row) => row.id === 'ENR-DEAD'), 'the SOA picker still lists it, for a claim');
  assert.deepEqual((await loadAccountData({ memberId: 'MEM-DEAD', includeDeactivated: true })).accounts.map((account) => account.id), ['ENR-DEAD'], 'corrections still load it');

  // Dropped through Dropouts (deactivated with a date): MAM counts it up to that month, as for any dropped account.
  await query("update member_programs set status = 'Deactivated', deactivated_on = '2026-10-15' where enrollment_id = 'ENR-DEAD'");
  assert.deepEqual((await loadAccountData({ includeDeactivatedFrom: '2026-10-01' })).accounts.map((account) => account.id).sort(), ['ENR-DEAD', 'ENR-LIVE']);
  // Marked Deceased by mistake and corrected: it takes collections again once reactivated.
  await query("update members set status = 'Active' where member_id = 'MEM-DEAD'");
  await query("update member_programs set status = 'Active', deactivated_on = null where enrollment_id = 'ENR-DEAD'");
  assert.equal((await lookup()).status, 200);
});

test('per-MAS report CVE counted in the database matches the due-date rule for month ends, weeks and years', async () => {
  const h = harness();
  const { duesIn, expectedByMas } = h.load('lib/mas-expected.ts');
  await seed('programs', [{ program_id: 'DP-1', program_name: 'P', base_pay: 350.5 }, { program_id: 'DP-2', program_name: 'Q', base_pay: 210 }]);
  const dois = ['2027-10-15', '2027-01-29', '2027-01-30', '2027-01-31', '2026-12-31', '2027-02-28', '2027-03-01', '2027-11-20', '2028-01-31', '2025-06-30', '2027-12-31'];
  await seed('members', dois.map((_, n) => ({ member_id: `M${n}`, member_number: `PH-${n}`, surname: 'S', first_name: 'A' })));
  await seed('member_programs', dois.map((doi, n) => ({ enrollment_id: `E${n}`, member_id: `M${n}`, member_number: `PH-${n}`, program_id: n % 2 ? 'DP-2' : 'DP-1', doi, branch: 'MATINA', mas: n % 3 ? 'Ana' : ' BEN ', status: 'Active', account_status: 'U' })));
  await seed('members', [{ member_id: 'M-NOMAS', member_number: 'PH-X', surname: 'S', first_name: 'A' }]);
  await seed('member_programs', [{ enrollment_id: 'E-NOMAS', member_id: 'M-NOMAS', member_number: 'PH-X', program_id: 'DP-1', doi: '2027-01-15', branch: 'MATINA', mas: '  ', status: 'Active', account_status: 'U' }]);
  const periods = [['2027-02-01', '2027-02-28'], ['2028-02-01', '2028-02-29'], ['2027-02-24', '2027-03-02'], ['2027-04-26', '2027-05-02'], ['2027-01-01', '2027-12-31'], ['2027-03-01', '2027-03-01'], ['2027-11-29', '2027-12-05'], ['2028-01-01', '2028-03-31']];
  for (const [from, to] of periods) {
    const want = new Map();
    dois.forEach((doi, n) => {
      if (doi > to) return;
      const dues = duesIn(doi, from, to).length;
      if (!dues) return;
      const mas = n % 3 ? 'ana' : 'ben', entry = want.get(mas) ?? { accounts: 0, gross: 0 };
      want.set(mas, { accounts: entry.accounts + 1, gross: Math.round((entry.gross + dues * (n % 2 ? 210 : 350.5)) * 100) / 100 });
    });
    assert.deepEqual(Object.fromEntries(await expectedByMas(from, to, ['matina'])), Object.fromEntries(want), `${from} to ${to}`);
  }
});

test('deleting a remittance keeps its entries for adjustments, or deletes them with it for duplicates', async () => {
  const h = harness();
  const { planDeletion, deleteRecord } = h.load('lib/admin-delete.ts');
  const run = (work) => h.load('lib/encoder-context.ts').runAsSystem(work);
  const setUp = async (remittance) => {
    await seed('remittances', [{ remittance_id: remittance, status: 'Pending Approval', mas: 'MAS-2', date_remitted: '2026-10-21' }]);
    await seed('collections', [
      { collection_id: `${remittance}-C1`, collection_batch_id: `${remittance}-B`, enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: `${remittance} 1 A`, amount_collected: 350, status: 'Posted', linked_remittance_id: remittance, remittance_status: 'Pending Approval' },
      { collection_id: `${remittance}-C2`, collection_batch_id: `${remittance}-B`, enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: `${remittance} 2 A`, amount_collected: 350, status: 'Posted', remittance_status: 'Pending Approval' },
    ]);
    await seed('remittance_collections', [{ remittance_collection_id: `${remittance}-L2`, remittance_id: remittance, collection_id: `${remittance}-C2` }]);
  };
  await seedAccount();
  await seed('collections', [{ collection_id: 'OTHER', collection_batch_id: 'CBT-O', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: '9 A', amount_collected: 350, status: 'Posted', remittance_status: 'Outstanding' }]);

  // The remittance only: its entries stay, Outstanding again.
  await setUp('REM-ADJ');
  await run(() => deleteRecord('remittance', 'REM-ADJ', 'adjustments'));
  assert.deepEqual((await query("select collection_id, remittance_status from collections where collection_id like 'REM-ADJ%' order by 1")).map((row) => [row.collection_id, row.remittance_status]), [['REM-ADJ-C1', 'Outstanding'], ['REM-ADJ-C2', 'Outstanding']]);

  // With its entries: the slip, its links and its collections go; the member's other collection stays.
  await setUp('REM-DUP');
  const plan = await planDeletion('remittance', 'REM-DUP', undefined, { withEntries: true });
  assert.deepEqual(plan.blockers, [], 'its own remittance does not block deleting its entries');
  assert.deepEqual(plan.ids.collections.sort(), ['REM-DUP-C1', 'REM-DUP-C2']);
  assert.ok(plan.effects.includes('1 remittance') && plan.effects.includes('2 collections'), plan.effects.join(', '));
  await run(() => deleteRecord('remittance', 'REM-DUP', 'Duplicate entries', { withEntries: true }));
  assert.equal((await query("select count(*)::int as n from remittances where remittance_id = 'REM-DUP'"))[0].n, 0);
  assert.equal((await query("select count(*)::int as n from remittance_collections where remittance_id = 'REM-DUP'"))[0].n, 0);
  assert.equal((await query("select count(*)::int as n from collections where collection_id like 'REM-DUP%'"))[0].n, 0, 'the duplicates leave reports and the OR check');
  assert.equal((await query("select count(*)::int as n from collections where collection_id = 'OTHER'"))[0].n, 1, 'other entries of the member stay');
  const [correction] = await query("select module, reason from record_corrections where record_id = 'REM-DUP'");
  assert.deepEqual([correction.module, correction.reason], ['Delete remittance with its entries', 'Duplicate entries']);
});

test('an Administrator deletes one account entered by mistake; the member and their other account stay (October 28, 2026)', async () => {
  // PH-24581942: an empty D-190 account with no New Sale could not be deleted (only by its New Sale or the whole member).
  const h = harness();
  const { planDeletion, deleteRecord } = h.load('lib/admin-delete.ts');
  const run = (work) => h.load('lib/encoder-context.ts').runAsSystem(work);
  await seedAccount();
  await seed('programs', [{ program_id: 'DP-2', program_name: 'D-190', base_pay: 190 }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-2', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-2', doi: '2026-01-15', branch: 'BR-1', mas: 'MAS-2', status: 'Deactivated' }]);
  await seed('member_transfers', [{ transfer_id: 'MTR-2', enrollment_id: 'ENR-2', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-2', from_mas: 'A', to_mas: 'B', reason: 'reassigned' }]);
  await seed('collections', [{ collection_id: 'KEEP', collection_batch_id: 'CBT-K', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: '1 A', amount_collected: 350, status: 'Posted', remittance_status: 'Outstanding' }]);
  // Only a deactivated account: an active one is refused.
  await query("update member_programs set status = 'Active' where enrollment_id = 'ENR-2'");
  assert.match((await planDeletion('account', 'ENR-2')).blockers.join(' '), /Only a deactivated account/);
  await assert.rejects(run(() => deleteRecord('account', 'ENR-2', 'Program entered by mistake')), /Only a deactivated account/);
  await query("update member_programs set status = 'Deactivated' where enrollment_id = 'ENR-2'");
  await assert.rejects(run(() => deleteRecord('account', 'ENR-2', '')), /reason/, 'a reason is required');
  const plan = await planDeletion('account', 'ENR-2');
  assert.deepEqual([plan.blockers, plan.ids.enrollments, plan.ids.members, plan.ids.collections], [[], ['ENR-2'], [], []]);
  assert.ok(plan.effects.includes('1 transfer record') && plan.effects.includes('the member stays'), plan.effects.join(', '));
  await run(() => deleteRecord('account', 'ENR-2', 'Program entered by mistake'));
  assert.deepEqual((await query("select enrollment_id from member_programs where member_id = 'MEM-1' order by 1")).map((row) => row.enrollment_id), ['ENR-1']);
  assert.equal((await query("select count(*)::int as n from members where member_id = 'MEM-1'"))[0].n, 1);
  assert.equal((await query("select count(*)::int as n from collections where collection_id = 'KEEP'"))[0].n, 1);
  assert.equal((await query("select module from record_corrections where record_id = 'ENR-2'"))[0].module, 'Delete account');
});

test('an inactive program takes no new sale from a MAS submission (owner, November 27, 2026)', () => {
  const h = harness();
  const { inactiveProgramProblem } = h.load('lib/sale-submissions.ts');
  const programs = [{ id: 'P1', code: 'A', name: 'Plan A', status: 'active' }, { id: 'P2', code: 'B', name: 'Plan B', status: 'inactive' }];
  assert.equal(inactiveProgramProblem([{ program: { programId: 'P1' } }, { program: { programCode: 'A' } }], programs), '', 'active programs pass, by id or by code');
  assert.match(inactiveProgramProblem([{ program: { programId: 'P1' } }, { program: { programId: 'P2' } }], programs), /^Sale #2: Plan B is inactive/);
  assert.match(inactiveProgramProblem([{ program: { programCode: 'B' } }], programs), /inactive/, 'older cards name the program by code');
  assert.equal(inactiveProgramProblem([{ program: {} }, { program: { programId: 'NONE' } }], programs), '', 'no program, or one not found, is left to the clerk');
});

test('renumbering starts from the first payment of the account, never from the DOI', () => {
  const h = harness();
  const { renumber, numberingStart } = h.load('lib/entry-edit.ts');
  const paid = [{ id: 'C1', enrollmentId: 'E1', orDate: '2026-01-20', orNumber: '1 A', monthFrom: '2026-02', monthTo: '2026-02', nopFrom: 1, nopTo: 1, amount: 350, dateRemitted: '', mas: '' }];
  // No payment yet: the first collection NOP and the month after DOI.
  assert.deepEqual(numberingStart([], { doi: '2026-01-15', registrationFee: true }), { nop: 1, month: '2026-02' });
  assert.deepEqual(numberingStart([], { doi: '2026-01-15' }), { nop: 2, month: '2026-02' });
  const [withFee] = renumber({ nop: 1, month: '2026-02' }, paid, () => 2);
  assert.deepEqual([withFee.nopFrom, withFee.nopTo, withFee.monthFrom, withFee.monthTo], [1, 2, '2026-02', '2026-03']);
  // An old-system account whose DOI does not line up with its NOPs: NOP 30 paid June 2026 although the DOI is 2024-03.
  // Counted again at half the pay, it keeps starting at NOP 30 in June (the DOI would have put NOP 30 in August 2026).
  const legacy = [{ ...paid[0], id: 'L1', orDate: '2026-06-05', monthFrom: '2026-06', monthTo: '2026-06', nopFrom: 30, nopTo: 30 }, { ...paid[0], id: 'L2', orDate: '2026-07-05', monthFrom: '2026-07', monthTo: '2026-07', nopFrom: 31, nopTo: 31 }];
  const start = numberingStart(legacy.map((payment) => ({ nop: payment.nopFrom, month: payment.monthFrom })), { doi: '2024-03-10' });
  assert.deepEqual(start, { nop: 30, month: '2026-06' });
  assert.deepEqual(renumber(start, legacy, () => 2).map((payment) => [payment.nopFrom, payment.nopTo, payment.monthFrom, payment.monthTo]), [[30, 31, '2026-06', '2026-07'], [32, 33, '2026-08', '2026-09']]);
});

test('day-end Clearing review: earlier lines are kept or cleared, and what was encoded stays recorded (October 21, 2026)', async () => {
  const h = harness();
  const clearing = h.load('lib/clearing.ts');
  const today = h.load('lib/remittance-deadline.ts').manilaNow().date;
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'MAS-2']);
  await seed('employees', [{ employee_id: 'DPE-0003', full_name: 'MAS-3' }, { employee_id: 'DPE-0004', full_name: 'MAS-4' }], { skipExisting: true });
  const line = (id, employee, covers, day = yesterday) => ({ clearing_id: id, branch: 'BR-1', employee_id: employee, employee_name: employee, cleared_at: `${day}T02:00:00Z`, cleared_date: day, status: 'Open', covers, encoded_by_employee_id: 'DPE-7' });
  // Yesterday: MAS-2 cleared for both but only New Sales came; MAS-3 cleared for Collections, nothing encoded; MAS-4 kept.
  await seed('clearings', [line('CLR-BOTH', 'DPE-0002', 'Both'), line('CLR-NONE', 'DPE-0003', 'Collections'), line('CLR-KEEP', 'DPE-0004', 'New Sales'), line('CLR-TODAY', 'DPE-0002', 'Both', today),
    { ...line('CLR-OTHER', 'DPE-0003', 'New Sales'), encoded_by_employee_id: 'DPE-9' }]);
  await seed('sales', [{ sale_id: 'SAL-1', member_number: 'PH-1', program_id: 'DP-1', amount_paid: 350, application_no: 'APP-1', branch: 'BR-1', mas: 'MAS-2', accountable_employee_id: 'DPE-0002',
    date_remitted: yesterday, encoded_at: `${yesterday}T03:00:00Z`, remittance_status: 'Pending Remittance Approval' }]);
  const review = await clearing.getDayEndReview('DPE-7');
  assert.deepEqual(review.map((item) => item.id).sort(), ['CLR-BOTH', 'CLR-KEEP', 'CLR-NONE'], 'only the earlier lines of this clerk, not those of today');
  assert.deepEqual(review.find((item) => item.id === 'CLR-BOTH').kinds.map((part) => [part.kind, part.encoded]), [['New Sales', 1], ['Collections', 0]]);
  await assert.rejects(() => clearing.settleDayEnd({ clear: ['CLR-OTHER'] }, { employeeId: 'DPE-7', name: 'Clerk' }), /no longer waiting/, 'a line of another clerk cannot be answered');
  const done = await clearing.settleDayEnd({ keep: ['CLR-KEEP'], clear: ['CLR-BOTH', 'CLR-NONE'] }, { employeeId: 'DPE-7', name: 'Clerk' });
  assert.deepEqual(done, { kept: 1, removed: 1, narrowed: 1 });
  const rows = Object.fromEntries((await query("select clearing_id, status, covers, closed_reason from clearings")).map((row) => [row.clearing_id, row]));
  assert.deepEqual([rows['CLR-BOTH'].status, rows['CLR-BOTH'].covers], ['Encoded', 'New Sales'], 'keeps only the encoded kind and takes no more encoding');
  assert.match(rows['CLR-BOTH'].closed_reason, /^Cleared from the list by Clerk.*Collections not encoded/);
  assert.equal(rows['CLR-NONE'].status, 'Removed', 'nothing encoded: removed');
  assert.equal(rows['CLR-KEEP'].status, 'Open', 'kept as it was');
  assert.equal(await count('sales'), 1, 'the encoded New Sale stays recorded');
  assert.equal(await clearing.clearedAt('DPE-0002', 'BR-1', yesterday, '', 'New Sales'), `${yesterday} 10:00`, 'still the evidence of when that cash was received');
  assert.deepEqual(await clearing.getDayEndReview('DPE-7'), [], 'answered: not asked again today');
  const page = await clearing.getClearingPage('DPE-7');
  assert.deepEqual(page.clearings.map((item) => item.id).sort(), ['CLR-KEEP', 'CLR-TODAY'], 'cleared lines leave the Clearing list');
});

test('all mutation routes reject unauthenticated requests before writing', async () => {
  const h = harness(null);
  for (const route of ['sales', 'collections', 'remittances', 'branches', 'programs', 'program-incentives', 'user-accounts', 'attendance', 'attendance-reviews', 'leave-requests', 'leave-approvals', 'finance-options', 'vendor-payables', 'commissions']) {
    assert.equal((await h.load(`app/api/${route}/route.ts`).POST(request())).status, 401, route);
  }
  assert.equal(h.writes.length, 0);
});

for (const existingMember of [false, true]) {
  test(`sales track every related row (${existingMember ? 'existing' : 'new'} member), ignore spoofed identity`, async () => {
    const h = harness();
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
    await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
    if (existingMember) await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Old', first_name: 'Name' }]);
    const response = await h.load('app/api/sales/route.ts').POST(request({
      branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal: 200,
      encodedBy: 'attacker', userId: 'attacker',
      sales: [{ existingMember, memberNumber: existingMember ? 'PH-1' : '', programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', addressHouse: 'Complete Address', encodedBy: 'attacker', ...(existingMember ? { doiTime: '08:15' } : {}), beneficiaries: existingMember ? [] : [{ surname: 'Santos', firstName: 'Ben', middleName: '', birthdate: '2000-01-02', age: 26, relationship: 'Child' }] }],
    }));
    assert.equal(response.status, 200, JSON.stringify(await response.json()));
    const [member] = await query('select * from members');
    assert.equal(await count('members'), 1, 'an existing member is never registered again');
    // An existing member's record takes the details confirmed on the sale; blanks keep what is on record.
    assert.equal(member.address, 'COMPLETE ADDRESS', 'member information is saved in capitals (November 23, 2026)');
    assert.deepEqual([member.surname, member.first_name], existingMember ? ['Old', 'Name'] : ['', '']);
    if (existingMember) assert.deepEqual(await query("select action, table_name, record_id, employee_id from audit_log where table_name = 'members'"), [{ action: 'update', table_name: 'members', record_id: 'MEM-1', employee_id: 'DPE-0001' }], 'the correction is in the Audit Log');
    else assert.equal(member.status, 'Active');
    // Every row the sale created carries the signed-in encoder and one timestamp, whatever the request body claims.
    const created = [...await query('select * from member_programs'), ...await query('select * from sales'), ...await query('select * from beneficiaries'), ...(existingMember ? [] : [member])];
    assert.equal(created.length, existingMember ? 2 : 4);
    for (const row of created) {
      assert.deepEqual([row.encoded_by_user_id, row.encoded_by_employee_id, row.encoded_by_name], ['USR-1', 'DPE-0001', '=encoder']);
      assert.equal(new Date(row.encoded_at).getTime(), new Date(created[0].encoded_at).getTime());
    }
    // A new sale is cash the MAS owes until a New Sales remittance covers it (no penalty, no Fidelity on this batch).
    // No registration fee: the month-1 MAS tier on the ₱350 base pay (₱50 mark-up, 50%) leaves ₱150 incentive, ₱200 owed.
    const [sale] = await query('select * from sales');
    // Paid in cash, it is sent for approval on its own slip right after the save (lib/remittance-workflow.ts submitCashAfterSave).
    assert.deepEqual([sale.remittance_status, sale.accountable_employee_id, sale.penalty_amount, sale.penalty_note, Number(sale.mas_incentive), Number(sale.remittance_amount), sale.fidelity_amount],
      ['Pending Remittance Approval', 'DPE-0002', null, null, 150, 200, null]);
    assert.equal((await slipOf(sale.linked_remittance_id)).expected, 200, 'the slip expects the company share');
    assert.deepEqual([sale.address, sale.program_id, sale.application_no], ['COMPLETE ADDRESS', 'DP-1', 'APP-1'], 'the sale keeps its copy in capitals too');
    assert.equal((await query('select account_status from member_programs'))[0].account_status, 'NS', 'a new account starts as a New Sale');
    // The DOI time (owner, October 19, 2026): as typed, otherwise the time the sale was saved, on the sale and the account.
    const times = [sale.doi_time, (await query('select doi_time from member_programs'))[0].doi_time];
    if (existingMember) assert.deepEqual(times, ['08:15:00', '08:15:00']);
    else { assert.match(times[0], /^\d{2}:\d{2}:00$/); assert.equal(times[1], times[0]); }
    if (!existingMember) {
      const [beneficiary] = await query('select * from beneficiaries');
      assert.match(beneficiary.beneficiary_id, /^BEN-/);
      assert.match(beneficiary.member_id, /^MEM-/);
      assert.match(beneficiary.sale_id, /^SALE-/);
      assert.deepEqual([beneficiary.surname, beneficiary.first_name, beneficiary.middle_name, beneficiary.birthdate?.toISOString().slice(0, 10), beneficiary.age, beneficiary.relationship], ['SANTOS', 'BEN', null, '2000-01-02', 26, 'CHILD']);
    }
  });
}

test('New Sales and Collections can be saved after 3:00 PM (Clearing records the time)', async () => {
  const admin = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  for (const route of ['app/api/sales/route.ts', 'app/api/collections/route.ts']) {
    const response = await admin.load(route).POST(request({}));
    // An empty request is refused for its missing fields, never for the time of day.
    assert.notEqual(response.status, 403, route);
    assert.doesNotMatch((await response.json()).message, /closed/i);
  }
});

test('Clearing: no encoding without it, and its time is when the cash was received', async () => {
  await seedClerk();
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [{ incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }]);
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '1001 C', orDate: today };
  // ₱350 at a ₱50 mark-up and 50% MAS incentive: the MAS keeps ₱150 and remits ₱200. Paid by GCash, so it waits for
  // its receipt photo (cash would go to approval at once).
  const batch = { branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'GCash', paymentReference: 'GC-778800', controlTotal: 200, collections: [entry] };
  const route = h.load('app/api/collections/route.ts');
  globalThis.dayongClearingNotRequired = false;
  try {
    const refused = await route.POST(request(batch));
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).message, /not in Clearing for Collections in BR-1/);
    assert.equal(await count('collections'), 0, 'nothing is saved without a clearing');
    // Cleared at 10:15 AM Manila today: the batch saves, and that is when the cash counts as received.
    await seed('clearings', [{ clearing_id: 'CLR-1', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T02:15:00Z`, cleared_date: today, status: 'Open' }]);
    const saved = await route.POST(request(batch));
    assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
    const clearing = h.load('lib/clearing.ts');
    assert.equal(await clearing.clearedAt('DPE-0002', 'BR-1', today, `${today} 23:00`), `${today} 10:15`);
    assert.equal(await clearing.clearedAt('DPE-0002', 'BR-9', today), '', 'another branch has no clearing');
    // Progress: saved without a receipt photo, then remitted (approved). The clearing is set just before the encoding.
    await query("update clearings set cleared_at = now() - interval '1 minute', cleared_date = (now() at time zone 'Asia/Manila')::date where clearing_id = 'CLR-1'");
    const stageOf = async () => (await clearing.withProgress(await clearing.getEncodableClearings())).find((item) => item.id === 'CLR-1');
    // Both ticked: the Collections wait for their receipt, the New Sales are not encoded yet, so the line waits for encoding.
    assert.deepEqual((await stageOf()).kinds.map((part) => [part.kind, part.stage]), [['New Sales', 'Waiting for encoding'], ['Collections', 'Waiting for receipt']], 'each kind has its own stage');
    assert.equal((await stageOf()).stage, 'Waiting for encoding');
    await query("update clearings set covers = 'Collections' where clearing_id = 'CLR-1'");
    assert.deepEqual((await stageOf()).kinds.map((part) => part.kind), ['Collections'], 'a Collections-only clearing tracks only Collections');
    assert.equal((await stageOf()).stage, 'Waiting for receipt', 'saved in My Entries without a receipt photo');
    assert.equal((await stageOf()).entries.total, 1);
    assert.match(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'BR-1', today, 'New Sales'), /not in Clearing for New Sales in BR-1/, 'New Sales cannot be encoded on a Collections-only clearing');
    assert.equal(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'BR-1', today, 'Collections'), '');
    await query("update collections set remittance_method = 'Cash'");
    assert.equal((await stageOf()).stage, 'For approval', 'cash skips Waiting for receipt');
    await query("update collections set remittance_method = 'GCash'");
    await query("update collections set remittance_status = 'Remitted'");
    assert.equal((await stageOf()).stage, 'Approved', 'every entry remitted');
    await query("update collections set remittance_status = 'Outstanding'");
    // Once their entries are on a slip, the clearing is Encoded; a removed clearing does not allow encoding.
    assert.equal(await clearing.closeClearings('DPE-0002', 'BR-1', today, 'REM-1'), 1);
    assert.equal((await query("select status, remittance_id from clearings where clearing_id = 'CLR-1'"))[0].status, 'Encoded');
    assert.equal(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'BR-1', today), '', 'an Encoded clearing still allows a second batch that day');
    await query("update clearings set status = 'Removed' where clearing_id = 'CLR-1'");
    assert.match(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'BR-1', today), /not in Clearing/);
    // Cleared today for cash remitted yesterday: an Open clearing from a later day covers it; the branch ignores case.
    const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
    await seed('clearings', [{ clearing_id: 'CLR-2', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T03:00:00Z`, cleared_date: today, status: 'Open' }]);
    assert.equal(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'br-1 ', yesterday), '', 'an Open clearing today covers yesterday');
    assert.equal(await clearing.clearedEmployee(['DPE-0009', 'DPE-0002'], 'BR-1', today), 'DPE-0002', 'the cleared one of two people with the same name');
    assert.match(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'BR-9', today), /cleared for BR-1 on/, 'the message says where they are cleared');
    assert.equal((await clearing.getEncodableClearings()).map((item) => item.id).includes('CLR-2'), true, 'listed for the batch picker');
    // A Date Remitted moved off the clearing day needs the reason it was changed; the clearing day itself does not.
    assert.match(await clearing.dateRemittedReasonProblem('DPE-0002', 'BR-1', yesterday, '', 'Collections'), /Enter the reason the Date Remitted was changed/);
    assert.equal(await clearing.dateRemittedReasonProblem('DPE-0002', 'BR-1', yesterday, 'Meeting all day', 'Collections'), '');
    assert.equal(await clearing.dateRemittedReasonProblem('DPE-0002', 'br-1', today, '', 'Collections'), '', 'the clearing day needs no reason');
    const moved = await route.POST(request({ ...batch, dateRemitted: yesterday }));
    assert.equal(moved.status, 400);
    assert.match((await moved.json()).message, /not the day they were cleared/, 'the save asks why the Date Remitted was changed');
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('collection batch is encoded atomically without creating a remittance', async () => {
  await seedClerk();
  const h = harness();
  const today = h.load('lib/account-rules.ts').todayInManila();
  const month = today.slice(0, 7);
  const next = h.load('lib/account-rules.ts').monthName(h.load('lib/account-rules.ts').monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [
    { incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 },
    { incentive_id: 'I2', program_id: 'DP-1', role: 'Collector', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 20 },
  ]);
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
  // The New Sale is NOP 1 (DOI month), so the first collection is NOP 2 for the following month.
  const afterNext = h.load('lib/account-rules.ts').monthName(h.load('lib/account-rules.ts').monthIndex(month) + 2);
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '1001 B', orDate: today };
  const batch = { branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'DTO', paymentMethod: 'GCash', paymentReference: 'GC-778899', controlTotal: 580, collections: [entry, { ...entry, monthFrom: afterNext, monthTo: afterNext, nopFrom: 3, nopTo: 3, orNumber: '1002 B' }] };
  const route = h.load('app/api/collections/route.ts');
  // Required again for a method that is not cash (owner, November 27, 2026), with a number in it: it goes to Bank Deposits.
  assert.match((await (await route.POST(request({ ...batch, paymentReference: '' }))).json()).message, /Enter the GCash reference no\./);
  assert.match((await (await route.POST(request({ ...batch, paymentReference: 'GCASH' }))).json()).message, /GCash reference no\. needs a number/);
  assert.match((await (await route.POST(request({ ...batch, autoApproveRemittance: true, cashReceived: 400 }))).json()).message, /verified in Remittances/);
  // A remittance penalty needs a note saying what it is for.
  assert.match((await (await route.POST(request({ ...batch, penalty: 50, penaltyNote: '' }))).json()).message, /what the penalty is for/);
  assert.match((await (await route.POST(request({ ...batch, penalty: -5, penaltyNote: 'x' }))).json()).message, /zero or a positive/);
  // Fidelity is the employee's own money: no limit and any batch (covered by the Fidelity tests below).
  // Direct to Office earns no incentive, so its total is the whole gross (owner, October 10, 2026): covered by the
  // turnover short or over test, since a total that does not match saves since October 29, 2026.
  assert.equal((await query('select count(*)::int as n from collections'))[0].n, 0, 'rejected batches save nothing');
  const response = await route.POST(request({ ...batch, collectedBy: 'Collector', originalMasOfficerName: 'ignored', penalty: 50, penaltyNote: 'Late turnover' }));
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  const written = await query('select * from collections order by or_number');
  assert.equal(written.length, 2);
  assert.equal((await query('select count(*)::int as n from turnover_variances'))[0].n, 0, 'the ₱580 turnover sheet matches: nothing short or over');
  // The database links each collection to its branch and MAS records from their names (migration 0011).
  assert.deepEqual(written.map((row) => [row.branch_id, row.mas_employee_id]), [['BR-1', 'DPE-0002'], ['BR-1', 'DPE-0002']]);
  assert.deepEqual(written.map((row) => row.collection_id).sort(), [...result.collectionIds].sort());
  // The penalty is stored once, on the batch's first row, so a remittance counts it exactly once.
  assert.deepEqual(written.map((row) => [row.penalty_amount === null ? null : Number(row.penalty_amount), row.penalty_note]), [[50, 'Late turnover'], [null, null]]);
  // Collector batches record the batch MAS as the original MAS; no separate field is asked for.
  assert.deepEqual(written.map((row) => row.original_mas), ['MAS-2', 'MAS-2']);
  assert.match(written[0].collection_batch_id, /^CBT-/);
  const tiers = [{ role: 'Collector', fromMonth: 1, toMonth: 999, incentiveType: 'percentage', markUp: 50, incentiveAmount: 20 }];
  for (const row of written) {
    assert.deepEqual([row.encoded_by_user_id, row.encoded_by_employee_id, row.encoded_by_name], ['USR-1', 'DPE-0001', '=encoder'], 'the signed-in encoder, never the request body');
    assert.equal(row.collection_batch_id, written[0].collection_batch_id);
    assert.equal(row.remittance_status, 'Outstanding');
    assert.equal(row.linked_remittance_id, null);
    assert.equal(row.accountable_employee_id, 'DPE-0002');
    assert.equal(row.collected_by_role, 'Collector');
    assert.equal(Number(row.remittance_amount), h.load('lib/remittance.ts').calculateRemittance(350, tiers, 'Collector', row.nop_from, row.nop_to, 350).remittance, 'Collector tier applies');
    assert.deepEqual([row.remittance_method, row.payment_reference], ['GCash', 'GC-778899']);
  }
  assert.equal((await query("select account_status from member_programs where enrollment_id = 'ENR-1'"))[0].account_status, 'ADV');
  // The status change is in the Audit Log with the signed-in user, written by the database itself.
  assert.deepEqual(await query('select action, table_name, record_id, employee_id from audit_log'), [{ action: 'update', table_name: 'member_programs', record_id: 'ENR-1', employee_id: 'DPE-0001' }]);
  // Paying the same months again is refused against the saved payments.
  assert.equal((await route.POST(request({ ...batch, collections: [{ ...entry, orNumber: '1003 B' }], controlTotal: 200 }))).status, 400);
  // An OR number must end with its branch letter (lib/or-number.ts).
  const bare = await route.POST(request({ ...batch, collections: [{ ...entry, orNumber: '1004' }], controlTotal: 200 }));
  assert.equal(bare.status, 400);
  assert.match((await bare.json()).message, /needs the branch letter/);
  assert.equal(result.remittanceId, undefined);
  assert.equal(result.grossCollection, 700);
  assert.match(result.message, /₱50.00 penalty/);
});

test('the next OR number of a Collections batch is the last one plus one, letter kept', () => {
  const { nextOrNumber } = harness().load('lib/or-number.ts');
  assert.equal(nextOrNumber('17671 N'), '17672 N');
  assert.equal(nextOrNumber('13584c'), '13585C', 'the letter in capitals');
  assert.equal(nextOrNumber('0099C'), '0100C', 'leading zeros kept');
  assert.equal(nextOrNumber('999 B'), '1000 B');
  assert.equal(nextOrNumber('1004'), '', 'no letter: nothing guessed');
  assert.equal(nextOrNumber(''), '');
});

test('the next application number of a New Sales batch is the last one plus one, series kept', () => {
  const { nextApplicationNumber } = harness().load('lib/entry-controls.ts');
  assert.equal(nextApplicationNumber('062026-01616'), '062026-01617');
  assert.equal(nextApplicationNumber('2026SP-0790'), '2026SP-0791');
  assert.equal(nextApplicationNumber('2026sp-0999'), '2026sp-1000', 'the series as written');
  assert.equal(nextApplicationNumber('2026T-00405 '), '2026T-00406');
  assert.equal(nextApplicationNumber('016'), '', 'no dash: nothing guessed');
  assert.equal(nextApplicationNumber('2026SP-'), '');
  assert.equal(nextApplicationNumber(''), '');
});

test('collection member search matches branch and MAS and returns eligible programs', async () => {
  const h = harness();
  await seed('members', [{ member_id: 'M1', member_number: 'PH-001', surname: 'Santos', first_name: 'Ana' }, { member_id: 'M2', member_number: 'PH-002', surname: 'Santos', first_name: 'Ana Two' }]);
  await seed('programs', ['P1', 'P2', 'P3', 'P4'].map((program_id) => ({ program_id, program_name: program_id })));
  const enrollment = (enrollment_id, member_id, member_number, program_id, branch, mas) => ({ enrollment_id, member_id, member_number, program_id, branch, mas, status: 'Active' });
  await seed('member_programs', [
    enrollment('E1', 'M1', 'PH-001', 'P1', 'North', 'MAS One'), enrollment('E2', 'M1', 'PH-001', 'P2', 'North', 'MAS One'),
    enrollment('E3', 'M2', 'PH-002', 'P3', 'South', 'MAS One'), enrollment('E4', 'M2', 'PH-002', 'P4', 'North', 'MAS Two'),
  ]);
  const results = await h.load('lib/member-records.ts').searchMembersByName('ana', 'North', 'MAS One');
  assert.equal(results.length, 1);
  assert.equal(results[0].id, 'M1');
  assert.deepEqual(results[0].programIds, ['P1', 'P2']);
  // The full list for a Branch and MAS: each member with only their own programs there, and no one else's members.
  await seed('members', [{ member_id: 'M3', member_number: 'PH-003', surname: 'Lim', first_name: 'Joy' }]);
  await seed('member_programs', [{ enrollment_id: 'E5', member_id: 'M3', member_number: 'PH-003', program_id: 'P3', branch: 'North', mas: 'MAS One', status: 'Active' }]);
  const list = await h.load('lib/member-records.ts').listMembersForMas('North', 'MAS One');
  assert.deepEqual(list.map((member) => [member.id, member.programIds]).sort(), [['M1', ['P1', 'P2']], ['M3', ['P3']]], 'one program is auto-selected for M3; M2 is not under this MAS');
});

test('physical remittance links exact outstanding collections and records a discrepancy', async () => {
  const h = harness();
  const collectionsHeader = Array(33).fill(''); collectionsHeader[28] = 'Remittance Status';
  const collection = Array(33).fill(''); collection[0] = 'COL-1'; collection[4] = 'PH-1'; collection[5] = 'DP-1'; collection[6] = 'BR-1'; collection[7] = 'Maria'; collection[8] = 'OR-1'; collection[9] = '2026-09-25'; collection[10] = 350; collection[19] = 'Posted'; collection[25] = 'MAS'; collection[26] = 200; collection[28] = 'Outstanding'; collection[30] = 'DPE-0002'; collection[31] = 'Maria'; collection[32] = 'MAS';
  const remittancesHeader = Array(24).fill(''); remittancesHeader[12] = 'Difference';
  h.rows.Collections = [collectionsHeader, collection];
  h.rows.Remittances = [remittancesHeader];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  deadlineHeaders(h);
  const response = await h.load('app/api/remittances/route.ts').POST(request({ collectionIds: ['COL-1'], actualAmount: 340, remittanceDate: '2026-09-26', remittanceTime: '09:00', receivedByName: 'Cashier' }));
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.remittance.status, 'Discrepancy');
  assert.equal(result.remittance.expectedAmount, 200);
  assert.equal(result.remittance.difference, 140);
  const remittance = await slipOf(result.remittance.id);
  assert.equal(remittance.status, 'Discrepancy');
  assert.deepEqual([remittance.expected, remittance.actual, remittance.difference], [200, 340, 140]);
  assert.deepEqual(await linksOf(result.remittance.id), [{ collection_id: 'COL-1', amount: 200 }]);
  const status = await collectionState('COL-1');
  assert.deepEqual([status.status, status.slip], ['Pending Remittance Approval', result.remittance.id]);
});

test('a remittance save skips old remitted rows but still updates the right row', async () => {
  const h = harness();
  const collectionsHeader = Array(33).fill(''); collectionsHeader[28] = 'Remittance Status';
  // Imported old data: remitted, no encoder, no slip. The ledger does not read these rows.
  const old = (id) => { const row = Array(33).fill(''); row[0] = id; row[6] = 'BR-1'; row[8] = `OR-${id}`; row[9] = '2026-01-05'; row[10] = 350; row[19] = 'Posted'; row[26] = 200; row[28] = 'Remitted'; return row; };
  const collection = Array(33).fill(''); collection[0] = 'COL-1'; collection[4] = 'PH-1'; collection[5] = 'DP-1'; collection[6] = 'BR-1'; collection[7] = 'Maria'; collection[8] = 'OR-1'; collection[9] = '2026-09-25'; collection[10] = 350; collection[19] = 'Posted'; collection[25] = 'MAS'; collection[26] = 200; collection[28] = 'Outstanding'; collection[30] = 'DPE-0002'; collection[31] = 'Maria'; collection[32] = 'MAS';
  const remittancesHeader = Array(24).fill(''); remittancesHeader[12] = 'Difference';
  h.rows.Collections = [collectionsHeader, old('COL-OLD-1'), old('COL-OLD-2'), collection];
  h.rows.Remittances = [remittancesHeader];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  deadlineHeaders(h);
  const response = await h.load('app/api/remittances/route.ts').POST(request({ collectionIds: ['COL-1'], actualAmount: 200, remittanceDate: '2026-09-26', remittanceTime: '09:00', receivedByName: 'Cashier' }));
  assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
  // Saved by ID: COL-1 is marked, the old remitted rows are untouched.
  assert.equal((await collectionState('COL-1')).status, 'Pending Remittance Approval');
  assert.deepEqual([(await collectionState('COL-OLD-1')).status, (await collectionState('COL-OLD-2')).status], ['Remitted', 'Remitted']);
});

test('pending approval does not clear cash accountability', async () => {
  const h = harness();
  const collectionsHeader = Array(33).fill(''); collectionsHeader[28] = 'Remittance Status';
  const collection = Array(33).fill(''); collection[0] = 'COL-1'; collection[6] = 'BR-1'; collection[10] = 350; collection[19] = 'Posted'; collection[26] = 200; collection[28] = 'Pending Remittance Approval'; collection[29] = 'REM-1'; collection[30] = 'DPE-2'; collection[31] = 'Maria'; collection[32] = 'MAS';
  const remittancesHeader = Array(24).fill(''); remittancesHeader[12] = 'Difference';
  const remittance = Array(24).fill(''); remittance[0] = 'REM-1'; remittance[1] = 'BR-1'; remittance[2] = 'Maria'; remittance[4] = 'Pending Approval'; remittance[10] = 350; remittance[11] = 350; remittance[13] = 'DPE-2'; remittance[14] = 'MAS'; remittance[15] = 1;
  h.rows.Collections = [collectionsHeader, collection];
  h.rows.Remittances = [remittancesHeader, remittance];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At'], ['RCL-1', 'REM-1', 'COL-1', 350]];
  deadlineHeaders(h);
  await h.sync();
  const dashboard = await h.load('lib/remittance-workflow.ts').getRemittanceDashboard();
  assert.equal(dashboard.summary.outstandingAmount, 200);
  assert.equal(dashboard.summary.pendingAmount, 350);
  assert.equal(dashboard.outstanding.length, 0);
  assert.equal(dashboard.accountability[0].outstandingAmount, 200);
});

test('administrator who is also an Entry Clerk may approve own remittance', async () => {
  const h = harness({ userId: 'USR-1', employeeId: 'DPE-1', name: 'admin', roleNames: ['Administrator', 'Entry Clerk'], permissions: { manageUsers: true } });
  // Paid by e-wallet: only cash (counted at Clearing) is approved without a receipt photo.
  const collection = Array(34).fill(''); collection[0] = 'COL-1'; collection[10] = 350; collection[19] = 'Posted'; collection[28] = 'Pending Remittance Approval'; collection[29] = 'REM-1'; collection[33] = 'GCash';
  const remittance = Array(24).fill(''); remittance[0] = 'REM-1'; remittance[4] = 'Pending Approval'; remittance[6] = 'USR-1'; remittance[10] = 350; remittance[11] = 350;
  const collectionHeader = Array(33).fill(''); collectionHeader[28] = 'Remittance Status';
  const remittanceHeader = Array(24).fill(''); remittanceHeader[12] = 'Difference';
  h.rows.Collections = [collectionHeader, collection];
  h.rows.Remittances = [remittanceHeader, remittance];
  h.rows['Remittance Collections'] = [['Remittance Collection ID'], ['RCL-1', 'REM-1', 'COL-1', 350]];
  deadlineHeaders(h);
  const route = h.load('app/api/remittances/route.ts');
  assert.match((await (await route.PATCH(request({ remittanceId: 'REM-1', decision: 'approve' }))).json()).error, /Attach the receipt photo before approval .*COL-1/, 'no approval without the receipt photo');
  h.rows['Receipt Photos'] = [[], ['RCP-1', 'COL-1']];
  h.clearCache?.();
  const response = await route.PATCH(request({ remittanceId: 'REM-1', decision: 'approve' }));
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
});

test('an Entry Clerk asks for an entry waiting for approval to be rejected; the approver accepts or declines (November 20, 2026)', async () => {
  const clerk = { userId: 'USR-1', employeeId: 'DPE-1', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} };
  const h = harness(clerk);
  const pendingCollection = (id, remittanceId) => { const row = Array(34).fill(''); row[0] = id; row[10] = 350; row[19] = 'Posted'; row[28] = 'Pending Remittance Approval'; row[29] = remittanceId; row[33] = 'Cash'; return row; };
  const slip = (id) => { const row = Array(24).fill(''); row[0] = id; row[4] = 'Pending Approval'; row[6] = 'USR-1'; row[10] = 350; row[11] = 350; return row; };
  const collectionHeader = Array(33).fill(''); collectionHeader[28] = 'Remittance Status';
  const remittanceHeader = Array(24).fill(''); remittanceHeader[12] = 'Difference';
  h.rows.Collections = [collectionHeader, pendingCollection('COL-1', 'REM-1'), pendingCollection('COL-2', 'REM-2')];
  h.rows.Remittances = [remittanceHeader, slip('REM-1'), slip('REM-2')];
  h.rows['Remittance Collections'] = [['Remittance Collection ID'], ['RCL-1', 'REM-1', 'COL-1', 350], ['RCL-2', 'REM-2', 'COL-2', 350]];
  deadlineHeaders(h);
  await h.sync();
  await query("update collections set encoded_by_employee_id = 'DPE-1'");
  const route = h.load('app/api/entry-reject-requests/route.ts');
  const call = async (method, body) => { const response = await route[method](request(body)); return { status: response.status, body: await response.json() }; };

  assert.match((await call('POST', { entryId: 'COL-1', reason: 'no' })).body.message, /Say why the entry should be rejected/, 'a reason is required');
  const sent = await call('POST', { entryId: 'COL-1', reason: 'Wrong member, should be PH-2' });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.match((await call('POST', { entryId: 'COL-1', reason: 'Wrong member again' })).body.message, /already has reject request/, 'one waiting request per entry');
  assert.equal((await call('POST', { entryId: 'COL-2', reason: 'Encoded twice by mistake' })).status, 201);
  assert.equal((await route.GET()).status, 403, 'a clerk does not see the review list');
  h.setUser({ ...clerk, employeeId: 'DPE-3', userId: 'USR-3' });
  assert.match((await call('POST', { entryId: 'COL-1', reason: 'Not my entry at all' })).body.message, /only for entries you encoded/);

  h.setUser({ userId: 'USR-9', employeeId: 'DPE-9', name: 'approver', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const list = await (await route.GET()).json();
  assert.equal(list.requests.length, 2);
  assert.equal(list.requests.find((item) => item.entryId === 'COL-1').entryStatus, 'Pending Remittance Approval');
  const first = list.requests.find((item) => item.entryId === 'COL-1').id, second = list.requests.find((item) => item.entryId === 'COL-2').id;

  assert.equal((await call('PATCH', { id: second, action: 'decline' })).status, 400, 'declining needs a note');
  const declined = await call('PATCH', { id: second, action: 'decline', note: 'The receipt shows it is right' });
  assert.equal(declined.status, 200, JSON.stringify(declined.body));
  assert.equal((await query("select status from remittances where remittance_id = 'REM-2'"))[0].status, 'Pending Approval', 'declined: the slip stays waiting');

  const accepted = await call('PATCH', { id: first, action: 'accept' });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const [rejected] = await query("select status, rejection_reason from remittances where remittance_id = 'REM-1'");
  assert.equal(rejected.status, 'Rejected');
  assert.match(rejected.rejection_reason, /Wrong member, should be PH-2/, 'the clerk sees their reason on the returned batch');
  assert.equal((await query("select remittance_status from collections where collection_id = 'COL-1'"))[0].remittance_status, 'Returned');
  assert.deepEqual((await query('select status from entry_reject_requests order by row_seq')).map((row) => row.status), ['Accepted', 'Declined']);
  assert.match((await call('PATCH', { id: first, action: 'accept' })).body.message, /already accepted/);

  h.setUser(clerk);
  assert.match((await call('POST', { entryId: 'COL-1', reason: 'Wrong member, should be PH-2' })).body.message, /already returned to you/);
  const mine = await h.load('lib/entry-reject-requests.ts').latestRequestsFor(['COL-1', 'COL-2']);
  assert.equal(mine['COL-2'].reviewNote, 'The receipt shows it is right');
});

test('an Entry Clerk asks for a whole batch to be rejected: one request naming the batch, accepted returns the batch (November 23, 2026)', async () => {
  const clerk = { userId: 'USR-1', employeeId: 'DPE-1', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} };
  const h = harness(clerk);
  const pendingCollection = (id) => { const row = Array(34).fill(''); row[0] = id; row[1] = 'CBT-1'; row[10] = 350; row[19] = 'Posted'; row[28] = 'Pending Remittance Approval'; row[29] = 'REM-1'; row[33] = 'Cash'; return row; };
  const slip = Array(24).fill(''); slip[0] = 'REM-1'; slip[4] = 'Pending Approval'; slip[6] = 'USR-1'; slip[10] = 700; slip[11] = 700;
  const collectionHeader = Array(33).fill(''); collectionHeader[28] = 'Remittance Status';
  const remittanceHeader = Array(24).fill(''); remittanceHeader[12] = 'Difference';
  h.rows.Collections = [collectionHeader, pendingCollection('COL-1'), pendingCollection('COL-2')];
  h.rows.Remittances = [remittanceHeader, slip];
  h.rows['Remittance Collections'] = [['Remittance Collection ID'], ['RCL-1', 'REM-1', 'COL-1', 350], ['RCL-2', 'REM-1', 'COL-2', 350]];
  deadlineHeaders(h);
  await h.sync();
  await query("update collections set encoded_by_employee_id = 'DPE-1'");
  const route = h.load('app/api/entry-reject-requests/route.ts');
  const call = async (method, body) => { const response = await route[method](request(body)); return { status: response.status, body: await response.json() }; };

  assert.match((await call('POST', { entryIds: ['COL-1', 'COL-2'], reason: 'no' })).body.message, /Say why the batch should be rejected/);
  const sent = await call('POST', { entryIds: ['COL-1', 'COL-2'], reason: 'OR 12545B: wrong member' });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.match(sent.body.message, /sent for batch CBT-1/);
  const rows = await query('select entry_id, remittance_id, reference, amount, member_name from entry_reject_requests');
  assert.deepEqual(rows.map((row) => [row.entry_id, row.remittance_id, row.reference, Number(row.amount), row.member_name]), [['COL-1', 'REM-1', 'Batch CBT-1 · 2 entries', 700, null]], 'one request for the batch, with its total');
  assert.match((await call('POST', { entryIds: ['COL-2'], reason: 'Another try for it' })).body.message, /already has reject request/, 'a batch with a request waiting cannot ask again');
  const { batchOf } = h.load('lib/reject-request-batch.ts');
  assert.deepEqual(batchOf({ reference: 'Batch CBT-1 · 2 entries' }), { batchId: 'CBT-1', count: 2 });
  assert.equal(batchOf({ reference: 'OR 12545B' }), null, 'an older request names its entry');

  h.setUser({ userId: 'USR-9', employeeId: 'DPE-9', name: 'approver', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const [request1] = (await (await route.GET()).json()).requests;
  const accepted = await call('PATCH', { id: request1.id, action: 'accept' });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual((await query("select remittance_status from collections order by collection_id")).map((row) => row.remittance_status), ['Returned', 'Returned'], 'the whole batch comes back');
});

test('only an approver can approve cash received in full, and it does not wait for receipt photos', async () => {
  const h = harness({ userId: 'USR-7', employeeId: 'MD-2099-0102', name: 'Test Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  const collection = Array(33).fill(''); collection[0] = 'COL-1'; collection[6] = 'MINTAL'; collection[10] = 350; collection[19] = 'Posted'; collection[26] = 300; collection[28] = 'Outstanding'; collection[30] = 'EMP-1'; collection[31] = 'Ana'; collection[32] = 'Collector';
  const collectionHeader = Array(33).fill(''); collectionHeader[28] = 'Remittance Status';
  const remittanceHeader = Array(25).fill(''); remittanceHeader[12] = 'Difference';
  h.rows.Collections = [collectionHeader, collection];
  h.rows.Remittances = [remittanceHeader];
  h.rows['Remittance Collections'] = [['Remittance Collection ID']];
  deadlineHeaders(h);
  const route = h.load('app/api/remittances/route.ts');
  // An Entry Clerk's entries reach approval on their own; approving cash at once is for approvers.
  assert.equal((await route.POST(request({ collectionIds: ['COL-1'], actualAmount: 300, remittanceDate: '2026-09-28', remittanceTime: '09:00', cashConfirmed: true }))).status, 403);
  h.setUser({ userId: 'USR-7', employeeId: 'MD-2099-0102', name: 'Test Clerk', roleNames: ['Administrator', 'Entry Clerk'], permissions: { manageUsers: true } });
  // No receipt photo yet: cash received in full is approved at once, and the photo is attached later.
  const short = await route.POST(request({ collectionIds: ['COL-1'], actualAmount: 299, remittanceDate: '2026-09-28', remittanceTime: '09:00', cashConfirmed: true }));
  assert.equal(short.status, 400);
  const response = await route.POST(request({ collectionIds: ['COL-1'], actualAmount: 300, remittanceDate: '2026-09-28', remittanceTime: '09:00', cashConfirmed: true }));
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.remittance.status, 'Approved');
  const row = await slipOf(result.remittance.id);
  assert.equal(row.status, 'Approved');
  assert.deepEqual([row.decision_by_user_id, row.decision_by_employee_id, row.decision_by_name], ['USR-7', 'MD-2099-0102', 'Test Clerk']);
  assert.match(row.rejection_reason, /Cash received in full/);
  assert.equal((await collectionState('COL-1')).status, 'Remitted');
});

test('sign-in looks up the active account by Employee ID and reads configured role pages', async () => {
  const h = harness();
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-3', 'MD-2099-0102', 'Test Clerk', 'hash', 'active', '', 'ROLE-FINANCE']];
  h.rows.Roles = [[], ['ROLE-FINANCE', 'Finance', '', false, false, false, 'active', '', '', '', '', '/remittances, /expenses']];
  h.rows['User Roles'] = [[], ['USR-3', 'ROLE-FINANCE']];
  const { getLoginUserByEmployeeId } = h.load('lib/google-sheets-data.ts');
  const user = await getLoginUserByEmployeeId('md-2099-0102');
  assert.equal(user.fullName, 'Test Clerk');
  assert.deepEqual(user.roles[0].pages, ['/remittances', '/expenses']);
  assert.equal(await getLoginUserByEmployeeId('april'), null);
});

test('user accounts accept company-format Employee IDs and number new user IDs', async () => {
  const h = harness({ userId: 'USR-1', employeeId: 'MD-2099-0001', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-0004', 'MD-2099-0001', 'Admin', 'x', 'active', '', 'ROLE-ADMINISTRATOR']];
  h.rows.Roles = [[], ['ROLE-FINANCE', 'Finance', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['MD-2099-0103', 'New Staff', 'MATINA', 'Finance', 'active']];
  await h.sync();
  const { createEmployeeAccount } = h.load('lib/google-sheets-data.ts');
  await assert.rejects(h.load('lib/encoder-context.ts').withEncoder(async () => { await createEmployeeAccount({ employeeId: 'MD-99-1', fullName: 'Bad', passwordHash: 'x', roleIds: ['ROLE-FINANCE'] }); return Response.json({}); })(request()), /company format MD-20##-####/);
  const created = await h.load('lib/encoder-context.ts').withEncoder(async () => Response.json(await createEmployeeAccount({ employeeId: 'md-2099-0103', fullName: 'New Staff', passwordHash: 'x', roleIds: ['ROLE-FINANCE'] })))(request());
  const account = await created.json();
  assert.equal(account.employeeId, 'MD-2099-0103');
  assert.equal(account.id, 'USR-0005');
});

test('form buttons declare a type because the Base UI Button defaults to type="button"', () => {
  const files = [];
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full); else if (full.endsWith('.tsx')) files.push(full);
  });
  ['app', 'components'].forEach(walk);
  const offenders = files.flatMap((file) => [...fs.readFileSync(file, 'utf8').matchAll(/<Button\b(?:[^>]|=>)*?>/g)]
    .map((match) => match[0])
    .filter((tag) => !/\btype=/.test(tag) && !/\bonClick=/.test(tag) && !/\brender=/.test(tag))
    .map((tag) => `${file}: ${tag}`));
  assert.deepEqual(offenders, [], 'A submit <Button> needs type="submit"; other buttons need type="button" or onClick.');
});

test('payroll run is calculated from pay setup, attendance, and pending commissions', async () => {
  const h = harness({ userId: 'USR-1', employeeId: 'MD-2099-0001', name: 'Finance User', roleNames: ['Finance'], permissions: {} });
  h.rows.Employees = [[], ['MD-2099-0010', 'Office Staff', 'BR-1', 'Entry Clerk', 'active'], ['MD-2099-0011', 'Field MAS', 'BR-1', 'MAS', 'active'], ['MD-2099-0012', 'No Setup', 'BR-1', 'HR Officer', 'active']];
  h.rows['Employee Branches'] = [[]];
  await h.sync();
  await seed('pay_profiles', [
    { employee_id: 'MD-2099-0010', base_type: 'daily', base_rate: 800, commission_eligible: false, hours_per_day: 8, overtime_multiplier: 1.25, status: 'active' },
    { employee_id: 'MD-2099-0011', base_type: 'none', base_rate: 0, commission_eligible: true, hours_per_day: 8, overtime_multiplier: 1.25, status: 'active' },
  ]);
  const attendance = (date, status, ot = 0) => { const row = Array(18).fill(''); row[0] = `ATT-${date}`; row[1] = 'MD-2099-0010'; row[2] = date; row[9] = ot; row[10] = status; return row; };
  h.rows.Attendance = [[], attendance('2099-09-01', 'Present', 2), attendance('2099-09-02', 'Present'), attendance('2099-09-03', 'Absent')];
  await seed('commissions', [
    { commission_id: 'COM-1', employee_id: 'MD-2099-0011', employee_name: 'Field MAS', period_from: '2099-09-01', period_to: '2099-09-15', gross_incentive: 5000, fidelity_deduction: 500, net_commission: 4500, status: 'Pending' },
    { commission_id: 'COM-2', employee_id: 'MD-2099-0011', employee_name: 'Field MAS', period_from: '2099-08-01', period_to: '2099-08-15', gross_incentive: 100, fidelity_deduction: 0, net_commission: 100, status: 'Paid' },
  ]);
  h.rows.Collections = [[]];
  const route = h.load('app/api/payroll/route.ts');
  const post = (body) => route.POST(new Request('http://localhost/api/payroll', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
  const response = await post({ action: 'create', periodFrom: '2099-09-01', periodTo: '2099-09-15' });
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.deepEqual(result.missingProfiles, ['No Setup']);
  const [run] = await query(`select status, net_total::float8 as net, employee_count from payroll_runs where payroll_id = '${result.id}'`);
  assert.equal(run.status, 'Draft');
  assert.equal(run.net, 6350); // staff: 2 days × 800 + 2h OT 250 = 1850; MAS: pending commission 4500 (the paid one is excluded)
  const lines = await query(`select employee_id, base_pay::float8 as base, overtime_pay::float8 as ot, commission::float8 as commission, commission_ids from payroll_lines where payroll_id = '${result.id}' and line_status = 'active'`);
  const staff = lines.find((row) => row.employee_id === 'MD-2099-0010'), mas = lines.find((row) => row.employee_id === 'MD-2099-0011');
  assert.deepEqual([staff.base, staff.ot, mas.commission, mas.commission_ids], [1600, 250, 4500, 'COM-1']);
  const denied = await (await route.POST(new Request('http://localhost/api/payroll', { method: 'POST', body: JSON.stringify({ action: 'create' }) }))).json();
  assert.match(denied.message, /valid pay period/);
  assert.match((await (await post({ action: 'create', periodFrom: '2099-09-10', periodTo: '2099-09-20' })).json()).message, /already covers part of this period/);

  // Additions and deductions: categories belong to their kind, and a company-program deduction names the program.
  h.rows.Programs = [[], ['DP-0001', 'P1', 'Plan One', 350, 'active', '']];
  const adjust = async (body) => { const res = await post({ action: 'addAdjustment', runId: result.id, employeeId: 'MD-2099-0010', amount: 350, reason: 'Program contribution, September', ...body }); return { status: res.status, body: await res.json() }; };
  assert.match((await adjust({ kind: 'Addition', category: 'SSS contribution' })).body.message, /addition category/);
  assert.match((await adjust({ kind: 'Deduction', category: 'Company program' })).body.message, /company program/);
  assert.match((await adjust({ kind: 'Deduction', category: 'SSS contribution', reason: '' })).body.message, /reason/);
  const program = await adjust({ kind: 'Deduction', category: 'Company program', programId: 'DP-0001' });
  assert.equal(program.status, 201, JSON.stringify(program.body));
  const [saved] = await query(`select employee_id, kind, category, amount::float8 as amount, reason, status from payroll_adjustments where adjustment_id = '${program.body.id}'`);
  assert.deepEqual(Object.values(saved), ['MD-2099-0010', 'Deduction', 'Company program', 350, 'P1 - Plan One: Program contribution, September', 'active']);
  assert.equal((await adjust({ kind: 'Addition', category: '13th month pay', reason: 'Pro-rated 13th month' })).status, 201);
  assert.equal((await query(`select net_total::float8 as net from payroll_runs where payroll_id = '${result.id}'`))[0].net, 6350, 'totals follow the adjustments (350 off, 350 on)');
});

test('payroll payment saves all together: paid twice gives one cash outflow, and a failure part way saves nothing', async () => {
  const h = harness({ userId: 'USR-1', employeeId: 'MD-2099-0001', name: 'Finance User', roleNames: ['Finance'], permissions: {} });
  h.rows.Employees = [[], ['MD-2099-0011', 'Field MAS', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[]];
  await seed('cash_accounts', [{ cash_account_id: 'CAC-1', account_name: 'Cash on Hand', account_type: 'cash', opening_balance: 0, status: 'active' }]);
  await h.sync();
  await seed('pay_profiles', [{ employee_id: 'MD-2099-0011', base_type: 'none', base_rate: 0, commission_eligible: true, hours_per_day: 8, overtime_multiplier: 1.25, status: 'active' }]);
  await seed('commissions', [{ commission_id: 'COM-1', employee_id: 'MD-2099-0011', employee_name: 'Field MAS', period_from: '2099-09-01', period_to: '2099-09-15', gross_incentive: 4500, fidelity_deduction: 0, net_commission: 4500, status: 'Pending' }]);
  const route = h.load('app/api/payroll/route.ts');
  const post = async (body) => { const res = await route.POST(new Request('http://localhost/api/payroll', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })); return { status: res.status, body: await res.json() }; };
  const created = await post({ action: 'create', periodFrom: '2099-09-01', periodTo: '2099-09-15' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.id;
  assert.match((await post({ action: 'approve', runId: id })).body.message, /Another Finance user/, 'maker-checker');
  h.setUser({ userId: 'USR-2', employeeId: 'MD-2099-0002', name: 'Approver', roleNames: ['Finance'], permissions: {} });
  assert.equal((await post({ action: 'approve', runId: id })).status, 200);
  const pay = { action: 'pay', runId: id, payDate: '2099-09-20', cashAccount: 'Cash on Hand', branch: 'BR-1', paymentReference: 'VCH-1' };
  const cashWrites = async () => (await query(`select count(*)::int as n from cash_transactions where reference_id = '${id}'`))[0].n;

  // A failure after the cash outflow (here: the run cannot be marked Paid) leaves the commission Pending and the run Approved.
  await query(`create or replace function refuse_paid() returns trigger language plpgsql as $$ begin if new.status = 'Paid' then raise exception 'simulated failure'; end if; return new; end $$`);
  await query('create trigger refuse_paid before update on payroll_runs for each row execute function refuse_paid()');
  const failed = await post(pay);
  assert.equal(failed.status, 400);
  assert.match(failed.body.message, /simulated failure|update "payroll_runs"/);
  assert.equal((await query(`select status from payroll_runs where payroll_id = '${id}'`))[0].status, 'Approved');
  assert.equal((await query("select status from commissions where commission_id = 'COM-1'"))[0].status, 'Pending', 'the commission update was rolled back with it');
  await query('drop trigger refuse_paid on payroll_runs');

  const paid = await post(pay);
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const before = await cashWrites();
  assert.equal(before, 1, 'one payroll outflow; the failed attempt left none');
  const again = await post(pay);
  assert.match(again.body.message, /already paid/);
  assert.equal(await cashWrites(), before, 'paying again adds no second cash outflow');
  const [row] = await query(`select status, cash_account, payment_reference, branch from payroll_runs where payroll_id = '${id}'`);
  assert.deepEqual(Object.values(row), ['Paid', 'Cash on Hand', 'VCH-1', 'BR-1']);
  const [commission] = await query("select status, reference_number from commissions where commission_id = 'COM-1'");
  assert.deepEqual([commission.status, commission.reference_number], ['Paid', `${id} · VCH-1`]);
  assert.match((await post({ action: 'void', runId: id, reason: 'mistake' })).body.message, /Paid payroll cannot be voided/);
});

test('password change verifies the current password and writes only the hash cell', async () => {
  const bcrypt = require('bcryptjs');
  const h = harness({ userId: 'USR-3', employeeId: 'MD-2099-0102', name: 'Test Clerk', roleNames: ['Finance'], permissions: {} });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-1', 'MD-2099-0001', 'Other', 'x', 'active', '', ''], ['USR-3', 'MD-2099-0102', 'Test Clerk', await bcrypt.hash('current-password-1', 4), 'active', '', 'ROLE-FINANCE']];
  const route = h.load('app/api/settings/route.ts');
  const patch = (body) => route.PATCH(new Request('http://localhost/api/settings', { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
  assert.equal((await patch({ currentPassword: 'wrong', newPassword: 'a-new-password-2' })).status, 400);
  const response = await patch({ currentPassword: 'current-password-1', newPassword: 'a-new-password-2' });
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));
  const hashes = Object.fromEntries((await query('select user_id, password_hash from users')).map((row) => [row.user_id, row.password_hash]));
  assert.ok(await bcrypt.compare('a-new-password-2', hashes['USR-3']));
  assert.equal(hashes['USR-1'], 'x', 'only this account changes');
  // This device gets a session for the new password, without the change-password lock.
  const cookie = response.headers.get('Set-Cookie');
  assert.match(cookie, /^dayong_session=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax/);
  const session = await h.load('lib/auth.ts').verifySessionToken(cookie.split(';')[0].split('=')[1]);
  assert.equal(session.mustChangePassword, false);
  assert.equal(session.passwordStamp, h.load('lib/session-account.ts').passwordStamp(hashes['USR-3']));
  assert.equal((await patch({ currentPassword: 'a-new-password-2', newPassword: 'password12345' })).status, 400, 'the default password is never accepted as a new one');
});

test('HR registering an employee creates the account without seeing its one-time password', async () => {
  const h = harness({ userId: 'U9', employeeId: 'DPE-0009', name: 'hr', roleNames: ['HR Officer'], permissions: {} });
  const route = h.load('app/api/employees/route.ts');
  h.rows.Employees = [[]];
  h.rows.Users = [[]];
  h.rows.Branches = [[], ['BR-1', 'South', 'DDO 1', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Roles = [[], ['R1', 'MAS', '', '', '', '', 'active']];
  const response = await route.POST(request({ employeeId: 'MD-2099-0201', name: 'New Staff', branchIds: ['BR-1'], roles: ['MAS'] }));
  assert.equal(response.status, 201);
  assert.deepEqual((await response.json()).account, { created: true });
});

test('IT resets a forgotten password to a one-time password that expires and must be changed', async () => {
  const header = ['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'];
  const h = harness({ userId: 'U7', employeeId: 'DPE-0007', name: 'it', roleNames: ['IT Clerk'], permissions: {} });
  h.rows.Users = [header, ['USR-3', 'MD-2099-0102', 'Test Clerk', 'old-hash', 'active', '', 'R1'], ['USR-4', 'MD-2099-0103', 'Gone', 'x', 'inactive', '', 'R1']];
  h.rows.Roles = [[], ['R1', 'Entry Clerk', '', '', '', '', 'active']];
  h.rows['User Roles'] = [[], ['USR-3', 'R1']];
  const route = h.load('app/api/user-accounts/password/route.ts');
  const reset = (id) => route.POST(new Request('http://localhost/api/user-accounts/password', { method: 'POST', body: JSON.stringify({ id }), headers: { 'Content-Type': 'application/json' } }));
  const response = await reset('USR-3');
  assert.equal(response.status, 200);
  const { account } = await response.json();
  const [stored] = await query("select password_hash, status from users where user_id = 'USR-3'");
  assert.equal(stored.status, 'active', 'only the password changes');
  const passwords = h.load('lib/passwords.ts');
  assert.deepEqual(await passwords.checkPassword(account.oneTimePassword, stored.password_hash), { matches: true, oneTime: true, expired: false });
  const later = Date.now() + (passwords.ONE_TIME_PASSWORD_HOURS * 60 + 1) * 60 * 1000;
  assert.equal((await passwords.checkPassword(account.oneTimePassword, stored.password_hash, later)).expired, true);
  assert.equal((await reset('USR-4')).status, 400, 'an inactive account is reactivated before its password is reset');
  h.setUser({ userId: 'U8', employeeId: 'DPE-0008', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await reset('USR-3')).status, 403, 'only IT or an administrator issues one-time passwords');
});

test('New Sales searches every member; Collections stays within its branch and MAS', async () => {
  const h = harness();
  const route = h.load('app/api/members/route.ts');
  await seed('members', [{ member_id: 'M1', member_number: 'PH-001', surname: 'Santos', first_name: 'Ana' }, { member_id: 'M2', member_number: 'PH-002', surname: 'Santos', first_name: 'Ben' }]);
  await seed('programs', [{ program_id: 'P1', program_name: 'P1' }]);
  await seed('member_programs', [{ enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-001', program_id: 'P1', doi: '2026-01-01', branch: 'North', mas: 'MAS1' }]);
  const search = async (query) => (await (await route.GET(new Request(`http://localhost/api/members?${query}`))).json()).members.map((member) => member.id);
  assert.deepEqual(await search('search=santos'), ['M1', 'M2']);
  assert.deepEqual(await search('search=santos&branch=North&mas=MAS1'), ['M1']);
  assert.deepEqual(await search('search=santos&branch=North'), [], 'a half-scoped search returns nothing');
});

test('New Sales blocks double entries: repeated Application Numbers and members registered again as new', async () => {
  const h = harness();
  await seed('programs', [{ program_id: 'DP-1', program_name: 'Plan' }]);
  await seed('sales', [{ sale_id: 'SALE-1', member_number: 'PH-7', program_id: 'DP-1', application_no: 'APP-100' }]);
  await seed('members', [{ member_id: 'MEM-7', member_number: 'PH-7', surname: 'Santos', first_name: 'Ana', middle_name: 'Cruz', birthdate: '1990-05-01' }]);
  const { newSalesDoubleEntry } = h.load('lib/duplicate-entries.ts');
  const sale = (fields) => ({ existingMember: false, surname: 'Reyes', firstName: 'Ben', birthdate: '1991-02-03', applicationNo: 'APP-200', ...fields });
  assert.equal(await newSalesDoubleEntry([sale({})]), '');
  assert.match(await newSalesDoubleEntry([sale({ applicationNo: 'app 100' })]), /Application Number app 100 is already recorded \(sale SALE-1 for member PH-7\)/);
  // In a Returned batch (owner, November 23, 2026: typed again as a new batch to change its branch): Edit batch instead.
  await pglite.query("update sales set remittance_status = 'Returned', encoded_by_name = 'clerk A', branch = 'North', encoded_at = '2026-11-23T00:19:08Z' where sale_id = 'SALE-1'");
  assert.match(await newSalesDoubleEntry([sale({ applicationNo: 'APP-100' })]), /already on sale SALE-1 for member PH-7, in a Returned batch encoded by clerk A on Nov 23, 2026 8:19 AM in North\. Do not encode it again: .*My Entries → Returned → Edit batch \(clerk A's My Entries\).*Resubmit batch/);
  assert.match(await newSalesDoubleEntry([sale({}), sale({ surname: 'Lim', applicationNo: 'APP-200' })]), /Sale #2: Application Number APP-200 is already used by Sale #1/);
  assert.match(await newSalesDoubleEntry([sale({ surname: ' santos ', firstName: 'ANA', birthdate: '1990-05-01' })]), /already member PH-7\. To add another program, type the surname and select the existing member/);
  assert.equal(await newSalesDoubleEntry([sale({ existingMember: true, memberNumber: 'PH-7', surname: 'Santos', firstName: 'Ana', birthdate: '1990-05-01' })]), '', 'selecting the existing member is the right way to add a program');
  assert.equal(await newSalesDoubleEntry([sale({}), sale({ applicationNo: 'APP-201' })]), '', 'a new member may take several programs in one batch');
});

test('a new member enrolled in two programs in one batch is registered once', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'mas', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows.Programs = [[], ['DP-1', 'A', 'Plan A', 350, 'active', '', '', '', '', '', 'No', 0, 0], ['DP-2', 'B', 'Plan B', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50], ['INC-2', 'DP-2', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Plan A'], ['DP-2', 'Plan B']], ['DPE-0002', 'mas']);
  const sale = (programId, applicationNo) => ({ existingMember: false, surname: 'Reyes', firstName: 'Ben', birthdate: '1991-02-03', programId, amountPaid: '350', applicationNo, addressHouse: 'Complete Address' });
  const route = h.load('app/api/sales/route.ts');
  const response = await route.POST(request({ branch: 'BR-1', mas: 'mas', dateRemitted: '2026-09-25', controlTotal: 400, sales: [sale('DP-1', 'APP-1'), sale('DP-2', 'APP-2')] }));
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(await count('members'), 1, 'one member record');
  assert.equal(await count('member_programs'), 2, 'two program enrollments');
  assert.equal(result.savedSales[0].memberNumber, result.savedSales[1].memberNumber);
  // Saved for real: the same person as a new member again is caught as a returning member.
  const again = await route.POST(request({ branch: 'BR-1', mas: 'mas', dateRemitted: '2026-09-25', controlTotal: 200, sales: [sale('DP-1', 'APP-3')] }));
  assert.match((await again.json()).message, /BEN REYES with this birthdate is already member/);
  const other = (applicationNo) => ({ ...sale('DP-1', applicationNo), surname: 'Lim' });
  const repeat = await route.POST(request({ branch: 'BR-1', mas: 'mas', dateRemitted: '2026-09-25', controlTotal: 400, sales: [other('APP-3'), other('APP-4')] }));
  assert.match((await repeat.json()).message, /Sale #2: This member is already enrolled in this program earlier in this batch/);
});

test('each OR Number is recorded once; a voided collection frees its receipt', async () => {
  const h = harness();
  await seedAccount();
  const collection = (id, or, status, extra = {}) => ({ collection_id: id, collection_batch_id: 'CBT-1', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: or, amount_collected: 100, status, ...extra });
  await seed('collections', [collection('COL-1', 'OR-500', 'Posted'), collection('COL-2', 'OR-501', 'Voided')]);
  const { recordedOrNumbers, entryKey } = h.load('lib/duplicate-entries.ts');
  const used = await recordedOrNumbers(['or 500', 'OR-501']);
  assert.deepEqual(used.get(entryKey('or 500')), { collectionId: 'COL-1', memberNumber: 'PH-1' });
  assert.equal(used.has(entryKey('OR-501')), false);
  // The database refuses a second posted collection with the same receipt, however it is typed, even from a racing save.
  await assert.rejects(seed('collections', [collection('COL-3', 'or500', 'Posted')]), /collections_or_key_unique/);
  // A voided receipt can be used again, and duplicates that predate the database are kept, flagged.
  await seed('collections', [collection('COL-4', 'OR 501', 'Posted'), collection('COL-5', 'OR-500', 'Posted', { legacy_duplicate: true })]);
});

test('Finance-Auditor sees every ticked page in the Finance layout; other custom roles are grouped like the administrator sidebar', () => {
  const { visibleNavigation } = harness().load('lib/navigation.ts');
  const permissions = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const ticked = ['/', '/audit', '/remittances', '/payroll', '/fidelity', '/history', '/attendance-tracking', '/exceptions', '/todays-entries', '/members', '/expenses'];
  const sections = visibleNavigation('Finance-Auditor', { roleNames: ['Finance-Auditor'], permissions, rolePages: { 'finance-auditor': ticked } });
  const shown = new Set(sections.flatMap((section) => section.items.map((item) => item.href)));
  for (const href of ticked) assert.equal(shown.has(href), true, href);
  assert.equal(sections.some((section) => section.title === 'My Portfolio'), false, 'not the MAS layout');
  assert.equal(sections[0].title, 'Overview');
  const custom = visibleNavigation('Auditor', { roleNames: ['Auditor'], permissions, rolePages: { auditor: ['/audit', '/history', '/expenses'] } });
  assert.deepEqual(custom.flatMap((section) => section.items.map((item) => item.href)).sort(), ['/', '/audit', '/expenses', '/history', '/my-notices', '/updates'], 'System Updates (November 12, 2026) and My Notices (November 28, 2026) show for every role');
  assert.equal(custom.some((section) => section.title === 'My Portfolio'), false);
});

test('My Notices shows in the sidebar for every role, even when the role pages were saved in Roles without it (November 28, 2026)', () => {
  const { visibleNavigation } = harness().load('lib/navigation.ts');
  const permissions = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const hrefs = (role, pages) => visibleNavigation(role, { roleNames: [role], permissions, rolePages: { [role.toLowerCase()]: pages } }).flatMap((section) => section.items.map((item) => item.href));
  // As on production: these roles have saved page access with My Notices not ticked.
  for (const role of ['Entry Clerk', 'Finance', 'Finance-Auditor', 'MAS', 'MAS-Officer', 'IT Clerk', 'CEO', 'President', 'Driver']) {
    assert.equal(hrefs(role, ['/', '/attendance']).includes('/my-notices'), true, role);
  }
});

test('Fidelity: Entry Clerks see everyone\'s (view only) from their menu; a pre-filled Fidelity tick gives MAS and IT Clerk nothing more than My Fidelity (November 24, 2026)', async () => {
  const h = harness();
  const { visibleNavigation } = h.load('lib/navigation.ts');
  const { canMonitorFidelity } = h.load('lib/access-control.ts');
  const permissions = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const hrefs = (role, pages) => visibleNavigation(role, { roleNames: [role], permissions, rolePages: { [role.toLowerCase()]: pages } }).flatMap((section) => section.items.map((item) => item.href));
  // As on production: Fidelity ticked for these roles by the Roles editor's pre-fill.
  const clerk = hrefs('Entry Clerk', ['/', '/collections', '/my-entries', '/reports', '/fidelity', '/attendance']);
  assert.equal(clerk.includes('/fidelity'), true, 'Entry Clerk: Fidelity in the menu');
  assert.equal(clerk.includes('/fidelity/me'), true, 'and My Fidelity under My HR');
  for (const role of ['MAS', 'IT Clerk']) {
    const shown = hrefs(role, ['/', '/mam', '/fidelity', '/attendance', '/branches']);
    assert.equal(shown.includes('/fidelity'), false, `${role}: no Fidelity item that would only open My Fidelity`);
  }
  for (const role of ['Administrator', 'CEO', 'President', 'Finance', 'Finance-Auditor', 'Entry Clerk']) assert.equal(canMonitorFidelity({ roleNames: [role] }), true, role);
  for (const role of ['MAS', 'MAS-Officer', 'Collector', 'IT Clerk', 'HR Officer']) assert.equal(canMonitorFidelity({ roleNames: [role] }), false, role);

  // The API: a MAS with Fidelity ticked gets only their own; an Entry Clerk gets everyone's but cannot pay out.
  const route = h.load('app/api/fidelity/route.ts');
  h.setUser({ userId: 'USR-M', employeeId: 'DPE-0002', name: 'Mas', roleNames: ['MAS'], permissions, rolePages: { mas: ['/fidelity'] } });
  const mas = await (await route.GET(new Request('http://localhost/api/fidelity'))).json();
  assert.deepEqual([mas.canViewAll, mas.canMonitor], [false, false], 'a MAS no longer loads everyone\'s Fidelity');
  h.setUser({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk', roleNames: ['Entry Clerk'], permissions, rolePages: { 'entry clerk': ['/fidelity'] } });
  const seen = await (await route.GET(new Request('http://localhost/api/fidelity'))).json();
  assert.deepEqual([seen.canViewAll, seen.canClaim], [true, false], 'view only');
  assert.equal((await route.PATCH(new Request('http://localhost/api/fidelity', { method: 'PATCH', body: JSON.stringify({ masEmployeeId: 'DPE-0002', kind: 'full', amount: 1 }) }))).status, 403, 'no payouts');
});

test('pages granted to a role appear in the section where they belong, not under More', () => {
  const { visibleNavigation } = harness().load('lib/navigation.ts');
  const permissions = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const titles = (sections) => Object.fromEntries(sections.map((section) => [section.title, section.items.map((item) => item.href)]));
  // CEO / President list Company Reports, MAS Report (December 2, 2026) and the Statement of Account under Reports by default.
  assert.deepEqual(titles(visibleNavigation('CEO', { roleNames: ['CEO'], permissions })).Reports, ['/company-reports', '/admin-reports', '/mas-report', '/mam', '/soa']);
  // Configured page access: SOA joins Reports, Expenses opens a Finance section, Programs joins Members in Directory.
  const configured = titles(visibleNavigation('President', { roleNames: ['President'], permissions, rolePages: { president: ['/admin-reports', '/members', '/expenses', '/programs', '/attendance'] } }));
  assert.equal(configured.More, undefined);
  assert.deepEqual(configured.Reports, ['/admin-reports']);
  assert.deepEqual(configured.Directory, ['/members', '/programs']);
  assert.deepEqual(configured.Finance, ['/expenses']);
  const withSoa = titles(visibleNavigation('President', { roleNames: ['President'], permissions, rolePages: { president: ['/admin-reports', '/soa'] } }));
  assert.deepEqual(withSoa.Reports, ['/admin-reports', '/soa']);
  // A new section sits before the personal My HR section.
  const order = visibleNavigation('President', { roleNames: ['President'], permissions, rolePages: { president: ['/attendance', '/expenses'] } }).map((section) => section.title);
  assert.ok(order.indexOf('Finance') < order.indexOf('My HR'));
});

test('the default, short, and common passwords must be changed at sign-in', () => {
  const { isWeakPassword, DEFAULT_PASSWORD } = harness().load('lib/default-password.ts');
  assert.equal(isWeakPassword(DEFAULT_PASSWORD), true);
  assert.equal(isWeakPassword('short-pass'), true);
  assert.equal(isWeakPassword('Password123'), true);
  assert.equal(isWeakPassword('a-long-unique-passphrase'), false);
});

test('session recheck ends sessions for deactivated accounts and changed passwords, and refreshes roles', async () => {
  const h = harness();
  const { recheckSession, sessionFor, passwordStamp } = h.load('lib/session-account.ts');
  const header = ['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'];
  h.rows.Users = [header, ['USR-3', 'MD-2099-0102', 'Test Clerk', 'hash-1', 'active', '', '']];
  h.rows.Roles = [[], ['ROLE-1', 'Entry Clerk', '', '', '', '', 'active']];
  h.rows['User Roles'] = [[], ['USR-3', 'ROLE-1']];
  const signedIn = { ...sessionFor({ id: 'USR-3', employeeId: 'MD-2099-0102', fullName: 'Test Clerk', passwordHash: 'hash-1', roles: [] }, true), expiresAt: 2000000000 };
  const current = await recheckSession(signedIn);
  assert.deepEqual(current.roleNames, ['Entry Clerk'], 'roles granted after sign-in apply at the recheck');
  assert.equal(current.mustChangePassword, true, 'the change-password lock survives a recheck');
  assert.equal(current.expiresAt, 2000000000, 'a recheck never extends the session');
  assert.equal(await recheckSession({ ...signedIn, passwordStamp: '' }), null, 'sessions from before rechecks sign in again');
  h.rows.Users = [header, ['USR-3', 'MD-2099-0102', 'Test Clerk', 'hash-2', 'active', '', '']];
  assert.equal(await recheckSession(signedIn), null, 'a password change or reset ends other sessions');
  h.rows.Users = [header, ['USR-3', 'MD-2099-0102', 'Test Clerk', 'hash-1', 'inactive', '', '']];
  assert.equal(await recheckSession(signedIn), null, 'a deactivated account is signed out');
  assert.notEqual(passwordStamp('hash-1'), passwordStamp('hash-2'));
});

test('new Employee IDs follow the most used prefix and the current year, and stay unique', () => {
  const { suggestEmployeeId } = harness().load('lib/employees.ts');
  assert.equal(suggestEmployeeId(['MD-2099-0001', 'MD-2099-0102', 'DPE-0001'], '2099'), 'MD-2099-0103');
  assert.equal(suggestEmployeeId(['MD-2099-0102'], '2100'), 'MD-2100-0001');
  assert.equal(suggestEmployeeId([], '2099'), 'MD-2099-0001');
});

test('concurrent requests keep distinct encoder timestamps and identities', async () => {
  const h = harness();
  const { withEncoder, getEncoder } = h.load('lib/encoder-context.ts');
  const snapshots = [];
  const handler = withEncoder(async () => {
    const actor = getEncoder();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(getEncoder(), actor);
    snapshots.push(actor);
    return Response.json({});
  });
  const first = handler(request());
  h.setUser({ userId: 'USR-2', employeeId: 'DPE-0002', name: 'second' });
  await Promise.all([first, handler(request())]);
  assert.notEqual(snapshots[0], snapshots[1]);
  assert.deepEqual(new Set(snapshots.map((actor) => actor.userId)), new Set(['USR-1', 'USR-2']));
});

test('user accounts, attendance reviews and leave approvals reject unauthorized users', async () => {
  const h = harness();
  for (const route of ['user-accounts', 'attendance-reviews', 'leave-approvals']) {
    assert.equal((await h.load(`app/api/${route}/route.ts`).POST(request())).status, 403);
  }
  assert.equal(h.writes.length, 0);
});


test('MAM month range counts actual receipts once and preserves later advance coverage', () => {
  const h = harness();
  const a = { id: 'E1', memberId: 'M1', memberNumber: 'PH1', programId: 'P1', doi: '2026-09-15', branch: 'B', mas: 'MAS', basePay: 350, storedStatus: 'Forfeited', rowNumber: 2, memberName: 'Member', programName: 'Program' };
  const p = { id: 'C1', enrollmentId: 'E1', orDate: '2026-09-20', orNumber: 'OR1', monthFrom: '2026-09', monthTo: '2026-11', nopFrom: 1, nopTo: 3, amount: 1050, dateRemitted: '2026-09-21', mas: 'MAS' };
  const { buildMamReport, monitoringMonths } = h.load('lib/mam-report.ts');
  const report = buildMamReport({ accounts: [a], payments: [p], sales: [] }, '2026-09', '2026-11', '2027-06-01');
  assert.deepEqual(report.rows[0].periods.map((period) => period.collected), [1050, 0, 0]);
  assert.deepEqual(report.rows[0].periods.map((period) => period.coveredAmount), [350, 350, 350]);
  assert.deepEqual(report.rows[0].periods.map((period) => period.state.status), ['ADV', 'ADV', 'U']);
  assert.throws(() => monitoringMonths('2026-11', '2026-09'), /valid month range/);
  assert.throws(() => monitoringMonths('2000-01', '2026-09'), /120 months/);
  const before = buildMamReport({ accounts: [a], payments: [p], sales: [] }, '2026-08', '2026-08', '2026-09-25');
  assert.equal(before.rows.length, 0);
});

test('MAM: a dropped account counts up to the month it was deactivated and leaves the quota after it (October 31, 2026)', () => {
  const h = harness();
  const a = { id: 'E1', memberId: 'M1', memberNumber: 'PH1', programId: 'P1', doi: '2026-06-15', branch: 'B', mas: 'MAS', basePay: 350, storedStatus: '', rowNumber: 2, memberName: 'Member', programName: 'Program', deactivatedOn: '2026-09-10' };
  const report = h.load('lib/mam-report.ts').buildMamReport({ accounts: [a], payments: [], sales: [] }, '2026-08', '2026-10', '2026-10-20');
  const [aug, sep, oct] = report.rows[0].periods;
  assert.ok(aug.state && sep.state, 'August and September (the month it was dropped) still count');
  assert.ok(sep.state.balance > 0, 'September keeps its quota');
  assert.deepEqual([oct.state, oct.ended], [null, true], 'October is ended: no quota');
  assert.equal(report.rows[0].current, null, 'no standing today: off the collection list');
});

test('MAS collection list: who owes this month, how much, the closest to forfeiting first (October 30, 2026)', () => {
  const h = harness();
  const acct = (id, doi, name) => ({ id, memberId: `M-${id}`, memberNumber: `PH-${id}`, programId: 'P1', doi, branch: 'B', mas: 'MAS', basePay: 350, storedStatus: '', rowNumber: 2, memberName: name, programName: 'Program' });
  const pay = (id, enrollmentId, orDate, monthFrom, monthTo, nopFrom, nopTo) => ({ id, enrollmentId, orDate, orNumber: id, monthFrom, monthTo, nopFrom, nopTo, amount: 350 * (nopTo - nopFrom + 1), dateRemitted: orDate, mas: 'MAS' });
  const accounts = [
    acct('A', '2026-06-15', 'Behind Two'),          // paid through August: owes September and October
    acct('B', '2026-06-15', 'Advance'),             // paid through December, paid again this month
    acct('C', '2026-10-05', 'New This Month'),      // New Sale this month: first payment due November
    acct('D', '2026-01-15', 'Nearly Forfeited'),    // paid through April on the 25th: forfeits October 26
  ];
  const payments = [
    pay('A1', 'A', '2026-08-10', '2026-07', '2026-08', 2, 3),
    pay('B1', 'B', '2026-07-01', '2026-07', '2026-10', 2, 5), pay('B2', 'B', '2026-10-03', '2026-11', '2026-12', 6, 7),
    pay('D1', 'D', '2026-04-25', '2026-02', '2026-04', 2, 4),
  ];
  const today = '2026-10-20';
  const report = h.load('lib/mam-report.ts').buildMamReport({ accounts, payments, sales: [] }, '2026-10', '2026-10', today);
  assert.deepEqual(report.rows.map((row) => [row.id, row.current.status]), [['A', '60D'], ['B', 'ADV'], ['C', 'NS'], ['D', '150D']], "each row carries today's standing");
  const { collectionList, monthsLabel } = h.load('lib/mas-collection.ts');
  const list = collectionList(report.rows, today);
  assert.deepEqual(list.owing.map((item) => [item.row.id, item.months, item.from, item.toCollect, item.closeToForfeit, item.waiverNeeded]),
    [['D', 6, '2026-05', 2100, true, true], ['A', 2, '2026-09', 700, false, true]], 'advance and new accounts owe nothing this month; the nearest forfeit is first; 60D past its suspension day needs a waiver');
  assert.equal(list.owing[0].forfeitsOn, '2026-10-26');
  assert.equal(list.owing[0].daysToForfeit, 6);
  assert.deepEqual([list.toCollect, list.closeToForfeit, list.paidThisMonth, list.collected, list.forfeited], [2800, 1, 1, 700, 0]);
  assert.equal(monthsLabel('2026-09', '2026-10'), 'Sep 2026 – Oct 2026');
  assert.equal(monthsLabel('2026-10', '2026-10'), 'Oct 2026');
});

test('MAS phone MAM: collected this month, still to collect, and a past month by its fixed quota (December 10, 2026)', () => {
  const h = harness();
  const acct = (id, doi, name) => ({ id, memberId: `M-${id}`, memberNumber: `PH-${id}`, programId: 'P1', doi, branch: 'B', mas: 'MAS', basePay: 350, storedStatus: '', rowNumber: 2, memberName: name, programName: 'Program' });
  const pay = (id, enrollmentId, orDate, monthFrom, monthTo, nopFrom, nopTo) => ({ id, enrollmentId, orDate, orNumber: id, monthFrom, monthTo, nopFrom, nopTo, amount: 350 * (nopTo - nopFrom + 1), dateRemitted: orDate, mas: 'MAS' });
  const accounts = [
    acct('A', '2026-06-15', 'Paid This Month'),     // paid September and October on Oct 10: done
    acct('B', '2026-06-15', 'Behind Two'),          // paid through August: owes September and October
    acct('C', '2026-06-15', 'Paid One Of Two'),     // paid through July, paid August this month: collected and still owes
    acct('D', '2026-06-15', 'Advance'),             // paid through December before this month: nothing due
  ];
  const payments = [
    pay('A1', 'A', '2026-08-10', '2026-07', '2026-08', 2, 3), pay('A2', 'A', '2026-10-10', '2026-09', '2026-10', 4, 5),
    pay('B1', 'B', '2026-08-10', '2026-07', '2026-08', 2, 3),
    pay('C1', 'C', '2026-07-10', '2026-07', '2026-07', 2, 2), pay('C2', 'C', '2026-10-05', '2026-08', '2026-08', 3, 3),
    pay('D1', 'D', '2026-07-01', '2026-07', '2026-12', 2, 7),
  ];
  const today = '2026-10-20';
  const { masMonthList } = h.load('lib/mas-month.ts');
  const report = h.load('lib/mam-report.ts').buildMamReport({ accounts, payments, sales: [] }, '2026-09', '2026-10', today);
  const now = masMonthList(report.rows, '2026-10', today);
  const byId = Object.fromEntries(now.items.map((item) => [item.row.id, item]));
  assert.deepEqual(['A', 'B', 'C', 'D'].map((id) => [byId[id].kind, byId[id].collected, byId[id].toCollect]),
    [['paid', 700, 0], ['owing', 0, 700], ['owing', 350, 700], ['none', 0, 0]]);
  assert.deepEqual(now.owing.map((item) => [item.row.id, item.forfeitsOn]), [['C', byId.C.forfeitsOn], ['B', byId.B.forfeitsOn]], 'the nearest forfeit first, as the collection list');
  assert.ok(byId.C.forfeitsOn < byId.B.forfeitsOn);
  assert.deepEqual(now.collected.map((item) => item.row.id), ['A', 'C'], 'latest OR first; C is collected and still owes');
  assert.deepEqual([now.done, now.due, now.toCollect, now.collectedTotal], [1, 3, 1400, 1050]);
  assert.equal(byId.C.lastOr, 'C2');
  // September: its fixed quota is what was due at the end of August, less what September's receipts paid toward it.
  const sep = masMonthList(report.rows, '2026-09', today);
  const quotaLeft = (row) => { const period = row.periods.find((item) => item.month === '2026-09'); return period.quota - period.quotaCollected; };
  assert.deepEqual(sep.items.map((item) => [item.row.id, item.toCollect]), report.rows.map((row) => [row.id, quotaLeft(row)]), 'the same quota remaining as the wide MAM');
  assert.deepEqual(sep.items.map((item) => [item.row.id, item.kind, item.collected]), [['A', 'owing', 0], ['B', 'owing', 0], ['C', 'owing', 0], ['D', 'none', 0]], 'nobody paid in September; the advance owed nothing');
});

test('a workspace narrows the session to its role; the MAS workspace is a MAS with only their own members (October 30, 2026)', async () => {
  const h = harness();
  const { sessionForWorkspace } = h.load('lib/workspace-session.ts');
  const { canAccessPath, canConfirmOrWithoutLetterFor } = h.load('lib/access-control.ts');
  const all = { manageUsers: true, manageAttendance: false, viewAttendanceReports: false }, none = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const admin = { userId: 'U1', employeeId: 'DPE-0001', name: 'Admin', roles: ['ROL-A', 'ROL-E'], roleNames: ['Administrator', 'Entry Clerk'], permissions: all,
    rolePermissions: { administrator: all, 'entry clerk': none }, rolePages: {}, mustChangePassword: false, passwordStamp: '', checkedAt: 0 };

  const clerk = sessionForWorkspace(admin, 'Entry%20Clerk');
  assert.deepEqual([clerk.roleNames, clerk.roles, clerk.permissions], [['Entry Clerk'], ['ROL-E'], none], "only the Entry Clerk role and its own permissions");
  assert.equal(canAccessPath(clerk, '/reports'), true);
  assert.equal(canAccessPath(clerk, '/roles'), false, 'Administrator pages are closed in the Entry Clerk workspace');
  assert.equal(canConfirmOrWithoutLetterFor(clerk), false, 'Administrator actions too');
  assert.deepEqual(sessionForWorkspace(admin, 'Administrator').roleNames, ['Administrator']);

  const mas = sessionForWorkspace(admin, 'MAS');
  assert.deepEqual([mas.roleNames, mas.permissions], [['MAS'], none], 'the virtual MAS');
  assert.equal(canAccessPath(mas, '/mam'), true);
  assert.equal(canAccessPath(mas, '/payroll'), false);
  // An HR officer's MAS workspace never opens a MAS page HR itself cannot open.
  const hr = { ...admin, roles: ['ROL-H'], roleNames: ['HR Officer'], permissions: none, rolePermissions: { 'hr officer': none } };
  assert.equal(canAccessPath(sessionForWorkspace(hr, 'MAS'), '/mas-sales'), false);
  assert.equal(canAccessPath(sessionForWorkspace(hr, 'MAS'), '/mam'), true);
  // An Entry Clerk's MAS workspace has Submit New Sales and Submit Collections (owner, November 28, 2026); not the
  // Entry Clerk workspace itself, and the clerk's New Sales stays closed in the MAS workspace.
  const entryClerk = { ...admin, roles: ['ROL-E'], roleNames: ['Entry Clerk'], permissions: none, rolePermissions: { 'entry clerk': none } };
  assert.equal(canAccessPath(sessionForWorkspace(entryClerk, 'MAS'), '/mas-sales'), true);
  assert.equal(canAccessPath(sessionForWorkspace(entryClerk, 'MAS'), '/mas-collections'), true);
  assert.equal(canAccessPath(sessionForWorkspace(entryClerk, 'MAS'), '/new-sales'), false);
  assert.equal(canAccessPath(entryClerk, '/mas-collections'), false, 'not in the Entry Clerk workspace');
  assert.equal(canAccessPath(sessionForWorkspace(admin, 'MAS'), '/mas-sales'), true, 'an Administrator who also clerks');
  // A Collector has Submit New Sales, in their own workspace and their MAS workspace, but not the clerk's New Sales.
  const collector = { ...admin, roles: ['ROL-L', 'ROL-F'], roleNames: ['Collector', 'Finance'], permissions: none, rolePermissions: { collector: none, finance: none } };
  assert.equal(canAccessPath(sessionForWorkspace(collector, 'Collector'), '/mas-sales'), true);
  assert.equal(canAccessPath(sessionForWorkspace(collector, 'MAS'), '/mas-sales'), true);
  assert.equal(canAccessPath(sessionForWorkspace(collector, 'Collector'), '/new-sales'), false);

  // Never wider: a role not held, no workspace, a single role, or an executive asking for MAS leave it as it is.
  assert.equal(sessionForWorkspace(admin, 'Finance'), admin);
  assert.equal(sessionForWorkspace(admin, ''), admin);
  assert.equal(sessionForWorkspace(admin, '%E0%A4%A'), admin, 'a malformed cookie');
  const ceo = { ...admin, roles: ['ROL-C'], roleNames: ['CEO'], permissions: none, rolePermissions: { ceo: none } };
  assert.equal(sessionForWorkspace(ceo, 'MAS'), ceo);
  assert.equal(sessionForWorkspace(ceo, 'CEO'), ceo);
  // A session from before per-role permissions keeps the combined ones until its recheck.
  assert.deepEqual(sessionForWorkspace({ ...admin, rolePermissions: undefined }, 'Entry Clerk').permissions, all);

  // MAM in the virtual MAS: own members without choosing a branch, and no company-wide Sync.
  const viewing = harness(mas);
  const route = viewing.load('app/api/mam/route.ts');
  const options = await (await route.GET(new Request('http://localhost/api/mam?options=1'))).json();
  assert.equal(options.ownMembersOnly, true);
  assert.equal((await route.POST(new Request('http://localhost/api/mam', { method: 'POST' }))).status, 403);
  // A MAS-Officer's MAM is a MAS's MAM (owner, November 18, 2026): own members, no branch / MAS pickers, no Sync.
  const officer = harness({ ...admin, roles: ['ROL-O'], roleNames: ['MAS-Officer'], permissions: none, rolePermissions: { 'mas-officer': none } });
  const officerRoute = officer.load('app/api/mam/route.ts');
  assert.equal((await (await officerRoute.GET(new Request('http://localhost/api/mam?options=1'))).json()).ownMembersOnly, true, 'a MAS-Officer sees only their own members');
  assert.equal((await officerRoute.POST(new Request('http://localhost/api/mam', { method: 'POST' }))).status, 403);
  const { ownMembersScope } = harness().load('lib/member-scope.ts');
  assert.notEqual(await ownMembersScope({ roleNames: ['MAS Officer'], employeeId: 'X', name: 'Officer' }), null, 'written MAS Officer too');
  const real = harness(admin);
  assert.equal((await (await real.load('app/api/mam/route.ts').GET(new Request('http://localhost/api/mam?options=1'))).json()).ownMembersOnly, false, 'the Administrator workspace still sees every member');
});

test('a MAS cannot run Sync Statuses, which rewrites every account in the company (October 30, 2026)', async () => {
  const h = harness({ userId: 'U2', employeeId: 'DPE-0002', name: 'mas', roleNames: ['MAS'], permissions: {} });
  const refused = await h.load('app/api/mam/route.ts').POST(new Request('http://localhost/api/mam', { method: 'POST' }));
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).message, /Only staff who see every account/);
});

test('MAM future columns are projections and do not include future receipt data', () => {
  const h = harness();
  const a = { id: 'E1', memberId: 'M1', memberNumber: 'PH1', programId: 'P1', doi: '2026-09-15', branch: 'B', mas: 'MAS', basePay: 350, storedStatus: '', rowNumber: 2, memberName: 'Member', programName: 'Program' };
  const p = { id: 'C1', enrollmentId: 'E1', orDate: '2026-10-20', orNumber: 'OR1', monthFrom: '2026-09', monthTo: '2026-10', nopFrom: 1, nopTo: 2, amount: 700, dateRemitted: '', mas: 'MAS' };
  const report = h.load('lib/mam-report.ts').buildMamReport({ accounts: [a], payments: [p], sales: [] }, '2026-09', '2026-10', '2026-09-25');
  assert.equal(report.rows[0].periods[1].projected, true);
  assert.equal(report.rows[0].periods[1].collected, 0);
  assert.equal(report.rows[0].periods[1].state.nop, 1, 'only the New Sale (NOP 1) counts; the future receipt does not');
});

test('one person report is picked by Employee ID: a namesake is left out, an old record with only the name stays (upgrade #8)', async () => {
  const h = harness();
  await seedAccount({ programName: 'Program One', basePay: 350, doi: '2026-06-15', branch: 'MATINA', mas: 'Racho, Kristine', accountStatus: 'U' });
  // One name, two employees (production: an old LEG- ID and a new one).
  await seed('employees', [{ employee_id: 'MD-1', full_name: 'Racho, Kristine' }, { employee_id: 'LEG-1', full_name: 'Racho, Kristine' }]);
  await seed('sales', [
    { sale_id: 'S-MINE', date_created: '2026-09-10T02:00:00Z', branch: 'MATINA', mas: 'Racho, Kristine', mas_employee_id: 'MD-1', program_id: 'DP-1', amount_paid: 350, member_number: 'PH-1' },
    { sale_id: 'S-NAMESAKE', date_created: '2026-09-10T02:00:00Z', branch: 'MATINA', mas: 'Racho, Kristine', mas_employee_id: 'LEG-1', program_id: 'DP-1', amount_paid: 500, member_number: 'PH-2' },
    // Old data: the name matched nobody when it was saved, so it has no link; it still counts by its name.
    { sale_id: 'S-OLD', date_created: '2026-09-10T02:00:00Z', branch: 'MATINA', mas: ' racho,  kristine ', program_id: 'DP-1', amount_paid: 200, member_number: 'PH-3' },
  ]);
  await query("update sales set mas_employee_id = null where sale_id = 'S-OLD'");
  await seed('collections', [
    { collection_id: 'C-MINE', collection_batch_id: 'B', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'MATINA', mas: 'Racho, Kristine', mas_employee_id: 'MD-1', accountable_employee_id: 'MD-1', accountable_name: 'Racho, Kristine', or_date: '2026-09-10', amount_collected: 350, status: 'Posted' },
    // An old collection naming a collector with no link (production: Degamo, N.): the collector's by name, not the MAS's.
    { collection_id: 'C-COLLECTOR', collection_batch_id: 'B', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'MATINA', mas: 'Racho, Kristine', mas_employee_id: 'MD-1', accountable_name: 'Degamo, N.', or_date: '2026-09-10', amount_collected: 70, status: 'Posted' },
    { collection_id: 'C-NAMESAKE', collection_batch_id: 'B', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'MATINA', mas: 'Racho, Kristine', mas_employee_id: 'LEG-1', accountable_employee_id: 'LEG-1', accountable_name: 'Racho, Kristine', or_date: '2026-09-10', amount_collected: 900, status: 'Posted' },
  ]);
  const { buildOperationalReport } = h.load('lib/reports.ts');
  const mine = await buildOperationalReport('2026-09-01', '2026-09-30', { person: 'Racho, Kristine', personId: 'MD-1' });
  assert.equal(mine.summary.gross, 350 + 200 + 350, 'own sale, the old unlinked sale and own collection; not the namesake one');
  const theirs = await buildOperationalReport('2026-09-01', '2026-09-30', { person: 'Racho, Kristine', personId: 'LEG-1' });
  assert.equal(theirs.summary.gross, 500 + 200 + 900);
  const { getEntriesForRange } = h.load('lib/todays-entries.ts');
  const entries = await getEntriesForRange('2026-09-10', '2026-09-10', 'or', { person: { employeeId: 'MD-1', name: 'Racho, Kristine' } });
  assert.deepEqual(entries.entries.map((entry) => entry.id).sort(), ['C-MINE', 'S-MINE', 'S-OLD']);
  const collector = await buildOperationalReport('2026-09-01', '2026-09-30', { person: 'Degamo, N.', personId: 'MD-9' });
  assert.equal(collector.summary.gross, 70, 'the unlinked collector keeps their collection');
});

test("the entry lists read only their own entries' slips and receipt photos, with the same results", async () => {
  const h = harness();
  await seedAccount({ programName: 'Program One', basePay: 350, doi: '2026-06-15', branch: 'MATINA', mas: 'Maria', accountStatus: 'U' });
  const collection = (id, extra) => ({ collection_id: id, collection_batch_id: 'B-1', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'MATINA', or_date: '2026-09-10', amount_collected: 350, status: 'Posted', ...extra });
  await seed('remittances', [
    { remittance_id: 'REM-OK', status: 'Approved', date_remitted: '2026-09-11', time_remitted: '14:05' },
    { remittance_id: 'REM-BACK', status: 'Rejected', date_remitted: '2026-09-11', rejection_reason: 'Wrong amount' },
    { remittance_id: 'REM-OTHER', status: 'Approved', date_remitted: '2026-09-11' },
  ]);
  await seed('collections', [
    collection('C-1', { remittance_status: 'Remitted', linked_remittance_id: 'REM-OK' }),
    collection('C-2', { remittance_status: 'Returned', linked_remittance_id: 'REM-BACK' }),
    collection('C-3', { remittance_status: 'Outstanding' }),
    collection('C-ELSE', { or_date: '2026-08-01', remittance_status: 'Remitted', linked_remittance_id: 'REM-OTHER' }),
  ]);
  await seed('receipt_photos', [
    { photo_id: 'RCP-BATCH', entry_ids: 'C-1, C-2' },
    { photo_id: 'RCP-ELSE', entry_ids: 'C-ELSE,C-10' },
    { photo_id: 'RCP-3A', entry_ids: 'C-3' },
    { photo_id: 'RCP-3B', entry_ids: 'C-3' },
  ]);
  const { photosForEntries } = h.load('lib/receipt-photos.ts');
  const scoped = await photosForEntries(['C-1', 'C-3', 'C-1']);
  assert.deepEqual([...scoped.keys()].sort(), ['C-1', 'C-2', 'C-3'], 'a batch photo still names every entry it covers; C-ELSE and C-10 are not read');
  assert.deepEqual(scoped.get('C-3').allPhotoIds, ['RCP-3A', 'RCP-3B']);
  assert.equal((await photosForEntries(['C-1'])).get('C-1').photoId, 'RCP-BATCH');
  assert.equal((await photosForEntries([])).size, 0);
  const { entries } = await h.load('lib/todays-entries.ts').getEntriesForRange('2026-09-10', '2026-09-10', 'or');
  const shown = Object.fromEntries(entries.map((entry) => [entry.id, [entry.photoIds.join(' '), entry.remittedAt, entry.returnReason]]));
  assert.deepEqual(shown, {
    'C-1': ['RCP-BATCH', '2026-09-11 14:05', ''],
    'C-2': ['RCP-BATCH', '', 'Wrong amount'],
    'C-3': ['RCP-3A RCP-3B', '', ''],
  });
});

test('a sale saved just after midnight in Manila is in the Manila day of the Company report (upgrade #7)', async () => {
  const h = harness();
  // 00:30 on October 1 in Manila is 16:30 on September 30 in UTC.
  const sale = Array(35).fill(''); sale[0] = 'SAL-M'; sale[1] = '2026-09-30T16:30:00.000Z'; sale[2] = 'MATINA'; sale[3] = 'Maria'; sale[21] = 'DP-1'; sale[26] = 350;
  h.rows.Sales = [[], sale]; h.rows.Programs = [[], ['DP-1', 'P1', 'Program One']];
  await h.sync();
  const { buildOperationalReport } = h.load('lib/reports.ts');
  assert.equal((await buildOperationalReport('2026-09-01', '2026-09-30')).sales.length, 0, 'not in September');
  const october = await buildOperationalReport('2026-10-01', '2026-10-31');
  assert.deepEqual(october.sales.map((line) => line.date), ['2026-10-01'], 'on October 1, the Manila date');
});

test('operational reports reconcile source transactions without duplicating data', async () => {
  const h = harness();
  const sale = Array(35).fill(''); sale[0] = 'SAL-1'; sale[1] = '2026-09-10'; sale[2] = 'MATINA'; sale[3] = 'Maria'; sale[21] = 'DP-1'; sale[26] = 350; sale[33] = 'Clerk Name';
  const collection = Array(33).fill(''); collection[0] = 'COL-1'; collection[5] = 'DP-1'; collection[6] = 'MATINA'; collection[7] = 'Maria'; collection[9] = '2026-09-10'; collection[10] = 350; collection[19] = 'Posted'; collection[25] = 'MAS'; collection[26] = 200; collection[31] = 'Maria'; collection[32] = 'MAS';
  const expense = Array(17).fill(''); expense[0] = 'EXP-1'; expense[1] = '2026-09-10'; expense[4] = 50; expense[7] = 'MATINA'; expense[11] = 'Posted';
  const remittance = Array(24).fill(''); remittance[0] = 'REM-1'; remittance[1] = 'MATINA'; remittance[3] = '2026-09-10'; remittance[4] = 'Approved'; remittance[11] = 200;
  const deposit = Array(16).fill(''); deposit[0] = 'CSH-1'; deposit[1] = '2026-09-10'; deposit[2] = 'inflow'; deposit[3] = 'Bank Deposit'; deposit[5] = 100; deposit[6] = 'MATINA'; deposit[10] = 'Posted';
  h.rows.Sales = [[], sale]; h.rows.Collections = [[], collection]; h.rows.Programs = [[], ['DP-1', 'P1', 'Program One']]; h.rows.Remittances = [[], remittance]; h.rows.Expenses = [[], expense]; h.rows['Cash Transactions'] = [[], deposit];
  await h.sync();
  // A clerk's bank deposit counts too; a voided one does not (October 27, 2026: the report showed ₱0 deposits).
  await seed('employees', [{ employee_id: 'DPE-7', full_name: 'Clerk' }]);
  await seed('bank_deposits', [{ deposit_id: 'DEP-1', deposit_date: '2026-09-10', employee_id: 'DPE-7', branch: 'MATINA', amount: 40, status: 'Posted' }, { deposit_id: 'DEP-2', deposit_date: '2026-09-10', employee_id: 'DPE-7', branch: 'MATINA', amount: 999, status: 'Voided' }]);
  const report = await h.load('lib/reports.ts').buildOperationalReport('2026-09-01', '2026-09-30');
  assert.equal(report.summary.accounts, 2);
  assert.equal(report.summary.gross, 700);
  assert.equal(report.summary.incentives, 150);
  assert.equal(report.summary.net, 550);
  assert.equal(report.summary.expenses, 50);
  assert.equal(report.summary.expectedRemittance, 500);
  assert.equal(report.summary.actualRemittance, 200);
  assert.equal(report.summary.deposits, 140, 'Finance deposit 100 + the clerk deposit 40');
  assert.equal(report.summary.difference, 300);
  assert.equal(report.collections[0].masCommission, 150);
  assert.equal(report.sales.length, 1);
  assert.equal(report.sales[0].encodedBy, 'Clerk Name', 'report reads the encoder from Sales');
  assert.equal(report.sales[0].programId, 'DP-1');
});

test('account role loading rejects duplicate primary keys', async () => {
  const h = harness();
  h.rows.Roles = [[], ['ROLE-1', 'Administrator', '', true, false, false, 'active'], ['ROLE-1', 'Finance', '', false, false, false, 'active']];
  await assert.rejects(h.load('lib/google-sheets-data.ts').getActiveAccountRoles(), /Duplicate role ID ROLE-1/);
});

test('payslip lists earnings and deductions with reasons and downloads as a valid PDF', () => {
  const { buildPayslip, payslipPdf, payslipFileName } = harness().load('lib/payslip.ts');
  const line = { employeeId: 'MD-2099-0010', employeeName: 'Office Staff (Niño)', roles: 'Entry Clerk', baseType: 'daily', dailyRate: 800, daysPaid: 2, leaveDays: 0, absentDays: 1, basePay: 1600, overtimeHours: 2, overtimePay: 250, lateMinutes: 0, lateDeduction: 0, undertimeMinutes: 0, undertimeDeduction: 0, absenceDeduction: 800, commission: 0, commissionIds: [], earnedIncentive: 0 };
  const adjustments = [
    { id: 'A1', employeeId: 'MD-2099-0010', kind: 'Addition', category: '13th month pay', amount: 500, reason: 'Pro-rated (partial)' },
    { id: 'A2', employeeId: 'MD-2099-0010', kind: 'Deduction', category: 'SSS contribution', amount: 225, reason: 'SSS employee share — September' },
    { id: 'A3', employeeId: 'OTHER', kind: 'Deduction', category: 'Cash advance', amount: 999, reason: 'not this employee' },
  ];
  const slip = buildPayslip({ id: 'PAY-1', periodFrom: '2099-09-01', periodTo: '2099-09-15', payDate: '', status: 'Draft' }, line, adjustments);
  assert.deepEqual(slip.earnings.map((row) => row.label), ['Base pay', 'Overtime', '13th month pay']);
  assert.deepEqual(slip.deductions.map((row) => [row.label, row.amount]), [['Absences', 800], ['SSS contribution', 225]]);
  assert.equal(slip.net, 1325);
  const bytes = payslipPdf(slip);
  const pdf = Buffer.from(bytes).toString('latin1');
  if (process.env.PAYSLIP_OUT) fs.writeFileSync(process.env.PAYSLIP_OUT, bytes);
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /%%EOF\n$/);
  assert.ok(pdf.includes('(Office Staff \\(Ni\u00f1o\\))'), 'escapes parentheses and keeps Latin-1 letters');
  assert.ok(pdf.includes('(SSS employee share - September)'), 'replaces symbols the PDF font lacks');
  assert.ok(pdf.includes('PHP 1,325.00'), 'shows net pay');
  const xref = Number(pdf.match(/startxref\n(\d+)/)[1]);
  assert.equal(pdf.slice(xref, xref + 4), 'xref', 'startxref points at the cross-reference table');
  for (const [index, offset] of [...pdf.matchAll(/(\d{10}) 00000 n /g)].map((match) => Number(match[1])).entries()) assert.equal(pdf.slice(offset, offset + `${index + 1} 0 obj`.length), `${index + 1} 0 obj`);
  assert.equal(payslipFileName(slip), 'Payslip-PAY-1-MD-2099-0010.pdf');
});

test('entry history lists every tracked sheet, including records saved before tracking, without password hashes', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const tracked = (columns, values, who = 'Clerk', at = '2026-09-20T01:00:00.000Z') => { const row = Array(columns + 4).fill(''); values.forEach((value, index) => { row[index] = value; }); row[columns + 2] = who; row[columns + 3] = at; return row; };
  h.rows.Sales = [[], tracked(31, ['SAL-1', '', '', '', '', 'PH-1', 'Santos', 'Ana', '', '', '', '', '', '', '', '', 'Blk 1', '', '', '', '', 'DP-1', '', '', '', '', 350, 'note', 'APP-9'])];
  h.rows.Collections = [[], tracked(21, ['COL-1', '', '', '', 'PH-1', 'DP-1', '', '', 'OR-5', '2026-09-20', 350], 'Collector', '2026-09-21T01:00:00.000Z')];
  h.rows['User Roles'] = [[], tracked(2, ['USR-2', 'ROLE-1']), tracked(2, ['USR-2', 'ROLE-2'])];
  h.rows.Users = [[], ['USR-0001', 'DPE-0001', 'Master Admin', '$2b$10$secret-hash', 'active']];
  h.rows['Audit Log'] = [[],
    ['AUD-1', '2026-09-22T01:00:00.000Z', 'Edited', 'Members', 'MEM-1', 2, JSON.stringify({ changes: { member_contact: ['0917', '0999'], status: ['Active', 'Inactive'] } }), 'USR-1', 'DPE-1', 'Clerk One'],
    ['AUD-2', '2026-09-23T01:00:00.000Z', 'Deleted', 'Members', 'MEM-2', 3, JSON.stringify({ headers: [], row: ['MEM-2', 'PH-2', 'Cruz', 'Ben'] }), 'USR-1', 'DPE-1', 'Clerk One']];
  const response = await h.load('app/api/history/route.ts').GET();
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  const sheetCount = h.load('lib/encoder-schema.ts').encoderSheets.length;
  assert.equal(result.modules.length, sheetCount, 'every tracked sheet is a module, even when empty');
  for (const moduleName of ['New Sales', 'Collections', 'Remittances', 'Members', 'Expenses', 'Payroll', 'User Roles', 'Branch Assignments']) assert.ok(result.modules.includes(moduleName), moduleName);
  assert.deepEqual(result.entries.map((entry) => [entry.action, entry.module]), [['Deleted', 'Members'], ['Edited', 'Members'], ['Created', 'Collections'], ['Created', 'New Sales'], ['Created', 'User Roles'], ['Created', 'User Roles'], ['Created', 'User Accounts']]);
  const [deleted, edited] = result.entries;
  // Read from the database (only the newest rows): jsonb keeps shorter keys first, as production does.
  assert.equal(edited.detail, 'status: Active → Inactive; member contact: 0917 → 0999');
  assert.equal(edited.encodedBy, 'Clerk One');
  assert.equal(deleted.id, 'MEM-2');
  assert.equal(deleted.detail, 'PH-2 · Ben Cruz');
  assert.equal(deleted.data, null, 'edits and deletes are not correctable from History');
  assert.equal(new Set(result.entries.map((entry) => entry.key)).size, result.entries.length, 'rows without a unique ID still get unique keys');
  const sale = result.entries.find((entry) => entry.module === 'New Sales');
  assert.equal(sale.detail, 'Ana Santos · DP-1 · App APP-9 · ₱350.00');
  assert.deepEqual(sale.data, { applicationNumber: 'APP-9', amountPaid: 350, notes: 'note' });
  const legacy = result.entries.at(-1);
  assert.equal(legacy.id, 'USR-0001');
  assert.equal(legacy.encodedBy, '');
  assert.ok(!JSON.stringify(result).includes('secret-hash'), 'password hashes never leave the server');
});

// A tiny in-memory spreadsheet for the audit log: row ranges, header rows, updates, appends, and row deletes.
function fakeSpreadsheet(tables) {
  const ids = new Map(Object.keys(tables).map((title, index) => [title, index + 1]));
  const titleOf = (id) => [...ids].find(([, value]) => value === id)?.[0];
  const parse = (range) => { const m = /^'((?:[^']|'')+)'!(\d+):(\d+)$/.exec(range) || /^'?((?:[^'!])+)'?!([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?$/.exec(range); return m; };
  const col = (letters) => [...letters].reduce((value, character) => value * 26 + character.charCodeAt(0) - 64, 0) - 1;
  const writeRange = (range, values) => {
    const m = /^'?((?:[^'!])+)'?!([A-Z]+)(\d+)/.exec(range); const table = tables[m[1]]; const start = col(m[2]), row = Number(m[3]) - 1;
    values.forEach((cells, r) => { table[row + r] ??= []; cells.forEach((value, c) => { table[row + r][start + c] = String(value); }); });
  };
  return { tables, spreadsheets: {
    get: async () => ({ data: { sheets: [...ids].map(([title, sheetId]) => ({ properties: { title, sheetId } })) } }),
    batchUpdate: async ({ requestBody }) => {
      for (const request of requestBody.requests) {
        if (request.addSheet) { const title = request.addSheet.properties.title; tables[title] = []; ids.set(title, ids.size + 1); }
        if (request.deleteDimension) { const { sheetId, startIndex, endIndex } = request.deleteDimension.range; tables[titleOf(sheetId)].splice(startIndex, endIndex - startIndex); }
      }
      return { data: {} };
    },
    values: {
      batchGet: async ({ ranges }) => ({ data: { valueRanges: ranges.map((range) => { const m = parse(range); return { values: [tables[m[1]][Number(m[2]) - 1] ?? []] }; }) } }),
      update: async ({ range, requestBody }) => { writeRange(range, requestBody.values); return { data: {} }; },
      batchUpdate: async ({ requestBody }) => { for (const item of requestBody.data) writeRange(item.range, item.values); return { data: {} }; },
      append: async ({ range, requestBody }) => { const title = /^'((?:[^']|'')+)'/.exec(range)[1]; tables[title].push(...requestBody.values.map((row) => row.map(String))); return { data: {} }; },
    },
  } };
}

test('audit log records edits as before/after, deletes as snapshots, and hides password hashes', async () => {
  const audit = harness().load('lib/audit-log.ts');
  audit.resetAuditSheetCache();
  const book = fakeSpreadsheet({
    Members: [['member_id', 'member_number', 'surname', 'member_contact', 'status'], ['MEM-1', 'PH-1', 'Santos', '0917', 'Active'], ['MEM-2', 'PH-2', 'Cruz', '0918', 'Active']],
    Users: [['user_id', 'employee_id', 'full_name', 'password_hash', 'status'], ['USR-2', 'DPE-2', 'Ana', 'old-hash', 'active']],
  });
  const actor = () => ({ userId: 'USR-1', employeeId: 'DPE-1', name: 'Clerk One' });
  const run = (plan, write) => audit.auditedWrite(book, 'x', plan, actor, write);
  const edit = { spreadsheetId: 'x', requestBody: { valueInputOption: 'RAW', data: [{ range: 'Members!D2', values: [['0999']] }, { range: 'Members!E2', values: [['Inactive']] }] } };
  await run(audit.planValuesBatchUpdate(edit), () => book.spreadsheets.values.batchUpdate(edit));
  // Saving the same value again is not a change and is not logged.
  const same = { spreadsheetId: 'x', range: 'Members!E2', requestBody: { values: [['Inactive']] } };
  await run(audit.planValuesUpdate(same), () => book.spreadsheets.values.update(same));
  const password = { spreadsheetId: 'x', range: 'Users!D2', requestBody: { values: [['new-hash']] } };
  await run(audit.planValuesUpdate(password), () => book.spreadsheets.values.update(password));
  const removal = { spreadsheetId: 'x', requestBody: { requests: [{ deleteDimension: { range: { sheetId: 1, dimension: 'ROWS', startIndex: 2, endIndex: 3 } } }] } };
  await run(audit.planBatchUpdate(book, removal), () => book.spreadsheets.batchUpdate(removal));

  const log = book.tables['Audit Log'];
  assert.deepEqual(log[0], audit.AUDIT_HEADERS);
  assert.equal(log.length, 4, 'header + edit + password edit + delete');
  const [edited, passwordEdit, deleted] = log.slice(1);
  assert.deepEqual([edited[2], edited[3], edited[4], edited[5]], ['Edited', 'Members', 'MEM-1', '2']);
  assert.deepEqual(JSON.parse(edited[6]), { changes: { member_contact: ['0917', '0999'], status: ['Active', 'Inactive'] } });
  assert.deepEqual(edited.slice(7), ['USR-1', 'DPE-1', 'Clerk One']);
  assert.deepEqual(JSON.parse(passwordEdit[6]), { changes: { password_hash: ['(hidden)', '(changed)'] } });
  assert.ok(!log.flat().some((cell) => /old-hash|new-hash/.test(cell)), 'hashes never reach the log');
  assert.deepEqual([deleted[2], deleted[3], deleted[4]], ['Deleted', 'Members', 'MEM-2']);
  assert.deepEqual(JSON.parse(deleted[6]).row, ['MEM-2', 'PH-2', 'Cruz', '0918', 'Active']);
  assert.deepEqual(book.tables.Members.map((row) => row[0]), ['member_id', 'MEM-1'], 'the row is gone, not blanked');
  // Header rows and the log itself are never audited.
  assert.deepEqual(audit.planValuesUpdate({ range: 'Members!A1:E1', requestBody: { values: [[]] } }).edits, []);
  assert.deepEqual(audit.parseRange("'Payroll Runs'!G5:J5"), { title: 'Payroll Runs', startRow: 5, endRow: 5 });
  assert.equal(audit.parseRange("'Sales'!A:AI"), null);
});

test('branch names stay unique across territories when creating or renaming', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', permissions: { manageUsers: true } });
  h.rows.Branches = [[], ['BR-0022', 'BUTUAN', 'SURIGAO', '', '', '', '', '', '', '', '', '', 'active'], ['BR-0024', 'TORIL', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active']];
  const crud = h.load('lib/master-data-crud.ts');
  await h.sync();
  const branch = { name: 'butuan', territory: 'BUTUAN', barangay: '', cityMunicipality: '', province: '', country: '', postalCode: '', contactNumber: '', email: '', dateOpened: '', dateClosed: '', status: 'active' };
  await assert.rejects(() => crud.updateBranchRecord('BR-0024', branch), /already named "butuan"/);
  await crud.updateBranchRecord('BR-0022', { ...branch, name: 'BUTUAN' });
  const route = h.load('app/api/branches/route.ts');
  const response = await route.POST(request({ name: 'Butuan', territory: 'BUTUAN' }));
  assert.equal(response.status, 409, 'same name in another territory is still a duplicate');
});

test('a remittance penalty is noted on the remittance but kept out of the expected amount', async () => {
  const h = harness();
  const collectionsHeader = Array(33).fill(''); collectionsHeader[28] = 'Remittance Status';
  const collection = Array(33).fill(''); collection[0] = 'COL-1'; collection[4] = 'PH-1'; collection[5] = 'DP-1'; collection[6] = 'BR-1'; collection[7] = 'Maria'; collection[8] = 'OR-1'; collection[9] = '2026-09-25'; collection[10] = 350; collection[19] = 'Posted'; collection[25] = 'MAS'; collection[26] = 200; collection[28] = 'Outstanding'; collection[30] = 'DPE-0002'; collection[31] = 'Maria'; collection[32] = 'MAS';
  const remittancesHeader = Array(24).fill(''); remittancesHeader[12] = 'Difference';
  h.rows.Collections = [collectionsHeader, collection];
  h.rows.Remittances = [remittancesHeader];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  collection.length = 37; collection[35] = 50; collection[36] = 'Late turnover: held 5 days';
  deadlineHeaders(h);
  const response = await h.load('app/api/remittances/route.ts').POST(request({ collectionIds: ['COL-1'], actualAmount: 200, remittanceDate: '2026-09-26', remittanceTime: '09:00', receivedByName: 'Cashier' }));
  const result = await response.json();
  assert.equal(response.status, 201, JSON.stringify(result));
  assert.equal(result.remittance.expectedAmount, 200, 'the penalty is independent of the remittance');
  assert.equal(result.remittance.difference, 0);
  assert.match((await slipOf(result.remittance.id)).remarks, /Penalty ₱50\.00 \(separate from remittance\): Late turnover: held 5 days/);
  deadlineHeaders(h);
  const dashboard = await h.load('lib/remittance-workflow.ts').getRemittanceDashboard();
  assert.ok(dashboard.remittances.every((item) => item.penaltyAmount === 0 || item.penaltyNotes.length), 'penalties carry their notes');
});

test('profile returns the signed-in person only, with branches and account details but no password hash', async () => {
  const h = harness(null);
  const route = h.load('app/api/profile/route.ts');
  assert.equal((await route.GET()).status, 401);
  h.setUser({ userId: 'USR-2', employeeId: 'MD-2026-0002', name: 'Jo-Ann Bautista', roles: ['ROLE-FIN'], roleNames: ['Finance'], permissions: { manageUsers: false, manageAttendance: true, viewAttendanceReports: false } });
  h.rows.Employees = [[], ['MD-2026-0001', 'Someone Else', 'MATINA', 'MAS', 'active'], ['MD-2026-0002', 'Jo-Ann Bautista', 'TORIL', 'Finance, HR', 'active', '0917 000 0000', 'joann@example.com', '2026-01-15']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'MD-2026-0002', 'BR-0002'], ['EBA-2', 'MD-2026-0001', 'BR-0001']];
  h.rows.Branches = [[], ['BR-0001', 'MATINA', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active'], ['BR-0002', 'TORIL', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-2', 'MD-2026-0002', 'Jo-Ann Bautista', '$2b$12$secret-hash', 'active', '2026-09-20T01:00:00.000Z', 'ROLE-FIN']];
  const response = await route.GET();
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.ok(!text.includes('secret-hash'), 'password hash never leaves the server');
  const { profile } = JSON.parse(text);
  assert.equal(profile.name, 'Jo-Ann Bautista');
  assert.deepEqual(profile.accountRoles, ['Finance']);
  assert.equal(profile.accountCreatedAt, '2026-09-20T01:00:00.000Z');
  assert.deepEqual(profile.employee.branches, [{ id: 'BR-0002', name: 'TORIL', territory: 'METRO DAVAO 1' }]);
  assert.deepEqual(profile.employee.operationalRoles, ['Finance', 'HR Officer']);
  assert.equal(profile.employee.email, 'joann@example.com');
});

test('profile finds the employee through the Users row, flags an ID mismatch, and falls back to the primary branch', async () => {
  const h = harness({ userId: 'USR-2', employeeId: 'MD-2026-0004', name: 'Jo-Ann Bautista', roles: [], roleNames: ['Administrator'], permissions: {} });
  h.rows.Employees = [[], ['MD-2026-0002', 'Jo-Ann Bautista', 'MATINA', 'Administrator', 'active'], ['MD-2026-0082', 'Yman Rey Fernandez', 'BALIOK', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'MD-2026-0002', 'BR-0001']];
  h.rows.Branches = [[], ['BR-0001', 'MATINA', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active'], ['BR-0004', 'BALIOK', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-2', 'MD-2026-0004', 'Jo-Ann Bautista', 'x', 'active', '', ''], ['USR-5', 'MD-2026-0082', 'Yman Rey Fernandez', 'x', 'active', '', '']];
  const route = h.load('app/api/profile/route.ts');
  let { profile } = await (await route.GET()).json();
  assert.equal(profile.employee.id, 'MD-2026-0002', 'same-name employee is used when the sign-in ID matches nobody');
  assert.deepEqual(profile.employee.branches.map((branch) => branch.name), ['MATINA']);
  assert.match(profile.employeeLinkIssue, /MD-2026-0004 does not match your employee record MD-2026-0002/);
  h.setUser({ userId: 'USR-5', employeeId: 'MD-2026-0082', name: 'Yman Rey Fernandez', roles: [], roleNames: ['MAS'], permissions: {} });
  ({ profile } = await (await route.GET()).json());
  assert.equal(profile.employeeLinkIssue, '');
  assert.deepEqual(profile.employee.branches, [{ id: 'BR-0004', name: 'BALIOK', territory: 'METRO DAVAO 1' }], 'no assignments: the primary branch is shown');
});

test('attendance finds a clock-in even after Google Sheets converted its date and times to numbers', async () => {
  const h = harness();
  const data = h.load('lib/attendance-data.ts');
  assert.equal(data.sheetDateText(46294), '2026-09-29');
  assert.equal(data.sheetDateText('29/09/2026'), '2026-09-29');
  assert.equal(data.sheetDateText('2026-09-29'), '2026-09-29');
  assert.equal(data.sheetTimeText(0.5729166666666666), '13:45');
  assert.equal(data.sheetTimeText('08:00'), '08:00');
  assert.equal(data.sheetTimeText(''), '');
  // In the database (upgrade #6) the date and times are stored as written; the lookup finds the record by employee and day.
  await seed('employees', [{ employee_id: 'MD-2026-0078', full_name: 'Clerk' }]);
  await seed('attendance', [{ attendance_id: 'ATT-20260929-MD-2026-0078', employee_id: 'MD-2026-0078', attendance_date: '2026-09-29', branch: 'BUHANGIN', scheduled_time_in: '08:00', scheduled_time_out: '17:00', time_in: '13:45' }]);
  const { record, rowNumber } = await data.getAttendanceForEmployeeDate('MD-2026-0078', '2026-09-29');
  assert.ok(rowNumber, 'found');
  assert.deepEqual([record.attendanceDate, record.scheduledTimeIn, record.scheduledTimeOut, record.timeIn, record.timeOut], ['2026-09-29', '08:00', '17:00', '13:45', '']);
  assert.equal((await data.getAttendanceRecordsForRange('2026-09-01', '2026-09-30')).length, 1);
});

test('clock-in uses the branch on the employee record, never one sent by the page', async (t) => {
  const h = harness({ userId: 'USR-5', employeeId: 'MD-2026-0082', name: 'Yman Rey Fernandez', roleNames: ['MAS'], permissions: {} });
  const attendance = h.load('lib/attendance.ts');
  if (new Date(`${attendance.getPhilippineDate()}T00:00:00Z`).getUTCDay() === 0) return t.skip('clocking is closed on Sundays');
  h.rows.Employees = [[], ['MD-2026-0082', 'Yman Rey Fernandez', 'BALIOK', 'MAS', 'active'], ['MD-2026-0099', 'No Branch', '', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'MD-2026-0082', 'BR-0001'], ['EBA-2', 'MD-2026-0082', 'BR-0004'], ['EBA-3', 'MD-2026-0082', 'BR-0002']];
  h.rows.Branches = [[], ['BR-0001', 'MATINA', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active'], ['BR-0002', 'TORIL', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active'], ['BR-0004', 'BALIOK', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Attendance = [[]];
  const route = h.load('app/api/attendance/route.ts');
  const status = await (await route.GET()).json();
  assert.equal(status.assignedBranch, 'BALIOK');
  assert.deepEqual(status.assignedBranches, ['BALIOK', 'MATINA', 'TORIL'], 'primary first, then the other assignments');
  const response = await route.POST(request({ action: 'time-in', branch: 'SOMEWHERE ELSE' }));
  assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
  const [row] = await query("select branch, attendance_date::text as date, attendance_status, encoded_by_employee_id from attendance where employee_id = 'MD-2026-0082'");
  assert.equal(row.branch, 'BALIOK', 'the submitted branch is ignored');
  assert.deepEqual([row.date, row.attendance_status, row.encoded_by_employee_id], [attendance.getPhilippineDate(), 'Present', 'MD-2026-0082']);
  h.setUser({ userId: 'USR-9', employeeId: 'MD-2026-0099', name: 'No Branch', roleNames: ['MAS'], permissions: {} });
  const refused = await route.POST(request({ action: 'time-in', branch: 'BALIOK' }));
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).message, /No branch is assigned/);
});

test('new sales are remitted on their own slip, separate from collections', async () => {
  // An approver sees every entry (an Entry Clerk sees only what they encoded).
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Approver', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const collectionsHeader = Array(37).fill(''); collectionsHeader[28] = 'Remittance Status';
  const collection = Array(37).fill(''); collection[0] = 'COL-1'; collection[4] = 'PH-1'; collection[5] = 'DP-1'; collection[6] = 'BR-1'; collection[7] = 'Maria'; collection[8] = 'OR-1'; collection[9] = '2026-09-25'; collection[10] = 350; collection[19] = 'Posted'; collection[25] = 'MAS'; collection[26] = 270; collection[28] = 'Outstanding'; collection[30] = 'DPE-2'; collection[31] = 'Maria'; collection[32] = 'MAS';
  const sale = Array(38).fill(''); sale[0] = 'SAL-1'; sale[1] = '2026-09-25T02:00:00.000Z'; sale[2] = 'BR-1'; sale[3] = 'Maria'; sale[5] = 'PH-2'; sale[21] = 'DP-1'; sale[23] = 'Cash'; sale[26] = 500; sale[28] = 'APP-7'; sale[35] = 'Outstanding'; sale[37] = 'DPE-2'; sale.push(25, 'Late turnover of new sales');
  const remittancesHeader = Array(26).fill(''); remittancesHeader[12] = 'Difference';
  h.rows.Collections = [collectionsHeader, collection];
  h.rows.Sales = [Array(38).fill(''), sale];
  h.rows.Remittances = [remittancesHeader];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  deadlineHeaders(h);
  const route = h.load('app/api/remittances/route.ts');
  const dashboard = await (await route.GET()).json();
  assert.deepEqual(dashboard.outstanding.map((item) => [item.kind, item.id, item.remittanceAmount, item.penalty]), [['Collections', 'COL-1', 270, 0], ['New Sales', 'SAL-1', 500, 25]]);
  const post = async (body) => { const response = await route.POST(request({ actualAmount: 500, remittanceDate: '2026-09-26', remittanceTime: '09:00', ...body })); return { status: response.status, body: await response.json() }; };
  assert.match((await post({ collectionIds: ['COL-1', 'SAL-1'] })).body.error, /separate slips/);
  const created = await post({ collectionIds: ['SAL-1'], actualAmount: 500 });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.remittance.type, 'New Sales');
  assert.equal(created.body.remittance.expectedAmount, 500, 'the full amount paid on the sale; the batch penalty is separate');
  assert.equal((await slipOf(created.body.remittance.id)).type, 'New Sales');
  const saleStatus = await saleState('SAL-1');
  assert.deepEqual([saleStatus.status, saleStatus.slip], ['Pending Remittance Approval', created.body.remittance.id], 'the sale is marked, not a collection');
  assert.equal((await collectionState('COL-1')).status, 'Outstanding');
});

test('each part of a batch has its own Paid by: cash parts and one Bank Deposits record per transfer (owner, December 2, 2026)', async () => {
  const { splitParts, paidByOf } = harness().load('lib/payment-parts.ts');
  const isCash = (method) => method.toLowerCase() === 'cash';
  assert.equal(paidByOf('', 'GCash'), 'GCash');
  assert.equal(paidByOf('Cash', 'GCash'), 'Cash');
  // A: all cash.
  assert.deepEqual(splitParts({ remittance: 4269.5, method: 'Cash', fidelity: 100, penalty: 50 }, isCash).cashTotal, 4419.5);
  // B: collections by GCash, Fidelity and penalty in cash.
  const b = splitParts({ remittance: 4269.5, method: 'GCash', reference: '123', fidelity: 100, fidelityPaidBy: 'Cash', penalty: 50, penaltyPaidBy: 'Cash' }, isCash);
  assert.deepEqual([b.cashTotal, b.transfers], [150, [{ method: 'GCash', reference: '123', amount: 4269.5, parts: ['Remittance'] }]]);
  // C: all by GCash, one transfer.
  assert.deepEqual(splitParts({ remittance: 4269.5, method: 'GCash', reference: '123', fidelity: 100, penalty: 50 }, isCash).transfers, [{ method: 'GCash', reference: '123', amount: 4419.5, parts: ['Remittance', 'Fidelity', 'Penalty'] }]);
  // D: collections in cash, Fidelity by GCash with its own reference; without one it is refused.
  const d = splitParts({ remittance: 4269.5, method: 'Cash', fidelity: 100, fidelityPaidBy: 'GCash', fidelityReference: '999', penalty: 50 }, isCash);
  assert.deepEqual([d.cashTotal, d.nonCashExtras, d.transfers], [4319.5, 100, [{ method: 'GCash', reference: '999', amount: 100, parts: ['Fidelity'] }]]);
  assert.match(splitParts({ remittance: 10, method: 'Cash', fidelity: 100, fidelityPaidBy: 'GCash' }, isCash).problem, /Enter the GCash reference no\. of the fidelity/);
});

test('a short or over names its likely cause: Fidelity, penalty, months paid, incentives, centavos (owner, December 2, 2026)', async () => {
  const h = harness();
  const controls = h.load('lib/entry-controls.ts');
  const codes = (difference, context) => controls.varianceCauses(difference, context).map((cause) => cause.code);
  // Production cases: the sheet left out the Fidelity (924 sheet, 924 remittance + 56 Fidelity).
  assert.deepEqual(codes(-56, { fidelity: 56, rows: [{ label: 'Collection 1', collected: 320, net: 231, months: 1 }] }), ['fidelity-missing']);
  assert.match(controls.varianceCauses(-56, { fidelity: 56 })[0].text, /exactly the Fidelity \(₱56\.00\)/);
  assert.equal(controls.varianceCausesNote(controls.varianceCauses(-56, { fidelity: 56 })), 'Likely: Fidelity ₱56.00 left out');
  // Penalty: on a turnover sheet an over of exactly the penalty; in a cash count a short of exactly the penalty.
  assert.ok(codes(150, { penalty: 150 }).includes('penalty-on-sheet'));
  assert.ok(!codes(150, { penalty: 150, cash: true }).includes('penalty-on-sheet'));
  assert.ok(codes(-150, { penalty: 150, cash: true }).includes('penalty-not-paid'));
  // Months paid: a short of one month's net of a 2-month collection (sheet counts 1 month).
  const months = controls.varianceCauses(-200, { rows: [{ label: 'Collection 2', collected: 500, net: 400, months: 2 }] });
  assert.equal(months[0].code, 'months');
  assert.match(months[0].text, /Collection 2: the difference is 1 month of its payment \(₱200\.00 net a month\)\. Check the months paid: 2 encoded, the turnover sheet may count 1\./);
  // The amount paid typed instead of the net, and a difference equal to the incentives.
  assert.deepEqual(codes(100, { controlTotal: 500, rows: [{ label: 'Sale #1', collected: 500, net: 400, months: 1 }] }).slice(0, 1), ['gross']);
  assert.ok(codes(-300, { rows: [{ label: 'Sale #1', collected: 320, net: 220, months: 1 }, { label: 'Sale #2', collected: 640, net: 440, months: 1 }] }).includes('incentives'));
  // Centavos only; nothing for a match; nothing invented for an amount that fits no cause.
  assert.deepEqual(codes(-0.2, { cash: true }), ['centavos']);
  assert.deepEqual(codes(0, { fidelity: 56 }), []);
  assert.deepEqual(codes(-1413, { cash: true, rows: [{ label: 'Sale #1', collected: 320, net: 220, months: 1 }] }), []);
});

test('a Cash batch takes the cash counted instead of the control total, with the penalty in it (owner, November 27, 2026)', async () => {
  const h = harness();
  const controls = h.load('lib/entry-controls.ts');
  assert.equal(controls.expectedCash(350, 50), 400, 'expected cash = total remittance + penalty');
  assert.equal(controls.expectedCash(null, 50), null);
  assert.equal(controls.cashCountControlTotal(380, 50), 330, 'recorded as counted less the penalty');
  assert.equal(controls.controlTotalStatus(400, 400, true).text, 'Matches the expected cash.');
  assert.match(controls.controlTotalStatus(380, 400, true).text, /^Short by ₱20\.00: the cash counted is less/);
  assert.match(controls.controlTotalStatus(420, 400, true).text, /^Over by ₱20\.00: the cash counted is more/);
  assert.equal(controls.controlTotalProblem('', 400, true), 'Enter the cash you counted from the MAS for this batch.');
  assert.equal(controls.cashCountNote(380, 50, 'MAS to pay Monday'), 'Cash counted ₱380.00 incl. penalty ₱50.00: MAS to pay Monday');
  assert.equal(controls.varianceSource(controls.cashCountNote(380, 0, '')), 'Cash count');
  assert.equal(controls.varianceSource('Member to bring the rest'), 'Turnover sheet');
  // The reference no. of a bank or e-wallet batch: required, with a number (owner, November 27, 2026).
  assert.match(controls.paymentReferenceProblem('', 'GCash'), /Enter the GCash reference no\./);
  assert.match(controls.paymentReferenceProblem('ABC', 'GCash'), /needs a number/);
  assert.equal(controls.paymentReferenceProblem('7712039', 'GCash'), '');
  // Counted by denomination: the pieces of each bill and coin, the total worked out from them.
  assert.equal(controls.cashCountTotal({ 1000: '3', 500: '1', 20: '2', 0.25: '4' }), 3541);
  assert.equal(controls.cashCountTotal({}), 0);
  assert.equal(controls.cashCountsProblem({ 100: '1.5' }), 'Enter a whole number of ₱100 pieces.');
  assert.equal(controls.cashCountsProblem({ 3: '1' }), '₱3 is not a denomination that can be counted.');
  assert.deepEqual(controls.cleanCashCounts({ 1000: '3', 500: '', 100: '0', 0.25: '4' }), { 1000: 3, 0.25: 4 });
  assert.equal(controls.cashCountsText({ 1000: 3, 0.25: 4 }), '₱1,000×3, ₱0.25×4');
  // Centavos down to ₱0.01 (owner, November 28, 2026): 13,420.53 = 13,420 + 0.50 + 0.01×3, added up exactly.
  assert.equal(controls.cashCountTotal({ 1000: '13', 200: '2', 20: '1', 0.5: '1', 0.01: '3' }), 13420.53);
  assert.equal(controls.cashCountTotal({ 0.1: '3', 0.05: '1' }), 0.35);
  assert.equal(controls.cashCountsProblem({ 0.5: '1', 0.1: '2', 0.05: '1', 0.01: '4' }), '');
  assert.equal(controls.cashCountsText({ 0.5: 1, 0.05: 2 }), '₱0.50×1, ₱0.05×2');
  assert.equal(controls.cashCountsProblem({ 0.05: 'x' }), 'Enter a whole number of ₱0.05 pieces.');
  const typed = h.load('lib/cash-count.ts');
  assert.equal(typed.cashCountProblem('1000x13, 200x2, 20x1, 0.50x1, .01x3', 13420.53), '', 'the daily report count reads centavos');
  assert.match(typed.cashCountProblem('0.30x1', 0.3), /could not be read/, 'not a coin');

  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'Maria', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'Maria']);
  const sales = h.load('app/api/sales/route.ts');
  const sale = (applicationNo) => ({ existingMember: false, memberNumber: '', programId: 'DP-1', amountPaid: '350', applicationNo, addressHouse: 'Address', beneficiaries: [], paymentMethod: 'Cash' });
  // The entries need ₱200 (350 less the ₱150 incentive) and the ₱30 penalty is in the cash: ₱230 expected; ₱220 counted.
  const body = { branch: 'BR-1', mas: 'Maria', dateRemitted: '2026-09-25', penalty: 30, penaltyNote: 'Late turnover', cashCount: { 100: 2, 20: 1 }, cashCounted: 9999, controlTotalNote: 'Recount tomorrow', sales: [sale('APP-21')] };
  assert.match((await (await sales.POST(request({ ...body, cashCount: {} }))).json()).message, /Enter the cash you counted/);
  assert.match((await (await sales.POST(request({ ...body, cashCount: { 100: 2.5 } }))).json()).message, /whole number of ₱100 pieces/);
  const saved = await sales.POST(request(body));
  const result = await saved.json();
  assert.equal(saved.status, 200, JSON.stringify(result));
  assert.match(result.message, /Cash count short by ₱10\.00 \(TOV-/);
  const [variance] = await query('select control_total::float8 as control, system_total::float8 as system, difference::float8 as difference, note from turnover_variances');
  assert.deepEqual(variance, { control: 190, system: 200, difference: -10, note: 'Cash counted ₱220.00 incl. penalty ₱30.00 (₱100×2, ₱20×1): Recount tomorrow' }, 'the total comes from the pieces, not the page');

  // Counted right: nothing recorded.
  const matched = await sales.POST(request({ ...body, cashCount: { 100: 2, 20: 1, 10: 1 }, sales: [sale('APP-22')] }));
  assert.equal(matched.status, 200, JSON.stringify(await matched.clone().json()));
  assert.equal((await query('select count(*)::int as n from turnover_variances'))[0].n, 1);

  // Pending cash of Maria the clerk already holds (owner, December 2, 2026): 150 of the 200 is not counted again.
  const [{ clerk }] = await query('select encoded_by_employee_id as clerk from sales limit 1');
  await query(`insert into pending_cash (pending_id, employee_id, branch, mas_employee_id, mas_name, entry_kind, amount, received_on, status) values ('PND-T1', '${clerk}', 'BR-1', 'DPE-0002', 'Maria', 'New Sales', 150, '2026-12-01', 'Open')`);
  const withPending = { ...body, penalty: 0, penaltyNote: '', controlTotalNote: '', cashCount: { 50: 1 }, sales: [sale('APP-23')] };
  assert.match((await (await sales.POST(request({ ...withPending, pendingCash: [{ id: 'PND-T1', amount: 200 }], cashCount: {} }))).json()).message, /Only ₱150\.00 of pending cash PND-T1/);
  const pendingSaved = await sales.POST(request({ ...withPending, pendingCash: [{ id: 'PND-T1', amount: 150 }] }));
  assert.equal(pendingSaved.status, 200, JSON.stringify(await pendingSaved.clone().json()));
  assert.equal((await query('select count(*)::int as n from turnover_variances'))[0].n, 1, '50 counted + 150 pending matches the 200');
  assert.deepEqual(await query("select pending_id, amount::float8 as amount from pending_cash_uses"), [{ pending_id: 'PND-T1', amount: 150 }]);

  // Fidelity by GCash on a cash batch (owner, December 2, 2026): not in the cash counted; its own Bank Deposits record.
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
  await h.sync();
  await query(`insert into employees (employee_id, full_name) values ('${clerk}', 'Clerk') on conflict do nothing`);
  const gcashFidelity = { ...withPending, cashCount: { 100: 2 }, fidelityAmount: 40, fidelityPaidBy: 'GCash', sales: [sale('APP-24')] };
  assert.match((await (await sales.POST(request(gcashFidelity))).json()).message, /Enter the GCash reference no\. of the fidelity/);
  const paidSaved = await sales.POST(request({ ...gcashFidelity, fidelityReference: 'G-7788' }));
  assert.equal(paidSaved.status, 200, JSON.stringify(await paidSaved.clone().json()));
  assert.equal((await query('select count(*)::int as n from turnover_variances'))[0].n, 1, '200 counted matches: the 40 Fidelity came by GCash');
  assert.deepEqual(await query(`select fidelity_paid_by, fidelity_reference from sales where application_no = 'APP-24'`), [{ fidelity_paid_by: 'GCash', fidelity_reference: 'G-7788' }]);
  const [transfer] = await query(`select amount::float8 as amount, transfer_type, non_cash, remarks from bank_deposits where remarks like '%G-7788%'`);
  assert.deepEqual([transfer.amount, transfer.transfer_type, transfer.non_cash], [40, 'GCash', true]);
  assert.match(transfer.remarks, /\(Fidelity\)$/);
});

test('New Sales Fidelity is the MAS own money: incentives stay whole and the remittance expects it', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'Maria', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'Maria']);
  const sales = h.load('app/api/sales/route.ts');
  const body = (fidelityAmount) => ({ branch: 'BR-1', mas: 'Maria', dateRemitted: '2026-09-25', fidelityAmount, controlTotal: 200 + (Number(fidelityAmount) || 0), sales: [{ existingMember: false, memberNumber: '', programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-9', addressHouse: 'Address', beneficiaries: [] }] });
  // No limit: more than the batch's ₱150 incentive is accepted.
  const saved = await sales.POST(request(body(500)));
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
  const [saved1] = await query('select mas_incentive, remittance_amount, fidelity_amount from sales');
  assert.deepEqual(Object.values(saved1).map(Number), [150, 200, 500], 'the incentive is untouched; company share and the batch Fidelity');

  // Its remittance expects the company share plus the Fidelity.
  const h2 = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Approver', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const sale = Array(43).fill(''); sale[0] = 'SAL-9'; sale[1] = '2026-09-25T02:00:00.000Z'; sale[2] = 'BR-1'; sale[3] = 'Maria'; sale[21] = 'DP-1'; sale[26] = 350; sale[35] = 'Outstanding'; sale[37] = 'DPE-0002'; sale[40] = 150; sale[41] = 200; sale[42] = 50;
  const collectionsHeader = Array(37).fill(''); collectionsHeader[28] = 'Remittance Status';
  const remittancesHeader = Array(26).fill(''); remittancesHeader[12] = 'Difference';
  h2.rows.Collections = [collectionsHeader]; h2.rows.Sales = [Array(43).fill(''), sale]; h2.rows.Remittances = [remittancesHeader];
  h2.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  deadlineHeaders(h2);
  const remittances = h2.load('app/api/remittances/route.ts');
  const outstanding = (await (await remittances.GET()).json()).outstanding;
  assert.deepEqual(outstanding.map((item) => [item.id, item.remittanceAmount, item.fidelity]), [['SAL-9', 200, 50]]);
  const created = await remittances.POST(request({ collectionIds: ['SAL-9'], actualAmount: 250, remittanceDate: '2026-09-26', remittanceTime: '09:00' }));
  const result = await created.json();
  assert.equal(created.status, 201, JSON.stringify(result));
  assert.equal(result.remittance.expectedAmount, 250, 'company share 200 + Fidelity 50');
  assert.equal(result.remittance.difference, 0);
  assert.equal(result.remittance.fidelityAmount, 50);
  assert.match((await slipOf(result.remittance.id)).remarks, /Fidelity ₱50\.00 \(employee's own money\), included in the expected amount/);
});

test('fidelity entered with a Collections batch is added to its remittance, not taken from incentives', async () => {
  const h = harness();
  const collectionsHeader = Array(38).fill(''); collectionsHeader[28] = 'Remittance Status';
  const collection = Array(38).fill(''); collection[0] = 'COL-9'; collection[4] = 'PH-1'; collection[5] = 'DP-1'; collection[6] = 'BR-1'; collection[7] = 'Maria'; collection[8] = 'OR-9'; collection[9] = '2026-09-25'; collection[10] = 320; collection[19] = 'Posted'; collection[25] = 'MAS'; collection[26] = 270; collection[28] = 'Outstanding'; collection[30] = 'DPE-2'; collection[31] = 'Maria'; collection[32] = 'MAS'; collection[37] = 20;
  const remittancesHeader = Array(26).fill(''); remittancesHeader[12] = 'Difference';
  h.rows.Collections = [collectionsHeader, collection];
  h.rows.Sales = [Array(40).fill('')];
  h.rows.Remittances = [remittancesHeader];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  deadlineHeaders(h);
  const route = h.load('app/api/remittances/route.ts');
  const post = async (body) => { const response = await route.POST(request({ collectionIds: ['COL-9'], actualAmount: 290, remittanceDate: '2026-09-26', remittanceTime: '09:00', ...body })); return { status: response.status, body: await response.json() }; };
  assert.match((await post({ fidelityAmount: 5 })).body.error, /already recorded/);
  const created = await post({});
  assert.equal(created.status, 201, JSON.stringify(created.body));
  // Collected 320: company share 270 + the MAS's own Fidelity 20 = 290 expected; the MAS keeps the full 50 incentive.
  assert.equal(created.body.remittance.expectedAmount, 290);
  assert.equal(created.body.remittance.difference, 0);
  assert.equal(created.body.remittance.fidelityAmount, 20);
  assert.equal((await slipOf(created.body.remittance.id)).fidelity, 20, 'the Fidelity is recorded on the remittance, where the Fidelity page reads it');
});

test('daily audit: HR, Finance, and Admin can open it; only Admin approves and approval locks the audit', async () => {
  const access = harness().load('lib/access-control.ts');
  const can = (role) => access.canAccessPath({ roleNames: [role], permissions: { manageUsers: false, manageAttendance: false, viewAttendanceReports: false } }, '/audit');
  assert.deepEqual(['HR Officer', 'Finance', 'Administrator', 'Entry Clerk', 'MAS'].map(can), [true, true, true, false, false]);

  const h = harness({ userId: 'USR-2', employeeId: 'MD-1', name: 'HR Person', roleNames: ['HR Officer'], permissions: {} });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-3', 'MD-3', 'Clerk One', 'x', 'active', '', 'R-EC'], ['USR-4', 'MD-4', 'Only MAS', 'x', 'active', '', 'R-MAS']];
  h.rows.Roles = [[], ['R-EC', 'Entry Clerk', '', false, false, false, 'active'], ['R-MAS', 'MAS', '', false, false, false, 'active']];
  h.rows['User Roles'] = [[], ['USR-3', 'R-EC'], ['USR-4', 'R-MAS']];
  h.rows.Employees = [[], ['MD-3', 'Clerk One', 'MATINA', 'Entry Clerk', 'active'], ['MD-4', 'Only MAS', 'MATINA', 'MAS', 'active'], ['MD-8', 'Finance Person', 'TORIL', 'Finance', 'active'], ['MD-9', 'Old Clerk', 'TORIL', 'Entry Clerk', 'resigned']];
  h.rows['Employee Branches'] = [[]];
  await h.sync();
  const audit = h.load('lib/daily-audit.ts');
  assert.deepEqual((await audit.auditedEmployees()).map((item) => item.name), ['Clerk One'], 'only active Entry Clerks are audited');
  await assert.rejects(audit.saveDailyAudit({ date: '2026-09-28', employeeId: 'MD-3', findings: '', result: 'With findings' }), /Describe the findings/);
  await assert.rejects(audit.saveDailyAudit({ date: '2026-09-28', employeeId: 'MD-4', findings: '', result: 'Balanced' }), /Only active Entry Clerks/);

  const route = h.load('app/api/audit/route.ts');
  const post = await route.POST(request({ date: '2026-09-28', employeeId: 'MD-3', findings: 'Receipts match', result: 'Balanced' }));
  assert.equal(post.status, 200, JSON.stringify(await post.clone().json()));
  const audits = () => query("select report_date::text as date, employee_id, status, findings, result, approved_by_name, reopen_reason from daily_audits order by row_seq");
  assert.deepEqual((await audits()).map((row) => [row.date, row.employee_id, row.status, row.findings, row.result]), [['2026-09-28', 'MD-3', 'Draft', 'Receipts match', 'Balanced']]);
  // Saved again (and twice at once): still one audit for the clerk and day.
  await Promise.all([route.POST(request({ date: '2026-09-28', employeeId: 'MD-3', findings: 'Receipts match, rechecked', result: 'Balanced' })), route.POST(request({ date: '2026-09-28', employeeId: 'MD-3', findings: 'Receipts match, rechecked', result: 'Balanced' }))]);
  assert.deepEqual((await audits()).map((row) => row.findings), ['Receipts match, rechecked'], 'one audit per clerk and day');
  assert.equal((await route.PATCH(request({ date: '2026-09-28', employeeId: 'MD-3', decision: 'approve' }))).status, 403, 'HR prepares; only Admin approves');

  h.setUser({ userId: 'USR-1', employeeId: 'MD-0', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const approved = await route.PATCH(request({ date: '2026-09-28', employeeId: 'MD-3', decision: 'approve' }));
  assert.equal(approved.status, 200, JSON.stringify(await approved.clone().json()));
  assert.deepEqual((await audits()).map((row) => [row.status, row.approved_by_name]), [['Approved', 'Admin']]);
  assert.match((await (await route.POST(request({ date: '2026-09-28', employeeId: 'MD-3', findings: 'x', result: 'Balanced' }))).json()).message, /approved and locked/);

  // The clerk sees the approved audit on their own report, which is locked for them until an Administrator allows editing it.
  const asAdmin = () => h.setUser({ userId: 'USR-1', employeeId: 'MD-0', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const asClerk = () => h.setUser({ userId: 'USR-3', employeeId: 'MD-3', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} });
  const clerkReport = h.load('app/api/clerk-report/route.ts');
  const saveNotes = async () => (await clerkReport.POST(request({ action: 'save-notes', kind: 'daily', date: '2026-09-28', specificRemarks: 'Late receipt' }))).json();
  const seen = async () => (await (await clerkReport.GET(new Request('http://localhost/api/clerk-report?kind=daily&date=2026-09-28'))).json()).audit;
  asClerk();
  const view = await seen();
  assert.deepEqual([view.status, view.result, view.findings, view.approvedByName, view.editAllowed], ['Approved', 'Balanced', 'Receipts match, rechecked', 'Admin', null]);
  assert.match(view.lock, /approved in the audit and locked/);
  assert.match((await saveNotes()).message, /approved in the audit and locked/);
  assert.match((await (await clerkReport.POST(request({ action: 'add-deposit', date: '2026-09-28', amount: 100, bankAccount: 'DSRDPI', transferType: 'GCash', remarks: 'Ref 123456' }))).json()).message, /locked/, 'a deposit on the approved day too');
  assert.equal((await route.PATCH(request({ date: '2026-09-28', employeeId: 'MD-3', decision: 'allow-edit', reason: 'Missing deposit' }))).status, 403, 'only an Administrator unlocks');
  asAdmin();
  assert.match((await (await route.PATCH(request({ date: '2026-09-28', employeeId: 'MD-3', decision: 'allow-edit', reason: '' }))).json()).message, /reason/);
  assert.equal((await route.PATCH(request({ date: '2026-09-28', employeeId: 'MD-3', decision: 'allow-edit', reason: 'Missing deposit' }))).status, 200);
  asClerk();
  assert.deepEqual([(await seen()).lock, (await seen()).editAllowed.reason], ['', 'Missing deposit']);
  assert.equal((await saveNotes()).success, true, 'allowed: the clerk saves again');
  asAdmin();
  assert.equal((await route.PATCH(request({ date: '2026-09-28', employeeId: 'MD-3', decision: 'lock' }))).status, 200);
  assert.deepEqual((await audits()).map((row) => row.status), ['Approved'], 'the audit stays approved');
  asClerk();
  assert.match((await saveNotes()).message, /locked/, 'locked again');
  asAdmin();
  assert.match((await (await route.PATCH(request({ date: '2026-09-28', employeeId: 'MD-3', decision: 'reopen', reason: '' }))).json()).message, /reason/);
  assert.equal((await route.PATCH(request({ date: '2026-09-28', employeeId: 'MD-3', decision: 'reopen', reason: 'Recount needed' }))).status, 200);
  assert.deepEqual((await audits()).map((row) => [row.status, row.approved_by_name, row.reopen_reason]), [['Draft', null, 'Recount needed']]);
});

test('weekly and monthly reports are submitted by the clerk over their own dates, locked until returned, and the monthly gathers approved weeklies (October 30, 2026)', async () => {
  const h = harness({ userId: 'USR-3', employeeId: 'MD-3', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-3', 'MD-3', 'Clerk One', 'x', 'active', '', 'R-EC']];
  h.rows.Roles = [[], ['R-EC', 'Entry Clerk', '', false, false, false, 'active']];
  h.rows['User Roles'] = [[], ['USR-3', 'R-EC']];
  h.rows.Employees = [[], ['MD-3', 'Clerk One', 'MATINA', 'Entry Clerk', 'active']];
  h.rows['Employee Branches'] = [[]];
  await h.sync();
  const periods = h.load('lib/report-periods.ts');
  assert.deepEqual([periods.monthOfMost('2026-09-28', '2026-11-01'), periods.monthOfMost('2026-10-26', '2026-11-08'), periods.monthOfMost('2026-10-05', '2026-10-18')], ['2026-10', '2026-11', '2026-10'], 'the month most of its days fall in');
  const asClerk = () => h.setUser({ userId: 'USR-3', employeeId: 'MD-3', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} });
  const asHr = () => h.setUser({ userId: 'USR-2', employeeId: 'MD-1', name: 'HR Person', roleNames: ['HR Officer'], permissions: {} });
  const asAdmin = () => h.setUser({ userId: 'USR-1', employeeId: 'MD-0', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const report = h.load('app/api/clerk-report/route.ts'), audit = h.load('app/api/audit/route.ts');
  const get = async (query) => (await report.GET(new Request(`http://localhost/api/clerk-report?${query}`))).json();
  const post = async (body) => (await report.POST(request(body))).json();

  asClerk();
  // The first weekly: the clerk chooses its first day too.
  const first = await get('kind=weekly&date=2026-10-05&to=2026-10-11');
  assert.deepEqual([first.period.current, first.period.draft.start, first.period.draft.end, first.period.draft.chooseStart, first.report.from, first.report.to, first.report.dateLine], [null, '2026-10-05', '2026-10-11', true, '2026-10-05', '2026-10-11', 'WEEK 1 OF OCTOBER 2026 · OCTOBER 5-11, 2026']);
  assert.deepEqual([first.period.draft.monthLabel, first.period.draft.week], ['2026-10', 1], 'shown as the week of the month it will be (November 12, 2026)');
  assert.equal((await post({ action: 'submit-period', kind: 'weekly', from: '2026-10-05', to: '2026-10-11' })).success, true);
  // The next one starts the day after: the day chosen as its first is ignored. A fixed last day: with none it runs to
  // today, and from November 20, 2026 Oct 12 to today falls mostly in November (Week 1 of November, not Week 2).
  const second = await get('kind=weekly&date=2026-10-20&to=2026-10-18');
  assert.deepEqual([second.period.draft.start, second.period.draft.chooseStart, second.period.draft.week], ['2026-10-12', false, 2]);
  assert.match((await post({ action: 'submit-period', kind: 'weekly', to: '2026-10-11' })).message, /cannot be before/);
  assert.match((await post({ action: 'submit-period', kind: 'weekly', to: '2099-01-01' })).message, /after today/);
  const saved = await post({ action: 'submit-period', kind: 'weekly', from: '2026-10-01', to: '2026-10-18' });
  assert.deepEqual([saved.success, saved.start, saved.end], [true, '2026-10-12', '2026-10-18']);

  // Submitted: the days are locked for the clerk; the report shows the submitted weekly containing the day.
  const shown = await get('kind=weekly&date=2026-10-07');
  assert.deepEqual([shown.period.current.start, shown.period.current.end, shown.period.current.submission, shown.report.from, shown.report.to, shown.period.current.week, shown.period.periods.map((week) => week.week)], ['2026-10-05', '2026-10-11', 'Submitted', '2026-10-05', '2026-10-11', 1, [1, 2]]);
  assert.match(shown.audit.lock, /weekly report for Oct 5, 2026 – Oct 11, 2026 is submitted and locked/);
  assert.match((await post({ action: 'save-notes', kind: 'daily', date: '2026-10-07', specificRemarks: 'Late' })).message, /submitted and locked/, 'a day inside the submitted weekly');
  assert.match((await post({ action: 'save-notes', kind: 'weekly', date: '2026-10-05', specificRemarks: 'Late' })).message, /submitted and locked/);

  // The monthly is one whole month (November 12, 2026): not before the weeklies reach October 31.
  const monthDraft = await get('kind=monthly&date=2026-10-30');
  assert.deepEqual([monthDraft.period.draft.start, monthDraft.period.draft.end, monthDraft.period.draft.monthLabel, monthDraft.period.draft.weeks.map((week) => week.week)], ['2026-10-05', '2026-10-18', '2026-10', [1, 2]]);
  assert.match(monthDraft.period.draft.problem, /October 2026 is not finished: your weekly reports reach Oct 18, 2026/);
  assert.match((await post({ action: 'submit-period', kind: 'monthly', to: '2026-10-18' })).message, /not finished/);
  // Week 3 runs to November 1: most of its days are October's.
  const third = await post({ action: 'submit-period', kind: 'weekly', to: '2026-11-01' });
  assert.deepEqual([third.success, third.start, third.end], [true, '2026-10-19', '2026-11-01']);
  // The month is covered; every weekly must still be approved.
  assert.match((await get('kind=monthly&date=2026-10-30')).period.draft.problem, /must be approved first: Week 1/);
  assert.match((await post({ action: 'submit-period', kind: 'monthly', to: '2026-11-01' })).message, /must be approved first/);

  // HR returns the first weekly with the reason; the clerk fixes it and submits it again.
  asHr();
  // The Audits page picks the month and the week (November 12, 2026).
  const listed = await (await audit.GET(new Request('http://localhost/api/audit?period=weekly&date=2026-10-01&week=1'))).json();
  assert.deepEqual(listed.audits.map((row) => [row.employeeId, row.status, row.period.start, row.period.end, row.period.week]), [['MD-3', 'Not started', '2026-10-05', '2026-10-11', 1]]);
  const weekThree = await (await audit.GET(new Request('http://localhost/api/audit?period=weekly&date=2026-10-01&week=3'))).json();
  assert.deepEqual(weekThree.audits.map((row) => [row.period.start, row.period.end]), [['2026-10-19', '2026-11-01']]);
  const weekFour = await (await audit.GET(new Request('http://localhost/api/audit?period=weekly&date=2026-10-01&week=4'))).json();
  assert.deepEqual([weekFour.audits, weekFour.notSubmitted], [[], ['Clerk One']], 'no Week 4 of October');
  assert.match((await (await audit.PATCH(request({ period: 'weekly', date: '2026-10-07', employeeId: 'MD-3', decision: 'return', reason: '' }))).json()).message, /reason/);
  assert.equal((await audit.PATCH(request({ period: 'weekly', date: '2026-10-07', employeeId: 'MD-3', decision: 'return', reason: 'Deposit slip missing' }))).status, 200);
  assert.match((await (await audit.POST(request({ period: 'weekly', date: '2026-10-07', employeeId: 'MD-3', findings: '', result: 'Balanced' }))).json()).message, /returned to the clerk/);
  asClerk();
  const returned = await get('kind=weekly&date=2026-10-07');
  assert.deepEqual([returned.period.current.submission, returned.period.current.returnReason, returned.audit.lock], ['Returned', 'Deposit slip missing', '']);
  assert.equal((await post({ action: 'save-notes', kind: 'daily', date: '2026-10-07', specificRemarks: 'Slip added' })).success, true, 'returned: the clerk can fix it');
  // Returned: the clerk changes its days (November 12, 2026). Their first weekly: From changes; the next one fixes To.
  assert.deepEqual(returned.period.dates, { canFrom: true, canTo: false, fromLimit: '', toLimit: '2026-10-12' });
  assert.equal((await post({ action: 'save-notes', kind: 'weekly', date: '2026-10-05', specificRemarks: 'Week notes' })).success, true);
  assert.match((await post({ action: 'change-period-dates', kind: 'weekly', date: '2026-10-05', from: '2026-10-05', to: '2026-10-12' })).message, /last day stays Oct 11, 2026.*next weekly report/);
  assert.match((await post({ action: 'change-period-dates', kind: 'weekly', date: '2026-10-05', from: '2026-10-12', to: '2026-10-11' })).message, /cannot be before/);
  const moved = await post({ action: 'change-period-dates', kind: 'weekly', date: '2026-10-05', from: '2026-10-03', to: '2026-10-11' });
  assert.deepEqual([moved.success, moved.start, moved.end], [true, '2026-10-03', '2026-10-11']);
  assert.deepEqual(await query("select period_start::text as period_start, specific_remarks from report_notes where note_key like 'MD-3|weekly|%'"), [{ period_start: '2026-10-03', specific_remarks: 'Week notes' }], 'its notes follow the first day');
  const changed = await get('kind=weekly&date=2026-10-03');
  assert.deepEqual([changed.period.current.start, changed.period.current.end, changed.period.current.submission, changed.report.from], ['2026-10-03', '2026-10-11', 'Returned', '2026-10-03']);
  // The second weekly is not returned: its days stay.
  assert.match((await post({ action: 'change-period-dates', kind: 'weekly', date: '2026-10-12', from: '2026-10-12', to: '2026-10-17' })).message, /returned to you/);
  // Submit again takes the days typed in the boxes, without Change days first (owner, November 12, 2026).
  assert.match((await post({ action: 'resubmit-period', kind: 'weekly', date: '2026-10-03', from: '2026-10-03', to: '2026-10-13' })).message, /last day stays/, 'the same limits');
  assert.equal((await get('kind=weekly&date=2026-10-03')).period.current.submission, 'Returned', 'refused: not submitted');
  const again = await post({ action: 'resubmit-period', kind: 'weekly', date: '2026-10-03', from: '2026-10-02', to: '2026-10-11' });
  assert.deepEqual([again.success, again.message], [true, 'Days changed and the report submitted again.']);
  const resent = await get('kind=weekly&date=2026-10-02');
  assert.deepEqual([resent.period.current.start, resent.period.current.end, resent.period.current.submission], ['2026-10-02', '2026-10-11', 'Submitted']);
  assert.match((await post({ action: 'change-period-dates', kind: 'weekly', date: '2026-10-02', from: '2026-10-04', to: '2026-10-11' })).message, /returned to you/, 'submitted again: its days are locked');
  assert.match((await post({ action: 'save-notes', kind: 'daily', date: '2026-10-07', specificRemarks: 'Again' })).message, /submitted and locked/, 'locked again');

  // HR prepares, only an Administrator approves; then the monthly can be submitted.
  asHr();
  for (const week of [1, 2, 3]) assert.equal((await audit.POST(request({ period: 'weekly', date: '2026-10-01', week, employeeId: 'MD-3', findings: 'Checked', result: 'Balanced' }))).status, 200);
  asAdmin();
  for (const week of [1, 2, 3]) { const approved = await audit.PATCH(request({ period: 'weekly', date: '2026-10-01', week, employeeId: 'MD-3', decision: 'approve' })); assert.equal(approved.status, 200, JSON.stringify(await approved.clone().json())); }
  assert.match((await (await audit.PATCH(request({ period: 'weekly', date: '2026-10-07', employeeId: 'MD-3', decision: 'return', reason: 'Too late' }))).json()).message, /approved/, 'an approved weekly is not returned');
  asClerk();
  assert.match((await get('kind=weekly&date=2026-10-07')).audit.lock, /approved in the audit and locked/);
  const month = await post({ action: 'submit-period', kind: 'monthly', to: '2026-11-01' });
  assert.deepEqual([month.success, month.start, month.end, month.monthLabel], [true, '2026-10-02', '2026-11-01', '2026-10']);
  const monthly = await get('kind=monthly&date=2026-10-10');
  assert.deepEqual([monthly.period.current.monthLabel, monthly.report.from, monthly.report.to, monthly.report.weeks.length, monthly.report.dateLine], ['2026-10', '2026-10-02', '2026-11-01', 3, 'OCTOBER 2026 · OCTOBER 2 - NOVEMBER 1, 2026']);
  // The next weekly is Week 1 of November (a fixed last day, so it does not run on to today).
  const novemberDraft = (await get('kind=weekly&date=2026-11-05&to=2026-11-08')).period.draft;
  assert.deepEqual([novemberDraft.start, novemberDraft.week, novemberDraft.monthLabel], ['2026-11-02', 1, '2026-11']);
  // Any past calendar week or month, view only, submitted or not (owner, November 26, 2026); the submitted ones still listed.
  const pastWeek = await get('kind=weekly&date=2026-09-16&to=calendar');
  assert.deepEqual([pastWeek.success, pastWeek.period.calendar, pastWeek.period.current, pastWeek.period.draft, pastWeek.period.periods.length], [true, true, null, null, 3]);
  assert.ok(pastWeek.report.from <= '2026-09-16' && '2026-09-16' <= pastWeek.report.to, 'the calendar week of the day chosen');
  assert.equal((Date.parse(pastWeek.report.to) - Date.parse(pastWeek.report.from)) / 86400000, 6, 'seven days');
  const pastMonth = await get('kind=monthly&date=2026-09-01&to=calendar');
  assert.deepEqual([pastMonth.period.calendar, pastMonth.report.from, pastMonth.report.to, pastMonth.period.periods.map((period) => period.monthLabel)], [true, '2026-09-01', '2026-09-30', ['2026-10']]);
  const lastYear = await get('kind=yearly&date=2025-01-01');
  assert.deepEqual([lastYear.success, lastYear.report.from, lastYear.report.to], [true, '2025-01-01', '2025-12-31'], 'an earlier year');
  asHr();
  const monthAudits = await (await audit.GET(new Request('http://localhost/api/audit?period=monthly&date=2026-10-01'))).json();
  assert.deepEqual([monthAudits.audits.map((row) => row.period.monthLabel), monthAudits.notSubmitted], [['2026-10'], []]);
});

test('a program enrollment transfers to an active employee of any branch, keeping or moving its branch, with a reason and history', async () => {
  const h = harness({ userId: 'USR-2', employeeId: 'MD-1', name: 'HR Person', roleNames: ['HR Officer'], permissions: {} });
  await seedAccount({ doi: '2026-01-15', branch: 'MATINA', mas: 'Old MAS' });
  await seed('employees', [{ employee_id: 'MD-6', full_name: 'New MAS' }]);
  h.rows.Employees = [[], ['MD-5', 'Old MAS', 'MATINA', 'MAS', 'active'], ['MD-6', 'New MAS', 'MATINA', 'MAS', 'active'], ['MD-7', 'Toril MAS', 'TORIL', 'MAS', 'active'], ['MD-8', 'Toril Two', 'TORIL', 'MAS', 'active'], ['MD-9', 'Gone MAS', 'MATINA', 'MAS', 'resigned']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'MD-5', 'BR-1'], ['EBA-2', 'MD-6', 'BR-1'], ['EBA-3', 'MD-7', 'BR-2'], ['EBA-4', 'MD-8', 'BR-2'], ['EBA-5', 'MD-9', 'BR-1']];
  h.rows.Branches = [[], ['BR-1', 'MATINA', 'METRO', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'TORIL', 'METRO', '', '', '', '', '', '', '', '', '', 'active']];
  const route = h.load('app/api/members/transfer/route.ts');
  const listed = await (await route.GET(new Request('http://localhost/api/members/transfer?enrollmentId=ENR-1'))).json();
  assert.deepEqual(listed.candidates.map((item) => [item.name, item.branches]), [['New MAS', ['MATINA']], ['Toril MAS', ['TORIL']], ['Toril Two', ['TORIL']]], 'any branch, active, not the current MAS');
  assert.match((await (await route.POST(request({ enrollmentId: 'ENR-1', toEmployeeId: 'MD-6', reason: '' }))).json()).message, /reason/);
  const done = await (await route.POST(request({ enrollmentId: 'ENR-1', toEmployeeId: 'MD-6', reason: 'Old MAS resigned' }))).json();
  assert.deepEqual([done.transfer.fromMas, done.transfer.toMas, done.transfer.assigned, done.transfer.movedBranch], ['Old MAS', 'New MAS', [], 0], 'same branch: only the MAS changes');
  assert.equal((await query("select mas from member_programs where enrollment_id = 'ENR-1'"))[0].mas, 'New MAS', 'the enrollment MAS changes');
  const [history] = await query('select enrollment_id, member_id, member_number, program_id, branch, from_mas, to_mas, to_employee_id, reason, encoded_by_name from member_transfers');
  assert.deepEqual(Object.values(history), ['ENR-1', 'MEM-1', 'PH-1', 'DP-1', 'MATINA', 'Old MAS', 'New MAS', 'MD-6', 'Old MAS resigned', 'HR Person']);
  assert.deepEqual(await query('select table_name, record_id, employee_id from audit_log'), [{ table_name: 'member_programs', record_id: 'ENR-1', employee_id: 'MD-1' }], 'the MAS change is audited');

  // Another branch's MAS: the choice is required.
  assert.match((await (await route.POST(request({ enrollmentId: 'ENR-1', toEmployeeId: 'MD-7', reason: 'Covering' }))).json()).message, /not assigned to MATINA/);
  assert.match((await (await route.POST(request({ enrollmentId: 'ENR-1', toEmployeeId: 'MD-7', reason: 'Covering', branchMode: 'move', moveTo: 'MATINA' }))).json()).message, /Toril MAS's branches/);
  // Keep: the account stays in MATINA and Toril MAS is assigned to MATINA, so Clearing and Collections accept them.
  const kept = await (await route.POST(request({ enrollmentId: 'ENR-1', toEmployeeId: 'MD-7', reason: 'Covering', branchMode: 'keep' }))).json();
  assert.equal(kept.success, true, JSON.stringify(kept));
  assert.deepEqual(kept.transfer.assigned, ['MATINA']);
  assert.deepEqual(await query("select mas, branch, mas_employee_id from member_programs where enrollment_id = 'ENR-1'"), [{ mas: 'Toril MAS', branch: 'MATINA', mas_employee_id: 'MD-7' }]);
  assert.deepEqual(await query("select branch_id from employee_branches where employee_id = 'MD-7' order by branch_id"), [{ branch_id: 'BR-1' }, { branch_id: 'BR-2' }]);
  assert.deepEqual(await query("select clerk_duty, mas_duty from employee_branches where employee_id = 'MD-7' and branch_id = 'BR-1'"), [{ clerk_duty: false, mas_duty: true }], 'members in a branch do not make its clerk');
  // Move: the account goes to Toril Two's branch; the history notes the branch change.
  const moved = await (await route.POST(request({ enrollmentId: 'ENR-1', toEmployeeId: 'MD-8', reason: 'Member moved to Toril', branchMode: 'move', moveTo: 'toril' }))).json();
  assert.equal(moved.success, true, JSON.stringify(moved));
  assert.deepEqual([moved.transfer.movedBranch, moved.transfer.moveTo, moved.transfer.assigned], [1, 'TORIL', []]);
  assert.deepEqual(await query("select mas, branch, branch_id, mas_employee_id from member_programs where enrollment_id = 'ENR-1'"), [{ mas: 'Toril Two', branch: 'TORIL', branch_id: 'BR-2', mas_employee_id: 'MD-8' }]);
  assert.equal((await query("select reason from member_transfers where to_employee_id = 'MD-8'"))[0].reason, 'Member moved to Toril (branch MATINA → TORIL)');
  assert.deepEqual(await query("select employee_id from employee_branches where employee_id = 'MD-8' and branch_id = 'BR-1'"), [], 'a move assigns nobody');

  h.setUser({ userId: 'USR-3', employeeId: 'MD-3', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await route.POST(request({ enrollmentId: 'ENR-1', toEmployeeId: 'MD-6', reason: 'x y z' }))).status, 403, 'only Administrators and HR Officers');
});

test('transfer members of an employee to a MAS from another branch moves every chosen account, keeping or moving branches', async () => {
  const h = harness({ userId: 'USR-1', employeeId: 'MD-0', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  await seedAccount({ enrollment: 'ENR-1', member: 'MEM-1', memberNumber: 'PH-1', doi: '2026-01-15', branch: 'MATINA', mas: 'Old MAS' });
  await seed('members', [{ member_id: 'MEM-2', member_number: 'PH-2', surname: 'Cruz', first_name: 'Ben' }, { member_id: 'MEM-3', member_number: 'PH-3', surname: 'Reyes', first_name: 'Cy' }]);
  await seed('member_programs', [
    { enrollment_id: 'ENR-2', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-1', branch: 'AGDAO', mas: 'Old MAS', status: 'Active' },
    { enrollment_id: 'ENR-3', member_id: 'MEM-3', member_number: 'PH-3', program_id: 'DP-1', branch: 'TORIL', mas: 'Old MAS', status: 'Active' },
  ]);
  h.rows.Employees = [[], ['MD-5', 'Old MAS', 'MATINA', 'MAS', 'active'], ['MD-7', 'Toril MAS', 'TORIL', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'MD-5', 'BR-1'], ['EBA-2', 'MD-5', 'BR-3'], ['EBA-3', 'MD-5', 'BR-2'], ['EBA-4', 'MD-7', 'BR-2']];
  h.rows.Branches = [[], ['BR-1', 'MATINA', 'METRO', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'TORIL', 'METRO', '', '', '', '', '', '', '', '', '', 'active'], ['BR-3', 'AGDAO', 'METRO', '', '', '', '', '', '', '', '', '', 'active']];
  const route = h.load('app/api/members/transfer/route.ts');
  const body = { fromEmployeeId: 'MD-5', enrollmentIds: ['ENR-1', 'ENR-2', 'ENR-3'], toEmployeeId: 'MD-7', reason: 'Old MAS resigned' };
  assert.match((await (await route.POST(request(body))).json()).message, /not assigned to MATINA, AGDAO|not assigned to AGDAO, MATINA/, 'the choice is required');
  const result = await (await route.POST(request({ ...body, branchMode: 'move', moveTo: 'TORIL' }))).json();
  assert.equal(result.success, true, JSON.stringify(result));
  assert.deepEqual([result.result.moved, result.result.movedBranch, result.result.moveTo], [3, 2, 'TORIL'], 'nothing is skipped; the two outside TORIL change branch');
  assert.deepEqual(await query('select enrollment_id, mas, branch from member_programs order by enrollment_id'), [
    { enrollment_id: 'ENR-1', mas: 'Toril MAS', branch: 'TORIL' }, { enrollment_id: 'ENR-2', mas: 'Toril MAS', branch: 'TORIL' }, { enrollment_id: 'ENR-3', mas: 'Toril MAS', branch: 'TORIL' }]);
  assert.equal((await query('select count(*)::int as n from member_transfers'))[0].n, 3);
});

test('audit summary counts only approved Entry Clerk audits in the period, by branch and clerk', async () => {
  const h = harness({ userId: 'USR-1', employeeId: 'MD-0', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  h.rows.Employees = [[], ['MD-3', 'Clerk One', 'MATINA', 'Entry Clerk', 'active'], ['MD-5', 'Clerk Two', 'TORIL', 'Entry Clerk', 'active'], ['MD-8', 'Finance Person', 'TORIL', 'Finance', 'active']];
  h.rows.Branches = [[], ['BR-1', 'MATINA', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'TORIL', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active'], ['BR-3', 'CALINAN', 'METRO DAVAO 1', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[]];
  const figures = (gross, remit) => ({ accounts: 1, gross, incentives: gross - remit, fidelity: 0, penalty: 0, expectedRemittance: remit, sales: [], collections: [] });
  const audit = (id, date, employeeId, name, status, result, gross, remit) => ({ audit_id: id, report_date: date, employee_id: employeeId, employee_name: name, status, figures_json: figures(gross, remit), findings: result === 'With findings' ? 'Short by 50' : '', result, approved_by_name: status === 'Approved' ? 'Admin' : null, approved_at: status === 'Approved' ? '2026-09-10T09:00:00Z' : null });
  await h.sync();
  await seed('daily_audits', [
    audit('A1', '2026-09-01', 'MD-3', 'Clerk One', 'Approved', 'Balanced', 320, 270),
    audit('A2', '2026-09-02', 'MD-3', 'Clerk One', 'Approved', 'With findings', 640, 540),
    audit('A3', '2026-09-03', 'MD-3', 'Clerk One', 'Draft', 'Balanced', 100, 100),
    audit('A4', '2026-09-02', 'MD-5', 'Clerk Two', 'Approved', 'Balanced', 500, 500),
    audit('A5', '2026-08-31', 'MD-3', 'Clerk One', 'Approved', 'Balanced', 999, 999),
    audit('A6', '2026-09-02', 'MD-8', 'Finance Person', 'Approved', 'Balanced', 777, 777)]);
  const route = h.load('app/api/audit/summary/route.ts');
  const get = async (query) => (await (await route.GET(new Request(`http://localhost/api/audit/summary?${query}`))).json()).summary;
  const all = await get('from=2026-09-01&to=2026-09-30');
  assert.deepEqual(all.counts, { approved: 3, balanced: 2, withFindings: 1, drafts: 1 }, 'August, drafts, and non-clerks are excluded');
  assert.equal(all.totals.gross, 1460);
  assert.equal(all.totals.expectedRemittance, 1310);
  assert.deepEqual(all.byClerk.map((clerk) => [clerk.name, clerk.approvedDays, clerk.withFindings, clerk.drafts]), [['Clerk One', 2, 1, 1], ['Clerk Two', 1, 0, 0]]);
  const toril = await get('from=2026-09-01&to=2026-09-30&branch=TORIL');
  assert.deepEqual(toril.audits.map((item) => item.employeeName), ['Clerk Two']);
  h.rows['Employee Branches'] = [[], ['EBA-1', 'MD-3', 'BR-1'], ['EBA-2', 'MD-3', 'BR-3']];
  h.clearCache?.();
  const calinan = await get('from=2026-09-01&to=2026-09-30&branch=CALINAN');
  assert.deepEqual(calinan.byClerk.map((clerk) => clerk.name), ['Clerk One'], 'a clerk counts for every assigned branch, not only the primary one');
  assert.equal(calinan.counts.approved, 2);
  assert.deepEqual(calinan.branches, ['CALINAN', 'MATINA', 'TORIL']);
  const one = await get('from=2026-09-01&to=2026-09-30&employeeId=MD-3');
  assert.deepEqual(one.audits.map((item) => item.date), ['2026-09-02', '2026-09-01'], 'newest first');
  h.setUser({ userId: 'USR-3', employeeId: 'MD-3', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await route.GET(new Request('http://localhost/api/audit/summary?from=2026-09-01&to=2026-09-30'))).status, 403);
});

test('New Sales refuses a member or claimant contact number that belongs to an employee', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active', '0917 123 4567']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
  const sale = { existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', addressHouse: 'Complete Address', contactNumber: '0918 000 0000', claimantContact: '0918 000 0001', beneficiaries: [] };
  const post = async (overrides) => { const response = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', sales: [{ ...sale, ...overrides }] })); return { status: response.status, body: await response.json() }; };
  const member = await post({ contactNumber: '+63 917 123 4567' });
  assert.equal(member.status, 400);
  assert.match(member.body.message, /Member contact number .* belongs to employee different-mas \(DPE-0002\)/);
  assert.match((await post({ doiTime: '25:00' })).body.message, /DOI time as hours and minutes/, 'a DOI time that is not a time is refused');
  const claimant = await post({ claimantContact: '09171234567' });
  assert.match(claimant.body.message, /Claimant contact number .* belongs to employee different-mas/);
  assert.equal(h.writes.length, 0, 'nothing is saved');
});

test('a New Sale on an existing member is refused when another person is typed over them (November 19, 2026)', async () => {
  const h = harness({ userId: 'USR-M', employeeId: 'DPE-0002', name: 'different-mas', roleNames: ['MAS', 'Entry Clerk'], permissions: {} });
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS, Entry Clerk', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
  await seed('members', [{ member_id: 'MEM-7', member_number: 'PH-7', surname: 'SANTOS', first_name: 'ALBERTO DUMAGAT', status: 'Active' }]);
  // The clerk's save: the typed person is written onto the member, so another person is refused before anything is saved.
  const sale = { existingMember: true, memberNumber: 'PH-7', programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-7', addressHouse: 'Complete Address', contactNumber: '0918 000 0000', claimantContact: '0918 000 0001', beneficiaries: [] };
  const post = async (overrides) => { const response = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', sales: [{ ...sale, ...overrides }] })); return { status: response.status, body: await response.json() }; };
  const other = await post({ surname: 'Santos', firstName: 'Jocelyn' });
  assert.equal(other.status, 400);
  assert.match(other.body.message, /^Sale #1: Santos, Jocelyn is not member PH-7 \(SANTOS, ALBERTO DUMAGAT\)\. If this is another person, press Not this member/);
  assert.doesNotMatch((await post({ surname: 'SANTOS', firstName: 'ALIBERTO' })).body.message ?? '', /is not member/, 'a typo of the same person is not refused for this');
  assert.equal((await query("select first_name from members where member_id = 'MEM-7'"))[0].first_name, 'ALBERTO DUMAGAT', 'the member is unchanged');
  // The MAS submission: refused there, where the MAS can press Not this member.
  const submit = async (firstName) => {
    const response = await h.load('app/api/sale-submissions/route.ts').POST(request({ branchId: 'BR-1', sales: [{ id: 'S-1', member: { id: 'MEM-7', name: { surname: 'SANTOS', firstName } }, program: { programCode: 'CODE', amountPaid: '350' } }] }));
    return { status: response.status, body: await response.json() };
  };
  const refused = await submit('JOCELYN');
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(refused.body.message, /Sale #1: SANTOS, JOCELYN is not member PH-7/);
  assert.equal((await submit('ALBERTO')).status, 201, 'the member, with the second word left out');
});

test('member directory: Collector per program, deceased members, and the standing filters', () => {
  const { buildMemberDirectory, filterMemberDirectory, emptyDirectoryFilters } = harness().load('lib/member-directory.ts');
  const member = (id, number, status) => ({ id, number, surname: id, firstName: '', middleName: '', nameExtension: '', birthdate: '', birthplace: '', gender: '', civilStatus: '', contact: '', address: 'Purok 1, Matina', status, claimant: '', claimantContact: '', claimantSameAddress: false, claimantAddress: '' });
  const enrollment = (id, memberId, memberNumber) => ({ id, memberId, memberNumber, programId: 'DP-1', doi: '2026-01-10', branch: 'BR-1', mas: 'Maria', paymentMethod: 'Cash', status: 'Active' });
  const members = buildMemberDirectory(
    [member('M1', 'PH-1', 'Active'), member('M2', 'PH-2', 'Deceased'), member('M3', 'PH-3', 'Inactive')],
    // Inactive is worked out (October 31, 2026): M3's only program is forfeited; a hand-set Inactive alone no longer counts.
    [{ ...enrollment('E1', 'M1', 'PH-1'), collector: 'Jun Collector' }, enrollment('E2', 'M2', 'PH-2'), { ...enrollment('E3', 'M3', 'PH-3'), storedStatus: 'Forfeited' }],
    { 'DP-1': 'Program' },
  );
  const one = (id) => members.find((item) => item.id === id);
  assert.equal(one('M1').enrollments[0].collector, 'Jun Collector', 'the Collector assigned to the account');
  assert.equal(one('M3').enrollments[0].collector, '');
  assert.equal(one('M2').deceased, true);
  assert.deepEqual([one('M1').status, one('M2').status, one('M3').status], ['Active', 'Deceased', 'Inactive']);
  const { memberStanding } = harness().load('lib/member-directory.ts');
  assert.equal(memberStanding(false, [{ status: 'Active', storedStatus: 'U' }, { status: 'Deactivated', storedStatus: 'U' }]), 'Active', 'one open program keeps the member Active');
  assert.equal(memberStanding(false, [{ status: 'Deactivated' }, { status: 'Active', fullyPaidOn: '2026-10-01' }]), 'Inactive', 'dropped and fully paid');
  one('M3').enrollments[0].accountStatus = 'Forfeited';
  const ids = (standing) => filterMemberDirectory(members, { ...emptyDirectoryFilters, standing }).map((item) => item.id).sort().join(',');
  assert.equal(ids('active'), 'M1');
  assert.equal(ids('inactive'), 'M3');
  assert.equal(ids('dead'), 'M2');
  assert.equal(ids('alive'), 'M1,M3');
  assert.equal(ids('forfeited'), 'M3');
  assert.equal(ids('deactivated'), '', 'no deactivated account yet');
  one('M1').enrollments[0].status = 'Deactivated';
  assert.equal(ids('deactivated'), 'M1', 'members with a deactivated account');
  one('M1').enrollments[0].status = 'Active';
  assert.equal(filterMemberDirectory(members, { ...emptyDirectoryFilters, mas: 'Jun Collector' }).map((item) => item.id).join(','), 'M1', 'the MAS / Collector filter finds Collectors');
  assert.equal(filterMemberDirectory(members, { ...emptyDirectoryFilters, search: 'matina' }).length, 3, 'search covers the address');
});

test('incentives are kept until 3:00 PM the day after the OR date, then the full amount is remitted', async () => {
  const setup = () => {
    const h = harness();
    const collection = Array(39).fill(''); collection[0] = 'COL-5'; collection[6] = 'BR-1'; collection[7] = 'Maria'; collection[8] = 'OR-5'; collection[9] = '2026-09-25'; collection[10] = 350; collection[19] = 'Posted'; collection[26] = 270; collection[28] = 'Outstanding'; collection[30] = 'DPE-2'; collection[31] = 'Maria'; collection[32] = 'MAS';
    const collectionsHeader = Array(39).fill(''); collectionsHeader[28] = 'Remittance Status';
    const remittancesHeader = Array(27).fill(''); remittancesHeader[12] = 'Difference';
    h.rows.Collections = [collectionsHeader, collection]; h.rows.Remittances = [remittancesHeader];
    h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
    deadlineHeaders(h);
    return h;
  };
  const post = async (h, remittanceTime, actualAmount) => { const response = await h.load('app/api/remittances/route.ts').POST(request({ collectionIds: ['COL-5'], actualAmount, remittanceDate: '2026-09-26', remittanceTime })); return { status: response.status, body: await response.json() }; };

  const onTime = setup();
  const kept = await post(onTime, '15:00', 270);
  assert.equal(kept.status, 201, JSON.stringify(kept.body));
  assert.equal(kept.body.remittance.expectedAmount, 270, '15:00 exactly is still within the deadline');
  assert.equal(kept.body.remittance.forfeitedCount, 0);
  assert.equal((await slipOf(kept.body.remittance.id)).time_remitted, '15:00', 'the time received is stored on the slip');

  const late = setup();
  const forfeited = await post(late, '15:01', 350);
  assert.equal(forfeited.status, 201, JSON.stringify(forfeited.body));
  assert.equal(forfeited.body.remittance.expectedAmount, 350, 'the whole collection goes to the remittance');
  assert.equal(forfeited.body.remittance.forfeitedAmount, 80);
  await late.sync();
  assert.match((await slipOf(forfeited.body.remittance.id)).remarks, /Incentive forfeited on 1 item \(₱80\.00\)/);
  assert.deepEqual(await linksOf(forfeited.body.remittance.id), [{ collection_id: 'COL-5', amount: 350 }], 'the link records the amount actually due');
  const late5 = await collectionState('COL-5');
  assert.deepEqual([late5.share, late5.forfeited], [350, 80], 'remittance_amount becomes the full amount and the forfeit is recorded');

  const future = await post(setup(), '23:59', 350);
  assert.equal(future.status, 201, 'a past date with a late time is fine');
  const tomorrow = setup();
  const ahead = await tomorrow.load('app/api/remittances/route.ts').POST(request({ collectionIds: ['COL-5'], actualAmount: 350, remittanceDate: '2099-01-01', remittanceTime: '09:00' }));
  assert.match((await ahead.json()).error, /cannot be in the future/);
});

test('an automatic slip with a forfeited incentive records what came in; the incentive the MAS kept is a short (owner, December 10, 2026)', async () => {
  const setup = () => {
    const h = harness({ userId: 'USR-7', employeeId: 'DPE-7', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
    const collection = Array(39).fill(''); collection[0] = 'COL-5'; collection[1] = 'CBT-5'; collection[6] = 'BR-1'; collection[7] = 'Maria'; collection[8] = 'OR-5'; collection[9] = '2026-09-25'; collection[10] = 350; collection[19] = 'Posted'; collection[22] = 'DPE-7'; collection[23] = 'Clerk'; collection[24] = '2026-09-26T01:00:00.000Z'; collection[26] = 270; collection[28] = 'Outstanding'; collection[30] = 'DPE-2'; collection[31] = 'Maria'; collection[32] = 'MAS';
    const collectionsHeader = Array(39).fill(''); collectionsHeader[28] = 'Remittance Status';
    const remittancesHeader = Array(27).fill(''); remittancesHeader[12] = 'Difference';
    h.rows.Collections = [collectionsHeader, collection]; h.rows.Remittances = [remittancesHeader];
    h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
    deadlineHeaders(h);
    return h;
  };
  const auto = async (h) => (await h.load('lib/encoder-context.ts').withEncoder(async () => Response.json(await h.load('lib/remittance-workflow.ts').createCashRemittance({ collectionIds: ['COL-5'], actualAmount: 0, actualIsExpected: true, fidelityAmount: 0, remittanceDate: '2026-09-26', remittanceTime: '15:01', remarks: 'Submitted automatically.' })))(request({}))).json();

  // Kept the ₱80 incentive: ₱270 came in for ₱350 due, so the slip is short ₱80, an open short of the clerk's batch day.
  const kept = setup();
  await kept.sync();
  const slip = await auto(kept);
  assert.deepEqual([slip.expectedAmount, slip.actualAmount, slip.difference, slip.status], [350, 270, -80, 'Discrepancy'], JSON.stringify(slip));
  assert.match((await slipOf(slip.id)).remarks, /remitted ₱270\.00 with the incentive: the forfeited ₱80\.00 is a short of the MAS/);
  const [short] = await query("select control_total::float8 as control, system_total::float8 as system, difference::float8 as difference, status, remittance_id, encoded_by_employee_id as by, (encoded_at at time zone 'Asia/Manila')::date::text as day, note from turnover_variances");
  assert.deepEqual([short.control, short.system, short.difference, short.status, short.remittance_id, short.by, short.day], [270, 350, -80, 'Open', slip.id, 'DPE-7', '2026-09-26']);
  assert.match(short.note, /^Incentive forfeited ₱80\.00 \(received after the deadline\)/);

  // Handed over the full ₱350 (an over of ₱80 at the save): it matches, and the over is settled.
  await query('delete from turnover_variances');
  const full = setup();
  await full.sync();
  await seed('turnover_variances', [{ variance_id: 'TOV-F', kind: 'Collections', entry_ids: ['COL-5'], branch: 'BR-1', mas: 'Maria', accountable_employee_id: 'DPE-2', date_remitted: '2026-09-26', control_total: 350, system_total: 270, difference: 80, status: 'Open', encoded_by_employee_id: 'DPE-7', encoded_by_name: 'Clerk', encoded_at: '2026-09-26T01:00:00.000Z' }]);
  const paid = await auto(full);
  assert.deepEqual([paid.actualAmount, paid.difference, paid.status], [350, 0, 'Pending Approval'], JSON.stringify(paid));
  assert.deepEqual(await query("select variance_id, status, settlement from turnover_variances"), [{ variance_id: 'TOV-F', status: 'Resolved', settlement: 'Entries corrected' }]);
});

test('a late New Sale moves its MAS incentive into the remittance, and a rejected slip gives it back', async () => {
  const h = harness();
  const sale = Array(44).fill(''); sale[0] = 'SAL-5'; sale[1] = '2026-09-25T02:00:00.000Z'; sale[2] = 'BR-1'; sale[3] = 'Maria'; sale[26] = 350; sale[30] = '2026-09-25'; sale[35] = 'Outstanding'; sale[37] = 'DPE-2'; sale[40] = 150; sale[41] = 200;
  const remittancesHeader = Array(27).fill(''); remittancesHeader[12] = 'Difference';
  const collectionsHeader = Array(39).fill(''); collectionsHeader[28] = 'Remittance Status';
  h.rows.Collections = [collectionsHeader]; h.rows.Sales = [Array(44).fill(''), sale]; h.rows.Remittances = [remittancesHeader];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  deadlineHeaders(h);
  const created = await h.load('app/api/remittances/route.ts').POST(request({ collectionIds: ['SAL-5'], actualAmount: 350, remittanceDate: '2026-09-27', remittanceTime: '08:00' }));
  const result = await created.json();
  assert.equal(created.status, 201, JSON.stringify(result));
  assert.equal(result.remittance.expectedAmount, 350);
  const late = await saleState('SAL-5');
  assert.deepEqual([late.incentive, late.share, late.forfeited], [0, 350, 150], 'mas_incentive 0, remittance_amount 350, forfeited 150');

  // The slip is rejected: the sale is outstanding again with its incentive restored.
  const admin = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const pendingSale = [...sale]; pendingSale[35] = 'Pending Remittance Approval'; pendingSale[36] = 'REM-5'; pendingSale[40] = 0; pendingSale[41] = 350; pendingSale[43] = 150;
  const slip = Array(27).fill(''); slip[0] = 'REM-5'; slip[4] = 'Pending Approval'; slip[6] = 'USR-1'; slip[10] = 350; slip[11] = 350; slip[25] = 'New Sales'; slip[26] = '08:00';
  admin.rows.Collections = [collectionsHeader]; admin.rows.Sales = [Array(44).fill(''), pendingSale]; admin.rows.Remittances = [remittancesHeader, slip];
  admin.rows['Remittance Collections'] = [['Remittance Collection ID'], ['RCL-5', 'REM-5', 'SAL-5', 350]];
  deadlineHeaders(admin);
  const rejected = await admin.load('app/api/remittances/route.ts').PATCH(request({ remittanceId: 'REM-5', decision: 'reject', reason: 'Recount needed' }));
  assert.equal(rejected.status, 200, JSON.stringify(await rejected.clone().json()));
  const restored = await saleState('SAL-5');
  assert.deepEqual([restored.status, restored.incentive, restored.share, restored.forfeited], ['Returned', 150, 200, null]);
  assert.match((await (await admin.load('app/api/remittances/route.ts').PATCH(request({ remittanceId: 'REM-5', decision: 'reject', reason: 'Again' }))).json()).error, /Only pending or discrepancy|already rejected/, 'a slip is decided once');
});

test('a program locks the New Sale amount unless it allows editing', async () => {
  const setup = (editable) => {
    const h = harness();
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
    const program = ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0, '', '', '', '', '', '', editable, 'FALSE'];
    h.rows.Programs = [[], program];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
    return h;
  };
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const post = async (h, amountPaid, controlTotal = 200) => {
    const sale = { existingMember: false, programId: 'DP-1', amountPaid, applicationNo: 'APP-1', addressHouse: 'Complete Address', beneficiaries: [] };
    const response = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal, sales: [sale] }));
    return { status: response.status, body: await response.json() };
  };
  const locked = setup('FALSE');
  const typo = await post(locked, '3500');
  assert.equal(typo.status, 400);
  assert.match(typo.body.message, /fixed amount of ₱350\.00/, 'no registration fee: the first month\'s base pay');
  assert.equal(await count('sales'), 0, 'nothing is saved');
  const blank = setup('');
  assert.equal((await post(blank, '300')).status, 400, 'a blank cell is FALSE, the default');
  const editable = setup('TRUE');
  const different = await post(editable, '700', 550);
  assert.equal(different.status, 200, JSON.stringify(different.body));
});

test('a New Sales batch needs the turnover sheet total, and a late application date needs a reason', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const post = async (body) => {
    const sale = { existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', addressHouse: 'Complete Address', beneficiaries: [], ...body.sale };
    const response = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: body.dateRemitted ?? '2026-09-25', dateRemittedReason: body.dateRemittedReason, controlTotal: body.controlTotal, sales: [sale] }));
    return { status: response.status, body: await response.json() };
  };
  // Short or over saves since October 29, 2026 (the new turnover test); a missing total is still refused.
  assert.match((await post({})).body.message, /Enter the net total/);
  // Only the year and series letters: the form number is missing, so the sale is refused before anything else.
  assert.match((await post({ controlTotal: 200, sale: { applicationNo: '2026SP-' } })).body.message, /whole Application Number/);
  assert.match((await post({ controlTotal: 200, sale: { applicationNo: '2026 SP' } })).body.message, /whole Application Number/);
  const late = await post({ controlTotal: 350, sale: { orDate: '2026-01-05' } });
  assert.match(late.body.message, /more than one working day old/);
  assert.equal(await count('sales'), 0, 'nothing is saved');
  const explained = await post({ controlTotal: 200, sale: { orDate: '2026-01-05', backdateReason: 'MAS turned in the form late' } });
  assert.equal(explained.status, 200, JSON.stringify(explained.body));
  assert.equal((await query('select backdate_reason from sales'))[0].backdate_reason, 'MAS turned in the form late', 'the reason is kept with the sale');

  // A Date Remitted changed with a reason covers the late encoding (October 28, 2026): the day before it needs no
  // second reason, and the sale keeps the batch's; a date older than that still needs its own.
  const covered = await post({ controlTotal: 200, dateRemittedReason: 'Remitted on the 25th, encoded today', sale: { applicationNo: 'APP-2', orDate: '2026-09-24' } });
  assert.equal(covered.status, 200, JSON.stringify(covered.body));
  assert.equal((await query("select backdate_reason from sales where application_no = 'APP-2'"))[0].backdate_reason, 'Date Remitted changed: Remitted on the 25th, encoded today');
  assert.match((await post({ controlTotal: 200, dateRemittedReason: 'Remitted on the 25th, encoded today', sale: { applicationNo: 'APP-3', orDate: '2026-09-20' } })).body.message, /more than one working day old/);
});

test('late entries are judged from a Date Remitted changed with a reason, otherwise from today (October 28, 2026)', () => {
  const { lateCheckDay, lateEntryReason, needsBackdateReason } = harness().load('lib/entry-controls.ts');
  assert.equal(lateCheckDay('2026-10-24', 'Remitted Friday, encoded Wednesday', '2026-10-28'), '2026-10-24');
  assert.equal(lateCheckDay('2026-10-24', '', '2026-10-28'), '2026-10-28', 'no reason: judged from today');
  assert.equal(lateCheckDay('2026-10-28', 'same day', '2026-10-28'), '2026-10-28');
  assert.equal(needsBackdateReason('2026-10-23', lateCheckDay('2026-10-24', 'Remitted Friday', '2026-10-28')), false, 'one working day before the Date Remitted');
  assert.equal(needsBackdateReason('2026-10-21', lateCheckDay('2026-10-24', 'Remitted Friday', '2026-10-28')), true, 'held longer: its own reason');
  assert.equal(lateEntryReason('2026-10-23', '', 'Remitted Friday', '2026-10-28'), 'Date Remitted changed: Remitted Friday');
  assert.equal(lateEntryReason('2026-10-23', 'Own reason', 'Remitted Friday', '2026-10-28'), 'Own reason');
  assert.equal(lateEntryReason('2026-10-27', '', 'Remitted Friday', '2026-10-28'), '', 'not late: nothing stored');
});

test('No incentive on one New Sale: the MAS earns nothing on it, it is remitted whole, and a reason is required (October 20, 2026)', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const post = async (body) => {
    const sale = { existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', addressHouse: 'Complete Address', beneficiaries: [], noIncentive: true, ...body.sale };
    const response = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal: body.controlTotal, sales: [sale] }));
    return { status: response.status, body: await response.json() };
  };
  assert.match((await post({ controlTotal: 350, sale: { noIncentiveReason: ' ' } })).body.message, /reason it earns no incentive/);
  // With no incentive the whole 350 is remitted, not 200: the turnover sheet matches it, so nothing short is recorded.
  const saved = await post({ controlTotal: 350, sale: { noIncentiveReason: 'Walk-in member' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal((await query('select count(*)::int as n from turnover_variances'))[0].n, 0);
  const [row] = await query('select mas_incentive::float8 as incentive, remittance_amount::float8 as share, forfeited_incentive::float8 as forfeited, no_incentive_reason from sales');
  assert.deepEqual(row, { incentive: 0, share: 350, forfeited: 150, no_incentive_reason: 'Walk-in member' });
});

test('No incentive on one collection of a batch: only that one is remitted whole, and a rejected slip keeps it so (October 20, 2026)', async () => {
  await seedClerk();
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1), afterNext = rules.monthName(rules.monthIndex(month) + 2);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [
    { incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 },
    { incentive_id: 'I2', program_id: 'DP-1', role: 'Collector', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 20 },
  ]);
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '1001 B', orDate: today, noIncentive: true, noIncentiveReason: '' };
  const tiers = [{ role: 'MAS', fromMonth: 1, toMonth: 999, incentiveType: 'percentage', markUp: 50, incentiveAmount: 50 }];
  const share = h.load('lib/remittance.ts').calculateRemittance(350, tiers, 'MAS', 3, 3, 350).remittance;
  const batch = { branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'GCash', paymentReference: 'GC-778800', controlTotal: 350 + share,
    collections: [entry, { ...entry, monthFrom: afterNext, monthTo: afterNext, nopFrom: 3, nopTo: 3, orNumber: '1002 B', noIncentive: false }] };
  const route = h.load('app/api/collections/route.ts');
  assert.match((await (await route.POST(request(batch))).json()).message, /reason it earns no incentive/);
  const response = await route.POST(request({ ...batch, collections: [{ ...entry, noIncentiveReason: 'Paid at the office' }, batch.collections[1]] }));
  assert.equal(response.status, 201, JSON.stringify(await response.clone().json()));
  const written = await query('select or_number, remittance_amount::float8 as share, forfeited_incentive::float8 as forfeited, no_incentive_reason from collections order by or_number');
  assert.deepEqual(written, [
    { or_number: '1001 B', share: 350, forfeited: 350 - share, no_incentive_reason: 'Paid at the office' },
    { or_number: '1002 B', share, forfeited: null, no_incentive_reason: null },
  ]);

  // Its slip is rejected: the marked collection keeps no incentive (a late-cash forfeit would be given back).
  const admin = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const id = (await query("select collection_id from collections where or_number = '1001 B'"))[0].collection_id;
  const collectionsHeader = Array(39).fill(''); collectionsHeader[28] = 'Remittance Status';
  const pending = Array(39).fill(''); Object.assign(pending, { 0: id, 6: 'BR-1', 8: '1001 B', 9: today, 10: 350, 19: 'Posted', 26: 350, 28: 'Pending Remittance Approval', 29: 'REM-7', 38: 350 - share });
  const remittancesHeader = Array(27).fill(''); remittancesHeader[12] = 'Difference';
  const slip = Array(27).fill(''); slip[0] = 'REM-7'; slip[4] = 'Pending Approval'; slip[6] = 'USR-1'; slip[10] = 350; slip[11] = 350; slip[25] = 'Collections'; slip[26] = '08:00';
  admin.rows.Collections = [collectionsHeader, pending]; admin.rows.Sales = [Array(44).fill('')]; admin.rows.Remittances = [remittancesHeader, slip];
  admin.rows['Remittance Collections'] = [['Remittance Collection ID'], ['RCL-7', 'REM-7', id, 350]];
  deadlineHeaders(admin);
  // The harness copies these sheet rows into the database; the reason saved above goes back on the copy.
  await admin.sync();
  await query("update collections set no_incentive_reason = 'Paid at the office' where collection_id = $1", [id]);
  const rejected = await admin.load('app/api/remittances/route.ts').PATCH(request({ remittanceId: 'REM-7', decision: 'reject', reason: 'Recount needed' }));
  assert.equal(rejected.status, 200, JSON.stringify(await rejected.clone().json()));
  const kept = await collectionState(id);
  assert.deepEqual([kept.status, kept.share, kept.forfeited], ['Returned', 350, 350 - share], 'no incentive is given back');
});

test('a Returned Collections batch on the full form: a collection goes to another member of the MAS, new ones join the batch, and Branch and MAS stay (November 6, 2026)', async () => {
  await seedClerk();
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('members', [{ member_id: 'MEM-2', member_number: 'PH-2', surname: 'Cruz', first_name: 'Ben' }, { member_id: 'MEM-3', member_number: 'PH-3', surname: 'Reyes', first_name: 'Cy' }]);
  await seed('member_programs', [
    { enrollment_id: 'ENR-2', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-1', doi: month + '-01', branch: 'BR-1', mas: 'MAS-2', status: 'Active', account_status: 'Active' },
    { enrollment_id: 'ENR-3', member_id: 'MEM-3', member_number: 'PH-3', program_id: 'DP-1', doi: month + '-01', branch: 'BR-1', mas: 'MAS-9', status: 'Active', account_status: 'Active' },
  ]);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [{ incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 },
    { incentive_id: 'I2', program_id: 'DP-1', role: 'Collector', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 20 }]);
  const collections = h.load('app/api/collections/route.ts');
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '1001 C', orDate: today };
  const saved = await collections.POST(request({ branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'GCash', paymentReference: 'GC-778800', controlTotal: 200, collections: [entry] }));
  assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
  const [{ collection_id: id, collection_batch_id: batchId }] = await query('select collection_id, collection_batch_id from collections');
  await query("update collections set remittance_status = 'Returned', linked_remittance_id = null");

  // The form loads the batch, and an account lookup leaves the batch's own entries out.
  const route = h.load('app/api/my-entries/batch/route.ts');
  const loaded = await (await route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${id}`))).json();
  assert.deepEqual([loaded.batch.entries[0].memberId, loaded.batch.entries[0].programId, loaded.batch.memberMas, loaded.batch.dto], ['MEM-1', 'DP-1', 'MAS-2', false]);
  const lookup = async (except) => (await (await collections.GET(new Request(`http://localhost/api/collections?memberId=MEM-1&programId=DP-1&branch=BR-1&mas=MAS-2${except}`))).json()).account.nextNop;
  assert.deepEqual([await lookup(''), await lookup(`&except=${id}`)], [3, 2]);

  const batch = { ids: [id], dateRemitted: today, paymentMethod: 'GCash', paymentReference: 'GC-778800', collectedBy: 'MAS' };
  const kept = { id, orNumber: '1001 C', orDate: today, amount: 350, months: 1 };
  const addition = { accountId: 'ENR-1', orNumber: '1002 C', orDate: today, amount: 350, monthFrom: next, monthTo: next, nopFrom: 2, nopTo: 2 };
  const post = (body) => route.POST(request({ ...batch, ...body }));
  const countRows = async () => (await query('select count(*)::int as n from collections'))[0].n;

  // Branch and MAS stay: another MAS's member is refused, moved or added; a repeated OR number too; nothing is saved.
  assert.match((await (await post({ entries: [{ ...kept, accountId: 'ENR-3' }] })).json()).message, /active account of this batch's branch and MAS/);
  assert.match((await (await post({ entries: [kept], added: [{ ...addition, accountId: 'ENR-3' }] })).json()).message, /active account of this batch's branch and MAS/);
  assert.match((await (await post({ entries: [kept], added: [{ ...addition, orNumber: '1001 C' }] })).json()).message, /entered twice in this batch/);
  assert.equal(await countRows(), 1);

  // To another member of the MAS, keeping its ID; a new collection joins the batch on the first member's account.
  const done = await post({ entries: [{ ...kept, accountId: 'ENR-2' }], added: [addition] });
  const result = await done.clone().json();
  assert.equal(done.status, 200, JSON.stringify(result));
  assert.equal(result.addedIds.length, 1);
  assert.match(result.message, /1 entry changed, 1 added/);
  const rows = await query('select collection_id as id, collection_batch_id as batch, member_id, member_number, enrollment_id, nop_from, remittance_amount::float8 as share, remittance_status, encoded_by_employee_id from collections order by or_number');
  assert.deepEqual(rows, [
    { id, batch: batchId, member_id: 'MEM-2', member_number: 'PH-2', enrollment_id: 'ENR-2', nop_from: 2, share: 200, remittance_status: 'Returned', encoded_by_employee_id: 'DPE-0001' },
    { id: result.addedIds[0], batch: batchId, member_id: 'MEM-1', member_number: 'PH-1', enrollment_id: 'ENR-1', nop_from: 2, share: 200, remittance_status: 'Returned', encoded_by_employee_id: 'DPE-0001' },
  ]);

  // An administrator's addition stays under the clerk who encoded the batch.
  const admin = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const ids = [id, result.addedIds[0]];
  const byAdmin = await admin.load('app/api/my-entries/batch/route.ts').POST(request({ ...batch, ids, entries: [{ id, orNumber: '1001 C', orDate: today, amount: 350 }, { id: ids[1], orNumber: '1002 C', orDate: today, amount: 350 }], added: [{ ...addition, accountId: 'ENR-2', orNumber: '1003 C', monthFrom: rules.monthName(rules.monthIndex(next) + 1), monthTo: rules.monthName(rules.monthIndex(next) + 1), nopFrom: 3, nopTo: 3 }] }));
  assert.equal(byAdmin.status, 200, JSON.stringify(await byAdmin.clone().json()));
  assert.deepEqual((await query("select encoded_by_employee_id as by from collections where or_number = '1003 C'"))[0], { by: 'DPE-0001' });

  // Every saved entry of the batch can be removed as long as a new one replaces it.
  const third = (await query("select collection_id as id from collections where or_number = '1003 C'"))[0].id;
  assert.match((await (await post({ ids: [...ids, third], entries: [...ids, third].map((item) => ({ id: item, remove: true })) })).json()).message, /Keep at least one entry/);
});

test('Different incentives: the clerk ticks them on a collection of a MAS batch and types the rate, saved, repriced and undone at that rate (November 9, 2026)', async () => {
  await seedClerk();
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1), afterNext = rules.monthName(rules.monthIndex(month) + 2);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [
    { incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 },
    { incentive_id: 'I2', program_id: 'DP-1', role: 'Collector', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 20 },
  ]);
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '1001 B', orDate: today, differentIncentive: true, differentIncentiveType: 'percentage', differentIncentiveAmount: 10 };
  const batch = { branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'GCash', paymentReference: 'GC-778800', controlTotal: 520,
    collections: [entry, { ...entry, monthFrom: afterNext, monthTo: afterNext, nopFrom: 3, nopTo: 3, orNumber: '1002 B', differentIncentive: false }] };
  const route = h.load('app/api/collections/route.ts');

  // Refused where it cannot apply: ticked with no rate typed, then a batch not collected by MAS.
  assert.match((await (await route.POST(request({ ...batch, collections: [{ ...entry, differentIncentiveAmount: '' }, batch.collections[1]] }))).json()).message, /type the incentive/);
  assert.match((await (await route.POST(request({ ...batch, collectedBy: 'Collector' }))).json()).message, /only to a batch collected by MAS/);
  assert.equal((await query('select count(*)::int as n from collections'))[0].n, 0, 'nothing saved');

  // Ticked: 10% of 300, so 320 remitted; the one not ticked in the same batch keeps 50%, so 200.
  const saved = await route.POST(request(batch));
  assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
  const state = () => query('select or_number, remittance_amount::float8 as share, different_incentive, different_incentive_type as type, different_incentive_amount::float8 as rate from collections order by or_number');
  assert.deepEqual(await state(), [{ or_number: '1001 B', share: 320, different_incentive: true, type: 'percentage', rate: 10 }, { or_number: '1002 B', share: 200, different_incentive: false, type: null, rate: null }]);

  // A correction reprices at the rate it was saved with.
  const ids = (await query('select collection_id from collections order by or_number')).map((row) => row.collection_id);
  await query('update collections set remittance_amount = 1');
  await h.load('lib/db.ts').inTransaction((tx) => h.load('lib/entry-edit.ts').repriceCollections(tx, ids));
  assert.deepEqual((await state()).map((row) => row.share), [320, 200]);

  // A returned batch shows the tick with its rate; changing it to fixed 50 reprices, unticking goes back to the usual rate.
  await query("update collections set remittance_status = 'Returned'");
  const edits = h.load('app/api/my-entries/batch/route.ts');
  const loaded = await (await edits.GET(new Request(`http://localhost/api/my-entries/batch?ids=${ids.join(',')}`))).json();
  assert.deepEqual(loaded.batch?.entries.map((item) => [item.differentIncentive, item.differentIncentiveType, item.differentIncentiveAmount]), [[true, 'percentage', 10], [false, '', 0]], JSON.stringify(loaded).slice(0, 300));
  const fixed = await edits.POST(request({ ids, dateRemitted: today, paymentMethod: 'GCash', paymentReference: 'GC-778800', collectedBy: 'MAS', entries: [{ id: ids[0], orNumber: '1001 B', orDate: today, amount: 350, monthTo: next, differentIncentive: true, differentIncentiveType: 'fixed', differentIncentiveAmount: 50 }, { id: ids[1], orNumber: '1002 B', orDate: today, amount: 350, monthTo: afterNext }] }));
  assert.equal(fixed.status, 200, JSON.stringify(await fixed.clone().json()));
  assert.deepEqual((await state())[0], { or_number: '1001 B', share: 300, different_incentive: true, type: 'fixed', rate: 50 });
  const undone = await edits.POST(request({ ids, dateRemitted: today, paymentMethod: 'GCash', paymentReference: 'GC-778800', collectedBy: 'MAS', entries: [{ id: ids[0], orNumber: '1001 B', orDate: today, amount: 350, monthTo: next, differentIncentive: false }, { id: ids[1], orNumber: '1002 B', orDate: today, amount: 350, monthTo: afterNext }] }));
  assert.equal(undone.status, 200, JSON.stringify(await undone.clone().json()));
  assert.deepEqual((await state())[0], { or_number: '1001 B', share: 200, different_incentive: false, type: null, rate: null });
});

test('MAM quota is the last month closing total, fixed for the month, advances stay out of it, and a range counts a back month once', async () => {
  const h = harness({ userId: 'USR-1', employeeId: 'DPE-1', name: 'Clerk', roleNames: ['Administrator'], permissions: {} });
  const { buildMamReport, mamQuotaTotals } = h.load('lib/mam-report.ts');
  const account = (id, doi = '2026-01-10') => ({ id, memberId: id, memberNumber: id, memberName: id, programId: 'P', programName: 'Plan', doi, branch: 'B', mas: 'X', basePay: 350, storedStatus: '', payBalanceTotal: 0 });
  const pad = (month) => `2026-${String(month).padStart(2, '0')}`;
  // Monthly receipts on the 10th, February through `last` (the New Sale is NOP 1, January).
  const through = (id, last) => Array.from({ length: last - 1 }, (_, index) => { const month = pad(index + 2); return { id: `${id}-${month}`, enrollmentId: id, orDate: `${month}-10`, orNumber: `${id}${month}`, monthFrom: month, monthTo: month, nopFrom: index + 2, nopTo: index + 2, amount: 350, dateRemitted: `${month}-10`, mas: 'X' }; });
  const accounts = ['A', 'B', 'D', 'E'].map((id) => account(id));
  // A paid October. B did not. D is two behind and did not. E paid October and November on one receipt in October.
  const payments = [...through('A', 10), ...through('B', 9), ...through('D', 8), ...through('E', 9),
    { id: 'E-adv', enrollmentId: 'E', orDate: '2026-10-10', orNumber: 'Eadv', monthFrom: '2026-10', monthTo: '2026-11', nopFrom: 10, nopTo: 11, amount: 700, dateRemitted: '2026-10-10', mas: 'X' }];
  const october = buildMamReport({ accounts, payments, sales: [] }, '2026-10', '2026-10', '2026-11-02');
  assert.deepEqual(october.rows.map((row) => [row.id, row.periods[0].quota, row.periods[0].quotaCollected]), [['A', 350, 350], ['B', 350, 0], ['D', 350, 0], ['E', 350, 350]], 'as they stood on September 30, and the advance half of E is not counted');
  assert.deepEqual(mamQuotaTotals(october.rows).last, { quota: 1400, counted: 700, remaining: 700, collected: 1050, aboveQuota: 350 }, 'Collections Received keeps the full amount');
  assert.equal(mamQuotaTotals(october.rows).quota, 1400);

  const unpaid = buildMamReport({ accounts, payments: payments.filter((p) => p.orDate < '2026-10-01'), sales: [] }, '2026-10', '2026-10', '2026-11-02');
  assert.equal(mamQuotaTotals(unpaid.rows).last.quota, 1400, 'fixed: the quota is the same with no payment at all');

  const both = buildMamReport({ accounts, payments, sales: [] }, '2026-09', '2026-10', '2026-11-02');
  const range = mamQuotaTotals(both.rows);
  assert.equal(range.months[1].quota, both.rows.reduce((sum, row) => sum + row.periods[0].state.balance, 0), "October's quota is September's closing total");
  assert.deepEqual(range.months.map((month) => month.quota), [1400, 1400]);
  assert.deepEqual([range.quota, range.counted, range.remaining], [2450, 1750, 700], "D's unpaid September is in both months' quota, once in the range's");
  for (const totals of [range, ...range.months]) {
    assert.equal(totals.counted + totals.remaining, totals.quota, 'toward quota + remaining = quota');
    assert.equal(totals.counted + totals.aboveQuota, totals.collected, 'toward quota + above quota = Collections Received');
  }

  // Paid ahead, the New Sale's own month and a dropped account owe nothing.
  const ahead = buildMamReport({ accounts: [account('F')], payments: through('F', 10).map((p) => ({ ...p, orDate: '2026-02-10' })), sales: [] }, '2026-10', '2026-10', '2026-11-02');
  assert.equal(ahead.rows[0].periods[0].quota, 0, 'October was paid in advance before it began');
  const fresh = buildMamReport({ accounts: [account('G', '2026-10-05')], payments: [], sales: [] }, '2026-10', '2026-11', '2026-11-20');
  assert.deepEqual(fresh.rows[0].periods.map((period) => period.quota), [0, 350], 'the New Sale covers its own month');
  const dropped = buildMamReport({ accounts: [{ ...account('H'), deactivatedOn: '2026-09-15' }], payments: through('H', 8), sales: [] }, '2026-09', '2026-10', '2026-11-02');
  assert.deepEqual(dropped.rows[0].periods.map((period) => period.quota), [350, 0], 'counted through the month it was dropped');
  assert.equal(mamQuotaTotals(dropped.rows).remaining, 350, 'what it left unpaid is still open at its last month');

  // Forfeited before the month: nothing. Forfeiting during it: it still owed the month.
  const lapsed = (last, month) => buildMamReport({ accounts: [account('J')], payments: through('J', last), sales: [] }, month, month, '2026-11-20').rows[0].periods[0].quota;
  assert.equal(lapsed(3, '2026-11'), 0, 'forfeited long before');
  assert.equal(lapsed(4, '2026-10'), 350 * 5, 'paid through April: forfeits October 11, and the month began with five months due');
});

test('approved leave is paid only when Payroll says so: the payroll covering the dates, else the saved policy, else not', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const { leavePolicyFor, savePayrollPolicy, getPayrollPolicy } = h.load('lib/payroll.ts');
  const { attendanceSheet } = h.load('lib/attendance-sheet.ts');
  const { defaultPayrollSettings } = h.load('lib/payroll-calc.ts');
  assert.equal(defaultPayrollSettings.payApprovedLeave, false, 'not paid by default');

  assert.deepEqual(await leavePolicyFor('2026-10-01', '2026-10-15'), { paid: false, source: 'none', payrollId: '' }, 'no policy saved: not paid, and the sheet asks for one');
  await savePayrollPolicy({ settings: { payApprovedLeave: true } }, 'Admin');
  assert.equal((await getPayrollPolicy()).payApprovedLeave, true);
  assert.deepEqual(await leavePolicyFor('2026-10-01', '2026-10-15'), { paid: true, source: 'policy', payrollId: '' }, 'ticked and saved: paid');

  // A payroll covering the dates decides them, whatever the policy; a void one does not.
  await seed('payroll_runs', [{ payroll_id: 'PAY-1', period_from: '2026-10-01', period_to: '2026-10-15', status: 'Draft', settings_json: { payApprovedLeave: false } }, { payroll_id: 'PAY-2', period_from: '2026-11-01', period_to: '2026-11-15', status: 'Void', settings_json: { payApprovedLeave: false } }]);
  assert.deepEqual(await leavePolicyFor('2026-10-01', '2026-10-15'), { paid: false, source: 'payroll', payrollId: 'PAY-1' });
  assert.deepEqual(await leavePolicyFor('2026-10-05', '2026-10-10'), { paid: false, source: 'payroll', payrollId: 'PAY-1' }, 'part of its period');
  assert.deepEqual(await leavePolicyFor('2026-10-01', '2026-10-31'), { paid: true, source: 'policy', payrollId: '' }, 'beyond its period the policy decides');
  assert.equal((await leavePolicyFor('2026-11-01', '2026-11-15')).source, 'policy', 'a void payroll decides nothing');

  // The sheet: 1 present + 1 approved leave.
  const record = (attendanceDate, fields) => ({ attendanceDate, status: 'Present', timeIn: '08:00', timeOut: '17:00', leaveType: '', leaveApprovalStatus: '', notes: '', branch: 'MATINA', regularHours: 8, totalHours: 8, overtimeHours: 0, lateMinutes: 0, undertimeMinutes: 0, ...fields });
  const sheet = (payLeave) => attendanceSheet({ employee: { branch: 'MATINA', dateHired: '2026-01-01' }, records: [record('2026-10-05'), record('2026-10-06', { status: 'Leave', leaveType: 'Vacation', leaveApprovalStatus: 'Approved', timeIn: '', timeOut: '' })], declaredDays: [], from: '2026-10-05', to: '2026-10-06', today: '2026-10-07', payLeave }).summary;
  assert.deepEqual([sheet(false).daysPayable, sheet(true).daysPayable, sheet(false).approvedLeave], [1, 2, 1], 'leave is counted as leave either way; only days payable follows the policy');
});

test('an Entry Clerk reviews only the branches where they are Entry Clerk, and submits only where they are MAS', async () => {
  const users = {
    clerk: { userId: 'USR-1', employeeId: 'DPE-0001', name: 'clerk', roleNames: ['Entry Clerk', 'MAS'], permissions: {} },
    mas: { userId: 'USR-M', employeeId: 'DPE-0002', name: 'other-mas', roleNames: ['MAS'], permissions: {} },
  };
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'BR-2', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'clerk', 'BR-1', 'Entry Clerk, MAS', 'active'], ['DPE-0002', 'other-mas', 'BR-1', 'MAS', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1', 'clerk only'], ['EBA-2', 'DPE-0001', 'BR-2', 'mas only'], ['EBA-3', 'DPE-0002', 'BR-1'], ['EBA-4', 'DPE-0002', 'BR-2']];
    return h;
  };
  const clerk = as(users.clerk), mas = as(users.mas);
  const call = async (h, method, url, body) => {
    const route = h.load('app/api/sale-submissions/route.ts');
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const card = (surname) => ({ id: `S-${surname}`, member: { name: { firstName: 'Ana', surname } }, program: { programCode: 'CODE', amountPaid: '350', dateEnrolled: '2020-01-01' } });

  const inOwn = await call(mas, 'POST', '/api/sale-submissions', { branchId: 'BR-1', sales: [card('Cruz')] });
  const inOther = await call(mas, 'POST', '/api/sale-submissions', { branchId: 'BR-2', sales: [card('Reyes')] });
  assert.deepEqual([inOwn.status, inOther.status], [201, 201], JSON.stringify(inOther.body));
  const review = await call(clerk, 'GET', '/api/sale-submissions?view=review');
  assert.deepEqual(review.body.submissions.map((item) => item.branch), ['BR-1'], 'the branch where they only have members stays out of their review');
  assert.equal((await call(clerk, 'PATCH', '/api/sale-submissions', { id: inOther.body.id, reason: 'Not mine' })).status, 400, 'nor can they act on it');
  assert.deepEqual((await call(clerk, 'GET', '/api/sale-submissions')).body.profile.branches.map((branch) => branch.id), ['BR-2'], 'as MAS they submit only in their MAS branch');

  // Saving: a clerk keeps at least one clerk branch, and a save without the lists keeps the duties.
  const { updateEmployee } = clerk.load('lib/employees.ts');
  const details = { name: 'clerk', status: 'active', roles: ['Entry Clerk', 'MAS'], branchIds: ['BR-1', 'BR-2'], primaryBranchId: 'BR-1' };
  const branches = [{ id: 'BR-1', name: 'BR-1' }, { id: 'BR-2', name: 'BR-2' }];
  await assert.rejects(updateEmployee('DPE-0001', { ...details, notClerkBranchIds: ['BR-1', 'BR-2'] }, details.roles, branches), /at least one branch as Entry Clerk/);
  await assert.rejects(updateEmployee('DPE-0001', { ...details, notMasBranchIds: ['BR-1', 'BR-2'] }, details.roles, branches), /at least one branch as MAS/);
  await updateEmployee('DPE-0001', details, details.roles, branches);
  assert.deepEqual(await query("select branch_id, clerk_duty, mas_duty from employee_branches where employee_id = 'DPE-0001' order by branch_id"), [{ branch_id: 'BR-1', clerk_duty: true, mas_duty: false }, { branch_id: 'BR-2', clerk_duty: false, mas_duty: true }]);
  await updateEmployee('DPE-0001', { ...details, notClerkBranchIds: [], notMasBranchIds: [] }, details.roles, branches);
  assert.deepEqual(await query("select clerk_duty, mas_duty from employee_branches where employee_id = 'DPE-0001' order by branch_id"), [{ clerk_duty: true, mas_duty: true }, { clerk_duty: true, mas_duty: true }], 'HR can turn the duties back on');
});

test('a MAS submits New Sales; only a clerk of that branch reviews them, saves once, or rejects them to be submitted again', async () => {
  const users = {
    mas: { userId: 'USR-M', employeeId: 'DPE-0002', name: 'different-mas', roleNames: ['MAS'], permissions: {} },
    clerk: { userId: 'USR-1', employeeId: 'DPE-0001', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} },
    otherClerk: { userId: 'USR-3', employeeId: 'DPE-0003', name: 'other clerk', roleNames: ['Entry Clerk'], permissions: {} },
  };
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'BR-2', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'clerk', 'BR-1', 'Entry Clerk', 'active'], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'other clerk', 'BR-2', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-2']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
    return h;
  };
  const mas = as(users.mas), clerk = as(users.clerk), otherClerk = as(users.otherClerk);
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const call = async (h, method, url, body) => {
    const route = h.load('app/api/sale-submissions/route.ts');
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const card = (surname) => ({ id: `S-${surname}`, member: { name: { firstName: 'Ana', surname } }, program: { programCode: 'CODE', amountPaid: '350', dateEnrolled: '2020-01-01' } });

  // An Entry Clerk cannot use the MAS page.
  assert.equal((await call(clerk, 'POST', '/api/sale-submissions', { sales: [card('Cruz')] })).status, 403);
  const submitted = await call(mas, 'POST', '/api/sale-submissions', { sales: [card('Cruz')] });
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  const [row] = await query('select * from sale_submissions');
  assert.equal(row.branch, 'BR-1', 'the branch is the MAS\'s own');
  assert.equal(row.mas, 'different-mas', 'the MAS is the one signed in');
  assert.equal(row.sales[0].program.dateEnrolled, mas.load('lib/remittance-deadline.ts').manilaNow().date, 'Date Enrolled is the day submitted');
  const mine = await call(mas, 'GET', '/api/sale-submissions');
  assert.deepEqual(mine.body.profile.branches.map((branch) => branch.id), ['BR-1']);
  assert.equal(mine.body.submissions[0].status, 'Submitted');

  // Only the clerk assigned to BR-1 sees and saves it.
  assert.equal((await call(otherClerk, 'GET', '/api/sale-submissions?view=review')).body.submissions.length, 0);
  assert.equal((await call(clerk, 'GET', '/api/sale-submissions?view=review')).body.submissions.length, 1);
  const save = async (h, applicationNo) => {
    const sale = { existingMember: false, surname: 'Cruz', firstName: 'Ana', programId: 'DP-1', amountPaid: '350', applicationNo, addressHouse: 'Complete Address', beneficiaries: [] };
    const response = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal: 200, submissionId: row.submission_id, sales: [sale] }));
    return { status: response.status, body: await response.json() };
  };
  assert.match((await save(otherClerk, 'APP-1')).body.message, /not assigned/);
  const saved = await save(clerk, 'APP-1');
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const [after] = await query('select status, sale_ids, reviewed_by_name from sale_submissions');
  assert.deepEqual([after.status, after.sale_ids, after.reviewed_by_name], ['Saved', saved.body.savedSales[0].saleId, 'clerk']);
  assert.match((await save(clerk, 'APP-2')).body.message, /already saved/);
  assert.equal(await count('sales'), 1, 'a submission is saved once');
  assert.equal((await call(mas, 'POST', '/api/sale-submissions', { submissionId: row.submission_id, sales: [card('Cruz')] })).status, 400, 'a saved submission cannot be edited');
  await query('update sales set fidelity_amount = 50');
  assert.equal((await call(mas, 'GET', '/api/sale-submissions')).body.submissions[0].fidelity, 50, 'the MAS sees the Fidelity saved with the batch');

  // Rejected (since November 3, 2026, as for collections): the MAS sees why and submits the sales again as a new batch.
  const second = await call(mas, 'POST', '/api/sale-submissions', { sales: [card('Reyes')] });
  assert.equal((await call(otherClerk, 'PATCH', '/api/sale-submissions', { id: second.body.id, reason: 'Wrong address' })).status, 400, 'not a clerk of that branch');
  assert.match((await call(clerk, 'PATCH', '/api/sale-submissions', { id: second.body.id, reason: 'no' })).body.message, /reason/, 'a reason is required');
  assert.equal((await call(clerk, 'PATCH', '/api/sale-submissions', { id: second.body.id, reason: 'Wrong address' })).status, 200);
  assert.match((await call(clerk, 'PATCH', '/api/sale-submissions', { id: second.body.id, reason: 'Wrong address' })).body.message, /already saved or rejected/, 'rejected once');
  const rejected = (await call(mas, 'GET', '/api/sale-submissions')).body.submissions.find((item) => item.id === second.body.id);
  assert.deepEqual([rejected.status, rejected.returnReason, rejected.reviewedByName, rejected.rejectionSeen], ['Rejected', 'Wrong address', 'clerk', false]);
  assert.equal((await call(clerk, 'GET', '/api/sale-submissions?view=review')).body.submissions.length, 0, 'a rejected submission leaves the clerk\'s list');
  assert.match((await call(mas, 'POST', '/api/sale-submissions', { submissionId: second.body.id, sales: [card('Reyes')] })).body.message, /only the clerk can change it/, 'a rejected batch is not edited; it is submitted again');
  const again = await call(mas, 'POST', '/api/sale-submissions', { sales: [card('Reyes')] });
  assert.equal(again.status, 201, JSON.stringify(again.body));
  assert.notEqual(again.body.id, second.body.id, 'submitted again as a new batch');
  assert.deepEqual((await call(clerk, 'GET', '/api/sale-submissions?view=review')).body.submissions.map((item) => item.id), [again.body.id]);
  const statuses = async () => Object.fromEntries((await call(mas, 'GET', '/api/sale-submissions')).body.submissions.map((item) => [item.id, [item.status, item.rejectionSeen]]));
  assert.deepEqual((await statuses())[second.body.id], ['Rejected', false], 'the rejected one stays listed for the MAS');
  // The MAS opened Submit New Sales: their rejected batches no longer count on the sidebar.
  assert.equal((await call(mas, 'PATCH', '/api/sale-submissions', { action: 'seen' })).status, 200);
  assert.deepEqual((await statuses())[second.body.id], ['Rejected', true]);

  // A batch returned before November 3, 2026 can still be fixed and submitted again under its own ID.
  await query("update sale_submissions set status = 'Returned', return_reason = 'Old return' where submission_id = $1", [again.body.id]);
  const fixed = await call(mas, 'POST', '/api/sale-submissions', { submissionId: again.body.id, sales: [card('Reyes'), card('Santos')] });
  assert.deepEqual([fixed.status, fixed.body.id, fixed.body.saleCount], [201, again.body.id, 2]);
  const [reopened] = await query('select status, sale_count, return_reason from sale_submissions where submission_id = $1', [again.body.id]);
  assert.deepEqual(reopened, { status: 'Submitted', sale_count: 2, return_reason: null });
});

test('the clerk may save a MAS New Sales batch in another branch of the same MAS, never under another MAS, and not once marked remitted (November 11, 2026)', async () => {
  const users = {
    mas: { userId: 'USR-M', employeeId: 'DPE-0002', name: 'different-mas', roleNames: ['MAS'], permissions: {} },
    clerk: { userId: 'USR-1', employeeId: 'DPE-0001', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} },
  };
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'BR-2', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-3', 'BR-3', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'clerk', 'BR-1', 'Entry Clerk', 'active'], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'other-mas', 'BR-1', 'MAS', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0001', 'BR-2'], ['EBA-3', 'DPE-0001', 'BR-3'], ['EBA-4', 'DPE-0002', 'BR-1'], ['EBA-5', 'DPE-0002', 'BR-2'], ['EBA-6', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
    return h;
  };
  const mas = as(users.mas), clerk = as(users.clerk);
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const call = async (h, method, url, body) => {
    const route = h.load('app/api/sale-submissions/route.ts');
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const card = (surname) => ({ id: `S-${surname}`, member: { name: { firstName: 'Ana', surname } }, program: { programCode: 'CODE', amountPaid: '350', dateEnrolled: '2020-01-01' } });
  const submitted = await call(mas, 'POST', '/api/sale-submissions', { branchId: 'BR-1', sales: [card('Cruz')] });
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  const save = async (branch, masName, applicationNo, id = submitted.body.id) => {
    const sale = { existingMember: false, surname: 'Cruz', firstName: 'Ana', programId: 'DP-1', amountPaid: '350', applicationNo, addressHouse: 'Complete Address', beneficiaries: [] };
    const response = await clerk.load('app/api/sales/route.ts').POST(request({ branch, mas: masName, dateRemitted: '2026-09-25', controlTotal: 200, submissionId: id, sales: [sale] }));
    return { status: response.status, body: await response.json() };
  };
  assert.match((await save('BR-1', 'other-mas', 'APP-1')).body.message, /from different-mas\. Keep that MAS/);
  assert.match((await save('BR-3', 'different-mas', 'APP-1')).body.message, /does not work as MAS in BR-3/);
  const moved = await save('BR-2', 'different-mas', 'APP-1');
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(await query('select branch from sales'), [{ branch: 'BR-2' }]);
  assert.deepEqual(await query('select status, branch_id, branch from sale_submissions'), [{ status: 'Saved', branch_id: 'BR-2', branch: 'BR-2' }]);

  // Marked remitted, it stays on that branch's handover.
  const again = await call(mas, 'POST', '/api/sale-submissions', { branchId: 'BR-1', sales: [card('Reyes')] });
  await query("update sale_submissions set status = 'Remitted', clearing_id = 'CLR-X', remitted_at = now() where submission_id = $1", [again.body.id]);
  assert.match((await save('BR-2', 'different-mas', 'APP-2', again.body.id)).body.message, /marked remitted for BR-1, so it stays in BR-1/);
});

test('a counted cash remittance must add up to the amount received, and the count is kept on the slip', async () => {
  const h = harness();
  const collection = Array(39).fill(''); collection[0] = 'COL-7'; collection[6] = 'BR-1'; collection[9] = '2026-09-25'; collection[10] = 350; collection[19] = 'Posted'; collection[26] = 270; collection[28] = 'Outstanding'; collection[30] = 'DPE-2'; collection[31] = 'Maria'; collection[32] = 'MAS';
  const collectionsHeader = Array(39).fill(''); collectionsHeader[28] = 'Remittance Status';
  const remittancesHeader = Array(28).fill(''); remittancesHeader[12] = 'Difference';
  h.rows.Collections = [collectionsHeader, collection]; h.rows.Remittances = [remittancesHeader];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  deadlineHeaders(h);
  const route = h.load('app/api/remittances/route.ts');
  const post = async (cashCount) => { const response = await route.POST(request({ collectionIds: ['COL-7'], actualAmount: 270, remittanceDate: '2026-09-26', remittanceTime: '09:00', cashCount })); return { status: response.status, body: await response.json() }; };
  assert.match((await post('200x1, 50x1')).body.error, /counted cash adds up to ₱250/);
  assert.match((await post('300x1')).body.error, /could not be read/);
  const counted = await post('200x1, 50x1, 20x1');
  assert.equal(counted.status, 201, JSON.stringify(counted.body));
  assert.equal((await slipOf(counted.body.remittance.id)).cash_count, '200x1, 50x1, 20x1');
});

test('exceptions find bad dates, wrong amounts, duplicates, incomplete members, overdue cash and late entries', async () => {
  const h = harness();
  const collection = (id, values) => { const row = Array(40).fill(''); Object.assign(row, { 0: id, 2: 'ENR-1', 4: 'PH-1', 5: 'DP-1', 7: 'Maria', 8: `OR-${id}`, 9: '2026-09-01', 10: 350, 11: '2026-09', 12: '2026-09', 13: 2, 19: 'Posted', 24: '2026-09-01T02:00:00.000Z', 28: 'Remitted' }, values); return row; };
  h.rows.Collections = [[],
    collection('COL-A', { 9: '206-07-21' }),
    collection('COL-B', { 10: 300, 13: 3 }),
    collection('COL-C', { 8: 'OR-COL-A', 13: 4 }),
    collection('COL-D', { 9: '2026-09-02', 13: 5, 28: 'Outstanding' }),
    collection('COL-E', { 13: 6, 39: 'Receipt turned in late', 24: new Date().toISOString() }),
    collection('COL-LEG-1', { 9: '2099-01-01', 13: 7 }),
  ];
  const sale = Array(45).fill(''); Object.assign(sale, { 0: 'SAL-1', 1: '2026-09-01T02:00:00.000Z', 21: 'DP-1', 26: 400, 28: 'APP-1', 30: '2026-09-01', 35: 'Remitted' });
  h.rows.Sales = [[], sale];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0, '', '', '', '', '', '', 'FALSE', 'FALSE']];
  const member = (id, birthdate, contact, address) => { const row = Array(18).fill(''); Object.assign(row, { 0: id, 1: id, 2: 'Cruz', 3: 'Ana', 6: birthdate, 11: contact, 12: address, 17: 'Active' }); return row; };
  h.rows.Members = [[], member('M-1', '1990-01-01', '0917', 'Matina'), member('M-2', '1990-01-01', '0918', 'Toril'), member('M-3', '', '', 'Calinan')];
  const { findExceptions } = h.load('lib/exceptions.ts');
  await h.sync();
  const result = await findExceptions();
  const ids = (category) => result.categories.find((item) => item.category === category).items.map((item) => item.recordId);
  assert.deepEqual(ids('dates'), ['COL-A'], 'year 206; the legacy row is hidden by default');
  assert.deepEqual(ids('amounts').sort(), ['COL-B', 'SAL-1'], '₱300 for one month, and ₱400 on a program fixed at ₱350');
  assert.deepEqual(ids('duplicates').sort(), ['COL-C', 'M-2'], 'a reused OR number and a member registered twice');
  assert.deepEqual(ids('members'), ['M-3']);
  assert.match(result.categories.find((item) => item.category === 'members').items[0].problem, /birthdate, contact number/);
  assert.deepEqual(ids('overdue'), ['COL-D']);
  assert.deepEqual(ids('backdated'), ['COL-E']);
  const fix = result.categories.find((item) => item.category === 'dates').items[0].entry;
  assert.deepEqual([fix.kind, fix.orNumber, fix.onRemittance], ['Collection', 'OR-COL-A', true], 'the correction form gets what it needs');
  assert.deepEqual((await findExceptions({ includeLegacy: true })).categories.find((item) => item.category === 'dates').items.map((item) => item.recordId).sort(), ['COL-A', 'COL-LEG-1']);
});

test('date checks flag dates that are out of order or far apart, and block the impossible ones', () => {
  const { dateWarnings, blockingDateProblem } = harness().load('lib/date-checks.ts');
  // The imported collection: OR dated 2026-10-03 but recorded on 2026-09-18.
  const legacy = dateWarnings({ receiptDate: '2026-10-03', recordedOn: '2026-09-18', today: '2026-10-03' });
  assert.equal(legacy.length, 1);
  assert.match(legacy[0], /15 days after the entry was recorded \(2026-09-18\)/);
  assert.deepEqual(dateWarnings({ receiptDate: '2026-10-01', dateRemitted: '2026-10-02', recordedOn: '2026-10-02', today: '2026-10-03' }), [], 'a normal entry has no warnings');
  assert.match(dateWarnings({ receiptDate: '2026-10-03', dateRemitted: '2026-09-18', today: '2026-10-03' })[0], /Remitted on 2026-09-18, 15 days before the OR date/);
  assert.match(dateWarnings({ receiptDate: '2026-09-01', dateRemitted: '2026-09-20', today: '2026-10-03' })[0], /Remitted 19 days after the OR date/);
  assert.match(dateWarnings({ receiptDate: '2026-08-01', recordedOn: '2026-10-03', today: '2026-10-03' })[0], /Encoded 63 days after/);
  assert.match(dateWarnings({ receiptDate: '2026-09-01', dateRemitted: '2026-09-02', slipDate: '2026-09-10', today: '2026-10-03' })[0], /slip is dated 2026-09-10/);
  assert.match(blockingDateProblem({ receiptDate: '2026-10-03', dateRemitted: '2026-09-18', today: '2026-10-03' }), /cannot be before the OR date/);
  assert.match(blockingDateProblem({ receiptDate: '2026-10-03', dateRemitted: '2026-10-09', today: '2026-10-03' }), /cannot be in the future/);
  assert.equal(blockingDateProblem({ receiptDate: '2026-10-01', dateRemitted: '2026-10-02', today: '2026-10-03' }), '');
});

test('after the day ends, unmarked employees are recorded absent by the system, except on closed days', () => {
  const { systemAbsences, isSystemAbsence, SYSTEM_ABSENCE_NOTE } = harness().load('lib/auto-absence.ts');
  const employees = [{ employeeId: 'E1' }, { employeeId: 'E2' }, { employeeId: 'E3' }];
  const branches = new Map([['E1', 'MATINA'], ['E2', 'TORIL'], ['E3', 'MATINA']]);
  // Sat 2026-10-03 to Mon 2026-10-05: E1 clocked in Saturday, E2 was marked AWOL Monday, TORIL closed Saturday.
  const records = [{ employeeId: 'E1', attendanceDate: '2026-10-03' }, { employeeId: 'E2', attendanceDate: '2026-10-05' }];
  const closures = [{ date: '2026-10-03', reason: 'Fiesta', allBranches: false, branchIds: ['BR-2'], branchNames: ['TORIL'], updatedAt: '' }];
  const absences = systemAbsences({ from: '2026-10-03', to: '2026-10-05', employees, branches, records, closures, timestamp: 'now' });
  assert.deepEqual(absences.map((item) => `${item.employeeId} ${item.attendanceDate}`), ['E3 2026-10-03', 'E1 2026-10-05', 'E3 2026-10-05'], 'Sunday skipped; recorded and closed days left alone');
  assert.equal(absences[0].status, 'Absent');
  assert.equal(absences[0].notes, SYSTEM_ABSENCE_NOTE);
  assert.equal(isSystemAbsence(absences[0]), true);
  assert.equal(isSystemAbsence({ status: 'Absent', notes: 'Marked by HR' }), false, 'an absence marked by management is not the system');
});

test('a MAS sees only their own members; oversight roles see everyone', async () => {
  const h = harness();
  h.rows.Employees = [[], ['DPE-0002', 'Maria Santos', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  await h.sync();
  const { ownMembersScope, isOwnAccount } = h.load('lib/member-scope.ts');
  assert.deepEqual(await ownMembersScope({ roleNames: ['MAS'], employeeId: 'DPE-0002', name: 'maria' }), { mas: 'Maria Santos' }, 'the name on the employee record, as on enrollments');
  assert.equal(await ownMembersScope({ roleNames: ['MAS', 'Administrator'], employeeId: 'DPE-0002', name: 'Maria Santos' }), null);
  assert.equal(await ownMembersScope({ roleNames: ['Finance'], employeeId: 'DPE-9', name: 'Fin' }), null);
  assert.equal(isOwnAccount(' maria santos ', 'Maria Santos'), true);
  assert.equal(isOwnAccount('Jose Cruz', 'Maria Santos'), false);
  assert.equal(isOwnAccount('', (await ownMembersScope({ roleNames: ['MAS'], employeeId: 'NOBODY', name: '' })).mas), false, 'no name matches nothing');
});

test('an Entry Clerk report counts only what that clerk encoded, grouped like the paper report', async () => {
  const h = harness();
  const collection = (id, encoder, encodedAt, amount, share, fidelity = '') => { const row = Array(41).fill(''); Object.assign(row, { 0: id, 5: 'DP-1', 6: 'AGDAO', 7: 'Maria', 8: `OR-${id}`, 9: encodedAt.slice(0, 10), 10: amount, 19: 'Posted', 20: encodedAt, 22: encoder, 23: 'Clerk', 24: encodedAt, 26: share, 28: 'Outstanding', 31: 'Maria', 37: fidelity }); return row; };
  h.rows.Collections = [[],
    collection('COL-1', 'DPE-7', '2026-06-15T02:00:00.000Z', 350, 300, 20),
    collection('COL-2', 'DPE-7', '2026-06-16T02:00:00.000Z', 700, 600),
    collection('COL-3', 'DPE-9', '2026-06-16T02:00:00.000Z', 999, 999),
  ];
  h.rows.Collections[2][35] = 50; // a ₱50 penalty on COL-2, collected with the batch
  const sale = Array(44).fill(''); Object.assign(sale, { 0: 'SAL-1', 1: '2026-06-15T03:00:00.000Z', 2: 'AGDAO', 3: 'Maria', 21: 'DP-1', 26: 500, 30: '2026-06-15', 32: 'DPE-7', 33: 'Clerk', 34: '2026-06-15T03:00:00.000Z', 35: 'Outstanding', 41: 450 });
  h.rows.Sales = [[], sale];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program']];
  const expense = Array(21).fill(''); Object.assign(expense, { 0: 'EXP-1', 1: '2026-06-16', 2: 'Fare', 4: 100, 11: 'Posted', 18: 'DPE-7' });
  h.rows.Expenses = [[], expense];
  await h.sync();
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const { weekOfMonth } = h.load('lib/report-week.ts');
  // Weeks run Monday to Sunday within the month (owner, October 30, 2026): week 1 starts on the 1st, the last ends on the month's last day.
  assert.deepEqual(['2026-10-01', '2026-10-04', '2026-10-05', '2026-10-12', '2026-10-31', '2026-09-30', '2026-06-01', '2026-06-15', '2026-11-30'].map(weekOfMonth), [1, 1, 2, 3, 5, 5, 1, 3, 6]);
  const { periodSpan } = h.load('lib/daily-audit.ts');
  assert.deepEqual(['2026-10-01', '2026-10-04', '2026-10-07', '2026-10-28', '2026-09-29', '2026-06-17'].map((day) => periodSpan('weekly', day)), [
    { start: '2026-10-01', end: '2026-10-04' }, { start: '2026-10-01', end: '2026-10-04' }, { start: '2026-10-05', end: '2026-10-11' },
    { start: '2026-10-26', end: '2026-10-31' }, { start: '2026-09-28', end: '2026-09-30' }, { start: '2026-06-15', end: '2026-06-21' },
  ], 'the first week of October starts October 1; no week crosses into another month');
  const first = await buildClerkReport('weekly', '2026-10-02', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.deepEqual([first.from, first.to, first.dateLine, first.summaryLabel], ['2026-10-01', '2026-10-04', 'WEEK 1 OCTOBER 1-4, 2026', '1ST WEEKLY REPORT']);
  const report = await buildClerkReport('weekly', '2026-06-17', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.equal(report.reportName, 'WEEKLY REPORT');
  assert.equal(report.dateLine, 'WEEK 3 JUNE 15-21, 2026');
  assert.equal(report.summaryLabel, '3RD WEEKLY REPORT');
  assert.deepEqual(report.collection.rows.map((row) => [row.label, row.accounts, row.gross, row.incentives, row.net, row.fidelity, row.penalty]), [['Jun 15, 2026', 1, 350, 50, 300, 20, 0], ['Jun 16, 2026', 1, 700, 100, 600, 0, 50]], 'by date; the other clerk\'s COL-3 is not counted');
  assert.deepEqual([report.newSales.total.accounts, report.newSales.total.gross, report.newSales.total.incentives], [1, 500, 50]);
  assert.deepEqual(report.cash, { cashBeg: 0, cashBegEdit: null, salesNet: 450, collectionNet: 900, fidelity: 20, penalty: 50, turnoverShortOver: 0, turnoverSettled: 0, wholeAmountAdded: 0, pendingCash: 0, pendingTyped: 0, pendingReceived: 0, pendingEncoded: 0, pendingClosed: 0, pendingStill: 0, totalCashIn: 1420, deceasedFullPayment: 0, deceasedFullPaymentNonCash: 0, salaryDeduction: 0, carries: false, carriedFrom: [], openingMissing: false, nonCashNet: 0, nonCashRecorded: 0, fidelityNonCash: 0, penaltyNonCash: 0, handoverNonCash: 0, turnoverNonCash: 0, pendingBank: 0, pendingBankStill: 0, totalNet: 1420, expenses: 100, forwardedToBank: 0, turnedOverToFinance: 0, totalCashOut: 100, remainingCashOnHand: 1320, totals: 1420 }, 'the penalty is cash in');
  assert.deepEqual(report.masSummary.rows.map((row) => [row.name, row.sales.accounts, row.collections.accounts, row.collections.gross]), [['Maria', 1, 2, 1050]]);
  // Cash Beg is typed case by case (owner, October 13, 2026): the next week does not carry what was left.
  const next = await buildClerkReport('weekly', '2026-06-24', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.equal(next.cash.cashBeg, 0, 'nothing is carried from the week before');
  assert.equal(next.cash.remainingCashOnHand, 0);
  assert.equal(report.checks.withPhoto, 0);
  const daily = await buildClerkReport('daily', '2026-06-15', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.deepEqual(daily.collection.rows.map((row) => row.label), ['Maria'], 'a day is grouped by MAS');
});

test('receipt photos must be small compressed images and may cover several entries', async () => {
  const h = harness();
  const { saveReceiptPhoto, MAX_PHOTO_BYTES } = h.load('lib/receipt-photos.ts');
  await assert.rejects(() => h.load('lib/encoder-context.ts').runAsSystem(() => saveReceiptPhoto({ entryIds: ['COL-1'], dataUrl: 'data:image/png;base64,AAAA', width: 10, height: 10 })), /WebP or JPEG/);
  const big = 'A'.repeat(Math.ceil((MAX_PHOTO_BYTES + 1000) * 4 / 3));
  await assert.rejects(() => h.load('lib/encoder-context.ts').runAsSystem(() => saveReceiptPhoto({ entryIds: ['COL-1'], dataUrl: `data:image/webp;base64,${big}`, width: 10, height: 10 })), /limit is 80 KB/);
  const data = 'A'.repeat(60000);
  const saved = await h.load('lib/encoder-context.ts').runAsSystem(() => saveReceiptPhoto({ entryIds: ['COL-1', 'COL-2', 'COL-1'], dataUrl: `data:image/webp;base64,${data}`, width: 800, height: 1000 }));
  assert.deepEqual(saved.entryIds, ['COL-1', 'COL-2']);
  // The file goes to storage; the database row records which entries it covers and where the file is.
  const [row] = await query('select entry_ids, storage_path, photo_data_1 from receipt_photos');
  assert.equal(row.entry_ids, 'COL-1,COL-2');
  assert.equal(row.photo_data_1, null, 'no image data in the database');
  assert.ok(globalThis.dayongTestStorage.has(row.storage_path));
  const viewed = await h.load('lib/receipt-photos.ts').getReceiptPhoto(saved.photoId);
  assert.equal(viewed.dataUrl, `data:image/webp;base64,${data}`, 'viewing returns the same image');
});

test('an expense on the report keeps its receipt photos, and only compressed photos are accepted', async () => {
  const h = harness();
  const expense = Array(21).fill(''); Object.assign(expense, { 0: 'EXP-1', 1: '2026-06-16', 2: 'Fare', 4: 100, 11: 'Posted', 18: 'DPE-7', 20: '2026-06-16T02:00:00.000Z' });
  h.rows.Expenses = [[], expense];
  await h.sync();
  const { expensePhotosFrom, saveExpensePhotos, expensePhotoIds, MAX_EXPENSE_PHOTOS } = h.load('lib/receipt-photos.ts');
  assert.deepEqual(expensePhotosFrom(undefined), [], 'none sent: the route then asks for one');
  assert.throws(() => expensePhotosFrom([{ dataUrl: 'data:image/png;base64,AAAA' }]), /WebP or JPEG/);
  const photo = { dataUrl: `data:image/jpeg;base64,${'A'.repeat(4000)}`, width: 600, height: 800 };
  assert.throws(() => expensePhotosFrom(Array(MAX_EXPENSE_PHOTOS + 1).fill(photo)), /at most 10/);
  // The report and the Expenses page both save through createExpense: no photo, no expense.
  const { createExpense } = h.load('lib/finance-data.ts');
  await assert.rejects(() => h.load('lib/encoder-context.ts').runAsSystem(() => createExpense({ date: '2026-06-16', category: 'Transportation', amount: 50, receiptNumber: 'OR-1', description: 'Fare', approvedBy: 'VP Finance', branch: 'AGDAO' })), /Attach a photo of the receipt/);
  await h.load('lib/encoder-context.ts').runAsSystem(() => saveExpensePhotos('EXP-1', expensePhotosFrom([photo, photo])));
  const ids = (await expensePhotoIds()).get('EXP-1');
  assert.equal(ids.length, 2, 'every photo is kept with the expense');
  const report = await h.load('lib/clerk-report.ts').buildClerkReport('daily', '2026-06-16', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.deepEqual(report.expenses.map((item) => item.photoIds), [ids], 'the report lists them for viewing');
});

test('from December 1, 2026 the cash is carried from a confirmed cash count: daily, weekly and monthly agree; bank and e-wallet are not cash; pending is not carried', async () => {
  const h = harness();
  const row = (id, day, amount, remittance, method) => { const item = Array(41).fill(''); Object.assign(item, { 0: id, 5: 'DP-1', 6: 'AGDAO', 7: 'Maria', 9: day, 10: amount, 19: 'Posted', 20: `${day}T02:00:00.000Z`, 22: 'DPE-7', 24: `${day}T02:00:00.000Z`, 26: remittance, 28: 'Outstanding', 31: 'Maria', 33: method }); return item; };
  h.rows.Collections = [[], row('COL-1', '2026-12-01', 1000, 900, 'Cash'), row('COL-2', '2026-12-01', 500, 450, 'GCash'), row('COL-3', '2026-12-02', 1000, 900, 'Cash')];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
  await h.sync();
  await seedDeposits([
    ['DEP-1', '2026-12-01', 'DPE-7', 'Clerk', 'AGDAO', 'DSRDPI', 300, 'RCBC', '', 'Ref 1234567', 'Posted', '', ''],
    ['DEP-2', '2026-12-01', 'DPE-7', 'Clerk', 'AGDAO', 'Finance Officer', 200, 'Turned over to Finance', '', '', 'Posted', '', ''],
    ['DEP-3', '2026-12-01', 'DPE-7', 'Clerk', 'AGDAO', 'GCash', 450, 'GCash', '', 'Ref 7654321', 'Posted', '', ''],
  ]);
  await query(`update bank_deposits set non_cash = true where deposit_id = 'DEP-3'`);
  // Fidelity and penalty with the GCash batch came with the transfer, not as cash (owner, December 2, 2026).
  await query(`update collections set fidelity_amount = 30, penalty_amount = 10 where collection_id = 'COL-2'`);
  await seedNotes([['DPE-7|daily|2026-12-01|agdao', 'DPE-7', 'daily', '2026-12-01', 120, '', '', '', '', '']]);
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const { recordCashCount, decideCashCount } = h.load('lib/cash-position.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const clerk = { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' };
  const report = (kind, day) => buildClerkReport(kind, day, clerk, 'AGDAO');

  // No confirmed count yet: the typed Cash Beg (none) is used and the report says so.
  const before = await report('daily', '2026-12-01');
  assert.deepEqual([before.cash.carries, before.cash.openingMissing, before.cash.cashBeg], [true, true, 0]);
  await assert.rejects(() => runAsSystem(() => recordCashCount({ employeeId: 'DPE-7', name: 'Clerk' }, { branch: 'AGDAO', date: '2026-11-30', amount: 1000 }, '2026-12-05')), /from 2026-12-01/);
  await assert.rejects(() => runAsSystem(() => recordCashCount({ employeeId: 'DPE-7', name: 'Clerk' }, { branch: 'AGDAO', date: '2026-12-01', amount: 1000, denominations: '500x1' }, '2026-12-01')), /adds up to/);
  await assert.rejects(() => runAsSystem(() => recordCashCount({ employeeId: 'DPE-7', name: 'Clerk' }, { branch: 'AGDAO', date: '2026-12-01', amount: 1000 }, '2026-12-02')), /start of today/, 'only today (owner, December 3, 2026)');
  const { id } = await runAsSystem(() => recordCashCount({ employeeId: 'DPE-7', name: 'Clerk' }, { branch: 'AGDAO', date: '2026-12-01', amount: 1000, denominations: '500x2' }, '2026-12-01'));
  assert.equal((await report('daily', '2026-12-01')).cash.openingMissing, true, 'a pending count is not used');
  await assert.rejects(() => runAsSystem(() => decideCashCount(id, 'confirm', '', { employeeId: 'DPE-7', name: 'Clerk', isAdmin: false })), /Another person confirms/);
  await runAsSystem(() => decideCashCount(id, 'confirm', '', { employeeId: 'FIN-1', name: 'Finance', isAdmin: false }));

  // Dec 1: starts with the 1,000 counted; the GCash collection and its non-cash record are shown, not counted.
  const day1 = await report('daily', '2026-12-01');
  assert.deepEqual([day1.cash.cashBeg, day1.cash.collectionNet, day1.cash.nonCashNet, day1.cash.pendingCash, day1.cash.forwardedToBank, day1.cash.turnedOverToFinance, day1.cash.nonCashRecorded, day1.cash.remainingCashOnHand],
    [1000, 900, 490, 120, 300, 200, 450, 1520], 'opening 1,000 + 900 cash + 120 pending − 300 bank − 200 Finance; GCash 450 + Fidelity 30 + penalty 10 not cash');
  assert.deepEqual([day1.cash.fidelity, day1.cash.penalty, day1.cash.fidelityNonCash, day1.cash.penaltyNonCash], [0, 0, 30, 10], 'not in the Fidelity Bond and Penalty lines');
  assert.match(day1.fidelityReceived[0].status, /GCash, not cash/);
  assert.equal(day1.cash.totalNet, 1510, 'Total net, every inflow (owner, December 2, 2026): 900 cash + 120 cash received not yet recorded + 450 GCash + 30 Fidelity + 10 penalty by GCash, shown, not counted in cash');
  // Dec 2: starts with what was left on Dec 1 without the pending cash (encoded later, counted then).
  const day2 = await report('daily', '2026-12-02');
  assert.deepEqual([day2.cash.cashBeg, day2.cash.remainingCashOnHand], [1400, 2300]);
  // The week, the month and the last day of the month end on the same cash.
  assert.equal((await report('weekly', '2026-12-02')).cash.remainingCashOnHand, 2300, 'week of Dec 1–6');
  const month = await report('monthly', '2026-12-15');
  assert.deepEqual([month.cash.cashBeg, month.cash.remainingCashOnHand], [1000, 2300], 'December: from the count');
  assert.equal((await report('daily', '2026-12-31')).cash.cashBeg, 2300, 'Dec 31 starts with the month\'s cash');
  // A later count of a different amount becomes the new starting point once confirmed.
  const second = await runAsSystem(() => recordCashCount({ employeeId: 'DPE-7', name: 'Clerk' }, { branch: 'AGDAO', date: '2026-12-03', amount: 2250, note: 'Short 50' }, '2026-12-03'));
  await runAsSystem(() => decideCashCount(second.id, 'confirm', 'Short 50, MAS to pay', { employeeId: 'FIN-1', name: 'Finance', isAdmin: false }));
  assert.equal((await report('daily', '2026-12-03')).cash.cashBeg, 2250);
  // Finance sees each pending count with what the system expected that day; a clerk cannot open the list.
  const third = await runAsSystem(() => recordCashCount({ employeeId: 'DPE-7', name: 'Clerk' }, { branch: 'AGDAO', date: '2026-12-04', amount: 2000 }, '2026-12-04'));
  const countsRoute = h.load('app/api/cash-counts/route.ts');
  h.setUser({ userId: 'USR-7', employeeId: 'DPE-7', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await countsRoute.GET()).status, 403);
  h.setUser({ userId: 'USR-F', employeeId: 'FIN-1', name: 'Finance', roleNames: ['Finance'], permissions: {} });
  const listed = await (await countsRoute.GET()).json();
  assert.deepEqual(listed.counts.filter((item) => item.status === 'Pending').map((item) => [item.id, item.amount, item.expected]), [[third.id, 2000, 2250]], 'expected from the Dec 3 count');
  const rejected = await countsRoute.PATCH(request({ id: third.id, decision: 'reject', note: 'Count again with the branch head' }));
  assert.equal(rejected.status, 200, JSON.stringify(await rejected.clone().json()));
  // Paid by (owner, December 2, 2026): the GCash batch's Fidelity handed in cash is cash; the penalty stays GCash.
  await query(`update collections set fidelity_paid_by = 'Cash' where collection_id = 'COL-2'`);
  const paidDay1 = await report('daily', '2026-12-01');
  assert.deepEqual([paidDay1.cash.fidelity, paidDay1.cash.fidelityNonCash, paidDay1.cash.penaltyNonCash, paidDay1.cash.nonCashNet, paidDay1.cash.remainingCashOnHand], [30, 0, 10, 460, 1550]);
  assert.equal(paidDay1.fidelityReceived[0].status, 'With the batch');
  assert.equal((await report('daily', '2026-12-02')).cash.cashBeg, 1430, 'the cash Fidelity is carried');
  await query(`update collections set fidelity_paid_by = null where collection_id = 'COL-2'`);
  // A non-cash record cannot be dated before December 1.
  await assert.rejects(() => runAsSystem(() => h.load('lib/clerk-cash.ts').addDeposit({ date: '2026-11-30', amount: 10, bankAccount: 'GCash', transferType: 'GCash', remarks: 'Ref 1111111', nonCash: true }, { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' })), /before 2026-12-01/);
});

test('money in a handover for entries still to be encoded counts once: pending cash takes it off the over, before or after the handover closes (December 3, 2026)', async () => {
  const h = harness();
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-BANK', 'Bank Transfer', false, true, 'active']];
  await h.sync();
  const pendingCash = h.load('lib/pending-cash.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const sys = (work) => runAsSystem(work);
  const clerk = { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' };
  const by = { employeeId: 'DPE-7', isAdmin: false };
  // After: the handover closed with an over of 500 on its batch's slip (cash received 1,500 for 1,000).
  await seed('remittances', [{ remittance_id: 'REM-1', remittance_type: 'Collections', status: 'Discrepancy', gross_collection: 1000, total_remittance: 1500, difference: 500, branch: 'AGDAO', mas: 'Maria', date_remitted: '2026-12-02' }]);
  await seed('turnover_variances', [{ variance_id: 'TOV-1', kind: 'Collections', entry_ids: ['COL-1'], branch: 'AGDAO', mas: 'Maria', accountable_employee_id: 'MAS-1', date_remitted: '2026-12-02', control_total: 1500, system_total: 1000, difference: 500, status: 'Open', remittance_id: 'REM-1', note: 'Handover CLR-1: over', encoded_by_employee_id: 'DPE-7', encoded_by_name: 'Clerk', encoded_at: '2026-12-02T03:00:00.000Z' }]);
  const variance = async () => (await query("select control_total::float8 as control, difference::float8 as difference, status, settlement from turnover_variances where variance_id = 'TOV-1'"))[0];
  const slip = async () => (await query("select total_remittance::float8 as actual, difference::float8 as difference, status from remittances where remittance_id = 'REM-1'"))[0];
  const add = (amount, mas = 'MAS-1') => sys(() => pendingCash.addPendingCash({ masEmployeeId: mas, masName: 'Maria', amount, kind: 'Collections', date: '2026-12-02' }, clerk, '2026-12-03'));
  assert.equal((await add(100, 'MAS-2')).absorbed, 0, 'another MAS keeps its over');
  const first = await add(300);
  assert.equal(first.absorbed, 300);
  assert.deepEqual(await variance(), { control: 1200, difference: 200, status: 'Open', settlement: null });
  assert.deepEqual(await slip(), { actual: 1200, difference: 200, status: 'Discrepancy' });
  const second = await add(400);
  assert.equal(second.absorbed, 200, 'only what is left of the over');
  assert.deepEqual(await variance(), { control: 1000, difference: 0, status: 'Resolved', settlement: 'Pending cash recorded' });
  assert.deepEqual(await slip(), { actual: 1000, difference: 0, status: 'Pending Approval' });
  const turnover = await h.load('lib/turnover-variance.ts').clerkTurnover('DPE-7', '2026-12-02', '2026-12-02');
  assert.equal(turnover.shortOver, 0, 'the over no longer counts as cash: the pending cash does');
  await assert.rejects(() => sys(() => pendingCash.voidPendingCash(first.id, 'by mistake', by)), /taken off the over TOV-1/);
  await assert.rejects(() => sys(() => pendingCash.editPendingCash(second.id, { masEmployeeId: 'MAS-1', masName: 'Maria', amount: 50 }, by)), /taken off the over TOV-1/);

  // Before: pending cash recorded while the handover is open is left out of its over when the last batch closes it.
  await seed('employees', [{ employee_id: 'MAS-3', full_name: 'Ana' }, { employee_id: 'DPE-7', full_name: 'Clerk' }]);
  await seedAccount({ enrollment: 'ENR-9', member: 'MEM-9', memberNumber: 'PH-9', branch: 'AGDAO', mas: 'Ana' });
  await query("insert into clearings (clearing_id, branch, employee_id, employee_name, cleared_at, cleared_date, amount, status, covers, handover_lines) values ('CLR-2', 'AGDAO', 'MAS-3', 'Ana', '2026-12-03T02:00:00.000Z', '2026-12-03', 900, 'Open', 'Collections', $1)", [JSON.stringify([{ method: 'Cash', cash: true, amount: 900, reference: '' }])]);
  const early = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-3', masName: 'Ana', amount: 250, kind: 'Collections', date: '2026-12-03' }, clerk, '2026-12-03'));
  assert.equal(early.absorbed, 0, 'no over recorded yet');
  // The batch saved under it needs 600: received 900, 250 to be encoded, so the over is 50.
  await seed('collections', [{ collection_id: 'COL-9', collection_batch_id: 'CBT-9', enrollment_id: 'ENR-9', member_id: 'MEM-9', member_number: 'PH-9', program_id: 'DP-1', status: 'Posted', clearing_id: 'CLR-2', remittance_amount: 600, amount_collected: 600 }]);
  // Closed inside the clerk's own batch save, as the clerk.
  const asClerk = harness({ userId: 'USR-7', employeeId: 'DPE-7', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  const settled = await (await asClerk.load('lib/encoder-context.ts').withEncoder(async () => Response.json(await asClerk.load('lib/db.ts').inTransaction(() => asClerk.load('lib/mas-handover.ts').settleHandover({ clearingId: 'CLR-2', kind: 'Collections', entryIds: ['COL-9'], batchTotal: 600, branch: 'AGDAO', mas: 'Ana', accountableEmployeeId: 'MAS-3', dateRemitted: '2026-12-03' }))))(request({}))).json();
  assert.equal(settled.variance.difference, 50);
  const [recorded] = await query("select difference::float8 as difference, note from turnover_variances where variance_id = $1", [settled.variance.id]);
  assert.match(recorded.note, new RegExp(`Pending cash ${early.id} recorded: −₱250\\.00`));
  await assert.rejects(() => sys(() => pendingCash.voidPendingCash(early.id, 'by mistake', by)), /taken off the over/);

  // A handover paid all by bank: its batches make no record of their own, so closing it records each line as their
  // non-cash record, with no handover link (nothing comes off the cash) (December 3, 2026).
  await query("insert into clearings (clearing_id, branch, employee_id, employee_name, cleared_at, cleared_date, amount, status, covers, handover_lines) values ('CLR-3', 'AGDAO', 'MAS-3', 'Ana', '2026-12-03T03:00:00.000Z', '2026-12-03', 700, 'Open', 'Collections', $1)", [JSON.stringify([{ method: 'Bank Transfer', cash: false, amount: 700, reference: '777' }])]);
  await seed('members', [{ member_id: 'MEM-10', member_number: 'PH-10', surname: 'Cruz', first_name: 'Ben' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-10', member_id: 'MEM-10', member_number: 'PH-10', program_id: 'DP-1', branch: 'AGDAO', mas: 'Ana', status: 'Active' }]);
  await seed('collections', [{ collection_id: 'COL-10', collection_batch_id: 'CBT-10', enrollment_id: 'ENR-10', member_id: 'MEM-10', member_number: 'PH-10', program_id: 'DP-1', status: 'Posted', clearing_id: 'CLR-3', remittance_amount: 700, amount_collected: 700, remittance_method: 'Bank Transfer' }]);
  await (await asClerk.load('lib/encoder-context.ts').withEncoder(async () => Response.json(await asClerk.load('lib/db.ts').inTransaction(() => asClerk.load('lib/mas-handover.ts').settleHandover({ clearingId: 'CLR-3', kind: 'Collections', entryIds: ['COL-10'], batchTotal: 700, branch: 'AGDAO', mas: 'Ana', accountableEmployeeId: 'MAS-3', dateRemitted: '2026-12-03' }))))(request({}))).json();
  const records = await query("select amount::float8 as amount, non_cash, handover_clearing_id, transfer_type, mas, remarks from bank_deposits where remarks like '%CBT-10%'");
  assert.deepEqual(records.map((item) => [item.amount, item.non_cash, item.handover_clearing_id, item.transfer_type, item.mas]), [[700, true, null, 'Bank Transfer', 'Ana']]);
  assert.match(records[0].remarks, /^Ref 777 · Collections CBT-10/);

  // An over on a bank batch is money in the bank: not cash, and pending cash is not taken off it (December 3, 2026).
  await seed('collections', [{ collection_id: 'COL-11', collection_batch_id: 'CBT-11', enrollment_id: 'ENR-10', member_id: 'MEM-10', member_number: 'PH-10', program_id: 'DP-1', status: 'Posted', remittance_amount: 1466, amount_collected: 1466, remittance_method: 'Bank Transfer' }]);
  await seed('turnover_variances', [{ variance_id: 'TOV-B', kind: 'Collections', entry_ids: ['COL-11'], branch: 'AGDAO', mas: 'Ana', accountable_employee_id: 'MAS-3', date_remitted: '2026-12-04', control_total: 1686, system_total: 1466, difference: 220, status: 'Open', note: 'Handover CLR-4: over', encoded_by_employee_id: 'DPE-7', encoded_by_name: 'Clerk', encoded_at: '2026-12-04T03:00:00.000Z' }]);
  const day4 = await h.load('lib/turnover-variance.ts').clerkTurnover('DPE-7', '2026-12-04', '2026-12-04');
  assert.deepEqual([day4.shortOver, day4.nonCashShortOver, day4.encoded[0].nonCash], [0, 220, true]);
  // Nor carried as cash into the next day (December 10, 2026: CABALLERO, JENNY's MINTAL opened at −34 from a bank short).
  const report4 = (await h.load('lib/clerk-report.ts').buildClerkReport('daily', '2026-12-04', { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' }, 'AGDAO')).cash;
  const opens5 = await h.load('lib/clerk-report.ts').cashHeldAtStart('DPE-7', 'AGDAO', '2026-12-05');
  assert.equal(report4.turnoverNonCash, 220);
  assert.equal(opens5.amount, report4.remainingCashOnHand, 'the next day opens with the cash on hand, without the bank over');
  const bankDay = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-3', masName: 'Ana', amount: 220, kind: 'Collections', date: '2026-12-04' }, clerk, '2026-12-04'));
  assert.deepEqual([bankDay.absorbed, bankDay.bankOver], [0, 220]);
  assert.equal((await query("select difference::float8 as d from turnover_variances where variance_id = 'TOV-B'"))[0].d, 220, 'the bank over stays');

  // Pending paid by bank (December 3, 2026): takes the bank over, never cash; in Bank Deposits once.
  await assert.rejects(() => sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-3', masName: 'Ana', amount: 50, date: '2026-12-04', paidBy: 'Bank Transfer' }, clerk, '2026-12-04')), /Enter the Bank Transfer reference no/);
  await assert.rejects(() => sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-3', masName: 'Ana', amount: 50, date: '2026-12-04', paidBy: 'Foo', reference: '1' }, clerk, '2026-12-04')), /not an active remittance method/);
  const bankLine = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-3', masName: 'Ana', amount: 220, kind: 'Collections', date: '2026-12-04', paidBy: 'Bank Transfer', reference: 'R1' }, clerk, '2026-12-04'));
  assert.deepEqual([bankLine.absorbed, bankLine.nonCash], [220, true]);
  assert.deepEqual(await query("select status, settlement from turnover_variances where variance_id = 'TOV-B'"), [{ status: 'Resolved', settlement: 'Pending cash recorded' }]);
  assert.equal((await query('select deposit_id from pending_cash where pending_id = $1', [bankLine.id]))[0].deposit_id, null, 'the handover record already holds it');
  // No over: the line is its own non-cash record, with the bank receipts and not cash.
  const own = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-3', masName: 'Ana', amount: 100, kind: 'Collections', date: '2026-12-05', paidBy: 'Bank Transfer', reference: 'R2' }, clerk, '2026-12-05'));
  const [ownDeposit] = await query("select d.amount::float8 as amount, d.non_cash, d.remarks, d.status from pending_cash p join bank_deposits d on d.deposit_id = p.deposit_id where p.pending_id = $1", [own.id]);
  assert.deepEqual([ownDeposit.amount, ownDeposit.non_cash, ownDeposit.status], [100, true, 'Posted']);
  assert.match(ownDeposit.remarks, new RegExp(`Ref R2 · Pending cash ${own.id}`));
  const day5 = (await h.load('lib/clerk-report.ts').buildClerkReport('daily', '2026-12-05', { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' }, 'AGDAO')).cash;
  assert.deepEqual([day5.pendingCash, day5.pendingBank, day5.pendingBankStill], [0, 100, 320], 'not cash: 100 received that day, 320 still pending with the 220 of Dec 4');
  assert.ok(day5.nonCashNet >= 100, 'with the bank receipts');
  // A bank batch takes bank pending only; a cash batch only cash pending.
  const apply = (cash, id) => sys(() => h.load('lib/db.ts').inTransaction(() => pendingCash.applyPendingCash({ employeeId: 'DPE-7', branch: 'AGDAO', masEmployeeId: 'MAS-3', batch: 'Collections', entryIds: ['COL-X'], applied: [{ id, amount: 50 }], batchTotal: 500, cash, today: '2026-12-05' })));
  await assert.rejects(() => apply(true, own.id), /a cash batch takes only cash pending/);
  assert.equal((await apply(false, own.id)).total, 50);
  assert.deepEqual((await pendingCash.openPendingFor('DPE-7', 'AGDAO', 'MAS-3', 'Collections', false)).map((line) => [line.id, line.left]), [[bankLine.id, 220], [own.id, 50]]);
  // Edited to cash while untouched: its record is voided.
  const spare = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-3', masName: 'Ana', amount: 70, kind: 'Collections', date: '2026-12-05', paidBy: 'Bank Transfer', reference: 'R3' }, clerk, '2026-12-05'));
  const [{ deposit_id: spareDeposit }] = await query('select deposit_id from pending_cash where pending_id = $1', [spare.id]);
  await sys(() => pendingCash.editPendingCash(spare.id, { masEmployeeId: 'MAS-3', masName: 'Ana', amount: 70, kind: 'Collections', paidBy: '' }, by));
  assert.deepEqual([(await query('select status from bank_deposits where deposit_id = $1', [spareDeposit]))[0].status, (await query('select deposit_id from pending_cash where pending_id = $1', [spare.id]))[0].deposit_id], ['Voided', null]);
});

test('pending cash per MAS: in the cash on hand until encoded, in parts or with new cash; the count holds it; closed rest leaves (owner, December 2, 2026)', async () => {
  const h = harness();
  const row = (id, day, amount, remittance) => { const item = Array(41).fill(''); Object.assign(item, { 0: id, 5: 'DP-1', 6: 'AGDAO', 7: 'Maria', 9: day, 10: amount, 19: 'Posted', 20: `${day}T02:00:00.000Z`, 22: 'DPE-7', 24: `${day}T02:00:00.000Z`, 26: remittance, 28: 'Outstanding', 31: 'Maria', 33: 'Cash' }); return item; };
  // Dec 3: one batch of 3,200 (2,000 of the pending cash + 1,200 new); Dec 4: the last 350.
  h.rows.Collections = [[], row('COL-3', '2026-12-03', 3600, 3200), row('COL-4', '2026-12-04', 400, 350)];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await h.sync();
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const { recordCashCount, decideCashCount } = h.load('lib/cash-position.ts');
  const pendingCash = h.load('lib/pending-cash.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const clerk = { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' };
  const by = { employeeId: 'DPE-7', isAdmin: false, name: 'Clerk' };
  const report = (kind, day) => buildClerkReport(kind, day, clerk, 'AGDAO');
  const sys = (work) => runAsSystem(work);
  const count = await sys(() => recordCashCount(clerk, { branch: 'AGDAO', date: '2026-12-01', amount: 1000 }, '2026-12-01'));
  await sys(() => decideCashCount(count.id, 'confirm', '', { employeeId: 'FIN-1', name: 'Finance', isAdmin: false }));

  await assert.rejects(() => sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-1', masName: 'Maria', amount: 100, date: '2026-11-30' }, clerk, '2026-12-05')), /from 2026-12-01/);
  const { id } = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-1', masName: 'Maria', amount: 2350, kind: 'Collections', date: '2026-12-02', note: 'OR 12601-12610' }, clerk, '2026-12-05'));
  // Dec 2: the 2,350 is cash held.
  const day2 = await report('daily', '2026-12-02');
  assert.deepEqual([day2.cash.cashBeg, day2.cash.pendingCash, day2.cash.remainingCashOnHand], [1000, 2350, 3350]);
  assert.deepEqual(day2.pending.map((line) => [line.id, line.status, line.left]), [[id, 'Not encoded', 2350]]);

  // The Dec 3 batch takes 2,000; it cannot take more than is pending, another MAS's, another clerk's, or more than the batch.
  const apply = (input) => sys(() => pendingCash.applyPendingCash({ employeeId: 'DPE-7', branch: 'AGDAO', masEmployeeId: 'MAS-1', batch: 'Collections', entryIds: ['COL-3'], batchTotal: 3200, today: '2026-12-03', ...input }));
  await assert.rejects(() => apply({ applied: [{ id, amount: 2400 }], batchTotal: 5000 }), /Only ₱2350\.00/);
  await assert.rejects(() => apply({ applied: [{ id, amount: 100 }], masEmployeeId: 'MAS-2' }), /not this batch's MAS/);
  await assert.rejects(() => apply({ applied: [{ id, amount: 100 }], employeeId: 'DPE-8' }), /another clerk/);
  await assert.rejects(() => apply({ applied: [{ id, amount: 2000 }], batchTotal: 1500 }), /more than the batch/);
  await assert.rejects(() => apply({ applied: [{ id, amount: 100 }], batch: 'New Sales' }), /for Collections, not New Sales/);
  assert.deepEqual(pendingCash.fillOldestFirst([{ id: 'A', left: 300 }, { id: 'B', left: 500 }], 600), [{ id: 'A', amount: 300 }, { id: 'B', amount: 300 }]);
  assert.equal(pendingCash.pendingCashAsked([{ id, amount: 2000 }, { id: 'X', amount: -5 }]), 2000);
  const used = await apply({ applied: [{ id, amount: 2000 }] });
  assert.equal(used.total, 2000);
  assert.match(used.note, /^Pending cash ₱2000\.00 of PND-/);
  assert.equal((await pendingCash.openPendingFor('DPE-7', 'AGDAO', 'MAS-1', 'Collections'))[0].left, 350);
  assert.deepEqual(await pendingCash.openPendingFor('DPE-7', 'AGDAO', 'MAS-1', 'New Sales'), [], 'a Collections line is not offered to New Sales');
  await assert.rejects(() => sys(() => pendingCash.editPendingCash(id, { masEmployeeId: 'MAS-1', masName: 'Maria', amount: 2500 }, by)), /already encoded or closed/);
  // Dec 3: opening without the pending cash; the entries bring in 3,200; 350 still pending.
  const day3 = await report('daily', '2026-12-03');
  // As cash flow (owner, December 2, 2026): the opening holds the 2,350; the 2,000 encoded is taken off as the entries bring it in.
  assert.deepEqual([day3.cash.cashBeg, day3.cash.collectionNet, day3.cash.pendingEncoded, day3.cash.pendingCash, day3.cash.pendingStill, day3.cash.remainingCashOnHand], [3350, 3200, 2000, -2000, 350, 4550], 'cash held: 1,000 + 2,350 + 1,200 new');
  assert.equal(day3.pending[0].status, 'Partly encoded');
  // Dec 4: the last 350; the line is Encoded and nothing is pending.
  await sys(() => pendingCash.applyPendingCash({ employeeId: 'DPE-7', branch: 'AGDAO', masEmployeeId: 'MAS-1', batch: 'Collections', entryIds: ['COL-4'], batchTotal: 350, applied: [{ id, amount: 350 }], today: '2026-12-04' }));
  const day4 = await report('daily', '2026-12-04');
  assert.deepEqual([day4.cash.cashBeg, day4.cash.pendingCash, day4.cash.pendingStill, day4.cash.remainingCashOnHand], [4550, -350, 0, 4550]);
  assert.equal(day4.pending[0].status, 'Encoded');
  assert.equal((await report('weekly', '2026-12-02')).cash.remainingCashOnHand, 4550, 'the week ends on the same cash');
  // A count on Dec 3 holds the 2,350 still pending then: the carry starts from it as counted.
  const counted = await sys(() => recordCashCount(clerk, { branch: 'AGDAO', date: '2026-12-03', amount: 3350 }, '2026-12-03'));
  await sys(() => decideCashCount(counted.id, 'confirm', '', { employeeId: 'FIN-1', name: 'Finance', isAdmin: false }));
  const recounted = await report('daily', '2026-12-03');
  assert.deepEqual([recounted.cash.cashBeg, recounted.cash.remainingCashOnHand], [3350, 4550]);

  // The rest that will not be encoded is closed: it leaves the cash on hand of the day closed.
  const other = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-1', masName: 'Maria', amount: 500, kind: 'Both', date: '2026-12-04' }, clerk, '2026-12-05'));
  assert.equal((await report('daily', '2026-12-04')).cash.remainingCashOnHand, 5050);
  await assert.rejects(() => sys(() => pendingCash.closePendingCash(other.id, { kind: 'Lost', reason: 'x' }, by, '2026-12-05')), /Choose what happened/);
  await sys(() => pendingCash.closePendingCash(other.id, { kind: 'Returned to the MAS', reason: 'Payment cancelled' }, by, '2026-12-05'));
  const day5 = await report('daily', '2026-12-05');
  assert.deepEqual([day5.cash.cashBeg, day5.cash.pendingClosed, day5.cash.pendingCash, day5.cash.remainingCashOnHand], [5050, 500, -500, 4550]);
  assert.equal(day5.pending.find((line) => line.id === other.id).status, 'Closed');
  // Void only while untouched; entries deleted give their pending cash back.
  const typo = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-1', masName: 'Maria', amount: 50, date: '2026-12-05' }, clerk, '2026-12-05'));
  await assert.rejects(() => sys(() => pendingCash.voidPendingCash(typo.id, 'Typed twice', { employeeId: 'DPE-8', isAdmin: false })), /only pending cash you recorded/);
  await sys(() => pendingCash.voidPendingCash(typo.id, 'Typed twice', by));
  assert.equal((await report('daily', '2026-12-05')).pending.some((line) => line.id === typo.id), false);
  // Recorded after its batch was already encoded (CABALLERO, JENNY, December 2, 2026): Already encoded links it.
  await query(`insert into employees (employee_id, full_name) values ('MAS-1', 'Maria') on conflict do nothing`);
  await query(`update collections set collection_batch_id = 'CBT-' || collection_id, accountable_employee_id = 'MAS-1'`);
  const late = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-1', masName: 'Maria', amount: 300, kind: 'Collections', date: '2026-12-03' }, clerk, '2026-12-05'));
  assert.match(await pendingCash.alreadyEncodedHint(late.id), /already has a batch you encoded on or after 2026-12-03 \(Collections 2026-12-03, ₱1200\.00\)/);
  const batches = await pendingCash.encodedBatchesFor(late.id, by);
  assert.deepEqual(batches.map((batch) => [batch.key, batch.total, batch.linked, batch.free]), [['CBT-COL-3', 3200, 2000, 1200]], 'COL-4 is all linked');
  await assert.rejects(() => sys(() => pendingCash.linkPendingToBatch(late.id, { batchKey: 'CBT-COL-4' }, by)), /already all linked/);
  await assert.rejects(() => sys(() => pendingCash.linkPendingToBatch(late.id, { batchKey: 'CBT-NONE' }, by)), /not one of Maria's batches/);
  await assert.rejects(() => sys(() => pendingCash.linkPendingToBatch(late.id, { batchKey: 'CBT-COL-3', amount: 400 }, by)), /Only ₱300\.00/);
  // Locked by the day of the batch, not the day received (December 10, 2026: BARRIENTOS, RUTCHELYN's Dec 7 line, approved
  // in the audit, encoded in a Dec 10 batch was refused).
  const lockDays = [];
  await assert.rejects(() => sys(() => pendingCash.linkPendingToBatch(late.id, { batchKey: 'CBT-COL-3' }, by, async (day) => { lockDays.push(day); return `Your report for ${day} is approved in the audit and locked.`; })), /is approved in the audit/);
  const linked = await sys(() => pendingCash.linkPendingToBatch(late.id, { batchKey: 'CBT-COL-3' }, by, async (day) => { lockDays.push(day); return ''; }));
  assert.deepEqual(lockDays, ['2026-12-03', '2026-12-03'], 'the batch was encoded on Dec 3');
  assert.deepEqual([linked.amount, linked.encodedOn, linked.left], [300, '2026-12-03', 0]);
  assert.equal((await report('daily', '2026-12-03')).cash.pendingStill, 350, 'encoded the day received: not pending at its end');
  // Without a confirmed count (CABALLERO, JENNY, December 2, 2026): received one day, encoded the next, counted once.
  const noCount = { employeeId: 'DPE-9', name: 'Other', branch: 'AGDAO' };
  await query(`update collections set encoded_by_employee_id = 'DPE-9' where collection_id = 'COL-4'`);
  const held = await sys(() => pendingCash.addPendingCash({ masEmployeeId: 'MAS-1', masName: 'Maria', amount: 350, date: '2026-12-03' }, noCount, '2026-12-05'));
  await sys(() => pendingCash.applyPendingCash({ employeeId: 'DPE-9', branch: 'AGDAO', masEmployeeId: 'MAS-1', batch: 'Collections', entryIds: ['COL-4'], batchTotal: 350, applied: [{ id: held.id, amount: 350 }], today: '2026-12-04' }));
  const [other3, other4] = [await buildClerkReport('daily', '2026-12-03', noCount, 'AGDAO'), await buildClerkReport('daily', '2026-12-04', noCount, 'AGDAO')];
  assert.deepEqual([other3.cash.openingMissing, other3.cash.remainingCashOnHand, other4.cash.cashBeg, other4.cash.collectionNet, other4.cash.remainingCashOnHand], [true, 350, 350, 350, 350], 'without a count the cash is carried (owner, December 3, 2026): the 350 held on the 3rd opens the 4th, encoded that day it is counted once, still held');
  // The Cash Beg typed on December 1 is the starting point; one typed on a later day does not replace the carried cash.
  const { saveCashBeg: typeCashBeg } = h.load('lib/clerk-cash.ts');
  await query(`insert into employees (employee_id, full_name) values ('DPE-9', 'Other') on conflict do nothing`);
  await sys(() => typeCashBeg('DPE-9', 'daily', '2026-12-01', { cashBeg: 500, reason: 'Cash held from November' }, 'AGDAO'));
  await sys(() => typeCashBeg('DPE-9', 'daily', '2026-12-04', { cashBeg: 9999, reason: 'Typed by mistake' }, 'AGDAO'));
  const [start1, again4] = [await buildClerkReport('daily', '2026-12-01', noCount, 'AGDAO'), await buildClerkReport('daily', '2026-12-04', noCount, 'AGDAO')];
  assert.deepEqual([start1.cash.cashBeg, start1.cash.cashBegEdit?.amount, again4.cash.cashBeg, again4.cash.cashBegEdit, again4.cash.remainingCashOnHand], [500, 500, 850, null, 850], 'Dec 1 typed 500 carried; the 9,999 typed on Dec 4 is not used');
  await query(`update collections set encoded_by_employee_id = 'DPE-7' where collection_id = 'COL-4'`);
  await sys(() => pendingCash.releasePendingUses(['COL-4']));
  assert.equal((await pendingCash.openPendingFor('DPE-7', 'AGDAO', 'MAS-1', 'Collections'))[0].left, 350, 'COL-4 deleted: its 350 is pending again');
});

test('bank deposits count as cash out, pending cash counts only in its own report, and Cash Beg is typed per report', async () => {
  const h = harness();
  const collection = Array(41).fill(''); Object.assign(collection, { 0: 'COL-1', 5: 'DP-1', 7: 'Maria', 9: '2026-09-03', 10: 1000, 19: 'Posted', 20: '2026-09-03T02:00:00.000Z', 22: 'DPE-7', 24: '2026-09-03T02:00:00.000Z', 26: 900, 28: 'Outstanding', 31: 'Maria' });
  h.rows.Collections = [[], collection];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program']];
  await h.sync();
  await seedDeposits([
    ['DEP-1', '2026-09-03', 'DPE-7', 'Clerk', 'AGDAO', 'DSRDPI', 700, 'RCBC', 'Maria', '', 'Posted', '', ''],
    ['DEP-2', '2026-09-03', 'DPE-7', 'Clerk', 'AGDAO', 'DSRDPI', 50, 'RCBC', '', '', 'Voided', 'Typed twice', ''],
  ]);
  await seedNotes([['DPE-7|daily|2026-09-03', 'DPE-7', 'daily', '2026-09-03', 120, 'Penalty paid', '', '220 - COH', '', '']]);
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const day = await buildClerkReport('daily', '2026-09-03', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.deepEqual(day.deposits.map((item) => [item.id, item.amount, item.transferType]), [['DEP-1', 700, 'RCBC']], 'a voided deposit is left out');
  assert.deepEqual([day.cash.collectionNet, day.cash.pendingCash, day.cash.totalCashIn, day.cash.forwardedToBank, day.cash.remainingCashOnHand], [900, 120, 1020, 700, 320]);
  assert.equal(day.notes.specificRemarks, 'Penalty paid');
  // Cash handed to Finance at the office in person (owner, November 24, 2026): cash out on its own line, like a deposit.
  const { addDeposit } = h.load('lib/clerk-cash.ts');
  const { runAsSystem: asSystem } = h.load('lib/encoder-context.ts');
  const { FINANCE_TURNOVER } = h.load('lib/cash-turnover.ts');
  await assert.rejects(() => asSystem(() => addDeposit({ date: '2026-09-03', amount: 200, transferType: FINANCE_TURNOVER, bankAccount: '', remarks: '' }, { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' })), /who in Finance received/);
  await asSystem(() => addDeposit({ date: '2026-09-03', amount: 200, transferType: FINANCE_TURNOVER, bankAccount: 'Finance Officer', remarks: '' }, { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' }));
  const withFinance = await buildClerkReport('daily', '2026-09-03', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.deepEqual([withFinance.cash.forwardedToBank, withFinance.cash.turnedOverToFinance, withFinance.cash.totalCashOut, withFinance.cash.remainingCashOnHand], [700, 200, 900, 120], 'no reference number needed; out of the cash on hand');
  assert.deepEqual(withFinance.deposits.map((item) => [item.amount, item.transferType, item.bankAccount]), [[700, 'RCBC', 'DSRDPI'], [200, FINANCE_TURNOVER, 'Finance Officer']]);
  await assert.rejects(() => asSystem(() => addDeposit({ date: '2026-09-03', amount: 50, transferType: 'RCBC', bankAccount: 'DSRDPI', remarks: 'no number' }, { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' })), /need a number/, 'a bank deposit still needs its reference');
  // A bank or e-wallet batch goes to Bank Deposits by itself (owner, November 27, 2026), non-cash, with its MAS and
  // reference, from December 1, 2026 only.
  const { recordBatchTransfer } = h.load('lib/clerk-cash.ts');
  const { withEncoder: encoding } = h.load('lib/encoder-context.ts');
  const transfer = { kind: 'Collections', branch: 'AGDAO', mas: 'Lopez, Ana', method: 'GCash', reference: '7712039', amount: 450, entryIds: ['CBT-1'] };
  const RealDate = Date;
  const at = (iso) => class extends RealDate { constructor(...args) { super(...(args.length ? args : [RealDate.parse(iso)])); } static now() { return RealDate.parse(iso); } };
  const ids = [];
  h.setUser({ userId: 'USR-7', employeeId: 'DPE-7', name: 'Clerk' });
  try {
    globalThis.Date = at('2026-11-30T03:00:00Z');
    await encoding(async () => { ids.push(await recordBatchTransfer(transfer)); return Response.json({}); })(request());
    globalThis.Date = at('2026-12-02T03:00:00Z');
    await encoding(async () => { ids.push(await recordBatchTransfer({ ...transfer, entryIds: ['SALE-1', 'SALE-2'], kind: 'New Sales' })); return Response.json({}); })(request());
    // One transfer for New Sales and Collections, encoded on another day: the same reference is not refused (non-cash).
    globalThis.Date = at('2026-12-03T03:00:00Z');
    await encoding(async () => { ids.push(await recordBatchTransfer({ ...transfer, amount: 300 })); return Response.json({}); })(request());
  } finally { globalThis.Date = RealDate; }
  assert.equal((await query("select count(*)::int as n from bank_deposits where remarks like 'Ref 7712039%'"))[0].n, 2, 'one reference on two batches');
  // A deposit that takes cash out is still held to one reference, one deposit; non-cash records do not block it.
  await asSystem(() => addDeposit({ date: '2026-12-03', amount: 50, transferType: 'RCBC', bankAccount: 'DSRDPI', remarks: 'Ref 7712039' }, { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' }));
  await assert.rejects(() => asSystem(() => addDeposit({ date: '2026-12-04', amount: 50, transferType: 'RCBC', bankAccount: 'DSRDPI', remarks: 'Ref 7712039' }, { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' })), /already recorded on deposit/);
  assert.equal(ids[0], null, 'before December 1 nothing is recorded');
  const [auto] = await query("select deposit_date::text as date, bank_account_name, amount::float8 as amount, transfer_type, mas, remarks, non_cash from bank_deposits where deposit_id = '" + ids[1] + "'");
  assert.deepEqual(auto, { date: '2026-12-02', bank_account_name: 'GCash', amount: 450, transfer_type: 'GCash', mas: 'Lopez, Ana', remarks: 'Ref 7712039 · New Sales SALE-1 +1', non_cash: true });
  const [handover] = (await query("select deposit_id from bank_deposits where transfer_type = '" + FINANCE_TURNOVER + "'"));
  // Finance confirms the amount before the audit is saved (owner, November 27, 2026).
  const cashFns = h.load('lib/clerk-cash.ts');
  const waiting = await cashFns.unconfirmedFinanceRemittances('DPE-7', '2026-09-03', '2026-09-03');
  assert.deepEqual(waiting.map((item) => [item.id, item.financeStatus]), [[handover.deposit_id, 'Pending']]);
  assert.match(cashFns.unconfirmedFinanceProblem(waiting), /Finance has not confirmed the cash remitted to Finance.*waiting for Finance/);
  const finance = (work) => encoding(async () => Response.json(await work()))(request());
  h.setUser({ userId: 'USR-7', employeeId: 'DPE-7', name: 'Clerk' });
  assert.match(await (await finance(() => cashFns.decideFinanceRemittance(handover.deposit_id, 'confirm', '', { employeeId: 'DPE-7', isAdmin: false }).catch((error) => ({ error: error.message })))).text(), /Another person confirms/);
  h.setUser({ userId: 'USR-1', employeeId: 'DPE-0001', name: 'Finance' });
  assert.match(await (await finance(() => cashFns.decideFinanceRemittance(handover.deposit_id, 'reject', '', { employeeId: 'DPE-0001', isAdmin: false }).catch((error) => ({ error: error.message })))).text(), /Say why/);
  await finance(() => cashFns.decideFinanceRemittance(handover.deposit_id, 'reject', 'Received 150 only', { employeeId: 'DPE-0001', isAdmin: false }));
  assert.match(cashFns.unconfirmedFinanceProblem(await cashFns.unconfirmedFinanceRemittances('DPE-7', '2026-09-03', '2026-09-03')), /rejected: Received 150 only/, 'a rejected one still holds the audit');
  // The clerk corrects the amount: it goes back to Finance, who confirms it.
  await asSystem(() => cashFns.editDeposit(handover.deposit_id, { date: '2026-09-03', amount: 150, transferType: FINANCE_TURNOVER, bankAccount: 'Finance Officer', remarks: '' }, { employeeId: 'DPE-7', isAdmin: false }));
  assert.equal((await cashFns.unconfirmedFinanceRemittances('DPE-7', '2026-09-03', '2026-09-03'))[0].financeStatus, 'Pending');
  await finance(() => cashFns.decideFinanceRemittance(handover.deposit_id, 'confirm', '', { employeeId: 'DPE-0001', isAdmin: false }));
  assert.deepEqual(await cashFns.unconfirmedFinanceRemittances('DPE-7', '2026-09-03', '2026-09-03'), [], 'confirmed: the audit can be saved');
  assert.equal((await cashFns.listFinanceRemittances()).find((item) => item.id === handover.deposit_id).financeDecidedBy, 'Finance');
  await asSystem(() => h.load('lib/clerk-cash.ts').voidDeposit(handover.deposit_id, 'Test handover', { employeeId: 'DPE-7', isAdmin: false }));
  const nextDay = await buildClerkReport('daily', '2026-09-04', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.equal(nextDay.cash.cashBeg, 0, 'the 200 left the day before is not carried: Cash Beg is typed, case by case');

  // Cash Beg is the cash received, case by case (owner, October 13, 2026): the clerk types it for a report, with its
  // reason; it belongs to that report only, and without one Cash Beg is zero.
  const { saveCashBeg } = h.load('lib/clerk-cash.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  await assert.rejects(() => runAsSystem(() => saveCashBeg('DPE-7', 'daily', '2026-09-04', { cashBeg: 1000, reason: '' })), /reason for the Cash Beg/);
  await assert.rejects(() => runAsSystem(() => saveCashBeg('DPE-7', 'daily', '2026-09-04', { cashBeg: -5, reason: 'Counted cash' })), /zero or a positive/);
  await runAsSystem(() => saveCashBeg('DPE-7', 'daily', '2026-09-04', { cashBeg: 1000, reason: 'Counted cash on hand' }));
  // Saved twice at once: still one row for that day.
  await Promise.all([runAsSystem(() => saveCashBeg('DPE-7', 'daily', '2026-09-04', { cashBeg: 1000, reason: 'Counted cash on hand' })), runAsSystem(() => saveCashBeg('DPE-7', 'daily', '2026-09-04', { cashBeg: 1000, reason: 'Counted cash on hand' }))]);
  const savedRows = await query("select note_key, employee_id, period_kind, period_start::text as start, cash_beg::float8 as cash_beg, cash_beg_reason from report_notes where note_key like 'DPE-7|daily|2026-09-04%'");
  assert.deepEqual(savedRows.map((row) => Object.values(row)), [['DPE-7|daily|2026-09-04', 'DPE-7', 'daily', '2026-09-04', 1000, 'Counted cash on hand']], 'one notes row for that day');
  const typed = await buildClerkReport('daily', '2026-09-04', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.equal(typed.cash.cashBeg, 1000);
  assert.equal(typed.cash.cashBegEdit.reason, 'Counted cash on hand');
  assert.equal(typed.cash.remainingCashOnHand, 1000);
  assert.equal(typed.notes.specificRemarks, '', 'the notes of that day are untouched');
  const later = await buildClerkReport('daily', '2026-09-07', { employeeId: 'DPE-7', name: 'Clerk' });
  assert.equal(later.cash.cashBeg, 0, 'a typed Cash Beg does not carry into later reports');
  assert.equal((await buildClerkReport('monthly', '2026-09-04', { employeeId: 'DPE-7', name: 'Clerk' })).cash.cashBegEdit, null, 'nor into another kind of report');
  assert.equal((await buildClerkReport('daily', '2026-09-03', { employeeId: 'DPE-7', name: 'Clerk' })).cash.cashBeg, 0, 'earlier reports are not affected');
  // Blank clears it (zero): only columns K-N of that row are cleared, the notes stay.
  await runAsSystem(() => saveCashBeg('DPE-7', 'daily', '2026-09-04', { cashBeg: '' }));
  assert.deepEqual(await query("select cash_beg, cash_beg_reason from report_notes where note_key = 'DPE-7|daily|2026-09-04'"), [{ cash_beg: null, cash_beg_reason: null }]);
  // Notes typed afterwards keep the same row.
  await runAsSystem(() => h.load('lib/clerk-cash.ts').saveReportNotes('DPE-7', 'daily', '2026-09-04', { pendingCash: 50, specificRemarks: 'Late receipt' }));
  assert.deepEqual(await query("select pending_cash::float8 as pending, specific_remarks from report_notes where note_key like 'DPE-7|daily|2026-09-04%'"), [{ pending: 50, specific_remarks: 'Late receipt' }]);
  assert.equal((await buildClerkReport('daily', '2026-09-04', { employeeId: 'DPE-7', name: 'Clerk' })).cash.cashBeg, 0);
});

test('changing an Employee ID rewrites every Employee ID column and refuses an ID already in use', async () => {
  const h = harness();
  // In the database: the employees, collections they are accountable for or encoded, and a report note keyed by the ID.
  await seed('employees', [{ employee_id: 'LEG-2026-0001', full_name: 'Solon, K.' }, { employee_id: 'MD-2026-0009', full_name: 'Other' }]);
  await seedAccount();
  const collection = (id, or, encoder, accountable) => ({ collection_id: id, collection_batch_id: 'CBT-1', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: or, amount_collected: 100, status: 'Posted', encoded_by_employee_id: encoder, accountable_employee_id: accountable });
  await seed('collections', [collection('COL-1', 'OR-1', 'MD-2026-0009', 'LEG-2026-0001'), collection('COL-2', 'OR-2', 'LEG-2026-0001', 'LEG-2026-0001'), collection('COL-3', 'OR-3', 'MD-2026-0009', 'MD-2026-0009')]);
  await seed('report_notes', [{ note_key: 'LEG-2026-0001|daily|2026-10-01', employee_id: 'LEG-2026-0001' }, { note_key: 'MD-2026-0009|daily|2026-10-01', employee_id: 'MD-2026-0009' }]);
  // The sign-in account follows the employee row in the database (its employee_id is linked to it).
  await seed('users', [{ user_id: 'USR-1', employee_id: 'LEG-2026-0001', password_hash: 'x', status: 'active' }]);
  const { changeEmployeeId } = h.load('lib/employee-id-change.ts');
  const run = (next) => h.load('lib/encoder-context.ts').runAsSystem(() => changeEmployeeId('LEG-2026-0001', next, 'Real ID assigned'));
  await assert.rejects(() => run('MD-2026-0009'), /already used/);
  await assert.rejects(() => run('bad-id'), /company format/);
  const result = await run('md-2026-0042');
  assert.equal(result.newId, 'MD-2026-0042');
  // Database: the employee row (linked columns follow it), the encoder column, and the report note key.
  assert.deepEqual(result.bySheet, { employees: 1, collections: 1, report_notes: 1 });
  assert.deepEqual(await query("select employee_id from users where user_id = 'USR-1'"), [{ employee_id: 'MD-2026-0042' }], 'the account signs in with the new ID');
  assert.deepEqual((await query('select employee_id from employees order by employee_id')).map((row) => row.employee_id), ['MD-2026-0009', 'MD-2026-0042']);
  assert.deepEqual(await query('select collection_id, encoded_by_employee_id, accountable_employee_id from collections order by collection_id'), [
    { collection_id: 'COL-1', encoded_by_employee_id: 'MD-2026-0009', accountable_employee_id: 'MD-2026-0042' },
    { collection_id: 'COL-2', encoded_by_employee_id: 'MD-2026-0042', accountable_employee_id: 'MD-2026-0042' },
    { collection_id: 'COL-3', encoded_by_employee_id: 'MD-2026-0009', accountable_employee_id: 'MD-2026-0009' },
  ], 'every reference moves, and nothing of the other employee');
  assert.deepEqual(await query('select note_key, employee_id from report_notes order by note_key'), [
    { note_key: 'MD-2026-0009|daily|2026-10-01', employee_id: 'MD-2026-0009' },
    { note_key: 'MD-2026-0042|daily|2026-10-01', employee_id: 'MD-2026-0042' },
  ]);
  assert.equal(h.writes.length, 0, 'nothing is written through the Sheets layer');
});

test('remittance write guard rejects entries submitted after another request read them as outstanding', async () => {
  const h = harness();
  await seedSaleLinks();
  await seed('members', [{ member_id: 'MEM-RACE', member_number: 'PH-RACE', surname: 'Test', first_name: 'Test' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-RACE', member_id: 'MEM-RACE', program_id: 'DP-1' }]);
  await seed('sales', [{ sale_id: 'SALE-RACE', program_id: 'DP-1', remittance_status: 'Outstanding' }]);
  await seed('collections', [{ collection_id: 'COL-RACE', collection_batch_id: 'BATCH-RACE', enrollment_id: 'ENR-RACE', member_id: 'MEM-RACE', program_id: 'DP-1', amount_collected: 350, status: 'Posted', remittance_status: 'Outstanding' }]);
  const { inTransaction, schema } = h.load('lib/db.ts');
  const { lockOutstandingRemittanceEntries } = h.load('lib/remittance-workflow.ts');
  const { eq } = require('drizzle-orm');
  for (const [kind, id, table, idColumn] of [
    ['New Sales', 'SALE-RACE', schema.sales, schema.sales.sale_id],
    ['Collections', 'COL-RACE', schema.collections, schema.collections.collection_id],
  ]) {
    // Both requests selected the same Outstanding entry. The first commits its
    // slip/link; the second must recheck the live row before writing another slip.
    await inTransaction(async tx => {
      await lockOutstandingRemittanceEntries(tx, kind, [id]);
      await tx.insert(schema.remittances).values({ remittance_id: `REM-${id}`, status: 'Pending Approval' });
      await tx.update(table).set({ remittance_status: 'Pending Remittance Approval', linked_remittance_id: `REM-${id}` }).where(eq(idColumn, id));
    });
    await assert.rejects(inTransaction(tx => lockOutstandingRemittanceEntries(tx, kind, [id])), /no longer outstanding/);
    assert.equal((await query('select count(*)::int as n from remittances where remittance_id=$1', [`REM-${id}`]))[0].n, 1);
  }
});

test('entries go to Pending Approval on their own once every receipt photo is attached, and clerks see only theirs', async () => {
  const setup = (photos, method = 'GCash') => {
    const h = harness({ userId: 'USR-7', employeeId: 'DPE-7', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
    const collection = (id, encoder) => { const row = Array(41).fill(''); Object.assign(row, { 0: id, 1: 'CBT-1', 6: 'BR-1', 7: 'Maria', 9: '2026-09-25', 10: 350, 19: 'Posted', 22: encoder, 23: encoder === 'DPE-7' ? 'Clerk' : 'Other', 24: '2026-09-25T02:00:00.000Z', 26: 300, 28: 'Outstanding', 30: 'DPE-2', 31: 'Maria', 32: 'MAS', 33: method, 40: '2026-09-25' }); return row; };
    const other = collection('COL-X', 'DPE-8'); other[1] = 'CBT-2';
    const collectionsHeader = Array(41).fill(''); collectionsHeader[28] = 'Remittance Status';
    const remittancesHeader = Array(28).fill(''); remittancesHeader[12] = 'Difference';
    h.rows.Collections = [collectionsHeader, collection('COL-A', 'DPE-7'), collection('COL-B', 'DPE-7'), other];
    h.rows.Remittances = [remittancesHeader];
    h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
    h.rows['Receipt Photos'] = [[], ...photos.map((ids, index) => [`RCP-${index}`, ids])];
    deadlineHeaders(h);
    return h;
  };
  // One of the batch's two Collections has no photo yet: nothing is sent.
  const partial = setup(['COL-A']);
  await partial.sync();
  assert.deepEqual(await partial.load('lib/remittance-workflow.ts').submitReadyEntries(['COL-A']), []);
  assert.equal((await query('select count(*)::int as n from remittances'))[0].n, 0);
  // Cash needs no receipt photo (counted at Clearing): the batch goes at once.
  const cash = setup([], 'Cash');
  await cash.sync();
  assert.equal((await cash.load('lib/remittance-workflow.ts').submitReadyEntries(['COL-A'])).length, 1);
  assert.match((await lastSlip()).remarks, /as cash counted at Clearing/);
  // With both photos the batch goes as one slip, expecting exactly the company share.
  const ready = setup(['COL-A,COL-B']);
  await ready.sync();
  const slips = await ready.load('lib/remittance-workflow.ts').submitReadyEntries(['COL-A']);
  assert.equal(slips.length, 1);
  const row = await slipOf(slips[0]);
  assert.deepEqual([row.status, row.expected, row.actual, row.difference, row.encoded_by_name], ['Pending Approval', 600, 600, 0, 'System']);
  assert.match(row.remarks, /Submitted automatically .* encoded by Clerk/);
  assert.deepEqual([(await collectionState('COL-A')).status, (await collectionState('COL-B')).status, (await collectionState('COL-X')).status], ['Pending Remittance Approval', 'Pending Remittance Approval', 'Outstanding']);
  // The clerk's Remittances page shows only what they encoded; an approver sees everyone and can filter.
  const own = await (await ready.load('app/api/remittances/route.ts').GET()).json();
  assert.deepEqual(own.outstanding.map((item) => item.id), [], 'not COL-X, which another clerk encoded');
  assert.ok(own.remittances.some((item) => item.id === slips[0]), "the clerk sees the slip of what they encoded");
  assert.equal(own.canApprove, false);
  ready.setUser({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Approver', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const all = await (await ready.load('app/api/remittances/route.ts').GET()).json();
  assert.deepEqual(all.outstanding.map((item) => item.id), ['COL-X']);
  assert.deepEqual(all.clerks.map((item) => item.employeeId), ['DPE-7', 'DPE-8']);
  // The Cash counts tab: Finance and Administrators, approver or not (December 1, 2026); not an Entry Clerk.
  assert.equal(own.canConfirmCash, false);
  assert.equal(all.canConfirmCash, true);
  ready.setUser({ userId: 'USR-6', employeeId: 'DPE-6', name: 'Fin', roleNames: ['Finance'], permissions: {} });
  const finance = await (await ready.load('app/api/remittances/route.ts').GET()).json();
  assert.deepEqual([finance.canApprove, finance.canConfirmCash], [false, true], JSON.stringify(finance).slice(0, 200));
  // Finance sees every Entry Clerk's remittances and their entries, without approving (December 3, 2026).
  assert.equal(finance.canViewAll, true);
  assert.deepEqual(finance.outstanding.map((item) => item.id), ['COL-X']);
  assert.deepEqual(finance.clerks.map((item) => item.employeeId), ['DPE-7', 'DPE-8']);
  const financeEntries = await (await ready.load('app/api/remittances/entries/route.ts').GET(new Request(`http://localhost/api/remittances/entries?id=${slips[0]}`))).json();
  assert.equal(financeEntries.entries.length, 2);
  assert.equal(own.canViewAll, false);
  ready.setUser({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Approver', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  // View entries: the approver sees every entry on the slip; another clerk cannot open it.
  const entriesRoute = ready.load('app/api/remittances/entries/route.ts');
  const shown = await (await entriesRoute.GET(new Request(`http://localhost/api/remittances/entries?id=${slips[0]}`))).json();
  assert.deepEqual(shown.entries.map((entry) => [entry.id, entry.remittanceAmount, entry.photoId ? 'photo' : 'none']).sort(), [['COL-A', 300, 'photo'], ['COL-B', 300, 'photo']]);
  ready.setUser({ userId: 'USR-8', employeeId: 'DPE-8', name: 'Other', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await entriesRoute.GET(new Request(`http://localhost/api/remittances/entries?id=${slips[0]}`))).status, 400);
});

test('a clerk sees, picks and removes only the clearings they made; administrators see all', async () => {
  const h = harness({ userId: 'USR-7', employeeId: 'DPE-7', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  const today = h.load('lib/account-rules.ts').todayInManila();
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }], { skipExisting: true });
  await seed('clearings', [
    { clearing_id: 'CLR-MINE', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T01:00:00Z`, cleared_date: today, status: 'Open', encoded_by_employee_id: 'DPE-7' },
    { clearing_id: 'CLR-THEIRS', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T01:30:00Z`, cleared_date: today, status: 'Open', encoded_by_employee_id: 'DPE-8' },
  ]);
  const ids = (list) => list.map((item) => item.id).filter((id) => id.startsWith('CLR-MINE') || id.startsWith('CLR-THEIRS')).sort();
  const page = await (await h.load('app/api/clearing/route.ts').GET()).json();
  assert.deepEqual(ids(page.clearings), ['CLR-MINE']);
  assert.deepEqual(ids((await (await h.load('app/api/clearing/open/route.ts').GET()).json()).clearings), ['CLR-MINE']);
  const remove = (id) => h.load('app/api/clearing/route.ts').PATCH(new Request('http://localhost/api/clearing', { method: 'PATCH', body: JSON.stringify({ id, reason: 'Listed by mistake' }), headers: { 'Content-Type': 'application/json' } }));
  assert.equal((await remove('CLR-THEIRS')).status, 400, 'not their clearing');
  h.setUser({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  assert.deepEqual(ids((await (await h.load('app/api/clearing/route.ts').GET()).json()).clearings), ['CLR-MINE', 'CLR-THEIRS']);
  await query("delete from clearings where clearing_id in ('CLR-MINE', 'CLR-THEIRS')");
});

test('the Sheets API answered from the database reads, appends, updates and deletes like a sheet tab', async () => {
  const h = harness();
  const { sheetsOnDb, parseA1 } = h.load('lib/sheets-on-db.ts');
  assert.deepEqual(parseA1("'Member programs'!S5"), { title: 'Member programs', c1: 18, c2: 18, r1: 5, r2: 5 });
  assert.deepEqual(parseA1('Collections!A:AO'), { title: 'Collections', c1: 0, c2: 40, r1: 1, r2: Infinity });
  assert.deepEqual(parseA1("'Users'!1:1"), { title: 'Users', c1: 0, c2: Infinity, r1: 1, r2: 1 });
  const { values } = sheetsOnDb.spreadsheets;
  await seed('programs', [{ program_id: 'DP-1', program_name: 'Plan', base_pay: 350, registration_fee_required: true }]);
  // Header row and typed values, as Sheets returns them.
  const read = (await values.get({ range: "'Programs'!A:L", valueRenderOption: 'UNFORMATTED_VALUE' })).data.values;
  assert.deepEqual(read[0].slice(0, 4), ['program_id', 'program_code', 'program_name', 'base_pay']);
  assert.deepEqual([read[1][0], read[1][2], read[1][3], read[1][10]], ['DP-1', 'Plan', 350, true]);
  assert.equal((await values.get({ range: "'Programs'!K2" })).data.values[0][0], 'TRUE', 'formatted booleans read TRUE/FALSE');
  // Append in sheet column order; text written with a leading apostrophe is literal; dates and numbers are typed.
  await h.load('lib/encoder-context.ts').runAsSystem(async () => {
    await values.append({ range: "'Holidays'!A:E", valueInputOption: 'USER_ENTERED', requestBody: { values: [['HOL-1', '2026-12-25', "'=Christmas", 'Regular', ''], ['HOL-2', '12/30/2026', 'Rizal Day', 'Regular', 'note']] } });
    assert.deepEqual((await values.get({ range: "'Holidays'!A2:D3" })).data.values, [['HOL-1', '2026-12-25', '=Christmas', 'Regular'], ['HOL-2', '2026-12-30', 'Rizal Day', 'Regular']]);
    // Row numbers follow the order rows were added, as in the sheet.
    await values.update({ range: "'Holidays'!C3", valueInputOption: 'RAW', requestBody: { values: [['Rizal Day (observed)']] } });
    await values.batchUpdate({ requestBody: { valueInputOption: 'RAW', data: [{ range: "'Holidays'!E2", values: [['moved']] }] } });
    assert.deepEqual((await query('select holiday_id, name, notes from holidays order by row_seq')), [{ holiday_id: 'HOL-1', name: '=Christmas', notes: 'moved' }, { holiday_id: 'HOL-2', name: 'Rizal Day (observed)', notes: 'note' }]);
    // The edit is in the Audit Log with the acting user (System here).
    assert.ok((await query("select user_name from audit_log where table_name = 'holidays'")).every((row) => row.user_name === 'System'));
    // Deleting sheet row 2 (index 1) removes the first data row.
    const tabs = (await sheetsOnDb.spreadsheets.get()).data.sheets;
    const sheetId = tabs.find((tab) => tab.properties.title === 'Holidays').properties.sheetId;
    await sheetsOnDb.spreadsheets.batchUpdate({ requestBody: { requests: [{ deleteDimension: { range: { sheetId, dimension: 'ROWS', startIndex: 1, endIndex: 2 } } }] } });
    assert.deepEqual((await query('select holiday_id from holidays')).map((row) => row.holiday_id), ['HOL-2']);
  });
});

test('Notices to Explain: three in force make the employee subject to suspension; expired and withdrawn ones do not count', async () => {
  const h = harness({ userId: 'U1', employeeId: 'MD-1', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  h.rows.Employees = [[], ['MD-5', 'Ana Cruz', 'MATINA', 'MAS', 'active']];
  const route = h.load('app/api/nte/route.ts');
  const today = h.load('lib/remittance-deadline.ts').manilaNow().date;
  const daysAgo = (days) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
  const issue = async (issuedOn, reason) => (await route.POST(request({ employeeId: 'MD-5', issuedOn, reason }))).json();
  assert.match((await issue(today, '')).message, /reason/);
  await issue(daysAgo(91), 'Old notice');            // expired: issued more than 90 days ago
  await issue(daysAgo(40), 'Late remittance');
  const second = await issue(daysAgo(10), 'Missing receipt photos');
  let data = await (await route.GET()).json();
  assert.deepEqual(data.standing.map((item) => [item.employeeId, item.active, item.subjectToSuspension]), [['MD-5', 2, false]]);
  assert.equal(data.notices.find((nte) => nte.reason === 'Old notice').status, 'Expired');
  const third = await issue(today, 'Unexplained absence');
  data = await (await route.GET()).json();
  assert.deepEqual(data.standing.map((item) => [item.active, item.subjectToSuspension]), [[3, true]], 'three in force: subject to suspension');
  // Withdrawing one (issued by mistake) takes the employee back below the threshold.
  assert.equal((await route.PATCH(request({ id: second.id, reason: 'Issued to the wrong person' }))).status, 200);
  data = await (await route.GET()).json();
  assert.deepEqual(data.standing.map((item) => [item.active, item.subjectToSuspension]), [[2, false]]);
  assert.ok(third.id);
  // Only administrators.
  h.setUser({ userId: 'U2', employeeId: 'MD-2', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await route.GET()).status, 403);
});

test('an administrator can mark an employee Day Off in Attendance Review', async () => {
  const h = harness({ userId: 'U1', employeeId: 'MD-1', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true, manageAttendance: true } });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-5', 'MD-5', 'Ana Cruz', 'x', 'active', '', '']];
  h.rows.Employees = [[], ['MD-5', 'Ana Cruz', 'MATINA', 'MAS', 'active']];
  h.rows.Attendance = [['attendance_id']];
  const route = h.load('app/api/attendance-reviews/route.ts');
  const response = await route.POST(request({ employeeId: 'MD-5', attendanceDate: '2026-10-05', status: 'Day Off', notes: 'Rest day' }));
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.record.status, 'Day Off');
  assert.deepEqual(await query("select attendance_status from attendance where employee_id = 'MD-5' and attendance_date = '2026-10-05'"), [{ attendance_status: 'Day Off' }], 'the record is saved as Day Off');
  assert.equal((await route.POST(request({ employeeId: 'MD-5', attendanceDate: '2026-10-05', status: 'Holiday' }))).status, 400, 'only Absent, AWOL, Day Off and Not Required');
});

test('the attendance board marks the selected employees together and skips anyone who clocked in', async () => {
  const h = harness({ userId: 'U1', employeeId: 'MD-1', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true, manageAttendance: true } });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-5', 'MD-5', 'Ana Cruz', 'x', 'active', '', ''], ['USR-6', 'MD-6', 'Ben Reyes', 'x', 'active', '', ''], ['USR-7', 'MD-7', 'Cora Lim', 'x', 'active', '', '']];
  h.rows.Employees = [[], ['MD-5', 'Ana Cruz', 'MATINA', 'MAS', 'active'], ['MD-6', 'Ben Reyes', 'MATINA', 'MAS', 'active'], ['MD-7', 'Cora Lim', 'MATINA', 'MAS', 'active']];
  h.rows.Attendance = [['attendance_id'], ['ATT-20261005-MD-6', 'MD-6', '2026-10-05', 'MATINA', '08:00', '17:00', '08:05', '17:00', 8, 0, 'Present', 0, 0, '', '', '', '', '']];
  const route = h.load('app/api/attendance-tracking/daily/route.ts');
  const response = await route.POST(request({ attendanceDate: '2026-10-05', employeeIds: ['MD-5', 'MD-6', 'MD-7'], status: 'Not Required', notes: 'Field work' }));
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(result.marked, 2);
  assert.deepEqual(result.skipped, [{ employeeId: 'MD-6', reason: 'already clocked in' }]);
  const saved = await query("select employee_id, attendance_status, notes from attendance where attendance_date = '2026-10-05' order by employee_id");
  assert.deepEqual(saved.map((row) => [row.employee_id, row.attendance_status]), [['MD-5', 'Not Required'], ['MD-6', 'Present'], ['MD-7', 'Not Required']], 'both are saved as Not Required; the clock-in stays');
  assert.ok(saved.filter((row) => row.attendance_status === 'Not Required').every((row) => row.notes.includes('No attendance needed marked by Admin') && row.notes.includes('Field work')), 'who marked it and the note are kept');
  assert.equal((await route.POST(request({ attendanceDate: '2026-10-05', employeeIds: ['MD-5'], status: 'Holiday' }))).status, 400, 'only the review statuses');
  // Present (November 20, 2026): worked but did not clock in; a real clock-in is left as it is.
  const present = await (await route.POST(request({ attendanceDate: '2026-10-05', employeeIds: ['MD-5', 'MD-6'], status: 'Present', notes: 'Phone gave no location' }))).json();
  assert.equal(present.marked, 1, JSON.stringify(present));
  assert.deepEqual(present.skipped, [{ employeeId: 'MD-6', reason: 'already clocked in' }]);
  const [md5] = await query("select attendance_status as status, time_in, notes from attendance where employee_id = 'MD-5' and attendance_date = '2026-10-05'");
  assert.deepEqual([md5.status, md5.time_in ?? ''], ['Present', ''], 'Present with no clock-in');
  assert.ok(md5.notes.includes('Present marked by Admin') && md5.notes.includes('Phone gave no location'), md5.notes);
  const { boardCategory } = h.load('lib/attendance-board.ts');
  assert.equal(boardCategory({ status: 'Present', timeIn: '' }, '2026-10-05', '2026-10-06'), 'Marked present', 'shown as present on the board, not absent');
  // Reverted like any mark: an earlier day becomes Absent by system.
  const reverted = await (await route.PATCH(new Request('http://localhost/api/attendance-tracking/daily', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'revert', attendanceDate: '2026-10-05', employeeIds: ['MD-5', 'MD-6'], reason: 'Wrong day' }) }))).json();
  assert.equal(reverted.reverted, 1, JSON.stringify(reverted));
  assert.deepEqual(reverted.skipped, [{ employeeId: 'MD-6', reason: 'clocked in' }], 'a clocked-in Present is not a mark');
  assert.equal((await route.POST(request({ attendanceDate: '2026-10-04', employeeIds: ['MD-5'], status: 'Absent' }))).status, 400, 'not on a Sunday');
});

test('a mark is reverted with a reason: today back to no record, an earlier day Absent by system', async () => {
  const h = harness({ userId: 'U1', employeeId: 'MD-1', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true, manageAttendance: true } });
  const today = h.load('lib/attendance.ts').getPhilippineDate();
  const row = (id, date, status, notes, timeIn = '') => [`ATT-${date.replaceAll('-', '')}-${id}`, id, date, 'MATINA', '08:00', '17:00', timeIn, '', 0, 0, status, 0, 0, '', '', notes, '', ''];
  h.rows.Attendance = [['attendance_id'],
    row('MD-5', '2026-10-05', 'AWOL', 'AWOL marked by Admin on 2026-10-05'),
    row('MD-6', '2026-10-05', 'Absent', 'Absent by system: no clock-in by 11:59 PM and not marked by management.'),
    row('MD-7', today, 'Day Off', 'Day Off marked by Admin'),
    row('MD-8', today, 'Present', '', '08:01'),
  ];
  const route = h.load('app/api/attendance-tracking/daily/route.ts');
  const patch = (body) => route.PATCH(new Request('http://localhost/api/attendance-tracking/daily', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'revert', ...body }) }));
  assert.equal((await patch({ attendanceDate: '2026-10-05', employeeIds: ['MD-5'], reason: '' })).status, 400, 'a reason is required');
  const past = await (await patch({ attendanceDate: '2026-10-05', employeeIds: ['MD-5', 'MD-6'], reason: 'Marked by mistake' })).json();
  assert.equal(past.reverted, 1, JSON.stringify(past));
  assert.deepEqual(past.skipped, [{ employeeId: 'MD-6', reason: 'Absent by system, not a mark' }]);
  // The earlier day is rewritten as Absent by system, with who reverted it and why.
  const day = async (id, date) => (await query('select attendance_status as status, notes from attendance where employee_id = $1 and attendance_date = $2', [id, date]))[0];
  const md5 = await day('MD-5', '2026-10-05');
  assert.equal(md5.status, 'Absent');
  assert.ok(md5.notes.startsWith('Absent by system: no clock-in by 11:59 PM and not marked by management. | AWOL mark reverted by Admin') && md5.notes.includes('Marked by mistake'), md5.notes);
  assert.equal((await day('MD-6', '2026-10-05')).notes, 'Absent by system: no clock-in by 11:59 PM and not marked by management.', 'the system absence is left alone');
  const now = await (await patch({ attendanceDate: today, employeeIds: ['MD-7', 'MD-8'], reason: 'Wrong person' })).json();
  assert.equal(now.reverted, 1, JSON.stringify(now));
  assert.deepEqual(now.skipped, [{ employeeId: 'MD-8', reason: 'clocked in' }]);
  assert.deepEqual([await day('MD-7', today), (await day('MD-8', today)).status], [undefined, 'Present'], 'today only the marked row of MD-7 is removed, so they can still clock in; the clock-in stays');
});

test('a flexible program takes any amount from its minimum, counts months as chosen, and is paid off at its total', () => {
  const h = harness();
  const { accountState, validatePayment } = h.load('lib/account-rules.ts');
  const { calculateRemittance } = h.load('lib/remittance.ts');
  // D-210 style: minimum ₱150 a month, ₱25,200 in total.
  const account = { id: 'E1', memberId: 'M1', memberNumber: 'PH-1', programId: 'D-210', doi: '2026-01-10', branch: 'B', mas: 'M', basePay: 150, payBalanceTotal: 25200, storedStatus: '', flexible: true };
  const pay = (id, from, to, nopFrom, nopTo, amount, orDate) => ({ id, enrollmentId: 'E1', orDate, orNumber: id, monthFrom: from, monthTo: to, nopFrom, nopTo, amount, dateRemitted: orDate, mas: 'M' });
  const history = [pay('P1', '2026-02', '2026-02', 2, 2, 210, '2026-02-05'), pay('P2', '2026-03', '2026-04', 3, 4, 300, '2026-03-05')];
  const state = accountState(account, history, '2026-04-20');
  assert.equal(state.status, 'U', '₱210 for one month and ₱300 for two months are both full months');
  assert.deepEqual(state.allocations.map((item) => item.amount), [210, 150, 150], 'each month is credited with its share of what was paid');
  const input = (amount, months = 1) => ({ monthFrom: '2026-05', monthTo: months === 1 ? '2026-05' : '2026-06', nopFrom: 5, nopTo: 4 + months, amount, orDate: '2026-05-05', orNumber: 'P3', waiver: '', collectedByRole: 'MAS', originalMas: '' });
  assert.throws(() => validatePayment(account, history, input(100), '2026-05-06'), /at least the minimum of 150/);
  assert.throws(() => validatePayment(account, history, input(250, 2), '2026-05-06'), /2 month\(s\) requires at least 300/);
  validatePayment(account, history, input(500), '2026-05-06');  // more than the minimum for one month is fine
  assert.throws(() => validatePayment(account, history, input(30000), '2026-05-06'), /more than the remaining program balance of 24690/);
  // Fully Paid once what was received reaches the total.
  assert.equal(accountState({ ...account, payBalanceTotal: 510 }, history, '2026-04-20').status, 'Fully Paid');
  // Incentives follow the amount paid: 50% of (amount - ₱50 mark-up).
  const tiers = [{ role: 'MAS', fromMonth: 1, toMonth: 999, incentiveType: 'percentage', markUp: 50, incentiveAmount: 50 }];
  assert.deepEqual(calculateRemittance(150, tiers, 'MAS', 5, 5, 210, true).breakdown.map((item) => [item.basePay, item.incentive, item.remittance]), [[210, 80, 130]]);
  assert.deepEqual(calculateRemittance(150, tiers, 'MAS', 5, 6, 300, true).breakdown.map((item) => item.basePay), [150, 150]);
  assert.throws(() => calculateRemittance(150, tiers, 'MAS', 5, 6, 250, true), /at least the minimum/);
  // A fixed program is unchanged: every month is the base pay, and only an exact payoff may exceed it.
  assert.throws(() => validatePayment({ ...account, flexible: false, basePay: 210 }, history.map((item) => ({ ...item, amount: 210 * (item.nopTo - item.nopFrom + 1) })), input(500), '2026-05-06'), /must exactly pay the remaining program balance/);
});

test('a returned Collections batch can be edited by its clerk, and only while it is returned', async () => {
  await seedClerk();
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1), after = rules.monthName(rules.monthIndex(month) + 2);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [{ incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 },
    { incentive_id: 'I2', program_id: 'DP-1', role: 'Collector', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 20 }]);
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '1001 C', orDate: today };
  const saved = await h.load('app/api/collections/route.ts').POST(request({ branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'GCash', paymentReference: 'GC-778800', controlTotal: 200, collections: [entry] }));
  assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
  const [{ collection_id: id }] = await query('select collection_id from collections');
  const route = h.load('app/api/my-entries/batch/route.ts');
  const open = async () => route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${id}`));
  const edit = (changes, batch = {}) => route.POST(request({ ids: [id], dateRemitted: today, paymentMethod: 'GCash', paymentReference: 'GC-778800', collectedBy: 'MAS', ...batch, entries: [{ id, ...changes }] }));

  // Not returned: nothing can be edited.
  assert.match((await (await open()).json()).message, /Only a batch the approver returned/);
  await query(`update collections set remittance_status = 'Returned'`);
  const loaded = await (await open()).json();
  assert.equal(loaded.success, true, JSON.stringify(loaded));
  assert.deepEqual([loaded.batch.kind, loaded.batch.entries[0].orNumber, loaded.batch.entries[0].nopFrom, loaded.batch.paymentMethod], ['Collection', '1001 C', 2, 'GCash']);

  // Two months instead of one: ₱700, NOP 2-3; a new OR number; the company share follows (₱200 a month).
  assert.match((await (await edit({ amount: 350, monthTo: after })).json()).message, /at least 700/);
  assert.match((await (await edit({ orNumber: '1002' })).json()).message, /letter/);
  const fixed = await edit({ orNumber: '1002 c', orDate: today, amount: 700, monthTo: after }, { paymentMethod: 'Cash', penalty: 20, penaltyNote: 'late turnover' });
  assert.equal(fixed.status, 200, JSON.stringify(await fixed.clone().json()));
  const [row] = await query('select or_number, month_to, nop_to, amount_collected::float8 as amount, remittance_amount::float8 as remit, remittance_method, penalty_amount::float8 as penalty, remittance_status, encoded_by_employee_id from collections');
  assert.deepEqual(row, { or_number: '1002 C', month_to: after, nop_to: 3, amount: 700, remit: 400, remittance_method: 'Cash', penalty: 20, remittance_status: 'Returned', encoded_by_employee_id: 'DPE-0001' });

  // What was set when encoding can be fixed too (October 29, 2026): ORC (Collector batches only, never with a
  // reactivation), Reactivation, Transferred, Waiver and No incentive with its reason.
  const kept = { orNumber: '1002 C', amount: 700, monthTo: after };
  assert.match((await (await edit(kept, { orc: true })).json()).message, /only when the batch is collected by a Collector/);
  assert.match((await (await edit({ ...kept, reactivation: true }, { collectedBy: 'Collector', orc: true })).json()).message, /reactivation cannot be in an ORC batch/);
  assert.match((await (await edit({ ...kept, noIncentive: true }, {})).json()).message, /give the reason it earns no incentive/);
  const marked = await edit({ ...kept, transferred: true, waiver: true, noIncentive: true, noIncentiveReason: 'Paid late' }, { collectedBy: 'Collector', orc: true });
  assert.equal(marked.status, 200, JSON.stringify(await marked.clone().json()));
  const [flags] = await query('select collected_by_role, transferred, suspended, no_incentive_reason, remittance_amount::float8 as remit, forfeited_incentive::float8 as forfeited, remittance_breakdown from collections');
  assert.deepEqual([flags.collected_by_role, flags.transferred, flags.suspended, flags.no_incentive_reason, flags.remit], ['Collector', true, 'Waiver', 'Paid late', 700]);
  assert.equal(flags.remittance_breakdown.every((item) => item.orc === true), true, 'ORC is kept in the breakdown');
  assert.equal((await (await open()).json()).batch.orc, true);
  const unmarked = await edit({ ...kept, noIncentive: false }, { collectedBy: 'MAS' });
  assert.equal(unmarked.status, 200, JSON.stringify(await unmarked.clone().json()));
  const [cleared] = await query('select no_incentive_reason, forfeited_incentive, remittance_amount::float8 as remit, remittance_breakdown from collections');
  assert.deepEqual([cleared.no_incentive_reason, cleared.forfeited_incentive, cleared.remit, cleared.remittance_breakdown.some((item) => item.orc)], [null, null, 400, false]);

  // Another clerk cannot edit it.
  h.setUser({ userId: 'USR-2', employeeId: 'DPE-0005', name: 'Other', roleNames: ['Entry Clerk'], permissions: {} });
  assert.match((await (await edit({ amount: 700, monthTo: after })).json()).message, /only batches you encoded/);
});

test('a returned collection can move to another account of the member; months, amount and incentive follow (November 4, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1), after = rules.monthName(rules.monthIndex(month) + 2);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('programs', [{ program_id: 'DP-2', program_name: 'Bigger', base_pay: 500 }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-2', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-2', doi: month + '-01', branch: 'BR-1', mas: 'MAS-2', status: 'Active' }]);
  await seedAccount({ enrollment: 'ENR-9', member: 'MEM-9', memberNumber: 'PH-9', program: 'DP-9', doi: month + '-01' });
  await seed('program_incentives', [{ incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 },
    { incentive_id: 'I2', program_id: 'DP-2', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 100, incentive_amount: 50 }]);
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: after, amountCollected: 700, nopFrom: 2, nopTo: 3, orNumber: '1001 C', orDate: today };
  const saved = await h.load('app/api/collections/route.ts').POST(request({ branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'Cash', controlTotal: 400, collections: [entry] }));
  assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
  const [{ collection_id: id }] = await query('select collection_id from collections');
  await query(`update collections set remittance_status = 'Returned'`);
  const route = h.load('app/api/my-entries/batch/route.ts');
  const loaded = await (await route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${id}`))).json();
  const [choices] = loaded.batch.entries.map((item) => item.accounts);
  assert.deepEqual(choices.map((item) => [item.id, item.monthly, item.nextNop]), [['ENR-1', 350, 2], ['ENR-2', 500, 2]], 'its own account, then the member\'s other one');
  const edit = (changes) => route.POST(request({ ids: [id], dateRemitted: today, paymentMethod: 'Cash', collectedBy: 'MAS', entries: [{ id, ...changes }] }));

  // Another member of the MAS is allowed since November 6, 2026 (the form); this account's program simply has no tier.
  assert.match((await (await edit({ accountId: 'ENR-9', months: 2, amount: 700 })).json()).message, /Configure exactly one MAS incentive tier/);
  await seed('programs', [{ program_id: 'DP-3', program_name: 'Elsewhere', base_pay: 200 }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-3', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-3', doi: month + '-01', branch: 'BR-1', mas: 'Another MAS', status: 'Active' }]);
  assert.match((await (await edit({ accountId: 'ENR-3', months: 2, amount: 400 })).json()).message, /this batch's branch and MAS/, 'another MAS\'s account');
  assert.match((await (await edit({ accountId: 'ENR-2', months: 2, amount: 700 })).json()).message, /1000/, 'the amount must fit the new program');
  const moved = await edit({ accountId: 'ENR-2', months: 2, amount: 1000 });
  assert.equal(moved.status, 200, JSON.stringify(await moved.clone().json()));
  const [row] = await query('select enrollment_id, program_id, month_from, month_to, nop_from, nop_to, amount_collected::float8 as amount, remittance_amount::float8 as remit, remittance_status from collections');
  // ₱500 a month, ₱100 mark-up, 50% of the rest as incentive: ₱300 a month to the company.
  assert.deepEqual(row, { enrollment_id: 'ENR-2', program_id: 'DP-2', month_from: next, month_to: after, nop_from: 2, nop_to: 3, amount: 1000, remit: 600, remittance_status: 'Returned' });
});

test('a MAS batch sent while the newest went first is read first added first; a later one stays as sent (November 4, 2026)', async () => {
  const h = harness();
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  const send = (id, at) => query(`insert into collection_submissions (submission_id, branch_id, branch, mas_employee_id, mas, status, entries, entry_count, total_amount, total_incentive, submitted_at)
    values ($1, 'BR-1', 'BR-1', 'DPE-0002', 'MAS-2', 'Submitted', $2, 2, 700, 300, $3)`, [id, JSON.stringify([{ memberName: 'Added last', orDate: '' }, { memberName: 'Added first', orDate: '' }]), at]);
  await send('CSUB-OLD', '2026-11-04T06:30:00Z');
  await send('CSUB-NEW', '2026-11-04T07:30:00Z');
  const list = await h.load('lib/collection-submissions.ts').listMyCollectionSubmissions({ employeeId: 'DPE-0002' });
  const names = (id) => list.find((item) => item.id === id).entries.map((entry) => entry.memberName);
  assert.deepEqual(names('CSUB-OLD'), ['Added first', 'Added last']);
  assert.deepEqual(names('CSUB-NEW'), ['Added last', 'Added first']);
});

test('two MAS batches on the same handover both save; a batch typed by hand there is still refused (November 4, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7), next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active'], ['DPE-0001', 'clerk', 'BR-1', 'Entry Clerk', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1'], ['EBA-2', 'DPE-0001', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seedAccount({ enrollment: 'ENR-2', member: 'MEM-2', memberNumber: 'PH-2', program: 'DP-2', doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', ['DP-1', 'DP-2'].map((program, index) => ({ incentive_id: `I${index}`, program_id: program, role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 })));
  await seed('clearings', [{ clearing_id: 'CLR-1', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T01:00:00Z`, cleared_date: today, status: 'Open', covers: 'Both' }]);
  for (const id of ['CSUB-1', 'CSUB-2']) await query(`insert into collection_submissions (submission_id, branch_id, branch, mas_employee_id, mas, status, entries, entry_count, total_amount, total_incentive, submitted_at, clearing_id, remitted_at)
    values ($1, 'BR-1', 'BR-1', 'DPE-0002', 'MAS-2', 'Remitted', '[]', 1, 350, 150, now(), 'CLR-1', $2)`, [id, `${today}T01:00:00Z`]);
  const route = h.load('app/api/collections/route.ts');
  const save = async (memberNumber, programId, orNumber, submissionId) => {
    const response = await route.POST(request({ branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', clearingId: 'CLR-1', submissionId, dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'Cash', controlTotal: 200,
      collections: [{ memberNumber, programId, monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber, orDate: today }] }));
    return { status: response.status, body: await response.json() };
  };
  globalThis.dayongClearingNotRequired = false;
  try {
    const first = await save('PH-1', 'DP-1', '2001 C', 'CSUB-1');
    assert.equal(first.status, 201, JSON.stringify(first.body));
    assert.match((await save('PH-2', 'DP-2', '2002 C')).body.message, /already has a Collections batch/, 'typed by hand: the guard stays');
    const second = await save('PH-2', 'DP-2', '2002 C', 'CSUB-2');
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.match((await save('PH-2', 'DP-2', '2003 C', 'CSUB-2')).body.message, /already saved/, 'a MAS batch still saves once');
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('a returned New Sales batch: application number, date and amount can be fixed, and an entry removed', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0, '', '', '', '', '', '', 'TRUE', 'FALSE']];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const sale = (applicationNo, surname) => ({ existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo, surname, firstName: 'Ana', addressHouse: 'Complete Address', beneficiaries: [] });
  const saved = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal: 400, sales: [sale('APP-1', 'Uno'), sale('APP-2', 'Dos')] }));
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
  await query(`update sales set remittance_status = 'Returned'`);
  const ids = (await query('select sale_id from sales order by row_seq')).map((row) => row.sale_id);
  const route = h.load('app/api/my-entries/batch/route.ts');
  const loaded = await (await route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${ids.join(',')}`))).json();
  assert.equal(loaded.success, true, JSON.stringify(loaded));
  assert.deepEqual(loaded.batch.entries.map((entry) => entry.applicationNumber), ['APP-1', 'APP-2']);
  const edit = (entries) => route.POST(request({ ids, dateRemitted: '2026-09-25', paymentMethod: 'Cash', entries }));
  assert.match((await (await edit([{ id: ids[0], applicationNumber: 'APP-2' }, { id: ids[1] }])).json()).message, /entered twice/);
  assert.ok(loaded.batch.entries.every((entry) => /^\d{2}:\d{2}$/.test(entry.doiTime)), 'each sale shows its DOI time');
  assert.match((await (await edit([{ id: ids[0], doiTime: '24:10' }, { id: ids[1] }])).json()).message, /DOI time as hours and minutes/);
  const fixed = await edit([{ id: ids[0], applicationNumber: 'APP-10', amount: 700, doiTime: '16:05' }, { id: ids[1], remove: true }]);
  assert.equal(fixed.status, 200, JSON.stringify(await fixed.clone().json()));
  assert.deepEqual([(await query('select doi_time from sales'))[0].doi_time, (await query('select doi_time from member_programs'))[0].doi_time], ['16:05:00', '16:05:00'], 'the DOI time follows on the sale and its account');
  const rows = await query('select application_no, amount_paid::float8 as amount, remittance_amount::float8 as remit, remittance_status from sales');
  assert.deepEqual(rows, [{ application_no: 'APP-10', amount: 700, remit: 550, remittance_status: 'Returned' }], 'the removed sale is gone; the kept one is fixed');
  assert.equal(await count('members'), 1, 'the removed sale\'s new member went with it');
});

test('a returned New Sales batch can go to another branch where its MAS works and is in Clearing that day (November 11, 2026)', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'BR-2', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-3', 'BR-3', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-4', 'BR-4', '', '', '', '', '', '', '', '', '', '', 'inactive']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'br3-mas', 'BR-3', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-2'], ['EBA-3', 'DPE-0003', 'BR-3']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0, '', '', '', '', '', '', 'TRUE', 'FALSE']];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  await seed('branches', [{ branch_id: 'BR-2', branch_name_code: 'BR-2' }, { branch_id: 'BR-3', branch_name_code: 'BR-3' }], { skipExisting: true });
  await seed('employees', [{ employee_id: 'DPE-0003', full_name: 'br3-mas' }], { skipExisting: true });
  const saved = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal: 200,
    sales: [{ existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', surname: 'Uno', firstName: 'Ana', addressHouse: 'Address', beneficiaries: [] }] }));
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
  await query("update sales set remittance_status = 'Returned'");
  const ids = (await query('select sale_id from sales')).map((row) => row.sale_id);
  const route = h.load('app/api/my-entries/batch/route.ts');
  globalThis.dayongClearingNotRequired = false;
  try {
    await seed('clearings', [
      { clearing_id: 'CLR-A', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'different-mas', cleared_at: '2026-09-25T02:00:00Z', cleared_date: '2026-09-25', status: 'Open' },
      { clearing_id: 'CLR-B', branch: 'BR-3', employee_id: 'DPE-0003', employee_name: 'br3-mas', cleared_at: '2026-09-25T02:10:00Z', cleared_date: '2026-09-25', status: 'Open' },
    ]);
    const loaded = await (await route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${ids.join(',')}`))).json();
    assert.deepEqual(loaded.batch.branchChoices, ['BR-1', 'BR-2', 'BR-3'], 'active branches only');
    const inBr3 = await (await route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${ids.join(',')}&branch=BR-3`))).json();
    assert.deepEqual(inBr3.batch.masChoices.map((choice) => [choice.id, choice.cleared]), [['DPE-0003', true]], 'the MAS list follows the branch picked');
    const edit = (branch, masEmployeeId = 'DPE-0002') => route.POST(request({ ids, masEmployeeId, branch, dateRemitted: '2026-09-25', paymentMethod: 'Cash', entries: [{ id: ids[0] }] }));
    assert.match((await (await edit('BR-4')).json()).message, /Choose an active branch/);
    assert.match((await (await edit('BR-3')).json()).message, /Choose an active MAS of BR-3/, 'the MAS does not work there');
    assert.match((await (await edit('BR-2')).json()).message, /not in Clearing/, 'the MAS works there but was not cleared there that day');
    // br3-mas already has a batch waiting in BR-3 that day: moving existing sales enters no receipt twice, so it goes through.
    const other = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-3', mas: 'br3-mas', dateRemitted: '2026-09-25', controlTotal: 200,
      sales: [{ existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-2', surname: 'Dos', firstName: 'Bea', addressHouse: 'Address', beneficiaries: [] }] }));
    assert.equal(other.status, 200, JSON.stringify(await other.clone().json()));
    const moved = await (await edit('BR-3', 'DPE-0003')).json();
    assert.equal(moved.success, true, JSON.stringify(moved));
    assert.match(moved.message, /now goes to br3-mas; it is now in BR-3/);
    assert.deepEqual(await query('select branch, branch_id, mas, remittance_status from sales where sale_id = $1', [ids[0]]), [{ branch: 'BR-3', branch_id: 'BR-3', mas: 'br3-mas', remittance_status: 'Returned' }]);
    assert.deepEqual(await query("select branch, branch_id, mas from member_programs where member_number = (select member_number from sales where sale_id = $1)", [ids[0]]), [{ branch: 'BR-3', branch_id: 'BR-3', mas: 'br3-mas' }], 'the account moves with it');
    assert.equal((await query("select count(*)::int as n from record_corrections where record_id = $1", [ids[0]]))[0].n, 1, 'kept in Record Corrections');
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('a returned New Sales batch can go to another MAS, only one in Clearing that day (October 21, 2026)', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'right-mas', 'BR-1', 'MAS', 'active'], ['DPE-0004', 'uncleared-mas', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1'], ['EBA-2', 'DPE-0003', 'BR-1'], ['EBA-3', 'DPE-0004', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0, '', '', '', '', '', '', 'TRUE', 'FALSE']];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  await seed('employees', [{ employee_id: 'DPE-0003', full_name: 'right-mas' }, { employee_id: 'DPE-0004', full_name: 'uncleared-mas' }], { skipExisting: true });
  const saved = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal: 200,
    sales: [{ existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', surname: 'Uno', firstName: 'Ana', addressHouse: 'Address', beneficiaries: [] }] }));
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
  await query("update sales set remittance_status = 'Returned'");
  const ids = (await query('select sale_id from sales')).map((row) => row.sale_id);
  const route = h.load('app/api/my-entries/batch/route.ts');
  globalThis.dayongClearingNotRequired = false;
  try {
    await seed('clearings', [
      { clearing_id: 'CLR-A', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'different-mas', cleared_at: '2026-09-25T02:00:00Z', cleared_date: '2026-09-25', status: 'Open' },
      { clearing_id: 'CLR-B', branch: 'BR-1', employee_id: 'DPE-0003', employee_name: 'right-mas', cleared_at: '2026-09-25T02:10:00Z', cleared_date: '2026-09-25', status: 'Open' },
    ]);
    const loaded = await (await route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${ids.join(',')}`))).json();
    assert.equal(loaded.batch.personEmployeeId, 'DPE-0002');
    assert.deepEqual(loaded.batch.masChoices.map((choice) => [choice.id, choice.cleared]), [['DPE-0002', true], ['DPE-0003', true], ['DPE-0004', false]], 'only MAS in Clearing that day can be chosen');
    const edit = (masEmployeeId) => route.POST(request({ ids, masEmployeeId, dateRemitted: '2026-09-25', paymentMethod: 'Cash', entries: [{ id: ids[0] }] }));
    assert.match((await (await edit('DPE-0004')).json()).message, /uncleared-mas is not in Clearing/);
    const moved = await (await edit('DPE-0003')).json();
    assert.equal(moved.success, true, JSON.stringify(moved));
    assert.match(moved.message, /now goes to right-mas/);
    assert.deepEqual(await query('select mas, accountable_employee_id, remittance_status from sales'), [{ mas: 'right-mas', accountable_employee_id: 'DPE-0003', remittance_status: 'Returned' }]);
    assert.deepEqual(await query('select mas from member_programs'), [{ mas: 'right-mas' }], 'the account follows the MAS');
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('a program deactivated for a member takes no collections, leaves the account lists, and can be reactivated (October 17, 2026)', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0, '', '', '', '', '', '', 'TRUE', 'FALSE']];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const saved = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal: 200,
    sales: [{ existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', surname: 'Uno', firstName: 'Ana', addressHouse: 'Address', beneficiaries: [] }] }));
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
  const [{ enrollment_id: id, member_id: memberId }] = await query('select enrollment_id, member_id from member_programs');
  h.setUser({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const route = h.load('app/api/members/account-status/route.ts');
  const post = async (body) => (await route.POST(request(body))).json();
  await query(`update sales set remittance_status = 'Pending Remittance Approval'`);
  assert.match((await post({ enrollmentId: id, active: false, reason: 'Member dropped it' })).message, /still waiting on a remittance/, 'settle pending entries first');
  await query(`update sales set remittance_status = 'Remitted'`);
  assert.match((await post({ enrollmentId: id, active: false, reason: '' })).message, /reason/);
  const off = await post({ enrollmentId: id, active: false, reason: 'Member dropped it' });
  assert.equal(off.success, true, JSON.stringify(off));
  assert.deepEqual(await query('select status from member_programs'), [{ status: 'Deactivated' }]);
  const { loadAccountData } = h.load('lib/account-data.ts');
  assert.equal((await loadAccountData({ memberId })).accounts.length, 0, 'left out of MAM, statuses and Collections');
  assert.equal((await loadAccountData({ memberId, includeDeactivated: true })).accounts.length, 1, 'still there for corrections and the statement');
  assert.equal(await count('sales'), 1, 'its New Sale stays');
  const collections = await h.load('app/api/collections/route.ts').GET(new Request(`http://localhost/api/collections?memberId=${memberId}&programId=DP-1&branch=BR-1&mas=different-mas`));
  assert.equal(collections.status, 404);
  assert.match((await collections.json()).message, /deactivated for this member, or any account of a member marked Deceased, takes no collections/);
  assert.match((await post({ enrollmentId: id, active: false, reason: 'again' })).message, /already deactivated/);
  const on = await post({ enrollmentId: id, active: true, reason: 'Member resumed' });
  assert.equal(on.success, true, JSON.stringify(on));
  assert.deepEqual(await query('select status from member_programs'), [{ status: 'Active' }]);
  h.setUser({ userId: 'U2', employeeId: 'DPE-0005', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.match((await post({ enrollmentId: id, active: false, reason: 'Member dropped it' })).message, /Only Administrators, HR Officers and IT/);
});

test('a returned New Sale: every detail can be corrected and the member record follows (October 17, 2026)', async () => {
  const h = harness();
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active', '09170000002']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0, '', '', '', '', '', '', 'TRUE', 'FALSE']];
  h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const saved = await h.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'different-mas', dateRemitted: '2026-09-25', controlTotal: 200,
    sales: [{ existingMember: false, programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', surname: 'Uno', firstName: 'Ana', birthdate: '1980-01-02', contactNumber: '09171112222', addressHouse: 'Old Address', beneficiaries: [] }] }));
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
  await query(`update sales set remittance_status = 'Returned'`);
  const [{ sale_id: id }] = await query('select sale_id from sales');
  const route = h.load('app/api/my-entries/batch/route.ts');
  const loaded = await (await route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${id}`))).json();
  assert.equal(loaded.success, true, JSON.stringify(loaded));
  const sale = loaded.batch.entries[0].sale;
  assert.deepEqual([sale.surname, sale.birthdate, sale.contactNumber, sale.address, sale.beneficiaries.length, sale.hasCollections], ['UNO', '1980-01-02', '09171112222', 'OLD ADDRESS', 0, false]);
  const edit = (patch, applicationNumber = 'APP-1') => route.POST(request({ ids: [id], dateRemitted: '2026-09-25', paymentMethod: 'Cash', entries: [{ id, applicationNumber, sale: { ...sale, ...patch } }] }));
  assert.match((await (await edit({}, 'APP1')).json()).message, /with its dash/, 'an application number needs its dash');
  const { isIncompleteApplicationNumber } = h.load('lib/entry-controls.ts');
  for (const ok of ['2026SP-00154', '2026 SP-154', 'APP-1']) assert.equal(isIncompleteApplicationNumber(ok), false, ok);
  for (const bad of ['2026SP', '2026 SP-', '2026SP00154', '00154', '']) assert.equal(isIncompleteApplicationNumber(bad), true, bad);
  assert.match((await (await edit({ contactNumber: '12345' })).json()).message, /Philippine mobile format/);
  assert.match((await (await edit({ claimantContact: '0917 000 0002' })).json()).message, /belongs to employee different-mas/);
  assert.match((await (await edit({ beneficiaries: [{ surname: 'Dos', firstName: '', middleName: '', birthdate: '', relationship: 'Son' }] })).json()).message, /each beneficiary needs/);
  const fixed = await edit({ surname: 'Unoh', middleName: 'Cruz', birthdate: '1981-03-04', contactNumber: '09173334444', address: 'New Address', claimantName: 'Ben Unoh', claimantContact: '09175556666', claimantSameAddress: true,
    beneficiaries: [{ surname: 'Unoh', firstName: 'Cara', middleName: '', birthdate: '2010-05-06', relationship: 'Daughter' }] });
  assert.equal(fixed.status, 200, JSON.stringify(await fixed.clone().json()));
  const [row] = await query('select surname, middle_name, birthdate::text as birthdate, member_contact, address, claimant_name, claimant_address, remittance_status from sales');
  assert.deepEqual(row, { surname: 'UNOH', middle_name: 'CRUZ', birthdate: '1981-03-04', member_contact: '09173334444', address: 'NEW ADDRESS', claimant_name: 'BEN UNOH', claimant_address: 'NEW ADDRESS', remittance_status: 'Returned' });
  const [member] = await query('select surname, middle_name, birthdate::text as birthdate, member_contact, address from members');
  assert.deepEqual(member, { surname: 'UNOH', middle_name: 'CRUZ', birthdate: '1981-03-04', member_contact: '09173334444', address: 'NEW ADDRESS' }, 'the member record follows');
  assert.deepEqual(await query('select surname, first_name, relationship, sale_id from beneficiaries'), [{ surname: 'UNOH', first_name: 'CARA', relationship: 'DAUGHTER', sale_id: id }]);
});

test('entry deadlines skip Sundays and declared non-working days', async () => {
  const h = harness();
  const { needsBackdateReason } = h.load('lib/entry-controls.ts');
  const { incentiveDeadline } = h.load('lib/remittance-deadline.ts');
  // 2026-10-10 is a Saturday, 10-11 a Sunday, 10-12 a Monday.
  assert.equal(incentiveDeadline("2026-10-10"), "2026-10-12 15:00", "a Saturday OR is due Monday 3:00 PM");
  assert.equal(incentiveDeadline("2026-10-08"), "2026-10-09 15:00", "a Thursday OR is due Friday");
  assert.equal(needsBackdateReason("2026-10-10", "2026-10-12"), false, "on Monday a Saturday OR is not late");
  assert.equal(needsBackdateReason("2026-10-09", "2026-10-12"), true, "on Monday a Friday OR is late");
  // Monday declared non-working for BR-1 only: Saturday's OR is due Tuesday there, Monday elsewhere.
  const closed = { days: [{ date: "2026-10-12", allBranches: false, branchNames: ["BR-1"] }] };
  assert.equal(incentiveDeadline("2026-10-10", { ...closed, branch: "BR-1" }), "2026-10-13 15:00");
  assert.equal(incentiveDeadline("2026-10-10", { ...closed, branch: "BR-2" }), "2026-10-12 15:00");
  assert.equal(needsBackdateReason("2026-10-10", "2026-10-13", { ...closed, branch: "br-1" }), false, "Tuesday after a closed Monday: Saturday is still on time");
  assert.equal(needsBackdateReason("2026-10-10", "2026-10-13", { ...closed, branch: "BR-2" }), true);
});

test('a program code is used by one program only', async () => {
  const h = harness();
  await seed('programs', [{ program_id: 'DP-0004', program_code: '320', program_name: 'DS-320', base_pay: 320 }, { program_id: 'DP-0011', program_code: 'D-320', program_name: 'D-320', base_pay: 320 }]);
  const { assertProgramCodeFree } = h.load('lib/google-sheets-data.ts');
  const { currentDb } = h.load('lib/db.ts');
  await assert.rejects(assertProgramCodeFree(currentDb(), ' 320 '), /Program code 320 is already used by DS-320/);
  await assert.rejects(assertProgramCodeFree(currentDb(), 'd-320', 'DP-0004'), /already used by D-320/, 'case does not matter');
  await assertProgramCodeFree(currentDb(), '320', 'DP-0004');
  await assertProgramCodeFree(currentDb(), 'DS-320');
});

test('Collections find the account when its MAS name differs only in capitals', async () => {
  await seedClerk();
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, false, 'active']];
  // The account keeps the MAS as first encoded; the employee (and Clearing) spell it in capitals.
  await seedAccount({ doi: month + '-01', mas: 'mas-2 ' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [{ incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }]);
  const route = h.load('app/api/collections/route.ts');
  const found = await route.GET(new Request(`http://localhost/api/collections?memberId=MEM-1&programId=DP-1&branch=BR-1&mas=MAS-2`));
  assert.equal(found.status, 200, JSON.stringify(await found.clone().json()));
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '1001 C', orDate: today };
  const saved = await route.POST(request({ branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'GCash', paymentReference: 'GC-778800', controlTotal: 200, collections: [entry] }));
  assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
});

test('a Waiver on the first receipt of a suspended account covers its later receipts in the same batch', async () => {
  await seedClerk();
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const doiMonth = rules.monthName(rules.monthIndex(month) - 4);
  const first = rules.monthName(rules.monthIndex(doiMonth) + 1), second = rules.monthName(rules.monthIndex(doiMonth) + 2);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, false, 'active']];
  await seedAccount({ doi: doiMonth + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [{ incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }]);
  const route = h.load('app/api/collections/route.ts');
  const receipt = (month, nop, orNumber, ifSuspended = '') => ({ memberNumber: 'PH-1', programId: 'DP-1', monthFrom: month, monthTo: month, amountCollected: 350, nopFrom: nop, nopTo: nop, orNumber, orDate: today, ifSuspended });
  const save = (collections) => route.POST(request({ branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'GCash', paymentReference: 'GC-778800', controlTotal: 400, collections }));
  const refused = await (await save([receipt(first, 2, '1001 C'), receipt(second, 3, '1002 C')])).json();
  assert.match(refused.message, /Select Waiver/, 'a suspended account still needs a Waiver');
  const saved = await save([receipt(first, 2, '1001 C', 'Waiver'), receipt(second, 3, '1002 C')]);
  assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
  assert.deepEqual((await query('select or_number, suspended from collections order by nop_from')).map((row) => [row.or_number, row.suspended]), [['1001 C', 'Waiver'], ['1002 C', 'Waiver']], 'the later receipt is saved with the Waiver on record');
});

test('the Attendance Review number counts unmarked system absences of listed employees only', async () => {
  const h = harness();
  h.rows.Users = [[]];
  h.rows.Employees = [[], ['DPE-0002', 'Active One', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Active Two', 'BR-1', 'MAS', 'active'], ['DPE-0004', 'Left', 'BR-1', 'MAS', 'inactive']];
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Active One', employment_status: 'Active' }, { employee_id: 'DPE-0003', full_name: 'Active Two', employment_status: 'Active' }, { employee_id: 'DPE-0004', full_name: 'Left', employment_status: 'Inactive' }]);
  const { systemAbsencesWaiting, SYSTEM_ABSENCE_NOTE } = h.load('lib/auto-absence.ts');
  const absent = (id, employee, date) => ({ attendance_id: id, employee_id: employee, attendance_date: date, attendance_status: 'Absent', notes: SYSTEM_ABSENCE_NOTE });
  await seed('attendance', [
    absent('A1', 'DPE-0002', '2026-10-12'), absent('A2', 'DPE-0003', '2026-10-12'),
    absent('A3', 'DPE-0004', '2026-10-12'),                       // no longer active: not listed in the review, not counted
    absent('A4', 'DPE-0002', '2026-10-08'), absent('A5', 'DPE-0002', '2026-10-08'), // a repeated system row counts once
    absent('A6', 'DPE-0003', '2026-10-08'),
    { attendance_id: 'A7', employee_id: 'DPE-0003', attendance_date: '2026-10-08', attendance_status: 'Not Required', notes: 'No attendance needed marked by admin on 2026-10-13' }, // marked: replaces it
    absent('A8', 'DPE-0002', '2026-10-01'),                       // older than a week
  ]);
  assert.deepEqual(await systemAbsencesWaiting('2026-10-13'), [{ date: '2026-10-12', count: 2 }, { date: '2026-10-08', count: 1 }]);
});

test('a clearing for both kinds stays in the New Sales list while only its Collections are encoded', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila();
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  await seedAccount({ doi: yesterday });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }, { employee_id: 'DPE-0003', full_name: 'MAS-3' }]);
  await seed('clearings', [
    // Both, cleared yesterday; its cash Collections went for approval, which marked it Encoded. No New Sales yet.
    { clearing_id: 'CLR-HALF', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${yesterday}T01:00:00Z`, cleared_date: yesterday, status: 'Encoded', covers: 'Both' },
    // Collections only, yesterday, encoded: nothing left to encode.
    { clearing_id: 'CLR-DONE', branch: 'BR-1', employee_id: 'DPE-0003', employee_name: 'MAS-3', cleared_at: `${yesterday}T01:00:00Z`, cleared_date: yesterday, status: 'Encoded', covers: 'Collections' },
  ]);
  await seed('collections', [
    { collection_id: 'COL-H1', collection_batch_id: 'CBT-H', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: '2001 C', amount_collected: 350, status: 'Posted', remittance_status: 'Pending Remittance Approval', accountable_employee_id: 'DPE-0002', date_remitted: yesterday, encoded_at: `${yesterday}T02:00:00Z`, remittance_method: 'Cash' },
    { collection_id: 'COL-D1', collection_batch_id: 'CBT-D', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: '2002 C', amount_collected: 350, status: 'Posted', remittance_status: 'Pending Remittance Approval', accountable_employee_id: 'DPE-0003', date_remitted: yesterday, encoded_at: `${yesterday}T02:00:00Z`, remittance_method: 'Cash' },
  ]);
  const clearing = h.load('lib/clearing.ts');
  const listed = await clearing.getEncodableClearings('');
  assert.deepEqual(listed.map((item) => [item.id, item.waitingKinds]), [['CLR-HALF', ['New Sales']]], 'listed for New Sales only; the finished one is not listed');
  assert.equal(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'BR-1', yesterday, 'New Sales'), '', 'its New Sales can still be saved for that day');
});

test('a person cleared for New Sales only can be cleared for Collections the same day; twice for one kind only as a new handover', async () => {
  const h = harness();
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  await seed('branches', [{ branch_id: 'BR-1', branch_name_code: 'BR-1', status: 'active' }]);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2', employment_status: 'Active' }]);
  await seed('employee_branches', [{ assignment_id: 'EBA-1', employee_id: 'DPE-0002', branch_id: 'BR-1' }]);
  const clearing = h.load('lib/clearing.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  await runAsSystem(() => clearing.addClearing({ branch: 'BR-1', employeeId: 'DPE-0002', covers: 'New Sales' }));
  await runAsSystem(() => clearing.addClearing({ branch: 'BR-1', employeeId: 'DPE-0002', covers: 'Collections' }));
  // Not yet encoded: the clerk is still asked whether it is a new handover (October 29, 2026), not refused.
  await assert.rejects(() => runAsSystem(() => clearing.addClearing({ branch: 'BR-1', employeeId: 'DPE-0002', covers: 'Both' })), (error) => error.code === 'ALREADY_CLEARED' && /not yet encoded/.test(error.message));
  await assert.rejects(() => runAsSystem(() => clearing.addClearing({ branch: 'BR-1', employeeId: 'DPE-0002', covers: 'Collections' })), (error) => error.code === 'ALREADY_CLEARED');
  assert.deepEqual((await query("select covers from clearings where status = 'Open' order by covers")).map((row) => row.covers), ['Collections', 'New Sales']);
  await runAsSystem(() => clearing.addClearing({ branch: 'BR-1', employeeId: 'DPE-0002', covers: 'Collections', newHandover: true }));
  assert.deepEqual((await query("select covers from clearings where status = 'Open' order by covers")).map((row) => row.covers), ['Collections', 'Collections', 'New Sales']);
});

test('two handovers the same day before encoding: each batch keeps the handover the clerk picked (October 29, 2026)', async () => {
  const h = harness();
  const today = h.load('lib/account-rules.ts').todayInManila();
  await seedAccount({ doi: today });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }, { employee_id: 'DPE-0003', full_name: 'MAS-3' }]);
  // 2:41 PM and 3:18 PM Manila, both Open: nothing encoded yet.
  await seed('clearings', [
    { clearing_id: 'CLR-1ST', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T06:41:00Z`, cleared_date: today, status: 'Open', covers: 'Both' },
    { clearing_id: 'CLR-2ND', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T07:18:00Z`, cleared_date: today, status: 'Open', covers: 'Both' },
  ]);
  const clearing = h.load('lib/clearing.ts');
  const listed = await clearing.getEncodableClearings('');
  assert.deepEqual(listed.map((item) => [item.id, item.handover, item.handovers]).sort(), [['CLR-1ST', 1, 2], ['CLR-2ND', 2, 2]], 'numbered for the picker');
  assert.equal(clearing.handoverLabel(2), '2nd handover');
  assert.equal(await clearing.pickedClearingProblem('CLR-1ST', 'DPE-0002', 'br-1', today, 'Collections'), '');
  assert.match(await clearing.pickedClearingProblem('CLR-1ST', 'DPE-0003', 'BR-1', today, 'Collections'), /not for this batch/);
  // The 1st handover's batch is encoded at 3:30 PM, after the 2nd clearing: it still belongs to the 1st.
  await seed('collections', [{ collection_id: 'COL-1', collection_batch_id: 'CBT-1', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: '4001 C', amount_collected: 350, status: 'Posted', remittance_status: 'Outstanding', accountable_employee_id: 'DPE-0002', date_remitted: today, encoded_at: `${today}T07:30:00Z`, encoded_by_employee_id: 'DPE-7', encoded_by_name: 'Clerk', remittance_method: 'Cash', clearing_id: 'CLR-1ST' }]);
  assert.equal((await clearing.pickedClearings(['COL-1'])).get('COL-1').at, `${today} 14:41`, 'its time received is the 1st handover');
  const progress = new Map((await clearing.withProgress(listed)).map((item) => [item.id, item.entries.total]));
  assert.deepEqual([progress.get('CLR-1ST'), progress.get('CLR-2ND')], [1, 0], 'progress follows the picked handover, not the latest clearing');
  // The picker says which handover already has its batch saved (both stay Open until sent for approval).
  assert.deepEqual((await clearing.getEncodableClearings('')).map((item) => [item.id, item.status, item.batchWaiting ?? []]).sort(), [['CLR-1ST', 'Open', ['Collections']], ['CLR-2ND', 'Open', []]]);
  // A second batch of the 1st handover is a double entry; the 2nd handover's batch is not.
  globalThis.dayongClearingNotRequired = false;
  try {
    // Picking the 1st handover again names the 2nd one to pick, not Clear again in Clearing (October 30, 2026).
    const again = await clearing.waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', today, 'Collections', 'CLR-1ST');
    assert.match(again, /MAS-2's 1st handover \(14:41\), which already has a Collections batch waiting for approval \(1 entry/);
    assert.match(again, /Pick their 2nd handover \(15:18\) in From Clearing/);
    assert.doesNotMatch(again, /clear .* again in Clearing/);
    assert.equal(await clearing.waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', today, 'Collections', 'CLR-2ND'), '');
  } finally { globalThis.dayongClearingNotRequired = true; }
  // Sending the 1st handover's batch closes only that clearing.
  assert.equal(await clearing.closeClearings('DPE-0002', 'BR-1', today, 'REM-1', 'Collections', ['CLR-1ST']), 1);
  assert.deepEqual((await query("select clearing_id, status from clearings order by clearing_id")).map((row) => [row.clearing_id, row.status]), [['CLR-1ST', 'Encoded'], ['CLR-2ND', 'Open']]);
});

test('clearing a person again after their clearing was encoded asks whether it is a new handover (October 23, 2026)', async () => {
  const h = harness();
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  await seed('branches', [{ branch_id: 'BR-1', branch_name_code: 'BR-1', status: 'active' }]);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2', employment_status: 'Active' }]);
  await seed('employee_branches', [{ assignment_id: 'EBA-1', employee_id: 'DPE-0002', branch_id: 'BR-1' }]);
  const clearing = h.load('lib/clearing.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  await runAsSystem(() => clearing.addClearing({ branch: 'BR-1', employeeId: 'DPE-0002', covers: 'Both' }));
  await query("update clearings set status = 'Encoded'");
  // The first batch was encoded: another batch of the same handover needs no new clearing.
  await assert.rejects(() => runAsSystem(() => clearing.addClearing({ branch: 'BR-1', employeeId: 'DPE-0002', covers: 'Collections' })), (error) => error.code === 'ALREADY_CLEARED' && /already cleared in BR-1 today at/.test(error.message));
  // A real new handover is confirmed.
  await runAsSystem(() => clearing.addClearing({ branch: 'BR-1', employeeId: 'DPE-0002', covers: 'Collections', newHandover: true }));
  assert.deepEqual((await query("select status from clearings order by cleared_at")).map((row) => row.status), ['Encoded', 'Open']);
});

test('a DTO batch: a member of a resigned MAS paid at the office, without a clearing; the clerk is accountable', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  // DPE-0001 is the signed-in clerk; DPE-0009 the MAS who resigned. Nobody is in Clearing.
  h.rows.Employees = [[], ['DPE-0001', '=encoder', 'BR-1', 'Entry Clerk', 'active'], ['DPE-0009', 'Old MAS', 'BR-1', 'MAS', 'resigned']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-9', 'DPE-0009', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await seedAccount({ doi: month + '-01', mas: 'Old MAS' });
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: '=encoder' }, { employee_id: 'DPE-0009', full_name: 'Old MAS' }]);
  await seed('program_incentives', [{ incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }]);
  const route = h.load('app/api/collections/route.ts');
  globalThis.dayongClearingNotRequired = false;
  try {
    const found = await route.GET(new Request('http://localhost/api/collections?memberId=MEM-1&programId=DP-1&branch=BR-1&mas=&dto=1'));
    assert.equal(found.status, 200, 'any account of the branch, whatever its MAS');
    const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '3001 C', orDate: today };
    const batch = { dto: true, branch: 'BR-1', mas: 'ignored', accountableEmployeeId: 'DPE-0009', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'Cash', controlTotal: 350, collections: [entry] };
    const penalized = await route.POST(request({ ...batch, penalty: 50, penaltyNote: 'Late' }));
    assert.equal(penalized.status, 400);
    assert.match((await penalized.json()).message, /no MAS to charge a penalty/);
    const saved = await route.POST(request(batch));
    assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
    const [row] = await query('select mas, accountable_employee_id, accountable_name, accountable_role, collected_by_role, remittance_amount from collections');
    assert.deepEqual({ ...row, remittance_amount: Number(row.remittance_amount) },
      { mas: 'Old MAS', accountable_employee_id: 'DPE-0001', accountable_name: '=encoder', accountable_role: 'DTO', collected_by_role: 'DTO', remittance_amount: 350 },
      'the account keeps its MAS; the clerk is accountable; DTO earns no incentive, so all ₱350 is remitted');
    const { entries } = await h.load('lib/todays-entries.ts').getEntriesForRange(today, today, 'encoded', {});
    assert.deepEqual(entries.map((entry) => entry.person), ['DTO'], 'shown as DTO, not the clerk or the MAS');
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('a Cash collections batch records the cash counted and its short on the slip (owner, November 27, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0001', '=encoder', 'BR-1', 'Entry Clerk', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: '=encoder' }]);
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '3101 C', orDate: today };
  // A DTO batch (no incentive): the entries need ₱350; the clerk counted ₱300.
  const batch = { dto: true, branch: 'BR-1', mas: '', accountableEmployeeId: '', dateRemitted: today, collectedBy: 'DTO', paymentMethod: 'Cash', cashCount: { 100: 3 }, controlTotalNote: 'Member to bring the rest', collections: [entry] };
  globalThis.dayongClearingNotRequired = false;
  try {
    const saved = await h.load('app/api/collections/route.ts').POST(request(batch));
    const body = await saved.json();
    assert.equal(saved.status, 201, JSON.stringify(body));
    assert.match(body.message, /Cash count short by ₱50\.00 \(TOV-/);
    const [variance] = await query('select control_total::float8 as control, system_total::float8 as system, difference::float8 as difference, note from turnover_variances');
    assert.deepEqual(variance, { control: 300, system: 350, difference: -50, note: 'Cash counted ₱300.00 (₱100×3): Member to bring the rest' });
    const slip = await lastSlip();
    assert.deepEqual([slip.status, slip.expected, slip.actual], ['Discrepancy', 350, 300]);
    assert.match(slip.remarks, /Cash count short by ₱50\.00 \(TOV-.*\): Cash counted ₱300\.00 \(₱100×3\): Member to bring the rest/);
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('a turnover sheet short or over still saves, is recorded, sends the slip to Discrepancy and is settled on approval (October 29, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0001', '=encoder', 'BR-1', 'Entry Clerk', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: '=encoder' }]);
  await seedConfirmedCount();
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '3001 C', orDate: today };
  // A DTO batch (no incentive): the entries need ₱350; the turnover sheet says ₱300.
  const batch = { dto: true, branch: 'BR-1', mas: '', accountableEmployeeId: '', dateRemitted: today, collectedBy: 'DTO', paymentMethod: 'Cash', controlTotal: 300, controlTotalNote: 'Member to bring the rest', collections: [entry] };
  const controls = h.load('lib/entry-controls.ts');
  assert.equal(controls.controlTotalDifference(300, 350), -50);
  assert.equal(controls.controlTotalStatus(300, 350).tone, 'variance');
  assert.match(controls.controlTotalStatus(300, 350).text, /^Short by ₱50\.00/);
  assert.match(controls.controlTotalStatus(400, 350).text, /^Over by ₱50\.00/);
  assert.equal(controls.controlTotalStatus(350, 350).tone, 'match');
  globalThis.dayongClearingNotRequired = false;
  try {
    const saved = await h.load('app/api/collections/route.ts').POST(request(batch));
    const body = await saved.json();
    assert.equal(saved.status, 201, JSON.stringify(body));
    assert.match(body.message, /Turnover sheet short by ₱50\.00 \(TOV-/);
    const [variance] = await query('select kind, entry_ids, control_total::float8 as control, system_total::float8 as system, difference::float8 as difference, note, status, remittance_id, encoded_by_name from turnover_variances');
    const slip = await lastSlip();
    assert.deepEqual({ ...variance, entry_ids: variance.entry_ids.length }, { kind: 'Collections', entry_ids: 1, control: 300, system: 350, difference: -50, note: 'Member to bring the rest', status: 'Open', remittance_id: slip.id, encoded_by_name: '=encoder' });
    // The cash slip records what was handed over, so it is a Discrepancy and says why.
    assert.deepEqual([slip.status, slip.expected, slip.actual, slip.difference], ['Discrepancy', 350, 300, -50]);
    assert.match(slip.remarks, /Turnover sheet short by ₱50\.00 \(TOV-.*\): Member to bring the rest/);
    const breakdown = await h.load('lib/remittance-discrepancy.ts').getDiscrepancyBreakdown(slip.id);
    assert.match(breakdown.causes[0], /turnover sheet short by ₱50\.00 .* the sheet says ₱300\.00, the entries ₱350\.00/);
    const { categories } = await h.load('lib/exceptions.ts').findExceptions();
    assert.equal(categories.find((item) => item.category === 'turnover').total, 1, 'listed in Exceptions while open');
    // The clerk's report shows it in the cash, so Remaining Cash on Hand is the ₱300 really received.
    const report = () => h.load('lib/clerk-report.ts').buildClerkReport('daily', today, { employeeId: 'DPE-0001', name: '=encoder', branch: 'BR-1' });
    let cash = (await report()).cash;
    assert.deepEqual([cash.collectionNet, cash.turnoverShortOver, cash.turnoverSettled, cash.totalCashIn], [350, -50, 0, 300]);
    assert.equal((await report()).turnover.openCount, 1);
    // The report cannot be approved in Audits while it is not settled.
    await query("insert into daily_audits (audit_id, report_date, employee_id, employee_name, status) values ('AUD-T', $1, 'DPE-0001', '=encoder', 'Draft')", [today]);
    const admin = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
    const approveAudit = () => admin.load('app/api/audit/route.ts').PATCH(request({ date: today, employeeId: 'DPE-0001', decision: 'approve' }));
    assert.match(JSON.stringify(await (await approveAudit()).json()), /turnover sheet short or over not settled yet: TOV-.*short by ₱50\.00/);
    // The slip's approval needs how it was settled; the MAS paid the ₱50 now, so it comes in on today's report.
    const patch = (reason) => admin.load('app/api/remittances/route.ts').PATCH(request({ remittanceId: slip.id, decision: 'approve', reason, settleCash: true }));
    assert.match(JSON.stringify(await (await patch('')).json()), /Explain how the remittance discrepancy was resolved/);
    const approved = await patch('Member paid the ₱50 the next day');
    assert.equal(approved.status, 200, JSON.stringify(await approved.clone().json()));
    const [settled] = await query('select status, resolution, resolved_by_name, settlement, settled_cash::float8 as cash, settled_on::text as day from turnover_variances');
    assert.deepEqual(settled, { status: 'Resolved', resolution: 'Member paid the ₱50 the next day', resolved_by_name: 'Admin', settlement: 'Paid by MAS', cash: 50, day: today });
    cash = (await report()).cash;
    assert.deepEqual([cash.turnoverShortOver, cash.turnoverSettled, cash.totalCashIn], [-50, 50, 350], 'the short and the cash that settled it');
    const audited = await approveAudit();
    assert.equal(audited.status, 200, JSON.stringify(await audited.clone().json()));
    assert.equal((await h.load('lib/exceptions.ts').findExceptions()).categories.find((item) => item.category === 'turnover').total, 0);
    // A matching batch records nothing.
    await h.load('app/api/collections/route.ts').POST(request({ ...batch, controlTotal: 350, collections: [{ ...entry, monthFrom: rules.monthName(rules.monthIndex(month) + 2), monthTo: rules.monthName(rules.monthIndex(month) + 2), nopFrom: 3, nopTo: 3, orNumber: '3002 C' }] }));
    assert.equal((await query('select count(*)::int as n from turnover_variances'))[0].n, 1);
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('the Entry Clerk edits a remittance waiting for approval to fix its short or over; the turnover short or over follows (December 1, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0001', '=encoder', 'BR-1', 'Entry Clerk', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: '=encoder' }]);
  await seedConfirmedCount();
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '3051 C', orDate: today };
  globalThis.dayongClearingNotRequired = false;
  try {
    const saved = await h.load('app/api/collections/route.ts').POST(request({ dto: true, branch: 'BR-1', mas: '', accountableEmployeeId: '', dateRemitted: today, collectedBy: 'DTO', paymentMethod: 'Cash', controlTotal: 300, collections: [entry] }));
    assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
    const slipId = (await lastSlip()).id;
    const edit = async (actualAmount, reason) => { const response = await h.load('app/api/remittances/route.ts').PUT(request({ remittanceId: slipId, actualAmount, reason })); return { status: response.status, body: await response.json() }; };
    const variance = async () => (await query('select control_total::float8 as control, difference::float8 as difference, status, settlement from turnover_variances'))[0];

    assert.match((await edit(320, 'x')).body.error, /reason/);
    assert.match((await edit(300, 'Typed it again')).body.error, /already ₱300\.00/);
    h.setUser({ userId: 'USR-8', employeeId: 'DPE-8', name: 'Other', roleNames: ['Entry Clerk'], permissions: {} });
    assert.match((await edit(350, 'Not my batch')).body.error, /Only the Entry Clerk who encoded/);
    h.setUser({ userId: 'USR-1', employeeId: 'DPE-0001', name: '=encoder', roleNames: ['Entry Clerk'], permissions: {} });

    // Still short after a partial edit: the slip stays a Discrepancy and the turnover short moves with it.
    const partial = await edit(320, 'MAS handed over 320, typed 300');
    assert.equal(partial.status, 200, JSON.stringify(partial.body));
    assert.deepEqual([partial.body.remittance.status, partial.body.remittance.difference], ['Discrepancy', -30]);
    assert.deepEqual(await variance(), { control: 320, difference: -30, status: 'Open', settlement: null });
    let slip = await lastSlip();
    assert.deepEqual([slip.status, slip.expected, slip.actual, slip.difference], ['Discrepancy', 350, 320, -30]);
    assert.match(slip.remarks, /Edited by =encoder on .*: cash received ₱300\.00 → ₱320\.00; reason: MAS handed over 320, typed 300/);
    assert.match(slip.remarks, /Turnover sheet short by ₱50\.00/, 'the remarks the system wrote stay');

    // Matching now: settled as Remittance corrected, no cash short in the report, the slip waits for a normal approval.
    const full = await edit(350, 'Counted again: 350');
    assert.equal(full.status, 200, JSON.stringify(full.body));
    assert.deepEqual(await variance(), { control: 350, difference: 0, status: 'Resolved', settlement: 'Remittance corrected' });
    slip = await lastSlip();
    assert.deepEqual([slip.status, slip.actual, slip.difference], ['Pending Approval', 350, 0]);
    const report = await h.load('lib/clerk-report.ts').buildClerkReport('daily', today, { employeeId: 'DPE-0001', name: '=encoder', branch: 'BR-1' });
    assert.deepEqual([report.cash.turnoverShortOver, report.turnover.openCount], [0, 0]);
    assert.equal((await query(`select count(*)::int as n from record_corrections where record_id = '${slipId}'`))[0].n, 2, 'each reason is kept');

    // Once decided it can no longer be edited.
    const admin = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
    const approved = await admin.load('app/api/remittances/route.ts').PATCH(request({ remittanceId: slipId, decision: 'approve' }));
    assert.equal(approved.status, 200, JSON.stringify(await approved.clone().json()));
    assert.match((await edit(340, 'After approval')).body.error, /approved and can no longer be edited/);
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('an entry corrected on a slip with an open short or over moves the turnover system total; settled as Entries corrected when nothing is left (December 3, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0001', '=encoder', 'BR-1', 'Entry Clerk', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: '=encoder' }]);
  await seedConfirmedCount();
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '3061 C', orDate: today };
  globalThis.dayongClearingNotRequired = false;
  try {
    const saved = await h.load('app/api/collections/route.ts').POST(request({ dto: true, branch: 'BR-1', mas: '', accountableEmployeeId: '', dateRemitted: today, collectedBy: 'DTO', paymentMethod: 'Cash', controlTotal: 300, collections: [entry] }));
    assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
    const slipId = (await lastSlip()).id;
    const [link] = await query('select collection_id as id, amount::float8 as amount from remittance_collections where remittance_id = $1', [slipId]);
    const variance = async () => (await query('select control_total::float8 as control, system_total::float8 as system, difference::float8 as difference, status, settlement from turnover_variances'))[0];
    assert.deepEqual(await variance(), { control: 300, system: link.amount, difference: 300 - link.amount, status: 'Open', settlement: null });
    const { inTransaction } = h.load('lib/db.ts'), { followSlip } = h.load('lib/entry-edit.ts'), { runAsSystem } = h.load('lib/encoder-context.ts');
    // Part of the way: still open, worked out against the new total.
    await runAsSystem(() => inTransaction((tx) => followSlip(tx, link.id, slipId, link.amount - 20)));
    assert.deepEqual(await variance(), { control: 300, system: link.amount - 20, difference: 320 - link.amount, status: 'Open', settlement: null });
    // The entry now matches what was handed over: no cash short, nothing left open.
    await runAsSystem(() => inTransaction((tx) => followSlip(tx, link.id, slipId, 300)));
    assert.deepEqual(await variance(), { control: 300, system: 300, difference: 0, status: 'Resolved', settlement: 'Entries corrected' });
    const report = await h.load('lib/clerk-report.ts').buildClerkReport('daily', today, { employeeId: 'DPE-0001', name: '=encoder', branch: 'BR-1' });
    assert.deepEqual([report.cash.turnoverShortOver, report.turnover.openCount], [0, 0]);
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('approving an audit approves the report\'s remittances waiting for approval, all or none (November 19, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0001', '=encoder', 'BR-1', 'Entry Clerk', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: '=encoder' }]);
  await seedConfirmedCount();
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '3101 C', orDate: today };
  globalThis.dayongClearingNotRequired = false;
  try {
    // A matching cash DTO batch goes straight to a slip waiting for approval.
    const saved = await h.load('app/api/collections/route.ts').POST(request({ dto: true, branch: 'BR-1', mas: '', accountableEmployeeId: '', dateRemitted: today, collectedBy: 'DTO', paymentMethod: 'Cash', controlTotal: 350, collections: [entry] }));
    assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
    const slip = await lastSlip();
    assert.equal(slip.status, 'Pending Approval');
    await query("insert into daily_audits (audit_id, report_date, employee_id, employee_name, status) values ('AUD-R', $1, 'DPE-0001', '=encoder', 'Draft')", [today]);
    const admin = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
    const approveAudit = () => admin.load('app/api/audit/route.ts').PATCH(request({ date: today, employeeId: 'DPE-0001', decision: 'approve' }));
    // A slip that cannot be approved (paid by GCash with no receipt photo) stops the audit too: nothing is approved by halves.
    await query("update collections set remittance_method = 'GCash'");
    const refused = await approveAudit();
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).message, new RegExp(`also approves its remittances.*${slip.id}: Attach the receipt photo`));
    assert.equal((await query("select status from daily_audits where audit_id = 'AUD-R'"))[0].status, 'Draft');
    assert.equal((await lastSlip()).status, 'Pending Approval');
    await query("update collections set remittance_method = 'Cash'");
    const approved = await approveAudit();
    const body = await approved.json();
    assert.equal(approved.status, 200, JSON.stringify(body));
    assert.deepEqual([body.audit.status, body.audit.remittancesApproved, body.audit.remittancesLeft], ['Approved', [slip.id], []]);
    const decided = await lastSlip();
    assert.equal(decided.status, 'Approved', 'the slip is approved with the audit');
    const [row] = await query('select remittance_status, linked_remittance_id from collections');
    assert.deepEqual(row, { remittance_status: 'Remitted', linked_remittance_id: slip.id }, 'its entries are Remitted');
    assert.equal((await query("select decision_by_name from remittances where remittance_id = $1", [slip.id]))[0].decision_by_name, 'Admin');
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('an Entry Clerk report is per branch for a clerk who encodes for several', async () => {
  const h = harness();
  const collection = (id, branch, amount, net) => { const row = Array(41).fill(''); Object.assign(row, { 0: id, 5: 'DP-1', 6: branch, 7: 'Maria', 9: '2026-09-03', 10: amount, 19: 'Posted', 20: '2026-09-03T02:00:00.000Z', 22: 'DPE-7', 24: '2026-09-03T02:00:00.000Z', 26: net, 28: 'Outstanding', 31: 'Maria' }); return row; };
  h.rows.Collections = [[], collection('COL-A', 'AGDAO', 1000, 900), collection('COL-T', 'TORIL', 500, 450)];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program']];
  await h.sync();
  await seedDeposits([
    ['DEP-A', '2026-09-03', 'DPE-7', 'Clerk', 'AGDAO', 'DSRDPI', 700, 'RCBC', '', '', 'Posted', '', ''],
    ['DEP-T', '2026-09-03', 'DPE-7', 'Clerk', 'TORIL', 'DSRDPI', 300, 'RCBC', '', '', 'Posted', '', ''],
  ]);
  // Notes saved before reports were split (no branch in the key) belong to the primary branch (AGDAO).
  await seedNotes([
    ['DPE-7|daily|2026-09-03', 'DPE-7', 'daily', '2026-09-03', 120, 'Old notes', '', '', '', ''],
    ['DPE-7|daily|2026-09-03|TORIL', 'DPE-7', 'daily', '2026-09-03', 0, 'Toril notes', '', '', '', '', 50, 'Counted at Toril', '', 'Clerk'],
  ]);
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const clerk = { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' };
  const agdao = await buildClerkReport('daily', '2026-09-03', clerk, 'AGDAO');
  assert.deepEqual([agdao.branch, agdao.collection.total.gross, agdao.cash.forwardedToBank, agdao.notes.specificRemarks, agdao.cash.pendingCash, agdao.cash.cashBeg], ['AGDAO', 1000, 700, 'Old notes', 120, 0]);
  const toril = await buildClerkReport('daily', '2026-09-03', clerk, 'toril');
  assert.deepEqual([toril.collection.total.gross, toril.cash.forwardedToBank, toril.notes.specificRemarks, toril.cash.pendingCash, toril.cash.cashBeg], [500, 300, 'Toril notes', 0, 50], 'case does not matter');
  assert.deepEqual(toril.encodedBranches, ['AGDAO', 'TORIL'], 'every branch encoded in the period is offered');
  const all = await buildClerkReport('daily', '2026-09-03', clerk);
  assert.deepEqual([all.collection.total.gross, all.cash.forwardedToBank], [1500, 1000], 'every branch (Audits)');
  assert.deepEqual(all.byBranch.map((line) => [line.branch, line.gross]), [['AGDAO', 1000], ['TORIL', 500]], 'Audits show each branch, each equal to its own report');
  assert.equal(all.notes.specificRemarks, 'Old notes\n\nTORIL: Toril notes', "All branches (Audits) shows every branch's notes, labelled by branch");
  assert.equal(all.notes.pendingCash, 120);
  assert.equal(all.cash.cashBeg, 50, "each branch's typed Cash Beg added together");
});

test('Clearing shows who approved or returned each kind', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila();
  await seedAccount({ doi: today });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('clearings', [{ clearing_id: 'CLR-D', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T00:30:00Z`, cleared_date: today, status: 'Encoded', covers: 'Collections' }]);
  await seed('remittances', [{ remittance_id: 'REM-D', branch: 'BR-1', mas: 'MAS-2', date_remitted: today, status: 'Approved', decision_by_name: 'BAUTISTA, JO-ANN E.', decision_at: `${today}T02:15:00Z` }]);
  await seed('collections', [{ collection_id: 'COL-D', collection_batch_id: 'CBT-D', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: '4001 C', amount_collected: 350, status: 'Posted', remittance_status: 'Remitted', linked_remittance_id: 'REM-D', accountable_employee_id: 'DPE-0002', date_remitted: today, encoded_at: `${today}T01:00:00Z`, remittance_method: 'Cash' }]);
  const clearing = h.load('lib/clearing.ts');
  const [line] = await clearing.withProgress((await clearing.getClearingPage('')).clearings.filter((item) => item.id === 'CLR-D'));
  assert.equal(line.stage, 'Approved');
  assert.deepEqual(line.kinds[0].decisions, [{ status: 'Approved', by: 'BAUTISTA, JO-ANN E.', at: `${today} 10:15` }]);
});

test('a clearing for both kinds still covers an earlier Date Remitted for the kind not yet encoded', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila();
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  await seedAccount({ doi: yesterday });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  // Cleared today for both; the Collections (Date Remitted moved to yesterday) went for approval, so it is Encoded.
  await seed('clearings', [{ clearing_id: 'CLR-B', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T00:30:00Z`, cleared_date: today, status: 'Encoded', covers: 'Both' }]);
  await seed('collections', [{ collection_id: 'COL-B', collection_batch_id: 'CBT-B', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: '5001 C', amount_collected: 350, status: 'Posted', remittance_status: 'Pending Remittance Approval', accountable_employee_id: 'DPE-0002', date_remitted: yesterday, encoded_at: `${today}T01:00:00Z`, remittance_method: 'Cash' }]);
  const clearing = h.load('lib/clearing.ts');
  globalThis.dayongClearingNotRequired = false;
  try {
    assert.equal(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'BR-1', yesterday, 'New Sales'), '', 'its New Sales are still waiting');
    assert.match(await clearing.clearingProblem('DPE-0002', 'MAS-2', 'BR-1', yesterday, 'Collections'), /not in Clearing for Collections/, 'its Collections are already encoded');
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('a Date Remitted moved earlier with a reason counts the cash as received that day', async () => {
  const h = harness();
  await seedAccount({ doi: '2026-09-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  // Cleared on Tuesday the 13th at 12:08; the MAS really remitted on Monday the 12th (entry clerks' meeting).
  await seed('clearings', [{ clearing_id: 'CLR-M', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: '2026-10-13T04:08:00Z', cleared_date: '2026-10-13', status: 'Open', covers: 'Both' }]);
  const row = (id, reason) => ({ collection_id: id, collection_batch_id: `CBT-${id}`, enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: `${id} C`, amount_collected: 350, status: 'Posted', remittance_status: 'Outstanding', accountable_employee_id: 'DPE-0002', date_remitted: '2026-10-12', date_remitted_reason: reason, encoded_at: '2026-10-13T06:12:00Z', remittance_method: 'Cash' });
  await seed('collections', [row('M1', "Entry clerks' meeting"), row('M2', null)]);
  const { receivedAtOf } = h.load('lib/remittance-workflow.ts');
  const item = (id) => ({ id, encodedAt: '2026-10-13 14:12', dateRemitted: '2026-10-12', accountableEmployeeId: 'DPE-0002', branch: 'BR-1', kind: 'Collections' });
  assert.deepEqual(await receivedAtOf([item('M1')]), { date: '2026-10-12', time: '00:00' }, 'moved with a reason: received on the Date Remitted');
  assert.deepEqual(await receivedAtOf([item('M2')]), { date: '2026-10-13', time: '12:08' }, 'no reason: the clearing time, as before');
  // OR dated Sunday the 11th: due 3:00 PM Monday the 12th, so the moved batch keeps its incentive.
  assert.equal(h.load('lib/remittance-deadline.ts').keepsIncentive('2026-10-11', '2026-10-12 00:00'), true);
  // Remittances shows why the Date Remitted was changed (October 19, 2026).
  const { dateRemittedReasons } = h.load('lib/remittance-workflow.ts');
  assert.deepEqual([...await dateRemittedReasons()], [['M1', { date: '2026-10-12', reason: "Entry clerks' meeting" }]], 'only entries with a reason');
  assert.equal((await dateRemittedReasons(['M2'])).size, 0);
  assert.equal((await dateRemittedReasons([])).size, 0);
});

test('Remittances explains a discrepancy: balanced when made, then a correction raised one entry share', async () => {
  const h = harness();
  await seedAccount({ doi: '2026-09-01' });
  await seed('remittances', [{ remittance_id: 'REM-D', branch: 'BR-1', status: 'Pending Approval', remittance_type: 'Collections', created_at: '2026-10-17T03:20:28Z', date_remitted: '2026-10-17', time_remitted: '11:00', gross_collection: 404.8, total_remittance: 404.8, difference: 0, fidelity_amount: 0 }]);
  await seed('collections', [{ collection_id: 'C-D', collection_batch_id: 'CBT-D', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: '08878T', amount_collected: 460, status: 'Posted', remittance_status: 'Pending Remittance Approval', linked_remittance_id: 'REM-D', remittance_amount: 404.8, encoded_by_employee_id: 'DPE-0007' }]);
  await seed('remittance_collections', [{ remittance_collection_id: 'RCL-D', remittance_id: 'REM-D', collection_id: 'C-D', amount: 404.8 }]);
  // A correction moves the entry to another program; its share and the slip follow (as followSlip does).
  await query(`select set_config('app.user_name', 'it clerk', false)`);
  await query(`update collections set remittance_amount = 414 where collection_id = 'C-D'`);
  await query(`update remittance_collections set amount = 414 where remittance_collection_id = 'RCL-D'`);
  await query(`update remittances set gross_collection = 414, difference = -9.2 where remittance_id = 'REM-D'`);
  await query(`select set_config('app.user_name', '', false)`);
  await seed('record_corrections', [{ correction_id: 'COR-D', module: 'Edit Collection', record_id: 'C-D', reason: 'D-460 to D-460 (59B)', corrected_at: new Date().toISOString() }]);
  const { getDiscrepancyBreakdown } = h.load('lib/remittance-discrepancy.ts');
  const result = await getDiscrepancyBreakdown('REM-D');
  assert.deepEqual([result.expected, result.actual, result.difference, result.expectedAtStart, result.actualAtStart], [414, 404.8, -9.2, 404.8, 404.8]);
  assert.match(result.causes[0], /balanced when it was made/);
  assert.match(result.causes[1], /expected amount went up by ₱9\.20 .*entry C-D \(OR 08878T\) was corrected: "D-460 to D-460 \(59B\)", by it clerk/);
  assert.deepEqual(result.changes.map((change) => [change.what, change.from, change.to, change.entryId]), [['Entry share', 404.8, 414, 'C-D'], ['Expected', 404.8, 414, 'C-D']]);
  assert.deepEqual(result.entries.map((entry) => [entry.id, entry.shareOnSlip, entry.shareNow]), [['C-D', 414, 414]]);
  await assert.rejects(getDiscrepancyBreakdown('REM-D', 'DPE-0099'), /only view remittances you encoded/);
  await assert.rejects(getDiscrepancyBreakdown('REM-NONE'), /not found/);
});

test('the clearing receipt time survives Encoded status and late encoding for either kind', async () => {
  const h = harness();
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('clearings', [
    { clearing_id: 'CLR-RECEIPT', branch: 'BR-1', employee_id: 'DPE-0002', cleared_at: '2026-09-26T06:59:00Z', cleared_date: '2026-09-26', status: 'Open', covers: 'Both' },
    { clearing_id: 'CLR-FUTURE', branch: 'BR-1', employee_id: 'DPE-0002', cleared_at: '2026-09-27T01:00:00Z', cleared_date: '2026-09-27', status: 'Encoded', covers: 'Both' },
  ]);
  const { clearedAt } = h.load('lib/clearing.ts');
  for (const kind of ['Collections', 'New Sales']) {
    assert.equal(await clearedAt('DPE-0002', ' br-1 ', '2026-09-25', '2026-09-26 16:00', kind), '2026-09-26 14:59');
  }
  await query("update clearings set status='Encoded' where clearing_id='CLR-RECEIPT'");
  for (const kind of ['Collections', 'New Sales']) {
    assert.equal(await clearedAt('DPE-0002', 'BR-1', '2026-09-25', '2026-09-26 16:00', kind), '2026-09-26 14:59', 'Encoded does not erase when cash was received');
  }
  await query("update clearings set status='Removed' where clearing_id='CLR-RECEIPT'");
  assert.equal(await clearedAt('DPE-0002', 'BR-1', '2026-09-25', '2026-09-26 16:00', 'Collections'), '', 'neither a removed nor a future clearing counts');
});

test('remittance totals and automatic submission keep incentives for on-time clearing after 3 PM', async () => {
  const h = harness();
  deadlineHeaders(h);
  h.rows.Remittances[0][12] = 'Difference';
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  await seedAccount({ doi: '2026-09-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }, { employee_id: 'DPE-0003', full_name: 'Late MAS' }]);
  await seed('clearings', [{ clearing_id: 'CLR-ONTIME', branch: 'BR-1', employee_id: 'DPE-0002', cleared_at: '2026-09-26T07:00:00Z', cleared_date: '2026-09-26', status: 'Encoded', covers: 'Both' }]);
  await seed('remittances', [{ remittance_id: 'REM-PENDING', status: 'Pending Approval' }]);
  const row = (id, extra = {}) => ({ collection_id: id, collection_batch_id: `CBT-${id}`, enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', mas: 'MAS-2', accountable_name: 'MAS-2', or_number: `${id} C`, or_date: '2026-09-25', amount_collected: 350, remittance_amount: 270, status: 'Posted', remittance_status: 'Outstanding', accountable_employee_id: 'DPE-0002', date_remitted: '2026-09-26', encoded_at: '2026-09-26T08:00:00Z', remittance_method: 'Cash', ...extra });
  await seed('collections', [row('ONTIME'), row('PENDING', { remittance_status: 'Pending Remittance Approval', linked_remittance_id: 'REM-PENDING' }), row('LATE', { accountable_employee_id: 'DPE-0003', accountable_name: 'Late MAS' })]);
  const workflow = h.load('lib/remittance-workflow.ts');
  const dashboard = await workflow.getRemittanceDashboard();
  assert.equal(dashboard.summary.outstandingAmount, 890, '270 on-time + 270 pending as recorded + 350 genuinely late');
  assert.equal(dashboard.accountability.find((item) => item.employeeId === 'DPE-0002').outstandingAmount, 540, 'waiting for approval never makes cleared cash late');
  assert.equal((await workflow.submitReadyEntries(['ONTIME'])).length, 1);
  const slip = await lastSlip();
  assert.equal(slip.expected, 270, 'encoding at 4 PM keeps the incentive when cleared by 3 PM');
  assert.equal(slip.time_remitted, '15:00', 'the slip records the clearing time, including the exact cutoff');
  assert.equal((await collectionState('ONTIME')).forfeited, null, 'no forfeiture is written');
});

test('a clerk can edit their own deposit (not a voided one, not another clerk\'s)', async () => {
  const h = harness();
  await seedDeposits([
    ['DEP-1', '2026-10-12', 'DPE-7', 'Clerk', 'MINTAL', 'DSRDPI', 992, 'RCBC', 'SUYMAN, NELSON', '', 'Posted', '', ''],
    ['DEP-2', '2026-10-12', 'DPE-7', 'Clerk', 'MINTAL', 'DSRDPI', 50, 'RCBC', '', '', 'Voided', 'Typed twice', ''],
  ]);
  const { editDeposit } = h.load('lib/clerk-cash.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const changes = { date: '2026-10-13', bankAccount: 'DSRDPI', amount: 990, transferType: 'RCBC', mas: 'SUYMAN, NELSON', remarks: 'Ref 01101026001363' };
  await runAsSystem(() => editDeposit('DEP-1', changes, { employeeId: 'DPE-7', isAdmin: false }));
  const [edited] = await query("select deposit_date::text as date, bank_account_name, amount::float8 as amount, transfer_type, mas, remarks, employee_id, status from bank_deposits where deposit_id = 'DEP-1'");
  assert.deepEqual(Object.values(edited), ['2026-10-13', 'DSRDPI', 990, 'RCBC', 'SUYMAN, NELSON', 'Ref 01101026001363', 'DPE-7', 'Posted'], 'one update by ID; the clerk and status stay');
  await assert.rejects(() => runAsSystem(() => editDeposit('DEP-1', changes, { employeeId: 'DPE-8', isAdmin: false })), /only deposits you recorded/);
  await runAsSystem(() => editDeposit('DEP-1', changes, { employeeId: 'DPE-8', isAdmin: true }));
  await assert.rejects(() => runAsSystem(() => editDeposit('DEP-2', changes, { employeeId: 'DPE-7', isAdmin: false })), /voided deposit cannot be edited/);
  await assert.rejects(() => runAsSystem(() => editDeposit('DEP-1', { ...changes, amount: 0 }, { employeeId: 'DPE-7', isAdmin: false })), /amount deposited/);
  // Remarks (owner, October 14, 2026): numbers, or letters and numbers; never letters only; required.
  await assert.rejects(() => runAsSystem(() => editDeposit('DEP-1', { ...changes, remarks: 'Already deposited' }, { employeeId: 'DPE-7', isAdmin: false })), /letters only are not accepted/);
  await assert.rejects(() => runAsSystem(() => editDeposit('DEP-1', { ...changes, remarks: '' }, { employeeId: 'DPE-7', isAdmin: false })), /Enter the remarks/);
  await runAsSystem(() => editDeposit('DEP-1', { ...changes, remarks: '01101026001363' }, { employeeId: 'DPE-7', isAdmin: false }));
});

test('Fidelity handed in after encoding: its own slip, in the report at once, approved like any slip', async () => {
  const h = harness();
  deadlineHeaders(h);
  const { createFidelitySlip, decideCashRemittance } = h.load('lib/remittance-workflow.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }, { employee_id: 'DPE-7', full_name: 'Clerk' }]);
  const { id: fidelityId } = await runAsSystem(() => createFidelitySlip({ masEmployeeId: 'DPE-0002', masName: 'MAS-2', branch: 'MINTAL', amount: 30, date: '2026-10-13', remarks: 'For the Oct 12 collections' }));
  const values = await slipOf(fidelityId);
  assert.deepEqual([values.branch, values.mas, values.date, values.status, values.expected, values.actual, values.accountable_employee_id, values.collection_count, values.fidelity, values.type],
    ['MINTAL', 'MAS-2', '2026-10-13', 'Pending Approval', 30, 30, 'DPE-0002', 0, 30, 'Fidelity'], 'a slip with no entries whose amount is the Fidelity');
  await assert.rejects(() => runAsSystem(() => createFidelitySlip({ masEmployeeId: 'DPE-0002', masName: 'MAS-2', branch: 'MINTAL', amount: 0, date: '2026-10-13' })), /Fidelity amount/);

  // The clerk's report: Fidelity slips the clerk recorded in the period and branch are cash in (Fidelity Bond).
  await query('delete from remittances');
  await seed('remittances', [
    { remittance_id: 'REM-F1', branch: 'MINTAL', mas: 'MAS-2', date_remitted: '2026-10-13', status: 'Pending Approval', remittance_type: 'Fidelity', fidelity_amount: 30, accountable_employee_id: 'DPE-0002', received_by_employee_id: 'DPE-7', encoded_by_employee_id: 'DPE-7', remarks: 'Late Fidelity' },
    { remittance_id: 'REM-F2', branch: 'MINTAL', mas: 'MAS-2', date_remitted: '2026-10-13', status: 'Voided', remittance_type: 'Fidelity', fidelity_amount: 99, accountable_employee_id: 'DPE-0002', received_by_employee_id: 'DPE-7', encoded_by_employee_id: 'DPE-7' },
    { remittance_id: 'REM-F3', branch: 'TORIL', mas: 'MAS-2', date_remitted: '2026-10-13', status: 'Pending Approval', remittance_type: 'Fidelity', fidelity_amount: 40, accountable_employee_id: 'DPE-0002', received_by_employee_id: 'DPE-7', encoded_by_employee_id: 'DPE-7' },
  ]);
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const report = await buildClerkReport('daily', '2026-10-13', { employeeId: 'DPE-7', name: 'Clerk', branch: 'MINTAL' }, 'MINTAL');
  assert.deepEqual(report.fidelitySlips.map((item) => [item.id, item.amount]), [['REM-F1', 30]], 'not the voided one, not another branch');
  assert.equal(report.cash.fidelity, 30);
  assert.deepEqual(report.fidelityReceived.map((item) => [item.id, item.kind, item.amount]), [['REM-F1', 'slip', 30]]);
  assert.equal(report.fidelityReceived.reduce((sum, item) => sum + item.amount, 0), report.cash.fidelity, 'the Fidelity list adds up to the Fidelity Bond line');

  // Approving a Fidelity slip needs no entries.
  const remittancesHeader = Array(28).fill(''); remittancesHeader[12] = 'Difference'; remittancesHeader[26] = 'time_remitted'; remittancesHeader[27] = 'cash_count';
  const collectionsHeader = Array(39).fill(''); collectionsHeader[28] = 'Remittance Status'; collectionsHeader[38] = 'forfeited_incentive';
  h.rows.Collections = [collectionsHeader];
  h.rows.Remittances = [remittancesHeader, ['REM-F1', 'MINTAL', 'MAS-2', '2026-10-13', 'Pending Approval', '', 'U9', 'DPE-7', 'Clerk', '', 30, 30, 0, 'DPE-0002', 'MAS', 0, 'DPE-7', 'Clerk', '', '', '', '', 'Late Fidelity', '', 30, 'Fidelity', '', '']];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At']];
  await h.sync();
  const decided = await runAsSystem(() => decideCashRemittance('REM-F1', 'approve', '', true));
  assert.equal(decided.status, 'Approved');
  assert.equal((await slipOf('REM-F1')).status, 'Approved');
});

test('on a grace day every incentive is kept, however late the cash (October 13, 2026)', () => {
  const h = harness();
  const { keepsIncentive } = h.load('lib/remittance-deadline.ts');
  const { forfeitsIncentive } = h.load('lib/remittance-workflow.ts');
  assert.equal(keepsIncentive('2026-10-08', '2026-10-12 16:00'), false, 'a normal day: after 3:00 PM the next working day it is late');
  assert.equal(keepsIncentive('2026-10-08', '2026-10-13 16:00'), true, 'received on the grace day: kept');
  assert.equal(keepsIncentive('2026-10-08', '2026-10-14 09:00'), false, 'the day after: late again');
  const item = { amount: 350, remittanceAmount: 200, orDate: '2026-10-08', incentiveDeadline: '2026-10-09 15:00' };
  assert.equal(forfeitsIncentive(item, '2026-10-13 16:00'), false);
  assert.equal(forfeitsIncentive(item, '2026-10-14 09:00'), true);
});

test('a clearing listed by mistake can be corrected until its entries are encoded', async () => {
  const h = harness();
  const today = h.load('lib/account-rules.ts').todayInManila();
  await seed('branches', [{ branch_id: 'BR-1', branch_name_code: 'BR-1', status: 'active' }, { branch_id: 'BR-2', branch_name_code: 'BR-2', status: 'active' }]);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2', employment_status: 'Active' }, { employee_id: 'DPE-0003', full_name: 'MAS-3', employment_status: 'Active' }]);
  await seed('employee_branches', [{ assignment_id: 'EBA-1', employee_id: 'DPE-0002', branch_id: 'BR-1' }, { assignment_id: 'EBA-2', employee_id: 'DPE-0003', branch_id: 'BR-2' }]);
  await seedAccount({ doi: today, mas: 'MAS-3', branch: 'BR-2' });
  await seed('clearings', [{ clearing_id: 'CLR-E', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: `${today}T00:00:00+08:00`, cleared_date: today, status: 'Open', covers: 'New Sales' }]);
  const clearing = h.load('lib/clearing.ts');
  // Wrong branch, person and kind: corrected while nothing is encoded.
  await clearing.editClearing({ id: 'CLR-E', branch: 'BR-2', employeeId: 'DPE-0003', covers: 'Both' });
  const [row] = await query("select branch, employee_id, employee_name, covers from clearings where clearing_id = 'CLR-E'");
  assert.deepEqual(row, { branch: 'BR-2', employee_id: 'DPE-0003', employee_name: 'MAS-3', covers: 'Both' });
  await assert.rejects(() => clearing.editClearing({ id: 'CLR-E', branch: 'BR-1', employeeId: 'DPE-0003', covers: 'Both' }), /not assigned to BR-1/);
  // Once a collection is encoded on it: Collections stays ticked, and the branch and person stay.
  await seed('collections', [{ collection_id: 'COL-E', collection_batch_id: 'CBT-E', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-2', or_number: '6001 C', amount_collected: 350, status: 'Posted', remittance_status: 'Outstanding', accountable_employee_id: 'DPE-0003', date_remitted: today, encoded_at: new Date().toISOString(), remittance_method: 'Cash' }]);
  await assert.rejects(() => clearing.editClearing({ id: 'CLR-E', branch: 'BR-2', employeeId: 'DPE-0003', covers: 'New Sales' }), /Collections are already encoded/);
  await assert.rejects(() => clearing.editClearing({ id: 'CLR-E', branch: 'BR-1', employeeId: 'DPE-0002', covers: 'Both' }), /only before anything is encoded/);
  await clearing.editClearing({ id: 'CLR-E', branch: 'BR-2', employeeId: 'DPE-0003', covers: 'Collections' });
  assert.equal((await query("select covers from clearings where clearing_id = 'CLR-E'"))[0].covers, 'Collections', 'New Sales (none encoded) can be unticked');
  await assert.rejects(() => clearing.editClearing({ id: 'CLR-E', branch: 'BR-2', employeeId: 'DPE-0003', covers: 'Both' }, 'DPE-9999'), /Only a clearing you made/);
});

test('an expense goes on the report of the day it was recorded, whatever expense date was typed (October 14, 2026)', async () => {
  const h = harness();
  const expense = Array(21).fill(''); Object.assign(expense, { 0: 'EXP-9', 1: '2026-10-10', 2: 'Fare', 4: 75, 7: 'MINTAL', 11: 'Posted', 18: 'DPE-7', 20: '2026-10-14T01:30:00.000Z' });
  h.rows.Expenses = [[], expense];
  await h.sync();
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const clerk = { employeeId: 'DPE-7', name: 'Clerk', branch: 'MINTAL' };
  const recorded = await buildClerkReport('daily', '2026-10-14', clerk, 'MINTAL');
  assert.deepEqual(recorded.expenses.map((item) => [item.id, item.date, item.amount]), [['EXP-9', '2026-10-10', 75]], 'on the day recorded, showing the expense date typed');
  assert.equal(recorded.cash.expenses, 75);
  assert.equal((await buildClerkReport('daily', '2026-10-10', clerk, 'MINTAL')).expenses.length, 0, 'not on the expense date');
});

test('an expense on the report can be edited and deleted by the clerk who recorded it, not by another clerk', async () => {
  const h = harness({ userId: 'USR-7', employeeId: 'DPE-7', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  await seed('expenses', [{ expense_id: 'EXP-9', expense_date: '2026-10-10', category: 'Transportation', description: 'Fare', amount: 75, branch: 'MINTAL', status: 'Posted', encoded_by_employee_id: 'DPE-7', encoded_at: '2026-10-14T01:30:00.000Z', approved_by: 'VP Finance' }]);
  const finance = h.load('lib/finance-data.ts');
  const stored = async () => (await query("select expense_date::text as date, category, description, amount::float8 as amount, payee, receipt_number, remarks, approved_by, branch, status, void_reason from expenses where expense_id = 'EXP-9'"))[0];
  const { withEncoder } = h.load('lib/encoder-context.ts');
  // Saving needs a verified encoder (the signed-in user), as the clerk-report route provides.
  const as = (work) => withEncoder(async () => { await work(); return Response.json({}); })(request());
  const editExpense = (...args) => as(() => finance.editExpense(...args));
  const deleteExpense = (...args) => as(() => finance.deleteExpense(...args));
  const own = { employeeId: 'DPE-7', isAdmin: false };
  await assert.rejects(editExpense('EXP-9', { date: '2026-10-11', category: 'Others', categoryOther: '', amount: 80, description: 'Fare', approvedBy: 'VP Finance' }, own), /Specify the other account name/);
  await assert.rejects(editExpense('EXP-9', { date: '2026-10-11', category: 'Office Supplies', amount: 80, description: 'Lunch', receiptNumber: 'R-1', approvedBy: 'VP Finance' }, { employeeId: 'DPE-8', isAdmin: false }), /only expenses you recorded/);
  // October 20, 2026: a receipt number on every expense, and the member's name for Cash Burial Assistance.
  await assert.rejects(editExpense('EXP-9', { date: '2026-10-11', category: 'Office Supplies', amount: 80, description: 'Lunch', approvedBy: 'VP Finance' }, own), /receipt number/);
  await assert.rejects(editExpense('EXP-9', { date: '2026-10-11', category: 'CBA (Cash Burial Assistance)', amount: 80, description: 'Burial', receiptNumber: 'R-1', approvedBy: 'VP Finance' }, own), /deceased member/);
  await editExpense('EXP-9', { date: '2026-10-11', category: 'CBA (Cash Burial Assistance)', amount: 80, description: 'Burial', receiptNumber: 'R-1', payee: 'Juan Cruz', approvedBy: 'VP Finance' }, own);
  assert.equal((await stored()).payee, 'Juan Cruz', 'the member is saved as the payee');
  await editExpense('EXP-9', { date: '2026-10-11', category: 'Office Supplies', amount: 80, description: 'Lunch', receiptNumber: 'R-1', remarks: 'team', approvedBy: 'Other', approvedByOther: 'Branch head' }, own);
  // One update by ID: date, account, purpose, amount, receipt, remarks, approver; the payee, branch and status stay.
  assert.deepEqual(await stored(), { date: '2026-10-11', category: 'Office Supplies', description: 'Lunch', amount: 80, payee: 'Juan Cruz', receipt_number: 'R-1', remarks: 'team', approved_by: 'Other: Branch head', branch: 'MINTAL', status: 'Posted', void_reason: null });
  await assert.rejects(deleteExpense('EXP-9', 'x', own), /reason/);
  await deleteExpense('EXP-9', 'entered twice', own);
  const removed = await stored();
  assert.deepEqual([removed.status, removed.void_reason], ['Voided', 'entered twice'], 'deleted: voided with the reason');
  // A voided expense cannot be changed again.
  await assert.rejects(deleteExpense('EXP-9', 'again please', own), /already deleted/);
});

test('Edit / Corrections: a collection moves to the other program of the member, both accounts renumbered and its slip follows', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-0009', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Santos', first_name: 'Ana' }]);
  await seed('programs', [{ program_id: 'DP-A', program_name: 'D-350', base_pay: 350 }, { program_id: 'DP-B', program_name: 'DPB-350', base_pay: 350 }]);
  await seed('program_incentives', [{ incentive_id: 'I-DP-A', program_id: 'DP-A', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }, { incentive_id: 'I-DP-B', program_id: 'DP-B', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }]);
  await seed('member_programs', [
    { enrollment_id: 'ENR-A', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-A', doi: '2026-01-01', branch: 'BR-1', mas: 'MAS-2', status: 'Active' },
    { enrollment_id: 'ENR-B', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-B', doi: '2026-01-01', branch: 'BR-1', mas: 'MAS-2', status: 'Active' },
  ]);
  const pay = (id, enrollment, program, or, date, nop, extra = {}) => ({ collection_id: id, collection_batch_id: `B-${id}`, enrollment_id: enrollment, member_id: 'MEM-1', member_number: 'PH-1', program_id: program, branch: 'BR-1', mas: 'MAS-2', or_number: or, or_date: date, amount_collected: 350, month_from: `2026-0${nop}`, month_to: `2026-0${nop}`, nop_from: nop, nop_to: nop, status: 'Posted', collected_by_role: 'MAS', remittance_amount: 175, ...extra });
  await seed('remittances', [{ remittance_id: 'REM-1', branch: 'BR-1', mas: 'MAS-2', status: 'Approved', gross_collection: 175, total_remittance: 175, difference: 0 }]);
  await seed('collections', [
    pay('C1', 'ENR-A', 'DP-A', '101 C', '2026-02-05', 2),
    pay('C2', 'ENR-A', 'DP-A', '102 C', '2026-03-05', 3, { remittance_status: 'Remitted', linked_remittance_id: 'REM-1' }),
    pay('C3', 'ENR-B', 'DP-B', '103 C', '2026-02-06', 2),
  ]);
  await seed('remittance_collections', [{ remittance_collection_id: 'RC-1', remittance_id: 'REM-1', collection_id: 'C2', amount: 175 }]);
  const route = h.load('app/api/entry-corrections/route.ts');

  const loaded = await (await route.GET(new Request('http://localhost/api/entry-corrections?kind=Collection&id=C2'))).json();
  assert.equal(loaded.success, true, JSON.stringify(loaded));
  assert.deepEqual(loaded.entry.accounts.map((account) => account.enrollmentId).sort(), ['ENR-A', 'ENR-B']);
  assert.equal(loaded.entry.remittance.onSlip, true);

  assert.match((await (await route.PUT(request({ kind: 'Collection', id: 'C2', enrollmentId: 'ENR-B' }))).json()).message, /reason/);
  const saved = await (await route.PUT(request({ kind: 'Collection', id: 'C2', enrollmentId: 'ENR-B', reason: 'Receipt is DPB-350' }))).json();
  assert.equal(saved.success, true, JSON.stringify(saved));
  const rows = await query('select collection_id, enrollment_id, program_id, nop_from, month_from from collections order by collection_id');
  assert.deepEqual(rows.map((row) => [row.collection_id, row.enrollment_id, row.program_id, row.nop_from, row.month_from]), [
    ['C1', 'ENR-A', 'DP-A', 2, '2026-02'], ['C2', 'ENR-B', 'DP-B', 3, '2026-03'], ['C3', 'ENR-B', 'DP-B', 2, '2026-02'],
  ]);
  // The company share at NOP 3 of DPB-350 is 200 (it was remitted as 175): the slip expects 25 more than the cash received.
  const [slip] = await query('select gross_collection::float8 as expected, difference::float8 as difference from remittances');
  assert.deepEqual(slip, { expected: 200, difference: -25 });
  assert.equal((await query('select amount::float8 as amount from remittance_collections'))[0].amount, 200);

  // Fixing only the OR number keeps the share it was remitted with.
  await query("update collections set remittance_amount = 123 where collection_id = 'C2'");
  assert.match((await (await route.PUT(request({ kind: 'Collection', id: 'C2', orNumber: '1020 C', reason: 'typo' }))).json()).message, /saved: or number\.$/);
  assert.deepEqual(await query('select gross_collection::float8 as expected from remittances'), [{ expected: 200 }], 'the slip is untouched');
  assert.deepEqual(await query("select or_number, remittance_amount::float8 as share from collections where collection_id = 'C2'"), [{ or_number: '1020 C', share: 123 }]);

  // A later OR date for the only payment of an account: it stays NOP 2.
  const later = await (await route.PUT(request({ kind: 'Collection', id: 'C1', orDate: '2026-04-10', reason: 'date typo' }))).json();
  assert.equal(later.success, true, JSON.stringify(later));
  assert.equal((await query("select nop_from from collections where collection_id = 'C1'"))[0].nop_from, 2);

  // Two months on C3 would overlap C2's month on ENR-B: renumbered C3 NOP 2-3, C2 NOP 4. Amount 350 cannot pay two months: refused.
  assert.match((await (await route.PUT(request({ kind: 'Collection', id: 'C3', months: 2, reason: 'two months' }))).json()).message, /Nothing was saved/);
  assert.equal((await query("select nop_to from collections where collection_id = 'C3'"))[0].nop_to, 2);

  // An Entry Clerk may not edit.
  h.setUser({ userId: 'USR-3', employeeId: 'DPE-0003', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await route.PUT(request({ kind: 'Collection', id: 'C2', reason: 'x y z' }))).status, 403);
});

test('Edit / Corrections: a New Sale changes program with its account, merged when the member already has that program', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-0009', name: 'it', roleNames: ['IT Clerk'], permissions: {} });
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  await seed('members', [{ member_id: 'MEM-2', member_number: 'PH-2', surname: 'Cruz', first_name: 'Rina' }]);
  await seed('programs', [{ program_id: 'DP-A', program_name: 'D-350', base_pay: 350 }, { program_id: 'DP-C', program_name: 'DC-350', base_pay: 350 }, { program_id: 'DP-D', program_name: 'D-500', base_pay: 500 }]);
  await seed('program_incentives', [{ incentive_id: 'I-DP-A', program_id: 'DP-A', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }, { incentive_id: 'I-DP-C', program_id: 'DP-C', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }, { incentive_id: 'I-DP-D', program_id: 'DP-D', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-S', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-A', doi: '2026-10-01', branch: 'BR-1', mas: 'MAS-2', status: 'Active' }]);
  await seed('sales', [{ sale_id: 'S1', member_number: 'PH-2', surname: 'Cruz', first_name: 'Rina', program_id: 'DP-A', branch: 'BR-1', mas: 'MAS-2', amount_paid: 350, application_no: 'APP-1', or_date: '2026-10-01', doi: '2026-10-01', remittance_status: 'Outstanding' }]);
  // A collection on the account, with a company share that does not match the program's tiers (as if priced by another program).
  await seed('collections', [{ collection_id: 'C9', collection_batch_id: 'B9', enrollment_id: 'ENR-S', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-A', branch: 'BR-1', mas: 'MAS-2', or_number: '901 C', or_date: '2026-10-02', amount_collected: 350, month_from: '2026-11', month_to: '2026-11', nop_from: 2, nop_to: 2, status: 'Posted', collected_by_role: 'MAS', remittance_amount: 1 }]);
  const route = h.load('app/api/entry-corrections/route.ts');

  // A 500 program needs 500: refused until the amount is right too.
  assert.match((await (await route.PUT(request({ kind: 'New Sale', id: 'S1', programId: 'DP-D', reason: 'wrong program' }))).json()).message, /fixed New Sale amount of 500/);
  const saved = await (await route.PUT(request({ kind: 'New Sale', id: 'S1', programId: 'DP-C', applicationNumber: 'APP-1B', reason: 'Clerk chose D-350' }))).json();
  assert.equal(saved.success, true, JSON.stringify(saved));
  assert.deepEqual(await query('select program_id, application_no from sales'), [{ program_id: 'DP-C', application_no: 'APP-1B' }]);
  // The DOI time (October 19, 2026): edited on the sale and its account; not a time is refused.
  assert.equal((await (await route.GET(new Request('http://localhost/api/entry-corrections?kind=New+Sale&id=S1'))).json()).entry.values.doiTime, '', 'a sale saved before has no time');
  assert.match((await (await route.PUT(request({ kind: 'New Sale', id: 'S1', doiTime: '9am', reason: 'time' }))).json()).message, /DOI time as hours and minutes/);
  const timed = await (await route.PUT(request({ kind: 'New Sale', id: 'S1', doiTime: '09:40', reason: 'Enrolled in the morning' }))).json();
  assert.match(timed.message, /DOI time 09:40/);
  assert.deepEqual([(await query('select doi_time from sales'))[0].doi_time, (await query('select doi_time from member_programs'))[0].doi_time], ['09:40:00', '09:40:00']);
  assert.deepEqual(await query('select enrollment_id, program_id from member_programs'), [{ enrollment_id: 'ENR-S', program_id: 'DP-C' }]);
  // Its collections moved to the new program and took that program's incentive: reports follow.
  assert.deepEqual(await query('select program_id, remittance_amount::float8 as share from collections'), [{ program_id: 'DP-C', share: 200 }]);
  assert.match(saved.message, /1 collection\(s\) with new incentives/);

  await seed('member_programs', [{ enrollment_id: 'ENR-T', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-A', doi: '2026-09-01', branch: 'BR-1', mas: 'MAS-2', status: 'Active' }]);
  // The member already has a D-350 account with a payment: the New Sale's account merges into it (owner, October 16, 2026).
  await seed('collections', [{ collection_id: 'C8', collection_batch_id: 'B8', enrollment_id: 'ENR-T', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-A', branch: 'BR-1', mas: 'MAS-2', or_number: '801 C', or_date: '2026-09-05', amount_collected: 350, month_from: '2026-10', month_to: '2026-10', nop_from: 2, nop_to: 2, status: 'Posted', collected_by_role: 'MAS', remittance_amount: 200 }]);
  const merged = await (await route.PUT(request({ kind: 'New Sale', id: 'S1', programId: 'DP-A', reason: 'back again' }))).json();
  assert.equal(merged.success, true, JSON.stringify(merged));
  assert.match(merged.message, /merged into the member's D-350 account ENR-T/);
  assert.deepEqual(await query('select enrollment_id, program_id, doi::text as doi from member_programs'), [{ enrollment_id: 'ENR-T', program_id: 'DP-A', doi: '2026-09-01' }]);
  assert.deepEqual(await query('select collection_id, enrollment_id, program_id, nop_from, month_from from collections order by nop_from'), [
    { collection_id: 'C8', enrollment_id: 'ENR-T', program_id: 'DP-A', nop_from: 2, month_from: '2026-10' },
    { collection_id: 'C9', enrollment_id: 'ENR-T', program_id: 'DP-A', nop_from: 3, month_from: '2026-11' },
  ], 'numbered in OR-date order');
  assert.equal((await query('select program_id from sales'))[0].program_id, 'DP-A');
});

test('an employee marked Day Off cannot encode, change or delete entries that day; earlier entries stay and are noted', async () => {
  const h = harness();
  const { getPhilippineDate } = h.load('lib/attendance.ts');
  const today = getPhilippineDate();
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: 'Clerk' }]);
  await seed('programs', [{ program_id: 'DP-1', program_name: 'P', base_pay: 350 }]);
  await seed('sales', [{ sale_id: 'S-EARLY', member_number: 'PH-1', program_id: 'DP-1', amount_paid: 350, application_no: 'A-1', encoded_by_employee_id: 'DPE-0001', encoded_at: new Date().toISOString() }]);
  const { dayOffEntriesNote, isOnDayOff } = h.load('lib/day-off.ts');
  assert.equal(await isOnDayOff('DPE-0001'), false);
  assert.match(await dayOffEntriesNote('DPE-0001', today), /1 New Sale encoded that day before this mark; kept for review/);
  await seed('attendance', [{ attendance_id: 'ATT-1', employee_id: 'DPE-0001', attendance_date: today, attendance_status: 'Day Off', notes: 'Day Off marked by HR' }]);
  assert.equal(await isOnDayOff('DPE-0001'), true);
  for (const [route, method] of [['app/api/collections/route.ts', 'POST'], ['app/api/sales/route.ts', 'POST'], ['app/api/admin-delete/route.ts', 'POST'], ['app/api/clerk-report/route.ts', 'POST'], ['app/api/my-entries/batch/route.ts', 'POST']]) {
    const response = await h.load(route)[method](request({}));
    assert.equal(response.status, 403, route);
    assert.match((await response.json()).message, /marked Day Off today/, route);
  }
  assert.equal(await count('sales'), 1, 'the entry encoded before the mark stays');
});

test('Fidelity history: a rejected slip shows as Returned and names the clerk who encoded it, not System', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-0009', name: 'finance', roleNames: ['Finance'], permissions: {} });
  h.rows.Employees = [[], ['DPE-0002', 'MAS Two', 'BR-1', 'MAS', 'active']];
  const slip = (id, status, receivedBy = '') => { const row = Array(25).fill(''); Object.assign(row, { 0: id, 1: 'BR-1', 2: 'MAS Two', 3: '2026-10-10', 4: status, 8: 'System', 13: 'DPE-0002', 17: receivedBy, 24: 100 }); return row; };
  h.rows.Remittances = [['remittance_id'], slip('REM-1', 'Rejected'), slip('REM-2', 'Approved'), slip('REM-3', 'Pending Approval', 'Clerk Bee')];
  h.rows.Fidelity = [['claim_id']];
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS Two' }]);
  await seed('programs', [{ program_id: 'DP-1', program_name: 'P', base_pay: 100 }]);
  await seed('members', [{ member_id: 'M1', member_number: 'PH-1', surname: 'S', first_name: 'A' }]);
  await seed('member_programs', [{ enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-1', program_id: 'DP-1', doi: '2026-09-01', status: 'Active' }]);
  await seed('remittances', [{ remittance_id: 'REM-1', status: 'Rejected' }, { remittance_id: 'REM-2', status: 'Approved' }]);
  await seed('collections', [
    { collection_id: 'C1', collection_batch_id: 'B1', enrollment_id: 'E1', member_id: 'M1', program_id: 'DP-1', or_number: '1 C', or_date: '2026-10-09', amount_collected: 100, status: 'Posted', encoded_by_name: 'Clerk Ann' },
    { collection_id: 'C2', collection_batch_id: 'B1', enrollment_id: 'E1', member_id: 'M1', program_id: 'DP-1', or_number: '2 C', or_date: '2026-10-10', amount_collected: 100, status: 'Posted', encoded_by_name: 'Clerk Ann' },
  ]);
  await seed('remittance_collections', [
    { remittance_collection_id: 'RC-1', remittance_id: 'REM-1', collection_id: 'C1', amount: 50 },
    { remittance_collection_id: 'RC-2', remittance_id: 'REM-2', collection_id: 'C2', amount: 50 },
  ]);
  await h.sync();
  const { getFidelityData } = h.load('lib/fidelity.ts');
  const data = await getFidelityData('', true);
  const shown = Object.fromEntries(data.transactions.map((item) => [item.id, [item.status, item.encodedBy]]));
  assert.deepEqual(shown, { 'REM-1': ['Returned', 'Clerk Ann'], 'REM-2': ['Approved', 'Clerk Ann'], 'REM-3': ['Pending Approval', 'Clerk Bee'] });
  const account = data.accounts.find((item) => item.masEmployeeId === 'DPE-0002');
  assert.deepEqual([account.approved, account.pending], [100, 100], 'a returned slip still does not count');
});

test('Fidelity opening balances from the old system count in; an old withdrawal counts out (October 23, 2026)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-0009', name: 'finance', roleNames: ['Finance'], permissions: {} });
  h.rows.Employees = [[], ['DPE-0002', 'MAS Two', 'BR-1', 'MAS', 'active']];
  const slip = Array(25).fill(''); Object.assign(slip, { 0: 'REM-1', 1: 'BR-1', 2: 'MAS Two', 3: '2026-10-10', 4: 'Approved', 8: 'System', 13: 'DPE-0002', 24: 100 });
  h.rows.Remittances = [['remittance_id'], slip];
  h.rows.Fidelity = [['claim_id'],
    ['FOB-1', 'DPE-0002', 'MAS Two', '', '', 'Opening Balance (old system)', 0, 16782.6, '2026-09-30', 'Approved', 'sheet row 4'],
    ['FOW-1', 'DPE-0002', 'MAS Two', '', '', 'Withdrawal (old system)', 0, 4378.4, '2026-09-30', 'Released', '50%'],
  ];
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS Two' }]);
  await h.sync();
  const { getFidelityData } = h.load('lib/fidelity.ts');
  const data = await getFidelityData('', true);
  assert.deepEqual(data.transactions.map((item) => [item.id, item.direction]).sort(), [['FOB-1', 'in'], ['FOW-1', 'out'], ['REM-1', 'in']]);
  const account = data.accounts.find((item) => item.masEmployeeId === 'DPE-0002');
  assert.deepEqual([account.approved, account.claimed, account.base, account.excess], [12504.2, 4378.4, 10000, 2504.2], 'total minus the old withdrawal, plus the new contribution');
});

test('Fidelity is not locked: an active employee withdraws part of the base by percent, the excess, or everything (October 30, 2026)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-0009', name: 'finance', roleNames: ['Finance'], permissions: {} });
  h.rows.Employees = [[], ['DPE-0002', 'MAS Two', 'BR-1', 'MAS', 'active']];
  h.rows.Remittances = [['remittance_id']];
  h.rows.Fidelity = [['claim_id'], ['FOB-1', 'DPE-0002', 'MAS Two', '', '', 'Opening Balance (old system)', 0, 13000, '2026-09-30', 'Approved', '']];
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS Two' }]);
  await seed('cash_accounts', [{ cash_account_id: 'CAC-1', account_name: 'Cash on Hand', account_type: 'cash', opening_balance: 0, status: 'active' }]);
  await h.sync();
  const route = h.load('app/api/fidelity/route.ts');
  const patch = (body) => route.PATCH(new Request('http://localhost/api/fidelity', { method: 'PATCH', body: JSON.stringify({ masEmployeeId: 'DPE-0002', account: 'Cash on Hand', branch: 'BR-1', date: '2026-10-20', ...body }), headers: { 'Content-Type': 'application/json' } }));
  // The test sheet does not read the database: copy the saved payouts into it, as production reads them.
  const opening = h.rows.Fidelity;
  const balance = async () => {
    const saved = await query("select fidelity_id, mas_employee_id, mas_name, transaction_type, fidelity_amount::float8 as amount, transaction_date::text as date, status, notes from fidelity where fidelity_id like 'FCL%' order by row_seq");
    h.rows.Fidelity = [...opening, ...saved.map((row) => [row.fidelity_id, row.mas_employee_id, row.mas_name, '', '', row.transaction_type, 0, row.amount, row.date, row.status, row.notes ?? ''])];
    const { getFidelityData } = h.load('lib/fidelity.ts'); const account = (await getFidelityData('', true)).accounts.find((item) => item.masEmployeeId === 'DPE-0002'); return [account.approved, account.base, account.excess]; };
  assert.deepEqual(await balance(), [13000, 10000, 3000]);
  assert.equal((await patch({ kind: 'excess', amount: 3000.01 })).status, 400, 'no more than the excess');
  assert.equal((await patch({ kind: 'base', mode: 'percent', amount: 120 })).status, 400, 'no more than 100%');
  const excess = await patch({ kind: 'excess', amount: 3000 });
  assert.equal(excess.status, 200, JSON.stringify(await excess.clone().json()));
  assert.deepEqual(await balance(), [10000, 10000, 0]);
  const half = await patch({ kind: 'base', mode: 'percent', amount: 50 });
  assert.equal(half.status, 200, JSON.stringify(await half.clone().json()));
  assert.deepEqual(await balance(), [5000, 5000, 0], 'the base is withdrawn while still employed');
  assert.equal((await patch({ kind: 'base', mode: 'fixed', amount: 1000 })).status, 200);
  assert.deepEqual(await balance(), [4000, 4000, 0]);
  const all = await patch({ kind: 'full' });
  assert.equal(all.status, 200, JSON.stringify(await all.clone().json()));
  assert.deepEqual(await balance(), [0, 0, 0]);
  const paid = await query("select transaction_type, fidelity_amount::float8 as amount, notes from fidelity where fidelity_id like 'FCL%' order by row_seq");
  assert.deepEqual(paid.map((row) => Object.values(row)), [['Excess Withdrawal', 3000, null], ['Base Withdrawal', 5000, '50% of ₱10,000.00'], ['Base Withdrawal', 1000, null], ['Full Withdrawal', 4000, null]]);
  assert.equal((await query("select sum(amount)::float8 as out from cash_transactions where direction = 'outflow' and category = 'Fidelity release'"))[0].out, 13000, 'each payout leaves the cash ledger');
});

test('Finance or an Administrator adds Fidelity to an employee by hand, with a reason, with or without cash received (November 26, 2026)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-0009', name: 'finance', roleNames: ['Finance'], permissions: {} });
  h.rows.Employees = [[], ['DPE-0002', 'MAS Two', 'BR-1', 'MAS', 'active']];
  h.rows.Remittances = [['remittance_id']];
  h.rows.Fidelity = [['claim_id']];
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS Two' }]);
  await seed('cash_accounts', [{ cash_account_id: 'CAC-1', account_name: 'Cash on Hand', account_type: 'cash', opening_balance: 0, status: 'active' }]);
  await h.sync();
  const route = h.load('app/api/fidelity/route.ts');
  const post = (body) => route.POST(new Request('http://localhost/api/fidelity', { method: 'POST', body: JSON.stringify({ masEmployeeId: 'DPE-0002', date: '2026-10-20', ...body }), headers: { 'Content-Type': 'application/json' } }));
  const balance = async () => {
    const saved = await query("select fidelity_id, mas_employee_id, mas_name, transaction_type, fidelity_amount::float8 as amount, transaction_date::text as date, status, notes from fidelity order by row_seq");
    h.rows.Fidelity = [['claim_id'], ...saved.map((row) => [row.fidelity_id, row.mas_employee_id, row.mas_name, '', '', row.transaction_type, 0, row.amount, row.date, row.status, row.notes ?? ''])];
    const { getFidelityData } = h.load('lib/fidelity.ts'); const data = await getFidelityData('', true);
    return { approved: data.accounts.find((item) => item.masEmployeeId === 'DPE-0002').approved, history: data.transactions.map((item) => [item.type, item.direction, item.status, item.amount, item.remarks]) };
  };
  assert.equal((await post({ amount: 500, reason: 'x' })).status, 400, 'a reason is needed');
  assert.equal((await post({ amount: 0, reason: 'Paid at the office' })).status, 400, 'an amount is needed');
  assert.equal((await post({ masEmployeeId: 'DPE-404', amount: 500, reason: 'Paid at the office' })).status, 400, 'a known employee');
  assert.equal((await post({ amount: 500, reason: 'Paid at the office', cashReceived: true })).status, 400, 'cash received needs the cash account');
  const cash = await post({ amount: 500, reason: 'Paid at the office', cashReceived: true, account: 'Cash on Hand', branch: 'BR-1' });
  assert.equal(cash.status, 200, JSON.stringify(await cash.clone().json()));
  const correction = await post({ amount: 250.5, reason: 'Left out of the remittance of Oct 2' });
  assert.equal(correction.status, 200, JSON.stringify(await correction.clone().json()));
  const after = await balance();
  assert.equal(after.approved, 750.5, 'counts at once');
  assert.deepEqual(after.history.map((item) => item.slice(0, 4)), [['Manual Addition', 'in', 'Approved', 500], ['Manual Addition', 'in', 'Approved', 250.5]]);
  assert.deepEqual((await query("select category, amount::float8 as amount, reference_type from cash_transactions")).map((row) => Object.values(row)), [['Fidelity contribution', 500, 'Fidelity']], 'only the cash received enters the ledger');
  h.setUser({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await post({ amount: 500, reason: 'Paid at the office' })).status, 403, 'an Entry Clerk cannot add Fidelity');
});

test('a resubmitted batch keeps the time its cash was cleared, even when the MAS was cleared again later', async () => {
  const h = harness();
  await seedAccount({ doi: '2026-09-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  // Cleared at 10:00 on the 13th (linked to the first slip), and again at 16:30 the same day for another handover.
  await seed('remittances', [{ remittance_id: 'REM-OLD', branch: 'BR-1', mas: 'MAS-2', status: 'Rejected', date_remitted: '2026-10-13', time_remitted: '10:00' }]);
  await seed('clearings', [
    { clearing_id: 'CLR-1', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: '2026-10-13T02:00:00Z', cleared_date: '2026-10-13', status: 'Encoded', covers: 'Both', remittance_id: 'REM-OLD' },
    { clearing_id: 'CLR-2', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: '2026-10-13T08:30:00Z', cleared_date: '2026-10-13', status: 'Open', covers: 'Both' },
  ]);
  await seed('collections', [{ collection_id: 'R1', collection_batch_id: 'CBT-R', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: 'R1 C', amount_collected: 350, status: 'Posted', remittance_status: 'Outstanding', accountable_employee_id: 'DPE-0002', date_remitted: '2026-10-13', encoded_at: '2026-10-13T09:00:00Z', remittance_method: 'Cash' }]);
  await seed('remittance_collections', [{ remittance_collection_id: 'RC-R', remittance_id: 'REM-OLD', collection_id: 'R1', amount: 175 }]);
  const { receivedAtOf } = h.load('lib/remittance-workflow.ts');
  const item = { id: 'R1', encodedAt: '2026-10-13 17:00', dateRemitted: '2026-10-13', accountableEmployeeId: 'DPE-0002', branch: 'BR-1', kind: 'Collections' };
  assert.deepEqual(await receivedAtOf([item]), { date: '2026-10-13', time: '10:00' }, 'the clearing linked to its first slip, not the 16:30 one');
  // OR dated the 12th: due 3:00 PM on the 13th, so the incentive is kept.
  assert.equal(h.load('lib/remittance-deadline.ts').keepsIncentive('2026-10-12', '2026-10-13 10:00'), true);
  // Without the link, the returned slip's own time still caps it.
  await pglite.query("update clearings set remittance_id = null where clearing_id = 'CLR-1'");
  assert.deepEqual(await receivedAtOf([item]), { date: '2026-10-13', time: '10:00' }, 'never later than the returned slip');
});

test('no second batch for the same person and day while one is waiting for approval, unless cleared again', async () => {
  const h = harness();
  await seedAccount({ doi: '2026-09-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('clearings', [{ clearing_id: 'CLR-1', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: '2026-10-15T02:00:00Z', cleared_date: '2026-10-15', status: 'Encoded', covers: 'Both' }]);
  const col = (id, extra = {}) => ({ collection_id: id, collection_batch_id: `CBT-${id}`, enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', branch: 'BR-1', or_number: `${id} C`, amount_collected: 350, status: 'Posted', remittance_status: 'Pending Remittance Approval', accountable_employee_id: 'DPE-0002', date_remitted: '2026-10-15', encoded_at: '2026-10-15T03:00:00Z', encoded_by_employee_id: 'DPE-0001', encoded_by_name: 'Clerk One', remittance_method: 'Cash', collected_by_role: 'MAS', ...extra });
  await seed('collections', [col('W1')]);
  const { waitingBatchProblem } = h.load('lib/clearing.ts');
  globalThis.dayongClearingNotRequired = false;
  try {
    const refused = await waitingBatchProblem('DPE-0002', 'MAS-2', 'br-1', '2026-10-15', 'Collections');
    assert.match(refused, /MAS-2 already has a Collections batch for br-1 on 2026-10-15 that is waiting for approval \(1 entry, .*350.*encoded by Clerk One at 11:00\)/);
    assert.equal(await waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', '2026-10-15', 'New Sales'), '', 'New Sales are a separate batch');
    assert.equal(await waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', '2026-10-14', 'Collections'), '', 'another day');
    // Returned: fix it in My Entries.
    await pglite.query("update collections set remittance_status = 'Returned'");
    assert.match(await waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', '2026-10-15', 'Collections'), /Edit batch/);
    // Approved (Remitted): the next batch is fine.
    await pglite.query("update collections set remittance_status = 'Remitted'");
    assert.equal(await waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', '2026-10-15', 'Collections'), '');
    // Waiting again, but the MAS was cleared again after it was encoded: another handover.
    await pglite.query("update collections set remittance_status = 'Outstanding'");
    await seed('clearings', [{ clearing_id: 'CLR-2', branch: 'BR-1', employee_id: 'DPE-0002', employee_name: 'MAS-2', cleared_at: '2026-10-15T06:00:00Z', cleared_date: '2026-10-15', status: 'Open', covers: 'Collections' }]);
    assert.equal(await waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', '2026-10-15', 'Collections'), '', 'cleared again after the waiting batch');
    // DTO batches and imported entries (no encoder) never block.
    await pglite.query("delete from clearings where clearing_id = 'CLR-2'");
    await pglite.query("update collections set collected_by_role = 'DTO'");
    assert.equal(await waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', '2026-10-15', 'Collections'), '');
    await pglite.query("update collections set collected_by_role = 'MAS', encoded_by_employee_id = null");
    assert.equal(await waitingBatchProblem('DPE-0002', 'MAS-2', 'BR-1', '2026-10-15', 'Collections'), '');
  } finally { globalThis.dayongClearingNotRequired = true; }
});

test('New Sales same person check finds members with the exact surname and first name (October 23, 2026)', async () => {
  const h = harness();
  await seed('members', [
    { member_id: 'M1', member_number: 'PH-1', surname: 'Dela Cruz', first_name: 'Juan', middle_name: 'Santos', birthdate: '1970-01-02' },
    { member_id: 'M2', member_number: 'PH-2', surname: 'PEÑAS', first_name: 'Ana' },
    { member_id: 'M3', member_number: 'PH-3', surname: 'Dela Cruz', first_name: 'Juana' },
  ]);
  await seed('programs', [{ program_id: 'DP-1', program_name: 'P', base_pay: 100 }]);
  await seed('member_programs', [{ enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-1', program_id: 'DP-1', doi: '2026-09-01', status: 'Active' }]);
  await h.sync();
  const { findSameNameMembers } = h.load('lib/member-records.ts');
  const found = await findSameNameMembers('  dela   CRUZ ', 'juan');
  assert.deepEqual(found.map((member) => [member.id, member.birthdate, member.programIds]), [['M1', '1970-01-02', ['DP-1']]], 'case and spaces do not matter; Juana is not Juan');
  assert.deepEqual((await findSameNameMembers('Penas', 'ANA')).map((member) => member.id), ['M2'], 'ñ matches n');
  assert.deepEqual(await findSameNameMembers('D', 'Juan'), [], 'too short to check');
});

test('an Administrator keeps or forfeits an incentive on a pending slip; the 3:00 PM rule can decide again (October 23, 2026)', async () => {
  const h = harness();
  await seed('programs', [{ program_id: 'DP-1', program_name: 'P', base_pay: 350 }]);
  await seed('members', [{ member_id: 'M1', member_number: 'PH-1', surname: 'S', first_name: 'A' }]);
  await seed('member_programs', [{ enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-1', program_id: 'DP-1', doi: '2026-01-01', status: 'Active' }]);
  await seed('remittances', [{ remittance_id: 'REM-1', status: 'Pending Approval', date_remitted: '2026-10-21', time_remitted: '21:38', gross_collection: 350, total_remittance: 350, difference: 0 }]);
  await seed('collections', [{ collection_id: 'C1', collection_batch_id: 'B1', enrollment_id: 'E1', member_id: 'M1', program_id: 'DP-1', or_number: '25618 N', or_date: '2026-10-20', branch: 'MONTEVISTA',
    amount_collected: 350, remittance_amount: 350, forfeited_incentive: 35, status: 'Posted', remittance_status: 'Pending Remittance Approval', linked_remittance_id: 'REM-1' }]);
  await seed('remittance_collections', [{ remittance_collection_id: 'RC-1', remittance_id: 'REM-1', collection_id: 'C1', amount: 350 }]);
  await h.sync();
  const { decideIncentive } = h.load('lib/incentive-decision.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const state = async () => (await query(`select c.remittance_amount::float8 as share, c.forfeited_incentive::float8 as forfeited, c.incentive_decision as decision, rc.amount::float8 as line, r.gross_collection::float8 as expected, r.difference::float8 as difference
    from collections c join remittance_collections rc on rc.collection_id = c.collection_id join remittances r on r.remittance_id = rc.remittance_id where c.collection_id = 'C1'`))[0];
  await assert.rejects(() => runAsSystem(() => decideIncentive({ id: 'C1', decision: 'Keep', reason: '' })), /reason/);
  const kept = await runAsSystem(() => decideIncentive({ id: 'C1', decision: 'Keep', reason: 'Cash received at 1:30 PM; clearing recorded late' }));
  assert.equal(kept.applied, 'now');
  assert.deepEqual(await state(), { share: 315, forfeited: null, decision: 'Keep', line: 315, expected: 315, difference: 35 }, 'the incentive comes back; the slip expects less and shows the 35 over');
  const { forfeitsIncentive } = h.load('lib/remittance-workflow.ts');
  const item = { amount: 350, remittanceAmount: 315, orDate: '2026-10-20', incentiveDeadline: '2026-10-21 15:00' };
  assert.equal(forfeitsIncentive({ ...item, incentiveDecision: 'Keep' }, '2026-10-21 21:38'), false, 'a resubmitted slip keeps it');
  assert.equal(forfeitsIncentive({ ...item, incentiveDecision: '' }, '2026-10-21 21:38'), true, 'without a decision the rule forfeits it');
  assert.equal(forfeitsIncentive({ ...item, incentiveDecision: 'Forfeit' }, '2026-10-21 10:00'), true, 'Forfeit forfeits even on time');
  await runAsSystem(() => decideIncentive({ id: 'C1', decision: '', reason: 'Clearing time confirmed' }));
  assert.deepEqual(await state(), { share: 350, forfeited: 35, decision: null, line: 350, expected: 350, difference: 0 }, 'the rule decides again from the slip time (late)');
  const [correction] = await query(`select module from record_corrections where record_id = 'C1' limit 1`);
  assert.equal(correction.module, 'Incentive decision');
  // The actual moves with the expected (the slip's actual was set equal to the expected): the difference stays 0.
  const moved = await runAsSystem(() => decideIncentive({ id: 'C1', decision: 'Keep', reason: 'Collector kept the incentive', moveActual: true }));
  assert.equal(moved.actualMoved, true);
  assert.deepEqual(await state(), { share: 315, forfeited: null, decision: 'Keep', line: 315, expected: 315, difference: 0 });
  const [slip] = await query(`select total_remittance::float8 as actual from remittances where remittance_id = 'REM-1'`);
  assert.equal(slip.actual, 315);
});

test('a deposit reference number can be recorded only once (October 23, 2026)', async () => {
  const h = harness();
  const depositRows = [['deposit_id', 'deposit_date', 'employee_id', 'employee_name', 'branch', 'bank_account_name', 'amount', 'transfer_type', 'mas', 'remarks', 'status', 'void_reason', 'created_at'],
    ['DEP-1', '2026-10-19', 'DPE-7', 'CABALLERO, JENNY', 'MINTAL', 'JULIET GULTIANO', 880, 'GCASH', 'DTO', '8046291340931', 'Posted', '', '2026-10-20T02:25:15.000Z'],
    ['DEP-2', '2026-10-18', 'DPE-7', 'CABALLERO, JENNY', 'MINTAL', 'RCBC', 500, 'BANK', '', '111222333', 'Voided', 'Typed twice', '2026-10-18T02:00:00.000Z']];
  await seedDeposits(depositRows.slice(1));
  await seed('employees', [{ employee_id: 'DPE-8', full_name: 'Other' }]);
  const cash = h.load('lib/clerk-cash.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const clerk = { employeeId: 'DPE-7', name: 'CABALLERO, JENNY', branch: 'MINTAL' };
  const deposit = { date: '2026-10-20', amount: 880, bankAccount: 'JULIET GULTIANO', transferType: 'GCASH', mas: 'DTO', remarks: '8046291340931 / ACTUAL DEPO DATE 10-19' };
  await assert.rejects(() => runAsSystem(() => cash.addDeposit(deposit, clerk)), /Reference 8046291340931 is already recorded on deposit DEP-1 .*deposit date 2026-10-19/);
  // A voided deposit's reference can be used again; a different reference is fine; editing a deposit keeps its own.
  await runAsSystem(() => cash.addDeposit({ ...deposit, remarks: '111222333' }, clerk));
  await runAsSystem(() => cash.editDeposit('DEP-1', { ...deposit, date: '2026-10-20' }, { employeeId: 'DPE-7', isAdmin: false }));
  assert.equal(cash.duplicateReferenceProblem('ref 10-19 only', depositRows), '', 'short numbers such as dates are not references');
  // Two clerks saving the same new reference at the same moment: one is saved, the other refused.
  const same = { ...deposit, remarks: '9999888877776' };
  const results = await Promise.allSettled([runAsSystem(() => cash.addDeposit(same, clerk)), runAsSystem(() => cash.addDeposit(same, { ...clerk, employeeId: 'DPE-8', name: 'Other' }))]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find((result) => result.status === 'rejected').reason.message, /Reference 9999888877776 is already recorded/);
  assert.equal((await query("select count(*)::int as n from bank_deposits where remarks like '%9999888877776%'"))[0].n, 1);

  // Today only (October 28, 2026): deposits dated today may share a reference; another day's still refuses.
  const today = h.load('lib/remittance-deadline.ts').manilaNow().date;
  const split = { ...deposit, date: today, remarks: '5555444433332 part 1' };
  await runAsSystem(() => cash.addDeposit(split, clerk));
  await runAsSystem(() => cash.addDeposit({ ...split, amount: 200, remarks: '5555444433332 part 2' }, clerk));
  assert.equal((await query("select count(*)::int as n from bank_deposits where remarks like '5555444433332%'"))[0].n, 2);
  await assert.rejects(() => runAsSystem(() => cash.addDeposit({ ...deposit, remarks: '8046291340931 again' , date: today }, clerk)), /already recorded on deposit DEP-1/, 'a reference from another day stays refused today');
  await assert.rejects(() => runAsSystem(() => cash.addDeposit({ ...split, date: '2026-10-20' }, clerk)), /Reference 5555444433332 is already recorded/, "and today's reference on another day");
});

test('a deposit is dated within the report it is entered on (October 23, 2026)', () => {
  const { depositDayProblem } = harness().load('lib/deposit-day.ts');
  assert.equal(depositDayProblem({ reportKind: 'daily', reportDate: '2026-10-20', date: '2026-10-20' }), '');
  assert.match(depositDayProblem({ reportKind: 'daily', reportDate: '2026-10-20', date: '2026-10-19' }), /this report is for Oct 20, 2026\. To record it on Oct 19, 2026, open the report for that day/);
  assert.equal(depositDayProblem({ reportKind: 'weekly', reportDate: '2026-10-20', date: '2026-10-25' }), '', 'any day of that week (October 19-25)');
  assert.match(depositDayProblem({ reportKind: 'weekly', reportDate: '2026-10-20', date: '2026-10-18' }), /from Oct 19, 2026 to Oct 25, 2026/);
  assert.equal(depositDayProblem({ date: '2026-10-01' }), '', 'no report sent: not checked here');
});

test('vendor and direct commission payments also record their cash outflow, or nothing is saved', async () => {
  const h = harness({ userId: 'U3', employeeId: 'DPE-0003', name: 'finance', roleNames: ['Finance'], permissions: {} });
  await seed('cash_accounts', [{ cash_account_id: 'CAC-1', account_name: 'Cash on Hand', account_type: 'cash', opening_balance: 0, status: 'active' }, { cash_account_id: 'CAC-2', account_name: 'Old Bank', account_type: 'bank', opening_balance: 0, status: 'inactive' }]);
  await seed('vendor_payables', [{ payable_id: 'PAY-1', invoice_date: '2026-10-01', due_date: '2026-10-30', vendor: 'Casket Co', category: 'Casket Purchases', description: 'Two caskets', amount: 1000, amount_paid: 0, balance: 1000, branch: 'MINTAL', status: 'Outstanding', reference_number: 'INV-9' }]);
  await seed('employees', [{ employee_id: 'MD-1', full_name: 'Ana Cruz' }]);
  await seed('commissions', [{ commission_id: 'COM-1', employee_id: 'MD-1', employee_name: 'Ana Cruz', period_from: '2026-10-01', period_to: '2026-10-15', gross_incentive: 500, fidelity_deduction: 0, net_commission: 500, status: 'Pending' }]);
  const patch = (route, body) => route.PATCH(new Request('http://localhost/api/test', { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
  const cashRows = async () => (await query("select transaction_id, transaction_date::text as date, direction, category, description, amount::float8 as amount, branch, cash_account, reference_type, reference_id, status, remarks from cash_transactions order by row_seq")).map((row) => Object.values(row));

  const vendors = h.load('app/api/vendor-payables/route.ts');
  for (const [body, why] of [[{ id: 'PAY-1', amount: 400 }, /cash account/], [{ id: 'PAY-1', amount: 400, account: 'Old Bank' }, /cash account/], [{ id: 'PAY-1', amount: 400, account: 'Cash on Hand', date: '2999-01-01' }, /payment date/]]) {
    const refused = await patch(vendors, body);
    assert.equal(refused.status, 400);
    assert.match((await refused.json()).message, why);
  }
  assert.equal((await query('select count(*)::int as n from cash_transactions'))[0].n, 0, 'a refused payment saves nothing');
  assert.equal((await query("select amount_paid::float8 as paid from vendor_payables where payable_id = 'PAY-1'"))[0].paid, 0);
  const paid = await patch(vendors, { id: 'PAY-1', amount: 400, account: 'Cash on Hand', date: '2026-10-20' });
  assert.equal(paid.status, 200, JSON.stringify(await paid.clone().json()));
  const bill = (await query("select amount_paid::float8 as paid, balance::float8 as balance, branch, status, payment_account from vendor_payables where payable_id = 'PAY-1'"))[0];
  assert.deepEqual(Object.values(bill), [400, 600, 'MINTAL', 'Partially Paid', 'Cash on Hand']);
  // Two payments of the rest at the same moment: one is saved, the other finds no balance left.
  const both = await Promise.all([patch(vendors, { id: 'PAY-1', amount: 600, account: 'Cash on Hand', date: '2026-10-21' }), patch(vendors, { id: 'PAY-1', amount: 600, account: 'Cash on Hand', date: '2026-10-21' })]);
  assert.deepEqual(both.map((response) => response.status).sort(), [200, 400], 'the bill is never overpaid');
  assert.deepEqual(Object.values((await query("select amount_paid::float8 as paid, balance::float8 as balance, status from vendor_payables where payable_id = 'PAY-1'"))[0]), [1000, 0, 'Paid']);
  assert.deepEqual((await cashRows())[0].slice(1, 12), ['2026-10-20', 'outflow', 'Vendor payment', 'Casket Co: Two caskets (partial)', 400, 'MINTAL', 'Cash on Hand', 'Vendor Payable', 'PAY-1', 'Posted', 'INV-9'], 'charged to the bill branch');

  const commissions = h.load('app/api/commissions/route.ts');
  assert.equal((await patch(commissions, { id: 'COM-1', account: 'Cash on Hand' })).status, 400, 'the branch is required');
  const direct = await patch(commissions, { id: 'COM-1', account: 'Cash on Hand', branch: 'MINTAL', date: '2026-10-21', referenceNumber: 'GC-1' });
  assert.equal(direct.status, 200, JSON.stringify(await direct.clone().json()));
  assert.ok((await direct.json()).cashTransactionId);
  assert.deepEqual((await cashRows()).at(-1).slice(1, 12), ['2026-10-21', 'outflow', 'Commission', 'Commission Ana Cruz (2026-10-01 to 2026-10-15)', 500, 'MINTAL', 'Cash on Hand', 'Commission', 'COM-1', 'Posted', 'GC-1']);
  const [marked] = await query("select status, reference_number from commissions where commission_id = 'COM-1'");
  assert.deepEqual([marked.status, marked.reference_number], ['Paid', 'GC-1']);
  assert.match((await (await patch(commissions, { id: 'COM-1', account: 'Cash on Hand', branch: 'MINTAL', date: '2026-10-21' })).json()).message, /already paid/, 'paid once');
});

// ---------------------------------------------------------------- Member Corrections (lib/member-corrections.ts)
async function seedCorrectionMember() {
  await seed('programs', [{ program_id: 'DP-350', program_name: 'D-350', base_pay: 350 }, { program_id: 'DP-350B', program_name: 'D-350 B', base_pay: 350 }, { program_id: 'DP-500', program_name: 'D-500', base_pay: 500 }]);
  await seed('program_incentives', ['DP-350', 'DP-350B', 'DP-500'].map((program) => ({ incentive_id: `${program}-MAS`, program_id: program, role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'fixed', mark_up: 0, incentive_amount: 50 })));
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'SANTOS', first_name: 'ANA' }]);
  await seed('member_programs', [{ enrollment_id: 'E1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-350', doi: '2026-01-15', branch: 'BR-1', mas: 'Maria', status: 'Active' }]);
  const col = (id, or, orDate, nop, month) => ({ collection_id: id, collection_batch_id: 'CBT', enrollment_id: 'E1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-350', or_number: or, or_date: orDate, amount_collected: 350, month_from: month, month_to: month, nop_from: nop, nop_to: nop, status: 'Posted', remittance_status: 'Remitted', remittance_amount: 300 });
  await seed('collections', [col('C1', '101 A', '2026-02-10', 2, '2026-02'), col('C2', '102 A', '2026-03-10', 3, '2026-03'), col('C3', '103 A', '2026-04-10', 4, '2026-04')]);
}
const correctionNumbers = async (where = "member_id in ('MEM-1')") => (await query(`select collection_id, enrollment_id, nop_from, month_from from collections where ${where} order by or_date`)).map((row) => [row.collection_id, row.enrollment_id, row.nop_from, row.month_from]);
const correctionAdmin = { userId: 'USR-9', employeeId: 'DPE-9', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } };
const correctionPost = (route) => async (body) => { const response = await route.POST(request(body)); return { status: response.status, body: await response.json() }; };

test('Member Corrections: fix coverage and insert a missing receipt, previewed first and saved with a reason', async () => {
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  const route = h.load('app/api/member-corrections/route.ts');
  const post = correctionPost(route);
  const coverage = { tool: 'coverage', input: { enrollmentId: 'E1', startNop: 31, startMonth: '2026-01' } };
  const preview = await post(coverage);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.result.applied, false);
  assert.deepEqual(preview.body.result.receipts.map((item) => item.after), ['NOP 31 (2026-01)', 'NOP 32 (2026-02)', 'NOP 33 (2026-03)']);
  assert.deepEqual(await correctionNumbers(), [['C1', 'E1', 2, '2026-02'], ['C2', 'E1', 3, '2026-03'], ['C3', 'E1', 4, '2026-04']], 'a preview changes nothing');
  assert.match((await post({ ...coverage, apply: true, reason: 'x' })).body.message, /reason/);
  assert.match((await post({ tool: 'coverage', input: { enrollmentId: 'E1', startNop: 2, startMonth: '2025-11' } })).body.message, /before the DOI/);
  const saved = await post({ ...coverage, apply: true, reason: 'Paper record: January is NOP 31' });
  assert.equal(saved.body.result.applied, true, JSON.stringify(saved.body));
  assert.deepEqual(await correctionNumbers(), [['C1', 'E1', 31, '2026-01'], ['C2', 'E1', 32, '2026-02'], ['C3', 'E1', 33, '2026-03']]);

  // Insert a missing receipt: placed by OR date, the later one moves up.
  assert.match((await post({ tool: 'insert', input: { enrollmentId: 'E1', orNumber: '101 A', orDate: '2026-03-20', amount: 350, months: 1 } })).body.message, /already recorded/);
  const inserted = await post({ tool: 'insert', input: { enrollmentId: 'E1', orNumber: '110 B', orDate: '2026-03-20', amount: 350, months: 1, dateRemitted: '2026-03-21' }, apply: true, reason: 'Found on the old sheet, never encoded' });
  assert.equal(inserted.status, 200, JSON.stringify(inserted.body));
  const rows = await query("select or_number, nop_from, month_from, status, remittance_status, linked_remittance_id, remittance_amount::float8 as share, date_remitted::text as remitted from collections where member_id = 'MEM-1' order by or_date");
  assert.deepEqual(rows.map((row) => [row.or_number, row.nop_from, row.month_from]), [['101 A', 31, '2026-01'], ['102 A', 32, '2026-02'], ['110 B', 33, '2026-03'], ['103 A', 34, '2026-04']]);
  const added = rows.find((row) => row.or_number === '110 B');
  assert.deepEqual([added.status, added.remittance_status, added.linked_remittance_id, added.share, added.remitted], ['Posted', 'Remitted', null, 300, '2026-03-21'], 'already remitted, no slip, priced at its NOP');
  h.setUser({ userId: 'USR-1', employeeId: 'DPE-1', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} });
  assert.equal((await route.POST(request(coverage))).status, 403, 'IT and Administrators only');
});

test('Member Corrections: insert a missing New Sale on an account, NS or with receipts, or with a new account in another program, saved like the old-system ones (November 9, 2026)', async () => {
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  await pglite.query("update members set birthdate = '1980-05-05', member_contact = '09171234567', address = 'Purok 1, Tagum' where member_id = 'MEM-1'");
  await seed('member_programs', [{ enrollment_id: 'E2', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-500', doi: '2026-05-01', doi_time: '09:30', branch: 'BR-1', mas: 'Maria', status: 'Active', account_status: 'NS', amount_paid: 500, remittance_method: 'Cash', date_created: '2026-05-01T02:00:00.000Z' }]);
  await seed('sales', [{ sale_id: 'S-OLD', member_number: 'PH-9', program_id: 'DP-350', application_no: 'APP-7', amount_paid: 350 }]);
  const route = h.load('app/api/member-corrections/route.ts');
  const post = correctionPost(route);
  const loaded = await (await route.GET(new Request('http://localhost/api/member-corrections?member=MEM-1'))).json();
  assert.deepEqual(loaded.accounts.map((account) => [account.id, account.newSale, account.saleAmount]), [['E1', null, null], ['E2', null, 500]]);

  assert.match((await post({ tool: 'sale', input: { enrollmentId: 'E2', applicationNo: 'APP-7' } })).body.message, /already on New Sale S-OLD/);
  assert.match((await post({ tool: 'sale', input: { enrollmentId: 'E2', applicationNo: 'APP-1', amountPaid: 450 } })).body.message, /fixed New Sale amount of ₱500/);
  assert.match((await post({ tool: 'sale', input: { enrollmentId: 'E2', applicationNo: 'APP-1', dateRemitted: '2026-04-30' } })).body.message, /on or after the DOI/);
  const preview = await post({ tool: 'sale', input: { enrollmentId: 'E2', applicationNo: 'APP-1' } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.result.applied, false);
  assert.match(preview.body.result.summary, /application APP-1, ₱500.*account E2 of PH-1.$/);
  assert.deepEqual(preview.body.result.statuses, [], 'the account status is left as it is');
  assert.equal((await query("select count(*)::int as n from sales where member_number = 'PH-1'"))[0].n, 0, 'a preview saves nothing');

  const saved = await post({ tool: 'sale', input: { enrollmentId: 'E2', applicationNo: 'APP-1', dateRemitted: '2026-05-02' }, apply: true, reason: 'Application form found, never encoded' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const [sale] = await query("select application_no, amount_paid::float8 as paid, mas_incentive::float8 as incentive, remittance_amount::float8 as share, remittance_status, linked_remittance_id, encoded_by_employee_id, date_remitted::text as remitted, doi::text as doi, doi_time::text as doi_time, branch, mas, surname, first_name, birthdate::text as birthdate, member_contact, address, payment_method, date_created from sales where member_number = 'PH-1'");
  assert.deepEqual([sale.application_no, sale.paid, sale.incentive, sale.share, sale.remittance_status, sale.linked_remittance_id, sale.encoded_by_employee_id, sale.remitted], ['APP-1', 500, 50, 450, 'Remitted', null, null, '2026-05-02'], 'remitted, no slip, no encoder, priced from the program');
  assert.deepEqual([sale.doi, sale.doi_time.slice(0, 5), sale.branch, sale.mas, sale.surname, sale.first_name, sale.birthdate, sale.member_contact, sale.address, sale.payment_method], ['2026-05-01', '09:30', 'BR-1', 'Maria', 'SANTOS', 'ANA', '1980-05-05', '09171234567', 'Purok 1, Tagum', 'Cash'], 'copied from the account and the member');
  assert.equal(new Date(sale.date_created).toISOString(), '2026-05-01T02:00:00.000Z', 'dated when the account was created');
  assert.equal((await (await route.GET(new Request('http://localhost/api/member-corrections?member=MEM-1'))).json()).accounts[1].newSale.applicationNo, 'APP-1');
  assert.match((await post({ tool: 'sale', input: { enrollmentId: 'E2', applicationNo: 'APP-2' } })).body.message, /already has New Sale SALE-FIX-/, 'once only');
  assert.equal((await query("select count(*)::int as n from record_corrections where record_id like 'SALE-FIX-%'"))[0].n, 1, 'the reason is kept');

  // An account that already has receipts (owner, November 9, 2026: "even the acc already have existing programs").
  const before = await correctionNumbers();
  const withReceipts = await post({ tool: 'sale', input: { enrollmentId: 'E1', applicationNo: 'APP-3' }, apply: true, reason: 'Old account, New Sale never encoded' });
  assert.equal(withReceipts.status, 200, JSON.stringify(withReceipts.body));
  assert.match(withReceipts.body.result.summary, /account E1 of PH-1 \(3 receipt\(s\), NOPs unchanged\)/);
  assert.deepEqual(await correctionNumbers(), before, 'the receipts keep their NOPs');
  assert.deepEqual((await query("select application_no, amount_paid::float8 as paid from sales where member_number = 'PH-1' and program_id = 'DP-350'")).map((row) => [row.application_no, row.paid]), [['APP-3', 350]], 'the program amount when the account has none');
  assert.match((await post({ tool: 'sale', input: { enrollmentId: 'E1', applicationNo: 'APP-4' } })).body.message, /already has New Sale/, 'one New Sale per account');

  // A New Sale in another program: a new account, whatever accounts the member has (owner, November 9, 2026).
  await seed('branches', [{ branch_id: 'B1', branch_name_code: 'BR-1', status: 'active' }]);
  const fresh = { memberId: 'MEM-1', newProgramId: 'DP-350B', doi: '2026-10-01', doiTime: '10:15', branch: 'BR-1', mas: 'Maria', applicationNo: 'APP-5' };
  assert.match((await post({ tool: 'sale', input: { ...fresh, newProgramId: 'DP-350' } })).body.message, /already has a D-350 account \(E1\)/);
  assert.match((await post({ tool: 'sale', input: { ...fresh, branch: 'Nowhere' } })).body.message, /Choose the branch/);
  assert.match((await post({ tool: 'sale', input: { ...fresh, applicationNo: 'APP-1' } })).body.message, /already on New Sale/);
  assert.equal((await query("select count(*)::int as n from member_programs where member_id = 'MEM-1'"))[0].n, 2, 'a refused one creates no account');
  const added = await post({ tool: 'sale', input: fresh, apply: true, reason: 'Second program sold on the same visit, never encoded' });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.match(added.body.result.summary, /^New D-350 B account ENR-\S+ of PH-1 \(DOI Oct 1, 2026, BR-1, MAS Maria\) with New Sale SALE-FIX-\S+ \(application APP-5, ₱350/);
  assert.ok(added.body.result.notes.some((note) => /Maria is not an employee/.test(note)), 'an unknown MAS is said');
  const [account] = await query("select enrollment_id, doi::text as doi, doi_time::text as doi_time, branch, branch_id, mas, amount_paid::float8 as paid, status, account_status from member_programs where member_id = 'MEM-1' and program_id = 'DP-350B'");
  assert.deepEqual([account.doi, account.doi_time.slice(0, 5), account.branch, account.branch_id, account.mas, account.paid, account.status], ['2026-10-01', '10:15', 'BR-1', 'B1', 'Maria', 350, 'Active'], 'the branch link is filled from the name');
  assert.ok(account.account_status, 'the account has a status');
  const [newSale] = await query("select application_no, amount_paid::float8 as paid, mas_incentive::float8 as incentive, remittance_amount::float8 as share, remittance_status, doi::text as doi from sales where member_number = 'PH-1' and program_id = 'DP-350B'");
  assert.deepEqual(Object.values(newSale), ['APP-5', 350, 50, 300, 'Remitted', '2026-10-01']);
  assert.equal((await query("select count(*)::int as n from member_programs where member_id = 'MEM-1'"))[0].n, 3, 'the member keeps the accounts they had');
});

test('Member Corrections: add a member who already has a record, with the first program and its New Sale (December 1, 2026)', async () => {
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  await pglite.query("update members set birthdate = '1980-05-05' where member_id = 'MEM-1'");
  await seed('branches', [{ branch_id: 'B1', branch_name_code: 'BR-1', status: 'active' }]);
  const correctionRoute = h.load('app/api/member-corrections/route.ts');
  const post = correctionPost(correctionRoute);
  // The MAS is chosen from the branch's active MAS (owner, December 1, 2026: it was a text field).
  await seed('employees', [{ employee_id: 'DPE-M1', full_name: 'Maria', employment_status: 'Active' }, { employee_id: 'DPE-M2', full_name: 'Clerk Only', employment_status: 'Active' }, { employee_id: 'DPE-M3', full_name: 'Gone', employment_status: 'Resigned' }]);
  await seed('employee_branches', [{ assignment_id: 'A1', employee_id: 'DPE-M1', branch_id: 'B1' }, { assignment_id: 'A2', employee_id: 'DPE-M2', branch_id: 'B1', mas_duty: false }, { assignment_id: 'A3', employee_id: 'DPE-M3', branch_id: 'B1' }]);
  assert.deepEqual((await (await correctionRoute.GET(new Request('http://localhost/api/member-corrections?mas=BR-1'))).json()).mas, ['Maria'], 'active employees with MAS duty at the branch');
  const person = { surname: 'Reyes', firstName: 'Lito', middleName: 'Cruz', birthdate: '1975-03-04', gender: 'Male', civilStatus: 'Married', contact: '09170000000', address: 'Purok 2', claimantName: 'Nena Reyes' };
  const add = { tool: 'add', input: { person, newProgramId: 'DP-350', doi: '2026-06-01', branch: 'BR-1', mas: 'Maria', applicationNo: 'APP-ADD-1' } };

  assert.match((await post({ ...add, input: { ...add.input, person: { ...person, birthdate: '' } } })).body.message, /birthdate/);
  assert.match((await post({ ...add, input: { ...add.input, person: { ...person, surname: 'santos', firstName: 'Ana', birthdate: '1980-05-05' } } })).body.message, /already member PH-1/, 'the same person is refused');
  assert.match((await post({ ...add, input: { ...add.input, memberNumber: 'ph-1' } })).body.message, /already another member/);
  assert.match((await post({ ...add, input: { ...add.input, branch: 'Nowhere' } })).body.message, /Choose the branch/);
  const preview = await post(add);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.result.applied, false);
  assert.match(preview.body.result.summary, /^New member PH-\d{8} REYES, LITO \(born Mar 4, 1975\)\. New D-350 account ENR-\S+ of PH-\d{8} \(DOI Jun 1, 2026, BR-1, MAS Maria\) with New Sale SALE-FIX-\S+ \(application APP-ADD-1, ₱350/);
  assert.equal((await query("select count(*)::int as n from members where surname = 'REYES'"))[0].n, 0, 'a preview saves nothing');

  const saved = await post({ ...add, input: { ...add.input, memberNumber: 'PH-00001234' }, apply: true, reason: 'Paper record, member never encoded' });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const [member] = await query("select member_id, member_number, surname, first_name, middle_name, birthdate::text as birthdate, gender, civil_status, age, claimant_name, claimant_same_address, status from members where surname = 'REYES'");
  assert.equal(saved.body.result.memberId, member.member_id, 'the page opens the new member');
  assert.deepEqual([member.member_number, member.first_name, member.middle_name, member.birthdate, member.gender, member.civil_status, member.claimant_name, member.claimant_same_address, member.status], ['PH-00001234', 'LITO', 'CRUZ', '1975-03-04', 'Male', 'Married', 'NENA REYES', true, 'Active']);
  assert.ok(member.age >= 51, 'the age is worked out from the birthdate');
  const [account] = await query(`select program_id, doi::text as doi, branch_id from member_programs where member_id = '${member.member_id}'`);
  assert.deepEqual(Object.values(account), ['DP-350', '2026-06-01', 'B1']);
  const [sale] = await query("select application_no, member_number, surname, remittance_status, linked_remittance_id from sales where application_no = 'APP-ADD-1'");
  assert.deepEqual(Object.values(sale), ['APP-ADD-1', 'PH-00001234', 'REYES', 'Remitted', null], 'saved as already remitted');
  assert.equal((await query(`select count(*)::int as n from record_corrections where record_id = '${member.member_id}'`))[0].n, 1, 'the reason is kept');

  // Its receipts then go in with Insert missing receipt.
  const receipt = await post({ tool: 'insert', input: { enrollmentId: (await query(`select enrollment_id from member_programs where member_id = '${member.member_id}'`))[0].enrollment_id, orNumber: '501 A', orDate: '2026-07-05', amount: 350, months: 1 }, apply: true, reason: 'Receipt on the paper record' });
  assert.equal(receipt.status, 200, JSON.stringify(receipt.body));
});

test('Member Corrections: move receipts between accounts of a member, and split a member into two people', async () => {
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  await seed('member_programs', [{ enrollment_id: 'E2', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-350B', doi: '2026-01-15', branch: 'BR-1', mas: 'Maria', status: 'Active' }, { enrollment_id: 'E5', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-500', doi: '2026-01-15', branch: 'BR-1', mas: 'Maria', status: 'Active' }]);
  const post = correctionPost(h.load('app/api/member-corrections/route.ts'));
  assert.match((await post({ tool: 'move', input: { collectionIds: ['C3'], targetEnrollmentId: 'E5' } })).body.message, /not a whole number of ₱500 months/, 'counted at the new pay');
  const moved = await post({ tool: 'move', input: { collectionIds: ['C1'], targetEnrollmentId: 'E2' }, apply: true, reason: 'Encoded under the wrong program' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(await correctionNumbers(), [['C1', 'E2', 2, '2026-02'], ['C2', 'E1', 3, '2026-03'], ['C3', 'E1', 4, '2026-04']]);

  const split = { tool: 'split', input: { enrollmentId: 'E1', collectionIds: ['C3'], newDoi: '2026-03-01', newMember: { surname: 'Cruz', firstName: 'Juan' } } };
  assert.match((await post({ ...split, input: { ...split.input, newMember: { surname: '', firstName: '' } } })).body.message, /surname and first name/);
  const done = await post({ ...split, apply: true, reason: 'Two people joined by the import' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const [person] = await query("select member_id, member_number from members where surname = 'CRUZ'");
  assert.ok(person && /^PH-\d{8}$/.test(person.member_number));
  const [account] = await query(`select enrollment_id, program_id, doi::text as doi, branch, mas from member_programs where member_id = '${person.member_id}'`);
  assert.deepEqual([account.program_id, account.doi, account.branch, account.mas], ['DP-350', '2026-03-01', 'BR-1', 'Maria'], 'same program, branch and MAS');
  assert.deepEqual(await correctionNumbers("collection_id = 'C3'"), [['C3', account.enrollment_id, 2, '2026-04']], 'numbered from the first NOP, the month after the DOI');
  assert.equal((await query("select member_id from collections where collection_id = 'C3'"))[0].member_id, person.member_id);
  assert.deepEqual(await correctionNumbers("collection_id = 'C2'"), [['C2', 'E1', 3, '2026-03']], 'the kept receipt stays');
});

test('Member Corrections: a receipt moved into the middle of an account fills its month; the account keeps its own numbering (October 28, 2026)', async () => {
  // PH-10130825: the D-210 HG February receipt was on the member's 190 account, numbered there; moving it back failed
  // with "gaps in payment coverage" (the moved receipt was left out of the check, and its NOP set the start).
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  await seed('member_programs', [{ enrollment_id: 'E2', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-350B', doi: '2025-11-15', branch: 'BR-1', mas: 'Maria', status: 'Active' }]);
  await query("update collections set enrollment_id = 'E2', program_id = 'DP-350B', nop_from = 1, nop_to = 1, month_from = '2025-12', month_to = '2025-12' where collection_id = 'C2'");
  const post = correctionPost(h.load('app/api/member-corrections/route.ts'));
  const moved = await post({ tool: 'move', input: { collectionIds: ['C2'], targetEnrollmentId: 'E1' }, apply: true, reason: 'March receipt filed under the other account' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(await correctionNumbers(), [['C1', 'E1', 2, '2026-02'], ['C2', 'E1', 3, '2026-03'], ['C3', 'E1', 4, '2026-04']]);
});

test('Member Corrections: a moved receipt takes a corrected amount, counted at the new pay; not on a slip in progress (October 28, 2026)', async () => {
  // PH-24581942: a ₱190 receipt on the D-190 account belongs to the ₱180 D-180 account; ₱190 is no whole D-180 month.
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  await seed('member_programs', [{ enrollment_id: 'E5', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-500', doi: '2026-01-15', branch: 'BR-1', mas: 'Maria', status: 'Active' }]);
  const post = correctionPost(h.load('app/api/member-corrections/route.ts'));
  const move = (amounts, apply = true) => post({ tool: 'move', input: { collectionIds: ['C3'], targetEnrollmentId: 'E5', ...(amounts ? { amounts } : {}) }, apply, reason: 'Belongs to the D-500 account; amount encoded wrong' });
  assert.match((await move()).body.message, /not a whole number of ₱500 months/);
  assert.match((await move({ C1: 500 })).body.message, /not ticked/);
  assert.match((await move({ C3: 0 })).body.message, /valid amount/);
  await seed('remittances', [{ remittance_id: 'REM-1', status: 'Pending Approval', mas: 'Maria', date_remitted: '2026-04-10' }]);
  await query("update collections set linked_remittance_id = 'REM-1', remittance_status = 'Submitted' where collection_id = 'C3'");
  assert.match((await move({ C3: 500 })).body.message, /on remittance slip REM-1/);
  await query("update collections set linked_remittance_id = null, remittance_status = 'Remitted' where collection_id = 'C3'");

  const preview = await move({ C3: 500 }, false);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(Number((await query("select amount_collected from collections where collection_id = 'C3'"))[0].amount_collected), 350, 'a preview changes nothing');
  const saved = await move({ C3: 1000 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const [row] = await query("select enrollment_id, amount_collected, nop_from, nop_to, remittance_amount from collections where collection_id = 'C3'");
  assert.deepEqual([row.enrollment_id, Number(row.amount_collected), row.nop_to - row.nop_from + 1, Number(row.remittance_amount)], ['E5', 1000, 2, 900], 'two ₱500 months, incentives worked out again');
  assert.match(saved.body.result.notes.join(' '), /OR 103 A: amount ₱350 → ₱1,000/);
});

test('Member Corrections: remove receipts; the next ones take their NOPs; not one on a remittance or payroll deduction (November 23, 2026)', async () => {
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  const post = correctionPost(h.load('app/api/member-corrections/route.ts'));
  const remove = (collectionIds, apply = true) => post({ tool: 'remove', input: { collectionIds }, apply, reason: 'Encoded twice' });
  assert.match((await remove([])).body.message, /Tick the receipts/);

  // On a remittance (as a slip or through remittance_collections): refused, as the Administrator delete does.
  await seed('remittances', [{ remittance_id: 'REM-1', status: 'Approved', mas: 'Maria', date_remitted: '2026-03-10' }]);
  await query("update collections set linked_remittance_id = 'REM-1' where collection_id = 'C2'");
  assert.match((await remove(['C2'])).body.message, /OR 102 A is part of remittance REM-1/);
  await query("update collections set linked_remittance_id = null where collection_id = 'C2'");
  await seed('remittance_collections', [{ remittance_collection_id: 'RC-1', remittance_id: 'REM-1', collection_id: 'C2' }]);
  assert.match((await remove(['C2'])).body.message, /part of remittance REM-1/);
  await query("delete from remittance_collections");

  await seed('fidelity', [{ fidelity_id: 'F-1', collection_id: 'C2', fidelity_amount: 10 }]);
  await seed('receipt_photos', [{ photo_id: 'P-1', entry_ids: 'C2,C3' }, { photo_id: 'P-2', entry_ids: 'C2' }]);
  const preview = await remove(['C2'], false);
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.deepEqual(preview.body.result.receipts.map((item) => [item.id, item.after]), [['C2', '(removed)'], ['C3', 'NOP 3 (2026-03)']]);
  assert.equal((await query("select count(*)::int as n from collections where collection_id = 'C2'"))[0].n, 1, 'a preview removes nothing');

  const saved = await remove(['C2']);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(await correctionNumbers(), [['C1', 'E1', 2, '2026-02'], ['C3', 'E1', 3, '2026-03']], 'the next receipt takes its NOP');
  assert.equal((await query("select count(*)::int as n from fidelity where collection_id = 'C2'"))[0].n, 0, 'its Fidelity goes');
  assert.deepEqual((await query("select photo_id, entry_ids from receipt_photos order by photo_id")).map((row) => [row.photo_id, row.entry_ids]), [['P-1', 'C3']], 'photo links trimmed; a photo left with none is removed');
  assert.equal((await query("select count(*)::int as n from record_corrections where module = 'Member correction: Remove receipts'"))[0].n, 1, 'the reason is kept');

  // Removing the first receipt keeps where the account started: no gap.
  assert.equal((await remove(['C1'])).status, 200);
  assert.deepEqual(await correctionNumbers(), [['C3', 'E1', 2, '2026-02']]);
});

test('corrections: an Administrator confirms an OR number really has no letter; IT cannot (October 28, 2026)', async () => {
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  await query("delete from collections where collection_id = 'C3'");
  const post = correctionPost(h.load('app/api/member-corrections/route.ts'));
  const insert = (extra = {}) => post({ tool: 'insert', input: { enrollmentId: 'E1', orNumber: '0048', orDate: '2026-04-10', amount: 350, months: 1, ...extra }, apply: true, reason: 'Old sheet receipt without a letter' });
  assert.match((await insert()).body.message, /needs the branch letter/);
  h.setUser({ userId: 'USR-8', employeeId: 'DPE-8', name: 'it', roleNames: ['IT Clerk'], permissions: {} });
  assert.match((await insert({ orNoLetter: true })).body.message, /Only an Administrator/);
  h.setUser(correctionAdmin);
  const saved = await insert({ orNoLetter: true });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual((await query("select or_number from collections where enrollment_id = 'E1' order by or_date")).map((row) => row.or_number), ['101 A', '102 A', '0048']);
  assert.match(saved.body.result.notes.join(' '), /confirmed by an Administrator to have no letter/);

  // The quick correction (Today's Entries, Exceptions, Edit / Corrections) too.
  const quick = async (extra = {}) => { const response = await h.load('app/api/entry-corrections/route.ts').PATCH(request({ id: 'C2', module: 'Collections', reason: 'Receipt has no letter', orNumber: '0102', orDate: '2026-03-10', amountCollected: 350, ...extra })); return response.json(); };
  assert.match((await quick()).message, /needs the branch letter/);
  assert.equal((await quick({ orNoLetter: true })).success, true);
  assert.equal((await query("select or_number from collections where collection_id = 'C2'"))[0].or_number, '0102');
});

test('Member Corrections: merging two members joins accounts in the same program and removes the duplicate', async () => {
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  await query("delete from collections where collection_id in ('C2', 'C3')");
  await seed('members', [{ member_id: 'MEM-2', member_number: 'PH-2', surname: 'SANTOS', first_name: 'ANA MARIE', birthdate: '1980-05-01', address: 'Mintal' }]);
  await seed('member_programs', [
    { enrollment_id: 'E21', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-350', doi: '2026-01-15', branch: 'BR-1', mas: 'Maria', status: 'Active' },
    { enrollment_id: 'E25', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-500', doi: '2026-02-01', branch: 'BR-1', mas: 'Maria', status: 'Active' },
  ]);
  await seed('collections', [
    { collection_id: 'C21', collection_batch_id: 'CBT', enrollment_id: 'E21', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-350', or_number: '201 A', or_date: '2026-03-10', amount_collected: 350, month_from: '2026-02', month_to: '2026-02', nop_from: 2, nop_to: 2, status: 'Posted', remittance_status: 'Remitted', remittance_amount: 300 },
    { collection_id: 'C25', collection_batch_id: 'CBT', enrollment_id: 'E25', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-500', or_number: '205 A', or_date: '2026-03-10', amount_collected: 500, month_from: '2026-03', month_to: '2026-03', nop_from: 2, nop_to: 2, status: 'Posted', remittance_status: 'Remitted', remittance_amount: 450 },
  ]);
  const post = correctionPost(h.load('app/api/member-corrections/route.ts'));
  await query("update members set birthdate = '1980-05-02' where member_id = 'MEM-1'");
  assert.match((await post({ tool: 'merge', input: { keepMemberId: 'MEM-1', otherMemberId: 'MEM-2' } })).body.message, /birthdates differ/);
  await query("update members set birthdate = null where member_id = 'MEM-1'");
  const preview = await post({ tool: 'merge', input: { keepMemberId: 'MEM-1', otherMemberId: 'MEM-2' } });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal((await query("select count(*)::int as n from members where member_id = 'MEM-2'"))[0].n, 1, 'a preview removes nobody');
  const merged = await post({ tool: 'merge', input: { keepMemberId: 'MEM-1', otherMemberId: 'MEM-2', useOtherName: true }, apply: true, reason: 'Same person registered twice' });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal((await query("select count(*)::int as n from members where member_id = 'MEM-2'"))[0].n, 0);
  const [kept] = await query("select first_name, birthdate::text as birthdate, address from members where member_id = 'MEM-1'");
  assert.deepEqual([kept.first_name, kept.birthdate, kept.address], ['ANA MARIE', '1980-05-01', 'Mintal'], 'name taken, blanks filled');
  assert.deepEqual((await query("select enrollment_id, member_id from member_programs order by enrollment_id")).map((row) => [row.enrollment_id, row.member_id]), [['E1', 'MEM-1'], ['E25', 'MEM-1']], 'the two D-350 accounts became one');
  assert.deepEqual(await correctionNumbers("collection_id in ('C1', 'C21')"), [['C1', 'E1', 2, '2026-02'], ['C21', 'E1', 3, '2026-03']], 'joined and numbered on in OR-date order');
  assert.equal((await query("select count(*)::int as n from collections where member_id = 'MEM-1'"))[0].n, 3);
});

test('a program with posted collections keeps its monthly rate, flexible and registration-fee settings (upgrade #5)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  await seedAccount({ program: 'DP-1', programName: 'D-350', basePay: 350, doi: '2026-01-15' });
  await seed('programs', [{ program_id: 'DP-NEW', program_name: 'D-400', base_pay: 400 }]);
  const crud = h.load('lib/master-data-crud.ts');
  const { getDb } = h.load('lib/db.ts');
  const db = getDb();
  assert.equal(await crud.lockedPayChange(db, 'DP-1', { basePay: 400, flexible: false, registrationFeeRequired: false }), '', 'no collections yet: the rate may change');
  await seed('collections', [{ collection_id: 'C1', collection_batch_id: 'CBT', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: '1 A', or_date: '2026-02-10', amount_collected: 350, month_from: '2026-02', month_to: '2026-02', nop_from: 2, nop_to: 2, status: 'Posted' }]);
  assert.match(await crud.lockedPayChange(db, 'DP-1', { basePay: 400, flexible: false, registrationFeeRequired: false }), /monthly rate \(₱350 → ₱400\).*1 posted collection.*new program/);
  assert.match(await crud.lockedPayChange(db, 'DP-1', { basePay: 350, flexible: true, registrationFeeRequired: true }), /flexible payments, registration fee required/);
  assert.equal(await crud.lockedPayChange(db, 'DP-1', { basePay: 350, flexible: false, registrationFeeRequired: false }), '', 'other settings stay editable');
  const { withEncoder } = h.load('lib/encoder-context.ts');
  const bulk = (changes) => withEncoder(async () => Response.json(await crud.updateProgramsBulk(['DP-1', 'DP-NEW'], changes)))(request());
  await assert.rejects(bulk({ flexible: true }), /D-350: flexible payments cannot change/);
  assert.equal((await query("select flexible from programs where program_id = 'DP-NEW'"))[0].flexible, false, 'nothing saved when one program is refused');
  assert.equal((await bulk({ status: 'inactive' })).status, 200, 'other bulk changes still work');
});

test('company program deductions on paid payrolls wait until the Collection that settles them is linked', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  h.rows.Employees = [[], ['MD-2099-0011', 'Field MAS', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[]];
  await seed('cash_accounts', [{ cash_account_id: 'CAC-1', account_name: 'Cash on Hand', account_type: 'cash', opening_balance: 0, status: 'active' }]);
  await h.sync();
  await seedAccount({ program: 'DP-1', programName: 'Plan One', basePay: 350, doi: '2099-01-15' });
  await seed('pay_profiles', [{ employee_id: 'MD-2099-0011', base_type: 'none', base_rate: 0, commission_eligible: true, hours_per_day: 8, overtime_multiplier: 1.25, status: 'active' }]);
  await seed('commissions', [{ commission_id: 'COM-1', employee_id: 'MD-2099-0011', employee_name: 'Field MAS', period_from: '2099-09-01', period_to: '2099-09-15', gross_incentive: 4500, fidelity_deduction: 0, net_commission: 4500, status: 'Pending' }]);
  const route = h.load('app/api/payroll/route.ts');
  const post = async (body) => { const res = await route.POST(new Request('http://localhost/api/payroll', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })); return { status: res.status, body: await res.json() }; };
  const overview = async () => (await (await route.GET(new Request('http://localhost/api/payroll'))).json()).programDeductions;
  const { id } = (await post({ action: 'create', periodFrom: '2099-09-01', periodTo: '2099-09-15' })).body;
  const deduction = await post({ action: 'addAdjustment', runId: id, employeeId: 'MD-2099-0011', kind: 'Deduction', category: 'Company program', programId: 'DP-1', amount: 350, reason: 'Own membership, September' });
  assert.equal(deduction.status, 201, JSON.stringify(deduction.body));
  assert.equal((await query(`select program_id from payroll_adjustments where adjustment_id = '${deduction.body.id}'`))[0].program_id, 'DP-1', 'the program is saved on the deduction');
  assert.deepEqual(await overview(), [], 'not listed before the payroll is paid');
  assert.equal((await post({ action: 'approve', runId: id })).status, 200);
  assert.equal((await post({ action: 'pay', runId: id, payDate: '2099-09-20', cashAccount: 'Cash on Hand', branch: 'BR-1' })).status, 200);
  const [waiting] = await overview();
  assert.deepEqual([waiting.employeeName, waiting.programId, waiting.amount, waiting.collectionId], ['Field MAS', 'DP-1', 350, ''], 'waiting for its Collection');

  const link = (orNumber, adjustmentId = deduction.body.id) => post({ action: 'linkDeduction', adjustmentId, orNumber });
  assert.match((await link('501 A')).body.message, /No posted collection has OR 501 A/);
  const col = (id, or, amount) => ({ collection_id: id, collection_batch_id: 'CBT', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: or, or_date: '2099-09-21', amount_collected: amount, month_from: '2099-02', month_to: '2099-02', nop_from: 2, nop_to: 2, status: 'Posted' });
  await seed('collections', [col('C-700', '502 A', 700), col('C-350', '501 A', 350)]);
  assert.match((await link('502 A')).body.message, /must be the same amount/);
  const linked = await link('501-a');
  assert.equal(linked.status, 200, JSON.stringify(linked.body));
  const [settled] = await overview();
  assert.deepEqual([settled.collectionId, settled.orNumber, settled.linkedBy], ['C-350', '501 A', 'Admin']);

  // One Collection settles one deduction.
  await seed('payroll_adjustments', [{ adjustment_id: 'PAJ-2', payroll_id: id, employee_id: 'MD-2099-0011', kind: 'Deduction', category: 'Company program', amount: 350, reason: ' - Plan One: October', status: 'active' }]);
  assert.match((await link('501 A', 'PAJ-2')).body.message, /already linked to deduction/);
  assert.equal((await link('', deduction.body.id)).status, 200, 'unlink');
  assert.deepEqual((await overview()).map((item) => item.collectionId), ['', ''], 'both waiting again');
});

test('Salary deduction Collections: suggested for the matching payroll deduction, listed until linked, and the link shown on the payroll (December 4, 2026)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  h.rows.Employees = [[], ['MD-2099-0012', 'SANTOS, ANA M.', 'BR-1', 'Entry Clerk', 'active']];
  h.rows['Employee Branches'] = [[]];
  await seed('cash_accounts', [{ cash_account_id: 'CAC-1', account_name: 'Cash on Hand', account_type: 'cash', opening_balance: 0, status: 'active' }]);
  await h.sync();
  await seedAccount({ program: 'DP-1', programName: 'Plan One', basePay: 350, doi: '2099-01-15', surname: 'SANTOS', firstName: 'ANA' });
  await seed('pay_profiles', [{ employee_id: 'MD-2099-0012', base_type: 'daily', base_rate: 500, commission_eligible: false, hours_per_day: 8, overtime_multiplier: 1.25, status: 'active' }]);
  const route = h.load('app/api/payroll/route.ts');
  const post = async (body) => { const res = await route.POST(new Request('http://localhost/api/payroll', { method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })); return { status: res.status, body: await res.json() }; };
  const overview = async () => (await (await route.GET(new Request('http://localhost/api/payroll'))).json());
  const col = (id, or, amount, method) => ({ collection_id: id, collection_batch_id: 'CBT', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: or, or_date: '2099-09-21', amount_collected: amount, month_from: '2099-02', month_to: '2099-02', status: 'Posted', remittance_method: method, encoded_at: '2099-09-21T02:00:00Z' });
  await seed('collections', [col('C-SAL', '601 A', 350, 'Salary deduction'), col('C-CASH', '602 A', 350, 'Cash'), col('C-SAL2', '603 A', 700, 'Salary deduction')]);
  let data = await overview();
  assert.deepEqual(data.salaryCollections.map((item) => [item.orNumber, item.memberName]).sort(), [['601 A', 'SANTOS, ANA'], ['603 A', 'SANTOS, ANA']], 'only Salary deduction Collections, not linked');

  const { id } = (await post({ action: 'create', periodFrom: '2099-09-01', periodTo: '2099-09-15' })).body;
  const deduction = await post({ action: 'addAdjustment', runId: id, employeeId: 'MD-2099-0012', kind: 'Deduction', category: 'Company program', programId: 'DP-1', amount: 350, reason: 'Own membership' });
  assert.equal(deduction.status, 201, JSON.stringify(deduction.body));
  let detail = await (await route.GET(new Request(`http://localhost/api/payroll?runId=${id}`))).json();
  assert.deepEqual(detail.deductionLinks, {}, 'not linked yet on the payroll');
  assert.equal((await post({ action: 'approve', runId: id })).status, 200);
  assert.equal((await post({ action: 'pay', runId: id, payDate: '2099-09-20', cashAccount: 'Cash on Hand', branch: 'BR-1' })).status, 200);
  data = await overview();
  assert.deepEqual(data.programDeductions[0].suggestions.map((item) => item.orNumber), ['601 A'], 'same program, amount and person; not the cash one, not another amount');
  assert.equal((await post({ action: 'linkDeduction', adjustmentId: deduction.body.id, orNumber: '601 A' })).status, 200);
  data = await overview();
  assert.deepEqual(data.salaryCollections.map((item) => item.orNumber), ['603 A'], 'a linked one leaves the list');
  detail = await (await route.GET(new Request(`http://localhost/api/payroll?runId=${id}`))).json();
  assert.equal(detail.deductionLinks[deduction.body.id].orNumber, '601 A', 'the link shows on the payroll');

  const { sameName } = h.load('lib/payroll.ts');
  assert.ok(sameName('FERNANDEZ, YMAN REY', 'Fernandez Yman'));
  assert.ok(!sameName('SANTOS, ANA', 'SANTOS, MARIA'), 'another first name');
  assert.ok(!sameName('SANTOS, ANA', 'CRUZ, ANA'), 'another surname');
});

test('Vendor Payables: a bill without payment is cancelled; one with payments is voided with its cash outflows, by an approver only (December 4, 2026)', async () => {
  const finance = { userId: 'U3', employeeId: 'DPE-0003', name: 'finance', roleNames: ['Finance'], permissions: {} };
  const h = harness(finance);
  await seed('cash_accounts', [{ cash_account_id: 'CAC-1', account_name: 'Cash on Hand', account_type: 'cash', opening_balance: 0, status: 'active' }]);
  const bill = (id, amount) => ({ payable_id: id, invoice_date: '2026-10-01', due_date: '2026-10-30', vendor: 'Casket Co', category: 'Casket Purchases', description: 'Caskets', amount, amount_paid: 0, balance: amount, branch: 'MINTAL', status: 'Outstanding' });
  await seed('vendor_payables', [bill('PAY-1', 1000), bill('PAY-2', 500)]);
  const vendors = h.load('app/api/vendor-payables/route.ts');
  const patch = async (body) => { const res = await vendors.PATCH(new Request('http://localhost/api/test', { method: 'PATCH', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } })); return { status: res.status, body: await res.json() }; };
  const row = async (id) => (await query(`select status, void_reason, voided_by_name from vendor_payables where payable_id = '${id}'`))[0];

  assert.match((await patch({ action: 'cancel', id: 'PAY-1', reason: '' })).body.message, /reason/);
  const cancelled = await patch({ action: 'cancel', id: 'PAY-1', reason: 'Entered twice' });
  assert.deepEqual([cancelled.status, cancelled.body.status], [200, 'Cancelled']);
  assert.deepEqual(await row('PAY-1'), { status: 'Cancelled', void_reason: 'Entered twice', voided_by_name: 'finance' });
  assert.match((await patch({ id: 'PAY-1', amount: 100, account: 'Cash on Hand', date: '2026-10-20' })).body.message, /cancelled; it takes no payment/);
  assert.match((await patch({ action: 'cancel', id: 'PAY-1', reason: 'Again' })).body.message, /already cancelled/);

  assert.equal((await patch({ id: 'PAY-2', amount: 200, account: 'Cash on Hand', date: '2026-10-20' })).status, 200);
  assert.match((await patch({ action: 'cancel', id: 'PAY-2', reason: 'Wrong vendor' })).body.message, /Only an Administrator voids it/, 'Finance does not void payments');
  h.setUser({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const voided = await patch({ action: 'cancel', id: 'PAY-2', reason: 'Wrong vendor' });
  assert.deepEqual([voided.body.status, voided.body.voidedPayments], ['Voided', 1]);
  assert.deepEqual((await query("select status, void_reason from cash_transactions where reference_id = 'PAY-2'")).map((item) => [item.status, item.void_reason]), [['Voided', 'Vendor bill PAY-2 voided: Wrong vendor']], 'its payment is voided in the cash ledger');
  assert.equal((await (await vendors.GET()).json()).canVoidPayments, true);
});

test('a Returned batch: the clerk can change the Total amount remitted, and its short or over follows (December 11, 2026)', async () => {
  await seedClerk();
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0002', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0002', 'BR-1']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'MAS-2' }]);
  await seed('program_incentives', [{ incentive_id: 'I1', program_id: 'DP-1', role: 'MAS', from_month: 1, to_month: 999, incentive_type: 'percentage', mark_up: 50, incentive_amount: 50 }]);
  const collections = h.load('app/api/collections/route.ts');
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '1001 C', orDate: today };
  const saved = await collections.POST(request({ branch: 'BR-1', mas: 'MAS-2', accountableEmployeeId: 'DPE-0002', dateRemitted: today, collectedBy: 'MAS', paymentMethod: 'GCash', paymentReference: 'GC-778811', controlTotal: 200, collections: [entry] }));
  assert.equal(saved.status, 201, JSON.stringify(await saved.clone().json()));
  const [{ collection_id: id, share }] = await query('select collection_id, remittance_amount::float8 as share from collections');
  assert.equal(share, 200);
  await query("update collections set remittance_status = 'Returned', linked_remittance_id = null");
  const variances = () => query('select control_total::float8 as control, system_total::float8 as system, difference::float8 as difference, status, settlement, encoded_by_employee_id as by from turnover_variances order by row_seq');
  assert.deepEqual(await variances(), [], 'saved matching');

  const route = h.load('app/api/my-entries/batch/route.ts');
  const load = async () => (await (await route.GET(new Request(`http://localhost/api/my-entries/batch?ids=${id}`))).json()).batch.remitted;
  assert.deepEqual(await load(), { amount: 200, editable: true, note: '' }, 'the entries as saved, editable');
  const post = (body) => route.POST(request({ ids: [id], dateRemitted: today, paymentMethod: 'GCash', paymentReference: 'GC-778811', collectedBy: 'MAS', entries: [{ id, orNumber: '1001 C', orDate: today, amount: 350, months: 1 }], ...body }));

  assert.match((await (await post({ remittedTotal: -5 })).json()).message, /total amount remitted/, 'a negative amount is refused');
  // The MAS handed over 175, not 200: a short of 25 under the clerk who encoded the batch.
  const short = await post({ remittedTotal: 175 });
  const shortResult = await short.clone().json();
  assert.equal(short.status, 200, JSON.stringify(shortResult));
  assert.match(shortResult.message, /total amount remitted ₱200\.00 → ₱175\.00/);
  assert.deepEqual(await variances(), [{ control: 175, system: 200, difference: -25, status: 'Open', settlement: null, by: 'DPE-0001' }]);
  assert.equal((await load()).amount, 175, 'the turnover amount now');
  // Back to 200: the short is settled as Remittance corrected (no cash).
  assert.equal((await post({ remittedTotal: 200 })).status, 200);
  assert.deepEqual((await variances()).map((row) => [row.difference, row.status, row.settlement]), [[0, 'Resolved', 'Remittance corrected']]);
  // Left out (not changed): nothing new is recorded.
  assert.equal((await post({})).status, 200);
  assert.equal((await variances()).length, 1);
});

test('Columnar: entries by date encoded grouped by MAS with their Fidelity; Entry Clerks see their branches, Administrators and Finance every branch (December 4, 2026)', async () => {
  const clerk = { userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} };
  const h = harness(clerk);
  h.rows.Branches = [[], ['BR-1', 'Toril', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'Calinan', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'Clerk One', 'Toril', 'Entry Clerk', 'active']];
  await h.sync();
  await seedAccount({ program: 'DP-1', programName: 'Plan One', basePay: 350, doi: '2026-01-15', branch: 'Toril', mas: 'Ana Mas', surname: 'SANTOS', firstName: 'ANA' });
  await seed('members', [{ member_id: 'MEM-2', member_number: 'PH-2', surname: 'ABAD', first_name: 'ZOE', middle_name: 'MARIE', name_extension: 'JR.' }]);
  const col = (id, fields) => ({ collection_id: id, collection_batch_id: 'CBT-1', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_date: '2026-12-01', amount_collected: 350, remittance_amount: 315,
    month_from: '2026-12', month_to: '2026-12', nop_from: 11, nop_to: 11, status: 'Posted', branch: 'Toril', mas: 'Ana Mas', accountable_name: 'Ana Mas', date_remitted: '2026-12-02', encoded_at: '2026-12-02T02:00:00Z', encoded_by_employee_id: 'DPE-0003', encoded_by_name: 'Clerk Two', ...fields });
  await seed('collections', [
    col('C1', { or_number: '101 T', fidelity_amount: 50 }),
    col('C2', { or_number: '102 T', amount_collected: 700, remittance_amount: 630, month_from: '2026-11', nop_from: 9, nop_to: 10 }),
    col('C3', { or_number: '103 T', mas: 'Ben Mas', accountable_name: 'Ben Mas', collection_batch_id: 'CBT-2' }),
    col('C4', { or_number: '104 C', branch: 'Calinan', mas: 'Cal Mas', accountable_name: 'Cal Mas', collection_batch_id: 'CBT-3' }),
    col('C5', { or_number: '105 T', encoded_at: '2026-11-20T02:00:00Z', collection_batch_id: 'CBT-4' }),
    // Remitted another day but encoded in the range: by date encoded, it is in (owner, December 4, 2026).
    col('C6', { or_number: '106 T', date_remitted: '2026-12-20', mas: 'Ben Mas', accountable_name: 'Ben Mas', collection_batch_id: 'CBT-5' }),
    // Another member and an earlier OR date: rows by date, then OR no.
    col('C8', { or_number: '108 T', or_date: '2026-11-30', mas: 'Ben Mas', accountable_name: 'Ben Mas', collection_batch_id: 'CBT-7' }),
    col('C7', { or_number: '107 T', member_id: 'MEM-2', member_number: 'PH-2', mas: 'Ben Mas', accountable_name: 'Ben Mas', collection_batch_id: 'CBT-6' }),
  ]);
  // New Sales (owner, December 11, 2026): MAS, member, address, application #, claimant / beneficiary, program, amount, contact #, DOI.
  await seed('sales', [
    { sale_id: 'S1', branch: 'Toril', mas: 'Ana Mas', member_number: 'PH-1', surname: 'SANTOS', first_name: 'ANA', program_id: 'DP-1', amount_paid: 400, remittance_amount: 300, application_no: '5001', or_date: '2026-12-01', doi: '2026-12-01',
      address: 'P-3 Toril', member_contact: '09171234567', claimant_name: 'SANTOS, PEDRO', encoded_at: '2026-12-02T02:00:00Z', encoded_by_employee_id: 'DPE-0002', date_remitted: '2026-12-02' },
    { sale_id: 'S2', branch: 'Toril', mas: 'Ana Mas', member_number: 'PH-2', surname: 'ABAD', first_name: 'ZOE', program_id: 'DP-1', amount_paid: 350, remittance_amount: 250, application_no: '5002', or_date: '2026-12-02', doi: '2026-12-02',
      address: 'Crossing', member_contact: '09180000000', encoded_at: '2026-12-02T03:00:00Z', encoded_by_employee_id: 'DPE-0002', date_remitted: '2026-12-02' },
  ]);
  await seed('beneficiaries', [{ beneficiary_id: 'BEN-1', member_id: 'MEM-2', sale_id: 'S2', surname: 'ABAD', first_name: 'LEO' }]);
  const route = h.load('app/api/columnar/route.ts');
  const get = async (query) => (await route.GET(new Request(`http://localhost/api/columnar?${query}`))).json();

  const mine = await get('kind=collections&from=2026-12-01&to=2026-12-03');
  assert.equal(mine.success, true, mine.message);
  assert.deepEqual([mine.everyBranch, mine.branches], [false, ['Toril']]);
  assert.deepEqual(mine.groups.map((group) => group.mas), ['Mas, Ana', 'Mas, Ben'], 'by MAS (SURNAME, FIRST); only the clerk branches; only encoded in the range');
  const [ana] = mine.groups;
  assert.deepEqual(ana.rows.map((row) => [row.orNumber, row.monthOf, row.nop, row.amount, row.percent, row.incentive, row.net]),
    [['101 T', 'December 2026', '11', 350, 10, 35, 315], ['102 T', 'November – December 2026', '9 to 10', 700, 10, 70, 630]], 'the month paid for, in words');
  assert.equal(ana.rows[0].memberName, 'SANTOS, ANA', 'the member as SURNAME, FIRST (owner, December 5, 2026)');
  const { monthOfWords, surnameFirst } = h.load('lib/columnar-rules.ts');
  assert.deepEqual(['BAUTISTA, JO-ANN E.', 'DELA CRUZ, JUAN P. JR.', 'MELINDA M. JIMENEZ', 'HAROLD GULTIANO', 'ESTELITA SANOPAO GUANZON', 'PACIOS, CIARA JOI', 'DTO'].map(surnameFirst),
    ['BAUTISTA, JO-ANN', 'DELA CRUZ, JUAN JR.', 'JIMENEZ, MELINDA', 'GULTIANO, HAROLD', 'ESTELITA SANOPAO GUANZON', 'PACIOS, CIARA JOI', 'DTO'], 'middle names out, extension kept; three words without a comma as saved');
  assert.deepEqual([monthOfWords('2026-12 to 2027-01'), monthOfWords('2026-01'), monthOfWords('')], ['December 2026 – January 2027', 'January 2026', '']);
  assert.deepEqual([ana.fidelity, ana.totals.amount, ana.totals.incentive, ana.totals.net, ana.totals.remit], [50, 1050, 105, 945, 995], 'Fidelity after the MAS, total remitted = net + Fidelity');
  assert.deepEqual(mine.groups[1].rows.map((row) => [row.memberName, row.orNumber]), [['SANTOS, ANA', '108 T'], ['SANTOS, ANA', '103 T'], ['SANTOS, ANA', '106 T'], ['ABAD, ZOE JR.', '107 T']], 'by date, then OR no. (extension kept, no middle name); remitted later, encoded in the range');
  assert.deepEqual([mine.totals.accounts, mine.totals.fidelity, mine.totals.remit], [6, 50, 2255]);
  assert.deepEqual((await get('kind=collections&from=2026-12-01&to=2026-12-03&mas=Mas, Ben')).groups.map((group) => group.mas), ['Mas, Ben'], 'one MAS');
  assert.match((await get('kind=collections&from=2026-12-01&to=2026-12-03&branch=Calinan')).message, /one of your branches/);
  assert.match((await get('kind=collections&from=2026-01-01&to=2026-12-03')).message, /at most 93 days/);
  // New Sales on their own tab.
  const newSales = await get('kind=sales&from=2026-12-01&to=2026-12-03');
  assert.equal(newSales.success, true, newSales.message);
  assert.deepEqual(newSales.groups.map((group) => group.mas), ['Mas, Ana']);
  assert.deepEqual(newSales.groups[0].rows.map((row) => [row.mas, row.memberName, row.address, row.applicationNumber, row.claimant, row.program, row.amount, row.contact, row.doi]),
    [['Mas, Ana', 'SANTOS, ANA', 'P-3 Toril', '5001', 'SANTOS, PEDRO', 'DP-1', 400, '09171234567', '2026-12-01'], ['Mas, Ana', 'ABAD, ZOE', 'Crossing', '5002', 'ABAD, LEO', 'DP-1', 350, '09180000000', '2026-12-02']],
    'the claimant, else the beneficiaries');
  assert.equal(newSales.totals.amount, 750);

  for (const role of [{ name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } }, { name: 'fin', roleNames: ['Finance'], permissions: {} }]) {
    h.setUser({ userId: 'U9', employeeId: 'DPE-0009', ...role });
    const all = await get('kind=collections&from=2026-12-01&to=2026-12-03');
    assert.deepEqual([all.everyBranch, all.groups.map((group) => group.mas)], [true, ['Mas, Ana', 'Mas, Ben', 'Mas, Cal']], `${role.roleNames[0]} sees every branch`);
  }
  h.setUser({ userId: 'U7', employeeId: 'DPE-0007', name: 'Mas', roleNames: ['MAS'], permissions: {} });
  assert.equal((await route.GET(new Request('http://localhost/api/columnar'))).status, 403, 'a MAS has no Columnar');

  const { visibleNavigation } = harness().load('lib/navigation.ts');
  const permissions = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const has = (role, rolePages) => visibleNavigation(role, { roleNames: [role], permissions, rolePages }).some((section) => section.items.some((item) => item.href === '/columnar'));
  for (const role of ['Entry Clerk', 'Administrator', 'Finance']) assert.ok(has(role), `${role} has the Columnar`);
  assert.ok(has('Entry Clerk', { 'entry clerk': ['/new-sales'] }), 'kept with configured pages');
  assert.ok(!has('MAS'));
});

test('export table: one description gives the same PDF, CSV and printable page (December 4, 2026)', () => {
  const { exportCsv, exportPdf, exportHtml, columnsOf, cellText } = harness().load('lib/export-table.ts');
  const table = {
    title: 'Vendor Payables Register', fileName: 'vendor-payables', meta: [['Branch', 'MINTAL'], ['Showing', 'Open']],
    sections: [{ columns: columnsOf(['Vendor', 'Total', 'Qty'], { money: ['Total'], numbers: ['Qty'] }), rows: [['Casket, Co "A"', 1234.5, 2], ['=SUM(A1)', 10, 1]], totals: ['TOTAL', 1244.5, 3] }],
    signatures: ['Prepared by', 'Approved by'],
  };
  const csv = exportCsv(table);
  assert.ok(csv.startsWith('﻿Vendor Payables Register'), 'with a BOM for Excel');
  assert.match(csv, /"Casket, Co ""A""",1234\.5,2/, 'quoted, numbers plain');
  assert.match(csv, /'=SUM\(A1\),10,1/, 'a formula stays text');
  assert.match(csv, /TOTAL,1244\.5,3/);
  assert.equal(cellText(1234.5, { label: 'x', format: 'money' }), '1,234.50');
  const pdf = Buffer.from(exportPdf(table)).toString('latin1');
  assert.ok(pdf.startsWith('%PDF-1.4') && pdf.trimEnd().endsWith('%%EOF'), 'a whole PDF');
  assert.match(pdf, /\(1,234\.50\) Tj/, 'money with two decimals');
  assert.match(pdf, /\(VENDOR PAYABLES REGISTER\) Tj/);
  const many = { ...table, sections: [{ ...table.sections[0], rows: Array.from({ length: 120 }, (_, index) => [`Vendor ${index}`, index, 1]) }] };
  assert.match(Buffer.from(exportPdf(many)).toString('latin1'), /\/Count [3-9]/, 'long tables run over several pages');
  const page = exportHtml(table);
  assert.match(page, /<th class="right">Total<\/th>/);
  assert.match(page, /Casket, Co &quot;A&quot;/, 'escaped');
  assert.match(page, /<div>Prepared by<\/div>/);
});

test('settings, roles and holidays save by key or ID, and saving twice at once adds nothing twice (upgrade #6 phase 4)', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const settings = h.load('lib/system-settings.ts');
  await Promise.all([settings.saveSetting('today_mode', 'or', 'Admin'), settings.saveSetting('today_mode', 'encoded', 'Admin')]);
  assert.equal((await query("select count(*)::int as n from system_settings where setting_key = 'today_mode'"))[0].n, 1, 'one row per key');
  await settings.saveSetting('today_mode', 'or', 'Admin');
  assert.equal(await settings.getTodayMode(), 'or');

  const roles = h.load('lib/roles.ts');
  const results = await Promise.allSettled([runAsSystem(() => roles.createRole({ name: 'Branch Head' })), runAsSystem(() => roles.createRole({ name: 'branch head' }))]);
  assert.deepEqual(results.map((result) => result.status).sort(), ['fulfilled', 'rejected']);
  assert.match(results.find((result) => result.status === 'rejected').reason.message, /already exists/);
  await runAsSystem(() => roles.updateRole('ROLE-BRANCH-HEAD', { name: 'Branch Head', description: 'Runs a branch', pages: ['/attendance'] }));
  assert.deepEqual(await query("select role_name, description, page_access from roles where role_id = 'ROLE-BRANCH-HEAD'"), [{ role_name: 'Branch Head', description: 'Runs a branch', page_access: '/attendance' }]);
  await runAsSystem(() => roles.deleteRole('ROLE-BRANCH-HEAD'));
  await assert.rejects(runAsSystem(() => roles.deleteRole('ROLE-BRANCH-HEAD')), /Role not found/);

  const calendar = h.load('lib/attendance-calendar.ts');
  const [first, second] = await Promise.all([runAsSystem(() => calendar.addPhilippineHolidays(2031)), runAsSystem(() => calendar.addPhilippineHolidays(2031))]);
  assert.ok(first > 0 && second === 0 || second > 0 && first === 0, 'the second finds them all added');
  const christmas = (await calendar.getHolidays('2031-12-25', '2031-12-25'))[0];
  assert.equal(christmas.name, 'Christmas Day');
  await runAsSystem(() => calendar.saveHoliday({ id: christmas.id, date: '2031-12-25', name: 'Christmas', type: christmas.type }));
  assert.equal((await calendar.getHolidays('2031-12-25', '2031-12-25'))[0].name, 'Christmas');
  await runAsSystem(() => calendar.deleteHoliday(christmas.id));
  await assert.rejects(runAsSystem(() => calendar.deleteHoliday(christmas.id)), /no longer exists/);
});

test('two approvers deciding the same slip at once: one decision is saved, the other is refused (upgrade #6)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Approver', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const collectionsHeader = Array(39).fill(''); collectionsHeader[28] = 'Remittance Status';
  const collection = Array(39).fill(''); Object.assign(collection, { 0: 'COL-D', 6: 'BR-1', 9: '2026-09-25', 10: 350, 19: 'Posted', 26: 270, 28: 'Pending Remittance Approval', 29: 'REM-D', 30: 'DPE-2', 31: 'Maria', 32: 'MAS', 33: 'Cash' });
  const remittancesHeader = Array(28).fill(''); remittancesHeader[12] = 'Difference';
  const slip = Array(28).fill(''); Object.assign(slip, { 0: 'REM-D', 1: 'BR-1', 2: 'Maria', 4: 'Pending Approval', 6: 'USR-1', 10: 270, 11: 270, 13: 'DPE-2', 25: 'Collections', 26: '09:00' });
  h.rows.Collections = [collectionsHeader, collection];
  h.rows.Remittances = [remittancesHeader, slip];
  h.rows['Remittance Collections'] = [['Remittance Collection ID'], ['RCL-D', 'REM-D', 'COL-D', 270]];
  deadlineHeaders(h);
  await h.sync();
  const route = h.load('app/api/remittances/route.ts');
  const decide = (decision) => route.PATCH(request({ remittanceId: 'REM-D', decision, reason: decision === 'reject' ? 'Recount' : '' }));
  const [first, second] = await Promise.all([decide('approve'), decide('reject')]);
  assert.deepEqual([first.status, second.status].sort(), [200, 400], 'exactly one decision goes through');
  const refused = await (first.status === 400 ? first : second).json();
  assert.match(refused.error, /already (approved|rejected) by someone else|Only pending or discrepancy/);
  const [state] = await query("select status from remittances where remittance_id = 'REM-D'");
  const [item] = await query("select remittance_status from collections where collection_id = 'COL-D'");
  assert.ok((state.status === 'Approved' && item.remittance_status === 'Remitted') || (state.status === 'Rejected' && item.remittance_status === 'Returned'), 'the slip and its entry agree');
});

test('IT turns the maintenance notice on for everyone and off again; others cannot change it', async () => {
  const h = harness({ userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  const route = h.load('app/api/maintenance-notice/route.ts');
  const { getMaintenanceNotice, DEFAULT_MAINTENANCE_MESSAGE } = h.load('lib/maintenance-notice.ts');
  assert.equal((await route.POST(request({ on: true }))).status, 403, 'an Entry Clerk cannot turn it on');
  assert.equal((await getMaintenanceNotice()).on, false);
  h.setUser({ userId: 'U9', employeeId: 'DPE-0009', name: 'IT Person', roleNames: ['IT'], permissions: {} });
  const on = await route.POST(request({ on: true, message: '' }));
  assert.equal(on.status, 200);
  const notice = await getMaintenanceNotice();
  assert.equal(notice.on, true);
  assert.equal(notice.message, DEFAULT_MAINTENANCE_MESSAGE, 'a blank message uses the default');
  assert.equal(notice.by, 'IT Person');
  assert.equal((await route.POST(request({ on: true, message: 'x'.repeat(301) }))).status, 400, 'too long');
  h.setUser({ userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  const seen = await (await route.GET()).json();
  assert.equal(seen.notice.on, true, 'every signed-in user receives it');
  h.setUser({ userId: 'U9', employeeId: 'DPE-0009', name: 'IT Person', roleNames: ['IT'], permissions: {} });
  await route.POST(request({ on: false }));
  assert.equal((await getMaintenanceNotice()).on, false);
});

test('incentive deadline to the minute: 3:00 PM keeps, 3:01 PM forfeits; Sundays and company-wide holidays in a row are skipped (upgrade #9)', () => {
  const h = harness();
  const { incentiveDeadline, keepsIncentive } = h.load('lib/remittance-deadline.ts');
  // Thursday 2026-10-08: due Friday 3:00 PM.
  assert.equal(keepsIncentive('2026-10-08', '2026-10-09 15:00'), true, 'exactly 3:00 PM is still on time');
  assert.equal(keepsIncentive('2026-10-08', '2026-10-09 15:01'), false, 'one minute later is late');
  assert.equal(keepsIncentive('2026-10-08', '2026-10-08 23:59'), true, 'the same day is on time');
  assert.equal(incentiveDeadline('2026-10-11'), '2026-10-12 15:00', 'a Sunday OR is due Monday');
  // Monday and Tuesday closed for every branch: a Saturday OR is due Wednesday.
  const closed = { days: [{ date: '2026-10-12', allBranches: true, branchNames: [] }, { date: '2026-10-13', allBranches: true, branchNames: [] }] };
  assert.equal(incentiveDeadline('2026-10-10', { ...closed, branch: 'BR-7' }), '2026-10-14 15:00');
  assert.equal(keepsIncentive('2026-10-10', '2026-10-14 15:00', closed), true);
  // Across the new year: Thursday 2026-12-31 with January 1 closed: due Saturday January 2 (Saturday is a working day).
  assert.equal(incentiveDeadline('2026-12-31', { days: [{ date: '2027-01-01', allBranches: true, branchNames: [] }] }), '2027-01-02 15:00');
  assert.equal(incentiveDeadline('not a date'), '', 'no valid OR date: the rule is not applied');
  assert.equal(keepsIncentive('not a date', '2026-10-30 18:00'), true);
});

test('space against the Supabase Pro plan: sizes recorded once a day, growth per month and months left (upgrade #10)', async () => {
  const h = harness();
  const { recordCapacity, capacityHistory, growth, databaseAllowance, measureCapacity } = h.load('lib/capacity.ts');
  assert.equal(databaseAllowance(), 8 * 1024 ** 3, 'Pro includes 8 GB of database');
  await seed('receipt_photos', [{ photo_id: 'PH-OLD', entry_ids: 'COL-1', chunk_count: 1, photo_data_1: 'abcd' }, { photo_id: 'PH-NEW', entry_ids: 'COL-2', storage_path: 'receipts/x.jpg', chunk_count: 0 }]);
  const now = await measureCapacity();
  assert.deepEqual(now.photosInDatabase, { photos: 1, bytes: 4 }, 'only the photo not yet moved to Storage');
  assert.equal(now.storage, null, 'no Storage schema in the test database');
  assert.ok(now.database > 0);
  await recordCapacity('2026-10-01');
  await recordCapacity('2026-10-01');
  assert.equal((await capacityHistory()).length, 1, 'one measurement per day');
  await recordCapacity('2026-10-02');
  assert.deepEqual((await capacityHistory()).map((point) => point.date), ['2026-10-01', '2026-10-02']);
  // Growth from the oldest measurement 7 to 30 days back.
  const history = [{ date: '2026-09-20', database: 500, storage: null }, { date: '2026-10-01', database: 1000, storage: null }, { date: '2026-10-28', database: 3500, storage: null }];
  assert.deepEqual(growth(history, 4000, '2026-10-31', 10000), { perMonth: 3000, since: '2026-10-01', monthsLeft: 2 }, '+3,000 in 30 days; 6,000 left');
  assert.deepEqual(growth(history.slice(2), 4000, '2026-10-31', 10000), { perMonth: null, since: '', monthsLeft: null }, 'under a week of history: not known yet');
  assert.equal(growth(history, 900, '2026-10-31', 10000).monthsLeft, null, 'shrinking: no date to reach the limit');
});

test('Company Reports: Encoded in the system only leaves out old-sheet imports, so branches match the clerk reports (October 27, 2026)', async () => {
  const h = harness();
  const collection = (id, encoderId) => { const row = Array(36).fill(''); Object.assign(row, { 0: id, 5: 'DP-1', 6: 'MATINA', 7: 'Maria', 9: '2026-10-05', 10: 350, 19: 'Posted', 22: encoderId, 25: 'MAS', 26: 280 }); return row; };
  h.rows.Collections = [[], collection('COL-ENCODED', 'DPE-0001'), collection('COL-LEG-IMPORTED', '')];
  h.rows.Programs = [[], ['DP-1', 'P1', 'Program One']];
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: 'Clerk' }]);
  await h.sync();
  const { buildOperationalReport } = h.load('lib/reports.ts');
  assert.equal((await buildOperationalReport('2026-10-01', '2026-10-31')).summary.gross, 700, 'all entries: the import counts');
  const encoded = await buildOperationalReport('2026-10-01', '2026-10-31', { encodedOnly: true });
  assert.deepEqual([encoded.summary.gross, encoded.summary.accounts], [350, 1], 'only what was encoded in the system');
  const route = h.load('app/api/reports/route.ts');
  h.setUser({ userId: 'USR-9', employeeId: 'DPE-9', name: 'admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const viaRoute = await (await route.GET(new Request('http://localhost/api/reports?from=2026-10-01&to=2026-10-31&source=encoded'))).json();
  assert.equal(viaRoute.report.summary.gross, 350, 'the screen asks with source=encoded');
});

test('Fully Paid: certificate numbers continue per area and year, recorded by hand or by the receipts, released or removed (October 27, 2026)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const { parseCertificate, formatCertificate } = h.load('lib/full-payments.ts');
  assert.deepEqual(parseCertificate('DAVAO2026-038'), { prefix: 'DAVAO', year: 2026, sequence: 38 });
  assert.deepEqual(parseCertificate('SDS-2026-002'), { prefix: 'SDS', year: 2026, sequence: 2 }, 'old spelling with a dash');
  assert.deepEqual(parseCertificate('DAVAO2024-01B'), { prefix: 'DAVAO', year: 2024, sequence: 1 });
  assert.equal(formatCertificate('ddo', 2026, 9), 'DDO2026-009');
  const year = Number(h.load('lib/account-rules.ts').todayInManila().slice(0, 4));
  await seed('branches', [{ branch_id: 'BR-M', branch_name_code: 'MINTAL', status: 'active', certificate_prefix: 'DAVAO' }, { branch_id: 'BR-X', branch_name_code: 'RTR', status: 'active' }]);
  await seed('programs', [{ program_id: 'DP-420', program_name: 'D-420', base_pay: 420, pay_balance_total: 25200 }]);
  await seed('members', [1, 2, 3, 4].map((n) => ({ member_id: `MEM-${n}`, member_number: `PH-${n}`, surname: `S${n}`, first_name: 'A' })));
  await seed('member_programs', [
    { enrollment_id: 'E-OLD', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-420', doi: '2020-01-10', branch: 'MINTAL', status: 'Active', fully_paid_on: '2026-09-01', fully_paid_total: 25200, certificate_number: `DAVAO${year}-038`, certificate_status: 'Released' },
    { enrollment_id: 'E-HAND', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-420', doi: '2021-01-10', branch: 'MINTAL', status: 'Active' },
    { enrollment_id: 'E-RCPT', member_id: 'MEM-3', member_number: 'PH-3', program_id: 'DP-420', doi: '2021-01-10', branch: 'MINTAL', status: 'Active' },
    { enrollment_id: 'E-RTR', member_id: 'MEM-4', member_number: 'PH-4', program_id: 'DP-420', doi: '2021-01-10', branch: 'RTR', status: 'Active' },
  ]);
  const route = h.load('app/api/fully-paid/route.ts');
  const post = async (body) => route.POST(request(body)).then((response) => response.json());
  const recorded = await post({ action: 'record', enrollmentId: 'E-HAND', paidOn: '2026-10-01', total: 25200 });
  assert.equal(recorded.success, true, JSON.stringify(recorded));
  assert.match(recorded.message, new RegExp(`DAVAO${year}-039`), 'continues after the last number of the area and year');
  assert.match((await post({ action: 'record', enrollmentId: 'E-HAND', paidOn: '2026-10-01', total: 25200 })).message, /already Fully Paid/);
  assert.match((await post({ action: 'record', enrollmentId: 'E-RTR', paidOn: '2026-10-01', total: 25200, certificateNumber: `davao${year}-039` })).message, /already used/, 'a number is never given twice');
  assert.match((await post({ action: 'record', enrollmentId: 'E-RTR', paidOn: '2026-10-01', total: 25200 })).message, /certificate prefix/, 'a branch without a prefix must get one first');
  const [hand] = await query("select account_status, fully_paid_source, certificate_status from member_programs where enrollment_id = 'E-HAND'");
  assert.deepEqual(hand, { account_status: 'Fully Paid', fully_paid_source: 'Manual', certificate_status: 'Pending' });
  // Release and back; remove only while not released.
  assert.equal((await post({ action: 'release', enrollmentId: 'E-HAND', releasedOn: '2026-10-02', receivedBy: 'Claimant' })).success, true);
  assert.match((await post({ action: 'remove', enrollmentId: 'E-HAND', reason: 'Recorded by mistake' })).message, /already released/);
  await post({ action: 'pending', enrollmentId: 'E-HAND' });
  assert.equal((await post({ action: 'remove', enrollmentId: 'E-HAND', reason: 'Recorded by mistake' })).success, true);
  const [removed] = await query("select fully_paid_on, certificate_number, account_status from member_programs where enrollment_id = 'E-HAND'");
  assert.equal(removed.fully_paid_on, null);
  assert.equal(removed.certificate_number, null);
  assert.notEqual(removed.account_status, 'Fully Paid', 'worked out from its receipts again');
  // The receipts complete the program (NOP 2–60): the nightly status step records it with the next number.
  await seed('collections', [{ collection_id: 'C-ALL', collection_batch_id: 'B', enrollment_id: 'E-RCPT', member_id: 'MEM-3', member_number: 'PH-3', program_id: 'DP-420', branch: 'MINTAL', or_number: 'OR-1', or_date: '2026-01-10', amount_collected: 420 * 59, month_from: '2021-02', month_to: '2025-12', nop_from: 2, nop_to: 60, status: 'Posted' }]);
  const { syncAccountStatuses } = h.load('lib/account-data.ts');
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const report = await runAsSystem(() => syncAccountStatuses());
  assert.equal(report.fullyPaidRecorded, 1);
  const [auto] = await query("select account_status, fully_paid_on::text as on, fully_paid_source, certificate_number, certificate_status from member_programs where enrollment_id = 'E-RCPT'");
  assert.deepEqual(auto, { account_status: 'Fully Paid', on: '2026-01-10', fully_paid_source: 'Receipts', certificate_number: `DAVAO${year}-039`, certificate_status: 'Pending' }, 'number 039 was freed by the removal');
  const list = await (await route.GET(new Request('http://localhost/api/fully-paid?status=Pending'))).json();
  assert.deepEqual(list.items.map((item) => item.enrollmentId), ['E-RCPT'], 'to release');
});

test('a certificate number printed on paper but not yet in the system is never given again (October 27, 2026)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Admin', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const year = Number(h.load('lib/account-rules.ts').todayInManila().slice(0, 4));
  await seed('branches', [{ branch_id: 'BR-M', branch_name_code: 'MINTAL', status: 'active', certificate_prefix: 'DAVAO' }]);
  await seed('programs', [{ program_id: 'DP-420', program_name: 'D-420', base_pay: 420, pay_balance_total: 25200 }]);
  await seed('members', [1, 2].map((n) => ({ member_id: `MEM-${n}`, member_number: `PH-${n}`, surname: `S${n}`, first_name: 'A' })));
  await seed('member_programs', [1, 2].map((n) => ({ enrollment_id: `E-${n}`, member_id: `MEM-${n}`, member_number: `PH-${n}`, program_id: 'DP-420', doi: '2021-01-10', branch: 'MINTAL', status: 'Active' })));
  await seed('system_settings', [{ setting_key: 'certificate_reserved', value: JSON.stringify([`DAVAO${year}-038`, `DDO${year}-050`]) }]);
  const route = h.load('app/api/fully-paid/route.ts');
  const post = async (body) => route.POST(request(body)).then((response) => response.json());
  assert.match((await post({ action: 'record', enrollmentId: 'E-1', paidOn: '2026-10-01', total: 25200 })).message, new RegExp(`DAVAO${year}-039`), 'after the reserved 038; other areas do not count');
  assert.match((await post({ action: 'record', enrollmentId: 'E-2', paidOn: '2026-10-01', total: 25200, certificateNumber: `DAVAO${year}-038` })).message, new RegExp(`DAVAO${year}-038`), 'its own member may still be recorded with it');
});

test('Member Corrections: one account can move receipts to a new account in another program or to another member; a merge keeps the chosen number and details (October 27, 2026)', async () => {
  const h = harness(correctionAdmin);
  await seedCorrectionMember();
  const post = correctionPost(h.load('app/api/member-corrections/route.ts'));
  // A member with one account: C3 belongs in D-350 B.
  assert.match((await post({ tool: 'move', input: { collectionIds: ['C3'], newProgramId: 'DP-350', newDoi: '2026-03-01' } })).body.message, /already has a D-350 account/);
  const toNew = await post({ tool: 'move', input: { collectionIds: ['C3'], newProgramId: 'DP-350B', newDoi: '2026-03-01' }, apply: true, reason: 'Encoded under the wrong program' });
  assert.equal(toNew.status, 200, JSON.stringify(toNew.body));
  const [created] = await query("select enrollment_id, program_id, doi::text as doi, branch, mas from member_programs where member_id = 'MEM-1' and program_id = 'DP-350B'");
  assert.deepEqual([created.doi, created.branch, created.mas], ['2026-03-01', 'BR-1', 'Maria'], 'same branch and MAS as the account the receipt came from');
  assert.deepEqual(await correctionNumbers("collection_id = 'C3'"), [['C3', created.enrollment_id, 2, '2026-04']], 'numbered from the month after the new DOI');
  // Another member's account: C2 was encoded under the wrong person.
  await seed('members', [{ member_id: 'MEM-2', member_number: 'PH-2', surname: 'SANTOS', first_name: 'ANNA', address: 'Mintal', member_contact: '0917' }]);
  await seed('member_programs', [{ enrollment_id: 'E21', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-350', doi: '2026-01-15', branch: 'BR-1', mas: 'Maria', status: 'Active' }]);
  const toOther = await post({ tool: 'move', input: { collectionIds: ['C2'], targetEnrollmentId: 'E21' }, apply: true, reason: 'Wrong member' });
  assert.equal(toOther.status, 200, JSON.stringify(toOther.body));
  assert.deepEqual(await query("select enrollment_id, member_id, member_number from collections where collection_id = 'C2'"), [{ enrollment_id: 'E21', member_id: 'MEM-2', member_number: 'PH-2' }]);
  // Merge keeping the other member's number (PH-2), with this member's first name and the other's address.
  await query("update members set address = 'Toril', member_contact = null where member_id = 'MEM-1'");
  const merged = await post({ tool: 'merge', input: { keepMemberId: 'MEM-2', otherMemberId: 'MEM-1', fields: { first_name: 'other', address: 'keep' } }, apply: true, reason: 'Same person registered twice' });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal((await query("select count(*)::int as n from members where member_id = 'MEM-1'"))[0].n, 0, 'PH-1 is removed');
  assert.deepEqual(await query("select member_number, first_name, address, member_contact from members where member_id = 'MEM-2'"), [{ member_number: 'PH-2', first_name: 'ANA', address: 'Mintal', member_contact: '0917' }], 'first name taken, address kept, contact kept');
  assert.deepEqual((await query("select distinct member_number from collections")).map((row) => row.member_number), ['PH-2'], 'every receipt now under PH-2');
  // Loading a member returns the details the merge table compares.
  const loaded = await (await h.load('app/api/member-corrections/route.ts').GET(new Request('http://localhost/api/member-corrections?member=MEM-2'))).json();
  assert.equal(loaded.details.address, 'Mintal');
});

test('New Sales same-person check finds the same surname with a similar first name, not only the exact name (PH-91674008, October 27, 2026)', async () => {
  const h = harness({ userId: 'USR-1', employeeId: 'DPE-0001', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} });
  const { similarFirstNames } = h.load('lib/member-records.ts');
  for (const [typed, stored] of [['Ana Marie', 'ANA'], ['Maria Luz', 'MA. LUZ'], ['Kristine', 'K.'], ['Kristine', 'Kris'], ['Luz', 'Maria Luz'], ['Jose', 'JOSE']]) assert.equal(similarFirstNames(typed, stored), true, `${typed} / ${stored}`);
  for (const [typed, stored] of [['Ana', 'Rosa'], ['Kristine', 'Karla Mae'], ['Maria', 'Rosa'], ['Jo', 'Jose'], ['Juana', 'Juan'], ['Mario', 'Maria']]) assert.equal(similarFirstNames(typed, stored), false, `${typed} / ${stored}`);
  await seed('members', [
    { member_id: 'M-OLD', member_number: 'PH-1', surname: 'DELA CRUZ', first_name: 'MA. LUZ' },
    { member_id: 'M-OTHER', member_number: 'PH-2', surname: 'DELA CRUZ', first_name: 'ROSA' },
    { member_id: 'M-ELSE', member_number: 'PH-3', surname: 'SANTOS', first_name: 'MARIA LUZ' },
  ]);
  const route = h.load('app/api/members/route.ts');
  const found = await (await route.GET(new Request('http://localhost/api/members?sameName=1&surname=Dela%20Cruz&firstName=Maria%20Luz'))).json();
  assert.deepEqual(found.members.map((member) => member.phMemberNumber), ['PH-1'], 'the old record with "Ma. Luz" is offered; other first names and surnames are not');
});

test('lunch break: 12:00–12:59 PM Manila nobody saves except clocking in or out and an Administrator\'s urgent fix (October 28, 2026)', async () => {
  const h = harness();
  const { isLunchBreak, lunchSecondsLeft, allowedDuringLunch, pageOpenDuringLunch } = h.load('lib/lunch-break.ts');
  // Manila is UTC+8: 04:00 UTC is 12:00 PM.
  assert.equal(isLunchBreak(new Date('2026-10-28T03:59:59Z')), false, '11:59:59 AM');
  assert.equal(isLunchBreak(new Date('2026-10-28T04:00:00Z')), true, '12:00 PM');
  assert.equal(isLunchBreak(new Date('2026-10-28T04:59:59Z')), true, '12:59:59 PM');
  assert.equal(isLunchBreak(new Date('2026-10-28T05:00:00Z')), false, '1:00 PM: it goes away');
  assert.equal(lunchSecondsLeft(new Date('2026-10-28T04:45:30Z')), 14 * 60 + 30);
  assert.deepEqual([allowedDuringLunch('/api/attendance'), allowedDuringLunch('/api/collections'), allowedDuringLunch('/api/attendance-reviews')], [true, false, false]);
  assert.deepEqual([pageOpenDuringLunch('/attendance'), pageOpenDuringLunch('/collections')], [true, false]);

  // The server, at 12:30 PM: an Entry Clerk's save is refused, their clock-in and reads go through; an Administrator saves.
  const { proxy } = h.load('proxy.ts');
  const { createSessionToken } = h.load('lib/auth.ts');
  const { NextRequest } = require('next/server');
  const call = async (roleNames, path, method = 'POST') => {
    const token = await createSessionToken({ userId: 'USR-1', employeeId: 'DPE-1', name: 'user', roleNames, permissions: { manageUsers: false, manageAttendance: false, viewAttendanceReports: false }, checkedAt: Date.now() });
    return proxy(new NextRequest(`http://localhost${path}`, { method, headers: { cookie: `dayong_session=${token}`, origin: 'http://localhost', host: 'localhost' } }));
  };
  // The harness stands in Response for NextResponse; next() lets the request through.
  Response.next = () => new Response(null, { status: 200 });
  const realNow = Date.now;
  Date.now = () => new Date('2026-10-28T04:30:00Z').getTime();
  try {
    const refused = await call(['Entry Clerk'], '/api/collections');
    assert.equal(refused.status, 423);
    assert.equal((await refused.json()).lunchBreak, true);
    assert.notEqual((await call(['Entry Clerk'], '/api/attendance')).status, 423, 'clocking in or out still works');
    assert.notEqual((await call(['Entry Clerk'], '/api/collections', 'GET')).status, 423, 'reading is not a save');
    assert.notEqual((await call(['Administrator'], '/api/collections')).status, 423, 'an Administrator\'s urgent fix');
    // At 1:30 PM (pinned, so the test does not fail when it runs during the real lunch break).
    Date.now = () => new Date('2026-10-28T05:30:00Z').getTime();
    assert.notEqual((await call(['Entry Clerk'], '/api/collections')).status, 423, 'outside the break');
  } finally { Date.now = realNow; }
  delete Response.next;
});

test('Search Records: collections found by their own text, their member or their program, kept current by the trigger (November 9, 2026)', async () => {
  const h = harness({ userId: 'U1', employeeId: 'DPE-0001', name: 'admin', roleNames: ['Administrator'], permissions: {} });
  await seed('programs', [{ program_id: 'DP-1', program_name: 'D-210', base_pay: 210 }, { program_id: 'DP-2', program_name: 'DFPP-650', base_pay: 650 }]);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Montemor', first_name: 'Ana', member_contact: '0917-123 4567' }, { member_id: 'MEM-2', member_number: 'PH-2', surname: 'Cruz', first_name: 'Ben' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-1', member_id: 'MEM-1', program_id: 'DP-1' }, { enrollment_id: 'ENR-2', member_id: 'MEM-2', program_id: 'DP-2' }]);
  await seed('collections', [
    { collection_id: 'COL-1', collection_batch_id: 'B-1', enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', or_number: '02390 T', or_date: '2026-04-10', amount_collected: 210, status: 'Posted' },
    { collection_id: 'COL-2', collection_batch_id: 'B-1', enrollment_id: 'ENR-2', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-2', or_number: '5551 B', or_date: '2026-05-02', amount_collected: 650, status: 'Posted' },
  ]);
  const { searchRecords } = h.load('lib/record-search.ts');
  const found = async (q) => (await searchRecords({ q, kind: 'collections', orNumber: '', dateField: '', dateFrom: '', dateTo: '', branch: '', program: '', mas: '', remittanceStatus: '' }, null)).collections.map((row) => row.id).sort();
  assert.deepEqual(await found('02390'), ['COL-1'], 'the OR number, from the collection text');
  assert.deepEqual(await found('montemor'), ['COL-1'], 'the member name');
  assert.deepEqual(await found('DFPP-650'), ['COL-2'], 'the program name');
  assert.deepEqual(await found('09171234567'), ['COL-1'], 'the member contact by its digits');
  assert.deepEqual(await found('Cruz 5551'), ['COL-2'], 'every word, each anywhere');
  assert.deepEqual(await found('zzqxwv'), []);
  await pglite.query("update collections set remittance_status = 'Remitted zzlater' where collection_id = 'COL-2'");
  assert.deepEqual(await found('zzlater'), ['COL-2'], 'an edit is found at once');
  await pglite.query("delete from collections where collection_id = 'COL-2'");
  assert.deepEqual((await query("select collection_id from search.collection_text order by 1")).map((row) => row.collection_id), ['COL-1'], 'a deleted collection leaves no text');
});

test('Search Records: names typed as shown and contact numbers in any format (October 31, 2026)', () => {
  const { searchWords, phoneDigits } = harness().load('lib/record-search.ts');
  assert.deepEqual(searchWords('Cruz, Juan D.'), ['Cruz', 'Juan', 'D']);
  assert.deepEqual(searchWords('  PH-12345 '), ['PH-12345']);
  assert.deepEqual(searchWords('Oct 27, 2026 1,500'), ['2026-10-27', '1500'], 'dates as shown and amounts with commas');
  assert.deepEqual(searchWords('10/27/2026 October 2026 may'), ['2026-10-27', '2026-10', 'may'], 'a month alone stays a word');
  assert.equal(phoneDigits('2026-10-27'), '', 'a date is not a phone number');
  for (const typed of ['09171234567', '0917-123-4567', '+639171234567', '(0917)1234567']) assert.equal(phoneDigits(typed), '9171234567', typed);
  assert.equal(phoneDigits('PH-12345'), '', 'a PH number is not a phone number');
  assert.equal(phoneDigits('123'), '', 'too short to compare as a number');
});

test('Remittances: a slip decided long ago keeps its details, clerk and entries while the ledger reads only open and recent entries in full (November 3, 2026)', async () => {
  const h = harness({ userId: 'USR-9', employeeId: 'DPE-9', name: 'Approver', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  const longAgo = new Date(Date.now() - 60 * 86400000).toISOString();
  const collectionsHeader = Array(41).fill(''); collectionsHeader[28] = 'Remittance Status';
  const old = Array(41).fill(''); old[0] = 'COL-OLD'; old[4] = 'PH-1'; old[5] = 'DP-1'; old[6] = 'BR-1'; old[7] = 'Maria'; old[8] = 'OR-1'; old[9] = '2026-09-01'; old[10] = 350; old[19] = 'Posted';
  old[22] = 'DPE-5'; old[23] = 'Clerk Ana'; old[25] = 'MAS'; old[26] = 270; old[28] = 'Remitted'; old[29] = 'REM-OLD'; old[30] = 'DPE-2'; old[31] = 'Maria'; old[32] = 'MAS'; old[33] = 'GCash'; old[34] = 'REF-1'; old[35] = 20; old[36] = 'Late';
  const open = Array(41).fill(''); open[0] = 'COL-NEW'; open[4] = 'PH-2'; open[5] = 'DP-1'; open[6] = 'BR-1'; open[7] = 'Maria'; open[8] = 'OR-2'; open[9] = '2026-09-25'; open[10] = 350; open[19] = 'Posted'; open[22] = 'DPE-6'; open[23] = 'Clerk Ben'; open[25] = 'MAS'; open[26] = 270; open[28] = 'Outstanding'; open[30] = 'DPE-2'; open[31] = 'Maria'; open[32] = 'MAS';
  const slip = Array(26).fill(''); slip[0] = 'REM-OLD'; slip[1] = 'BR-1'; slip[2] = 'Maria'; slip[3] = '2026-09-02'; slip[4] = 'Approved'; slip[5] = longAgo; slip[10] = 270; slip[11] = 270; slip[21] = longAgo; slip[25] = 'Collections';
  h.rows.Collections = [collectionsHeader, old, open];
  h.rows.Sales = [Array(38).fill('')];
  h.rows.Remittances = [Array(26).fill(''), slip];
  h.rows['Remittance Collections'] = [['Remittance Collection ID', 'Remittance ID', 'Collection ID', 'Amount', 'Linked At'], ['RC-1', 'REM-OLD', 'COL-OLD', 270, longAgo]];
  deadlineHeaders(h);
  const dashboard = await (await h.load('app/api/remittances/route.ts').GET()).json();
  assert.deepEqual(dashboard.outstanding.map((item) => item.id), ['COL-NEW'], 'only the open entry is in the queue');
  const record = dashboard.remittances.find((item) => item.id === 'REM-OLD');
  assert.deepEqual([record.clerkIds, record.clerkNames, record.paymentMethods, record.paymentReferences, record.penaltyAmount], [['DPE-5'], ['Clerk Ana'], ['GCash'], ['REF-1'], 20], 'the old slip keeps the details read from its entries');
  assert.deepEqual(dashboard.clerks.map((clerk) => clerk.employeeId).sort(), ['DPE-5', 'DPE-6'], 'the clerk of the old slip stays in the filter');
  const entries = await (await h.load('app/api/remittances/entries/route.ts').GET(new Request('http://localhost/api/remittances/entries?id=REM-OLD'))).json();
  assert.equal(entries.success, true, JSON.stringify(entries));
  assert.deepEqual(entries.entries.map((entry) => [entry.id, entry.orNumber, entry.amount, entry.paymentReference, entry.encodedByName]), [['COL-OLD', 'OR-1', 350, 'REF-1', 'Clerk Ana']], 'opening the old slip reads its entries in full');
  assert.deepEqual(entries.missing, []);
});

test('a Collector chooses MAS or Collector on Submit Collections, with no MAS role, and each pays its own tier (November 6, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    // Roles as stored: capitals. A clerk holds accounts as a virtual MAS; Mas Three holds none.
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Mas Three', 'BR-1', 'MAS', 'active'], ['DPE-0004', 'Clerk Four', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1'], ['EBA-4', 'DPE-0004', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    return h;
  };
  const person = { userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', permissions: {} };
  const inCollector = as({ ...person, roleNames: ['Collector'] });
  const inMasWorkspace = as({ ...person, roleNames: ['MAS'] });
  const realMas = as({ userId: 'USR-M', employeeId: 'DPE-0002', name: 'Mas Two', roleNames: ['MAS'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  const today = inCollector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  for (const [number, mas] of [[1, 'Col One'], [2, 'Col One'], [3, 'Mas Two'], [4, 'Clerk Four']]) {
    await seed('members', [{ member_id: `MEM-${number}`, member_number: `PH-${number}`, surname: 'Santos', first_name: 'Ana' }]);
    await seed('member_programs', [{ enrollment_id: `ENR-${number}`, member_id: `MEM-${number}`, member_number: `PH-${number}`, program_id: 'DP-1', doi, branch: 'BR-1', mas, status: 'Active' }]);
  }
  const call = async (h, method, url, body) => {
    const route = h.load('app/api/collection-submissions/route.ts');
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const mine = (h, query = '') => call(h, 'GET', `/api/collection-submissions?view=mine${query}`);
  const pick = (id) => ({ enrollmentId: id, months: 1, amount: null, waiver: false });

  // The choice reaches a Collector who holds no MAS role, and it starts on the workspace open.
  const start = (await mine(inCollector)).body;
  assert.equal(start.collector.isCollector, true);
  assert.equal(start.collector.collectedBy, 'Collector', 'the Collector workspace starts as Collector');
  assert.deepEqual(start.accounts, [], 'with nobody assigned to them, nothing is listed');
  assert.deepEqual(start.collector.masOptions.map((item) => [item.name, item.own]), [['Col One', true], ['Clerk Four', false], ['Mas Two', false]], 'own accounts first, a virtual MAS too, nobody without accounts');
  const virtual = (await mine(inMasWorkspace)).body;
  assert.equal(virtual.collector.collectedBy, 'MAS', 'the MAS workspace starts as MAS');
  assert.equal(virtual.collector.isCollector, true, 'and can still choose Collector');
  assert.deepEqual(virtual.accounts.map((item) => item.id).sort(), ['ENR-1', 'ENR-2']);

  // Their own member as MAS earns the MAS tier; another of their own as Collector earns the Collector tier.
  assert.equal((await call(inCollector, 'POST', '/api/collection-submissions', { entries: [pick('ENR-1')], collectedBy: 'MAS' })).status, 201);
  assert.equal((await call(inCollector, 'POST', '/api/collection-submissions', { entries: [pick('ENR-2')], collectedBy: 'Collector', memberMasEmployeeId: 'DPE-0001' })).status, 201);
  assert.equal((await mine(inCollector, '&collectedBy=Collector&mas=DPE-0004')).body.accounts[0].id, 'ENR-4', 'a virtual MAS\'s members are listed');
  assert.equal((await call(inCollector, 'POST', '/api/collection-submissions', { entries: [pick('ENR-4')], collectedBy: 'Collector', memberMasEmployeeId: 'DPE-0004', orc: true })).status, 201);
  const sent = await query('select collected_by, member_mas, orc, total_incentive::float8 as incentive, mas from collection_submissions order by row_seq');
  assert.deepEqual(sent, [
    { collected_by: 'MAS', member_mas: null, orc: false, incentive: 175, mas: 'Col One' },
    { collected_by: 'Collector', member_mas: 'Col One', orc: false, incentive: 70, mas: 'Col One' },
    { collected_by: 'Collector', member_mas: 'Clerk Four', orc: true, incentive: 87.5, mas: 'Col One' },
  ]);

  // Someone else's member cannot be sent as MAS, and without the Collector role there is no Collector choice.
  assert.match((await call(inCollector, 'POST', '/api/collection-submissions', { entries: [pick('ENR-3')], collectedBy: 'MAS' })).body.message, /is not your member/);
  assert.equal((await mine(realMas)).body.collector.isCollector, false);
  assert.match((await call(realMas, 'POST', '/api/collection-submissions', { entries: [pick('ENR-3')], collectedBy: 'Collector', memberMasEmployeeId: 'DPE-0002' })).body.message, /Only an employee with the Collector role/);
});

test('submitting again the same day adds to the batch still waiting, and the clerk cannot save an older copy (November 28, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'clerk', 'BR-1', 'Entry Clerk', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 50, 50]];
    return h;
  };
  const mas = as({ userId: 'USR-M', employeeId: 'DPE-0002', name: 'Mas Two', roleNames: ['MAS'], permissions: {} });
  const clerk = as({ userId: 'USR-1', employeeId: 'DPE-0001', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'Mas Two']);
  const today = mas.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  for (const number of [1, 2, 3, 4]) {
    await seed('members', [{ member_id: `MEM-${number}`, member_number: `PH-${number}`, surname: 'Santos', first_name: 'Ana' }]);
    await seed('member_programs', [{ enrollment_id: `ENR-${number}`, member_id: `MEM-${number}`, member_number: `PH-${number}`, program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active' }]);
  }
  const call = async (h, page, method, body) => {
    const response = await h.load(`app/api/${page}/route.ts`)[method](new Request(`http://localhost/api/${page}`, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const pick = (id) => ({ enrollmentId: id, months: 1, amount: null, waiver: false });

  // Collections: the second submit today joins the first batch, totals added up.
  const first = await call(mas, 'collection-submissions', 'POST', { entries: [pick('ENR-1')] });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const second = await call(mas, 'collection-submissions', 'POST', { entries: [pick('ENR-2'), pick('ENR-3')] });
  assert.equal(second.status, 201, JSON.stringify(second.body));
  assert.deepEqual(second.body.ids, first.body.ids, 'added to the same batch');
  assert.match(second.body.message, /added to your batch from earlier today, now 3 members/);
  const [joined] = await query('select entry_count, total_amount::float8 as amount, total_incentive::float8 as incentive, entries from collection_submissions');
  assert.deepEqual([joined.entry_count, joined.amount, joined.entries.map((entry) => entry.enrollmentId)], [3, 1050, ['ENR-1', 'ENR-2', 'ENR-3']]);
  assert.equal(joined.incentive, joined.entries.reduce((sum, entry) => sum + entry.incentive, 0), 'the incentive is the sum of every member\'s');

  // The clerk opened it at 1 member: marking that copy Saved is refused, naming the members added.
  const lib = clerk.load('lib/collection-submissions.ts');
  await assert.rejects(clerk.load('lib/encoder-context.ts').runAsSystem(() => lib.markCollectionSubmissionSaved(first.body.ids[0], ['COL-X'], 1)), /added 2 more members to this batch after you opened it/);
  assert.equal((await query('select status from collection_submissions'))[0].status, 'Submitted');

  // Once marked remitted, a new submit starts a new batch: that handover is already recorded.
  await query("update collection_submissions set status = 'Remitted'");
  const third = await call(mas, 'collection-submissions', 'POST', { entries: [pick('ENR-4')] });
  assert.equal(third.status, 201, JSON.stringify(third.body));
  assert.notDeepEqual(third.body.ids, first.body.ids, 'a new batch after Mark remitted');
  assert.doesNotMatch(third.body.message, /added to your batch/);
  // Not the same day: a batch from an earlier day is left as it is.
  await query('delete from collection_submissions where submission_id = $1', [third.body.ids[0]]);
  await query("update collection_submissions set submitted_at = now() - interval '2 days', status = 'Submitted'");
  const fourth = await call(mas, 'collection-submissions', 'POST', { entries: [pick('ENR-4')] });
  assert.equal(fourth.status, 201, JSON.stringify(fourth.body));
  assert.notDeepEqual(fourth.body.ids, first.body.ids, 'an earlier day\'s batch is not added to');

  // New Sales: the same rule.
  const card = (surname) => ({ id: `S-${surname}`, member: { name: { firstName: 'Ana', surname } }, program: { programCode: 'CODE', amountPaid: '350' } });
  const sale1 = await call(mas, 'sale-submissions', 'POST', { sales: [card('Cruz')] });
  assert.equal(sale1.status, 201, JSON.stringify(sale1.body));
  const sale2 = await call(mas, 'sale-submissions', 'POST', { sales: [card('Reyes')] });
  assert.equal(sale2.status, 201, JSON.stringify(sale2.body));
  assert.equal(sale2.body.id, sale1.body.id);
  assert.match(sale2.body.message, /added to your batch from earlier today, now 2 sales/);
  const [sales] = await query('select sale_count, total_amount::float8 as amount from sale_submissions');
  assert.deepEqual([sales.sale_count, sales.amount], [2, 700]);
  // The same cards again (the connection dropped after the server saved them): answered with that batch, not added twice.
  const repeat = await call(mas, 'sale-submissions', 'POST', { sales: [card('Reyes')] });
  assert.deepEqual([repeat.status, repeat.body.id, repeat.body.repeated], [200, sale1.body.id, true]);
  assert.match(repeat.body.message, /already submitted .* Nothing was added twice/);
  assert.match((await call(mas, 'sale-submissions', 'POST', { sales: [card('Reyes'), card('Lopez')] })).body.message, /Some of these sales are already in your batch/);
  assert.equal((await query('select sale_count from sale_submissions'))[0].sale_count, 2, 'still 2 sales');
  const save = async (submissionCount) => {
    const sale = { existingMember: false, surname: 'Cruz', firstName: 'Ana', programId: 'DP-1', amountPaid: '350', applicationNo: 'APP-1', addressHouse: 'Complete Address', beneficiaries: [] };
    const response = await clerk.load('app/api/sales/route.ts').POST(request({ branch: 'BR-1', mas: 'Mas Two', dateRemitted: today, controlTotal: 175, submissionId: sale1.body.id, submissionCount, sales: [sale] }));
    return { status: response.status, body: await response.json() };
  };
  assert.match((await save(1)).body.message, /added 1 more sale to this batch after you opened it/, 'a copy opened at 1 sale is refused');
  assert.equal(await count('sales'), 0, 'nothing was saved');
});

test('a member\'s Collector is an assignment: it lists their members, goes one batch per branch and MAS, and limits what the Collector workspace sees (November 6, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active'], ['BR-2', 'BR-2', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Mas Three', 'BR-1', 'MAS', 'active'], ['DPE-0004', 'Admin Four', 'BR-1', 'Administrator', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1'], ['EBA-4', 'DPE-0003', 'BR-2'], ['EBA-5', 'DPE-0004', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const inMasWorkspace = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['MAS'], permissions: {} });
  const admin = as({ userId: 'USR-A', employeeId: 'DPE-0004', name: 'Admin Four', roleNames: ['Administrator'], permissions: { manageUsers: true } });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  for (const [number, mas, branch] of [[1, 'Mas Two', 'BR-1'], [2, 'Mas Three', 'BR-1'], [3, 'Mas Two', 'BR-1'], [4, 'Col One', 'BR-1'], [5, 'Mas Three', 'BR-2']]) {
    await seed('members', [{ member_id: `MEM-${number}`, member_number: `PH-${number}`, surname: `Member${number}`, first_name: 'Ana' }]);
    await seed('member_programs', [{ enrollment_id: `ENR-${number}`, member_id: `MEM-${number}`, member_number: `PH-${number}`, program_id: 'DP-1', doi, branch, mas, status: 'Active' }]);
  }
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const assign = (toEmployeeId, enrollmentIds, h = admin) => call(h, 'app/api/members/transfer/route.ts', 'POST', '/api/members/transfer', { mode: 'collector', enrollmentIds, toEmployeeId, reason: 'New area' });
  const mine = (h, query = '') => call(h, 'app/api/collection-submissions/route.ts', 'GET', `/api/collection-submissions?view=mine${query}`);
  const pick = (id) => ({ enrollmentId: id, months: 1, amount: null, waiver: false });

  // Who can assign, and to whom.
  assert.equal((await assign('DPE-0001', ['ENR-1'], collector)).status, 403, 'a Collector cannot assign themself');
  assert.match((await assign('DPE-0002', ['ENR-1'])).body.message, /Collector role/);
  assert.match((await assign('DPE-0001', ['ENR-5'])).body.message, /not assigned to BR-2/, 'outside their branches they could never submit it');
  assert.equal((await assign('DPE-0001', ['ENR-1', 'ENR-2', 'ENR-3'])).body.assignment.changed, 3);
  assert.match((await assign('DPE-0001', ['ENR-1'])).body.message, /already assigned/);
  const [record] = await query("select from_mas, to_mas, reason from member_transfers where enrollment_id = 'ENR-1'");
  assert.deepEqual(record, { from_mas: 'Mas Two', to_mas: 'Mas Two', reason: 'Collector none → Col One: New area' });
  const [kept] = await query("select mas, branch from member_programs where enrollment_id = 'ENR-1'");
  assert.deepEqual(kept, { mas: 'Mas Two', branch: 'BR-1' }, 'the MAS and branch stay');

  // Submit Collections starts on the assigned members, of any MAS; each batch holds one MAS for the clerk.
  const start = (await mine(collector)).body;
  assert.equal(start.collector.collectedBy, 'Collector');
  assert.deepEqual(start.accounts.map((item) => [item.id, item.mas]).sort(), [['ENR-1', 'Mas Two'], ['ENR-2', 'Mas Three'], ['ENR-3', 'Mas Two']]);
  const sent = await call(collector, 'app/api/collection-submissions/route.ts', 'POST', '/api/collection-submissions', { entries: [pick('ENR-1'), pick('ENR-2'), pick('ENR-3')], collectedBy: 'Collector' });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.match(sent.body.message, /2 batches, one per branch and MAS: BR-1, Mas Two \(2 members\); BR-1, Mas Three \(1 member\)/);
  const batches = await query('select mas, collected_by, member_mas, member_mas_employee_id, entry_count, total_incentive::float8 as incentive from collection_submissions order by row_seq');
  assert.deepEqual(batches, [
    { mas: 'Col One', collected_by: 'Collector', member_mas: 'Mas Two', member_mas_employee_id: batches[0].member_mas_employee_id, entry_count: 2, incentive: 140 },
    { mas: 'Col One', collected_by: 'Collector', member_mas: 'Mas Three', member_mas_employee_id: batches[1].member_mas_employee_id, entry_count: 1, incentive: 70 },
  ]);
  assert.match((await call(collector, 'app/api/collection-submissions/route.ts', 'POST', '/api/collection-submissions', { entries: [pick('ENR-4')], collectedBy: 'Collector' })).body.message, /is not assigned to you/);

  // The Collector workspace sees only what is assigned to them, not their own accounts as MAS; their MAS workspace is the reverse.
  const directory = async (h) => (await call(h, 'app/api/members/directory/route.ts', 'GET', '/api/members/directory')).body;
  const seen = (result) => result.members.flatMap((member) => member.enrollments.map((item) => item.id)).sort();
  const own = await directory(collector);
  assert.equal(own.ownOnly, true);
  assert.deepEqual(seen(own), ['ENR-1', 'ENR-2', 'ENR-3']);
  assert.equal(own.members[0].enrollments[0].collector, 'Col One', 'the assignment is what Members shows');
  assert.deepEqual(seen(await directory(inMasWorkspace)), ['ENR-4']);
  assert.equal((await directory(admin)).total, 5, 'staff who oversee still see everyone');
  const { ownMembersScope } = collector.load('lib/member-scope.ts');
  assert.deepEqual(await ownMembersScope({ roleNames: ['Collector'], employeeId: 'DPE-0001', name: 'Col One' }), { collectorId: 'DPE-0001' });
  assert.equal(await ownMembersScope({ roleNames: ['Collector', 'IT Clerk'], employeeId: 'DPE-0001', name: 'Col One' }), null, 'another role keeps what it sees');
  const account = collector.load('lib/account-data.ts');
  assert.deepEqual((await account.mamReport(undefined, undefined, { collectorId: 'DPE-0001' }, { mas: 'Mas Three' })).rows.map((row) => row.id).sort(), ['ENR-1', 'ENR-2', 'ENR-3'], 'MAM: a chosen MAS cannot widen it');
  assert.deepEqual((await account.memberMam('MEM-4', { collectorId: 'DPE-0001' })).rows, [], 'a member\'s MAM shows nothing unassigned');
  const search = await collector.load('lib/record-search.ts').searchRecords({ q: 'Member', kind: 'members', branch: '', program: '', mas: '', orNumber: '', dateField: '', dateFrom: '', dateTo: '', remittanceStatus: '' }, { collectorId: 'DPE-0001' });
  assert.deepEqual(search.members.map((item) => item.number).sort(), ['PH-1', 'PH-2', 'PH-3']);

  // A payment does not move the assignment, and it can be removed.
  assert.equal((await assign('', ['ENR-1'])).body.assignment.to, '');
  assert.deepEqual(seen(await directory(collector)), ['ENR-2', 'ENR-3']);
});

test('the clerk saves the months paid to a MAS batch on review, so Mark remitted expects the corrected amount (December 3, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }]);
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Santos', first_name: 'Ana' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' }]);
  const call = async (h, method, body) => {
    const route = h.load('app/api/collection-submissions/route.ts');
    const response = await route[method](new Request(`http://localhost/api/collection-submissions${method === 'GET' ? '?view=review' : ''}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call(collector, 'POST', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' })).status, 201);
  let [batch] = (await call(clerk, 'GET')).body.submissions;
  const one = batch.entries[0];
  assert.equal(one.months, 1);
  const months = (count, entryCount = 1) => call(clerk, 'PATCH', { action: 'months', id: batch.id, entryCount, entries: [{ memberId: 'MEM-1', programId: 'DP-1', months: count, amount: null }] });
  assert.match((await months(1)).body.message, /already as on the form/);
  assert.match((await months(0)).body.message, /whole number of at least 1/);
  assert.match((await months(2, 0)).body.message, /added 1 more member.*Nothing was changed/);
  // The MAS paid 2 months: saved to the batch, worked out again (months, NOP, amount, incentive).
  const saved = await months(2);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  [batch] = (await call(clerk, 'GET')).body.submissions;
  const two = batch.entries[0];
  assert.deepEqual([two.months, two.nopFrom, two.nopTo, two.amount, two.incentive], [2, one.nopFrom, one.nopFrom + 1, one.amount * 2, one.incentive * 2]);
  assert.deepEqual([batch.totalAmount, batch.totalIncentive], [one.amount * 2, one.incentive * 2]);
  assert.equal(saved.body.toRemit, (one.amount - one.incentive) * 2);
  assert.match(saved.body.message, /months paid saved for 1 member/);
  assert.equal((await query("select count(*)::int as n from record_corrections where module = 'Collections submission months'"))[0].n, 1);
  // Mark remitted expects the corrected amount; after it the months are corrected on the form when saving.
  assert.equal((await call(clerk, 'PATCH', { action: 'remit', id: batch.id })).status, 200);
  assert.equal((await query('select amount::float8 as amount from clearings'))[0].amount, (one.amount - one.incentive) * 2);
  assert.match((await months(3)).body.message, /already marked remitted/);
});

test('the clerk removes a member added by mistake from a MAS batch on review, so Mark remitted expects the right total (December 9, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }]);
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Santos', first_name: 'Ana' }, { member_id: 'MEM-2', member_number: 'PH-2', surname: 'Reyes', first_name: 'Ben' }]);
  await seed('member_programs', [
    { enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' },
    { enrollment_id: 'ENR-2', member_id: 'MEM-2', member_number: 'PH-2', program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' },
  ]);
  const call = async (h, method, body) => {
    const route = h.load('app/api/collection-submissions/route.ts');
    const response = await route[method](new Request(`http://localhost/api/collection-submissions${method === 'GET' ? '?view=review' : ''}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call(collector, 'POST', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }, { enrollmentId: 'ENR-2', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' })).status, 201);
  let [batch] = (await call(clerk, 'GET')).body.submissions;
  assert.equal(batch.entries.length, 2);
  const [ana, ben] = batch.entries;
  const remove = (memberId, entryCount = 2) => call(clerk, 'PATCH', { action: 'remove-member', id: batch.id, entryCount, memberId, programId: 'DP-1' });
  const stranger = await remove('MEM-9');
  assert.deepEqual([stranger.status, stranger.body.code], [404, 'not-in-batch'], 'a member added on the form only leaves the form');
  assert.match((await remove('MEM-2', 1)).body.message, /added 1 more member.*Nothing was changed/);
  const done = await remove('MEM-2');
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.match(done.body.message, /Reyes, Ben removed from .*1 member left/i);
  [batch] = (await call(clerk, 'GET')).body.submissions;
  assert.deepEqual([batch.entries.map((entry) => entry.memberId), batch.totalAmount, batch.totalIncentive], [['MEM-1'], ana.amount, ana.incentive], 'the batch and its totals without the member');
  assert.equal(done.body.toRemit, ana.amount - ana.incentive);
  assert.equal((await query("select count(*)::int as n from record_corrections where module = 'Collections submission member removed'"))[0].n, 1);
  assert.match((await remove('MEM-1', 1)).body.message, /only member of this batch.*Reject/, 'the last member is not removed');
  // Mark remitted expects the batch without the removed member; afterwards the member is only taken off the form.
  assert.equal((await call(clerk, 'PATCH', { action: 'remit', id: batch.id })).status, 200);
  assert.equal((await query('select amount::float8 as amount from clearings'))[0].amount, ana.amount - ana.incentive);
  assert.match((await remove('MEM-1', 1)).body.message, /already marked remitted/);
  assert.ok(ben.amount > 0);
});

test('a Collector batch of assigned members goes through the clerk: marked remitted, saved, the payment stays with its MAS and the Collector accounts for the cash (November 6, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }]);
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Santos', first_name: 'Ana' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' }]);
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const submissions = 'app/api/collection-submissions/route.ts';
  const sent = await call(collector, submissions, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  const [batch] = (await call(clerk, submissions, 'GET', '/api/collection-submissions?view=review')).body.submissions;
  assert.deepEqual([batch.mas, batch.collectedBy, batch.memberMas], ['Col One', 'Collector', 'Mas Two']);
  const remitted = await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'remit', id: batch.id });
  assert.equal(remitted.status, 200, JSON.stringify(remitted.body));
  const [clearing] = await query('select clearing_id, employee_id, amount::float8 as amount from clearings');
  assert.equal(clearing.employee_id, 'DPE-0001', 'the Collector is the one cleared');
  const [entry] = batch.entries;
  const saved = await call(clerk, 'app/api/collections/route.ts', 'POST', '/api/collections', {
    branch: 'BR-1', mas: 'Col One', accountableEmployeeId: 'DPE-0001', clearingId: clearing.clearing_id, submissionId: batch.id, dateRemitted: today, collectedBy: 'Collector', memberMas: 'Mas Two', paymentMethod: 'Cash', controlTotal: entry.remittance,
    collections: [{ memberNumber: 'PH-1', programId: 'DP-1', monthFrom: entry.monthFrom, monthTo: entry.monthTo, amountCollected: entry.amount, nopFrom: entry.nopFrom, nopTo: entry.nopTo, orNumber: '12345 B', orDate: entry.orDate }],
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const [payment] = await query('select mas, original_mas, collected_by_role, accountable_employee_id, amount_collected::float8 as amount, remittance_amount::float8 as remit from collections');
  assert.deepEqual(payment, { mas: 'Mas Two', original_mas: 'Mas Two', collected_by_role: 'Collector', accountable_employee_id: 'DPE-0001', amount: 350, remit: 280 });
  assert.equal((await query('select status from collection_submissions'))[0].status, 'Saved');
});

test('a Collector marks a batch DTO (no incentive), and the clerk changes Collected by, whose members and ORC on review, not the MAS (November 11, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }]);
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  for (const number of [1, 2]) {
    await seed('members', [{ member_id: `MEM-${number}`, member_number: `PH-${number}`, surname: 'Santos', first_name: 'Ana' }]);
    await seed('member_programs', [{ enrollment_id: `ENR-${number}`, member_id: `MEM-${number}`, member_number: `PH-${number}`, program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' }]);
  }
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const submissions = 'app/api/collection-submissions/route.ts';

  // The batch being filled keeps DTO; DTO turns ORC off.
  assert.equal((await call(collector, submissions, 'PUT', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: '', waiver: false }], collectedBy: 'Collector', orc: true, dto: true })).status, 200);
  const { draft } = (await call(collector, submissions, 'GET', '/api/collection-submissions?view=mine&collectedBy=Collector')).body;
  assert.deepEqual([draft.dto, draft.orc], [true, false]);

  // DTO Yes: no incentive, the whole amount to remit, ORC off even when sent.
  const sent = await call(collector, submissions, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }], collectedBy: 'Collector', orc: true, dto: true });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  assert.match(sent.body.message, /DTO: no incentive/);
  // DTO No: the Collector tier as before.
  assert.equal((await call(collector, submissions, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-2', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' })).status, 201);
  const review = (await call(clerk, submissions, 'GET', '/api/collection-submissions?view=review')).body.submissions;
  const dtoBatch = review.find((item) => item.entries[0].enrollmentId === 'ENR-1'), plain = review.find((item) => item.entries[0].enrollmentId === 'ENR-2');
  assert.deepEqual([dtoBatch.collectedBy, dtoBatch.dto, dtoBatch.orc, dtoBatch.memberMas, dtoBatch.totalIncentive, dtoBatch.entries[0].remittance], ['Collector', true, false, 'Mas Two', 0, 350]);
  assert.deepEqual([plain.dto, plain.totalIncentive], [false, 70]);
  const mine = (await call(collector, submissions, 'GET', '/api/collection-submissions?view=mine&collectedBy=Collector')).body.submissions;
  assert.equal(mine.find((item) => item.id === dtoBatch.id).dto, true);

  // Marked remitted: the clearing is the whole amount for the DTO batch.
  assert.equal((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'remit', id: dtoBatch.id })).status, 200);
  const [first] = await query('select clearing_id, amount::float8 as amount from clearings');
  assert.equal(first.amount, 350);
  assert.equal((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'remit', id: plain.id, handover: 'same' })).status, 200);

  const save = (batch, memberNumber, orNumber, details) => {
    const [entry] = batch.entries;
    return call(clerk, 'app/api/collections/route.ts', 'POST', '/api/collections', { branch: 'BR-1', accountableEmployeeId: 'DPE-0001', clearingId: first.clearing_id, submissionId: batch.id, dateRemitted: today, paymentMethod: 'Cash', ...details,
      collections: [{ memberNumber, programId: 'DP-1', monthFrom: entry.monthFrom, monthTo: entry.monthTo, amountCollected: entry.amount, nopFrom: entry.nopFrom, nopTo: entry.nopTo, orNumber, orDate: entry.orDate }] });
  };
  // The MAS stays: the batch is the Collector's to account for.
  assert.match((await save(dtoBatch, 'PH-1', '12345 B', { mas: 'Mas Two', accountableEmployeeId: 'DPE-0002', collectedBy: 'MAS', controlTotal: 175 })).body.message, /This MAS submission is for BR-1, Col One/);
  // The clerk turns the DTO batch into a Collector batch with ORC Yes: half of the MAS incentive is earned.
  const asOrc = await save(dtoBatch, 'PH-1', '12345 B', { mas: 'Col One', collectedBy: 'Collector', memberMas: 'Mas Two', orc: true, controlTotal: 262.5 });
  assert.equal(asOrc.status, 201, JSON.stringify(asOrc.body));
  // And the plain Collector batch into DTO, still of Mas Two's members: nothing earned, the whole amount remitted.
  const asDto = await save(plain, 'PH-2', '12346 B', { mas: 'Col One', collectedBy: 'DTO', memberMas: 'Mas Two', controlTotal: 350 });
  assert.equal(asDto.status, 201, JSON.stringify(asDto.body));
  const payments = await query('select member_number, mas, original_mas, collected_by_role, accountable_employee_id, remittance_amount::float8 as remit from collections order by member_number');
  assert.deepEqual(payments, [
    { member_number: 'PH-1', mas: 'Mas Two', original_mas: 'Mas Two', collected_by_role: 'Collector', accountable_employee_id: 'DPE-0001', remit: 262.5 },
    { member_number: 'PH-2', mas: 'Mas Two', original_mas: 'Mas Two', collected_by_role: 'DTO', accountable_employee_id: 'DPE-0001', remit: 350 },
  ]);
  assert.deepEqual((await query('select status from collection_submissions order by row_seq')).map((row) => row.status), ['Saved', 'Saved']);
});

test('a MAS batch whose members were saved another way is named and closed as Already saved; a direct save of a waiting batch is refused (November 20, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }]);
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  for (const number of [1, 2]) {
    await seed('members', [{ member_id: `MEM-${number}`, member_number: `PH-${number}`, surname: 'Santos', first_name: `Ana ${number}` }]);
    await seed('member_programs', [{ enrollment_id: `ENR-${number}`, member_id: `MEM-${number}`, member_number: `PH-${number}`, program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' }]);
  }
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const submissions = 'app/api/collection-submissions/route.ts';
  assert.equal((await call(collector, submissions, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }, { enrollmentId: 'ENR-2', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' })).status, 201);
  const review = async () => (await call(clerk, submissions, 'GET', '/api/collection-submissions?view=review')).body.submissions;
  const [batch] = await review();
  assert.equal((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'remit', id: batch.id })).status, 200);
  const [clearing] = await query('select clearing_id from clearings');
  const save = (submissionId, entries, orNumbers) => call(clerk, 'app/api/collections/route.ts', 'POST', '/api/collections', {
    branch: 'BR-1', mas: 'Col One', accountableEmployeeId: 'DPE-0001', clearingId: clearing.clearing_id, submissionId, dateRemitted: today, collectedBy: 'Collector', memberMas: 'Mas Two', paymentMethod: 'Cash',
    controlTotal: entries.reduce((sum, entry) => sum + entry.remittance, 0),
    collections: entries.map((entry, index) => ({ memberNumber: entry.memberNumber, programId: 'DP-1', monthFrom: entry.monthFrom, monthTo: entry.monthTo, amountCollected: entry.amount, nopFrom: entry.nopFrom, nopTo: entry.nopTo, orNumber: orNumbers[index], orDate: entry.orDate })),
  });

  // Encoding the batch's members straight on the form (not through Review) is refused, naming the batch.
  const direct = await save(undefined, [batch.entries[0]], ['12345 B']);
  assert.equal(direct.status, 400, JSON.stringify(direct.body));
  assert.match(direct.body.message, new RegExp(`Member PH-1 is in Col One's batch ${batch.id}, waiting in Submitted by MAS \\(marked remitted\\)\\. Open that batch with Review`));
  assert.equal((await query('select count(*)::int as n from collections'))[0].n, 0);

  // A batch stuck as before this fix: its members saved, the batch still waiting.
  assert.equal((await save(batch.id, batch.entries, ['12345 B', '12346 B'])).status, 201);
  await query(`update collection_submissions set status = 'Remitted', collection_ids = null`);
  const [stuck] = await review();
  assert.deepEqual([stuck.alreadySaved.saved.length, stuck.alreadySaved.total], [2, 2]);
  assert.match(stuck.alreadySaved.saved[0].label, /Santos, Ana 1|PH-1/);
  // Not closable while only some are saved.
  await query(`delete from collections where member_number = 'PH-2'`);
  assert.match((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'already-saved', id: batch.id })).body.message, /Only 1 of 2 members are already saved/);
  assert.equal((await save(batch.id, [batch.entries[1]], ['12346 B'])).status, 201, 'the rest saved through Review');
  await query(`update collection_submissions set status = 'Remitted', collection_ids = null`);
  const closed = await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'already-saved', id: batch.id });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const [row] = await query('select status, collection_ids from collection_submissions');
  assert.equal(row.status, 'Saved');
  assert.equal(row.collection_ids.split(',').length, 2);
  assert.equal((await review()).length, 0, 'no longer waiting');
  assert.equal((await query(`select status from clearings where clearing_id = '${clearing.clearing_id}'`))[0].status === 'Removed', false, 'its clearing has entries, so it stays to follow them');
  assert.equal((await query(`select count(*)::int as n from record_corrections where module = 'MAS collection batch closed as already saved'`))[0].n, 1);
  assert.match((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'already-saved', id: batch.id })).body.message, /already saved/);
});

test('a MAS batch whose payment was encoded on another account is suggested and closed as Already encoded, with checks (November 23, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }]);
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  for (const number of [1, 2]) {
    await seed('members', [{ member_id: `MEM-${number}`, member_number: `PH-${number}`, surname: 'Santos', first_name: `Ana ${number}` }]);
    await seed('member_programs', [{ enrollment_id: `ENR-${number}`, member_id: `MEM-${number}`, member_number: `PH-${number}`, program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' }]);
  }
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const submissions = 'app/api/collection-submissions/route.ts';
  // The batch is for member 1; the clerk encodes the payment on member 2's account (the other of a pair who pay together).
  assert.equal((await call(collector, submissions, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' })).status, 201);
  const review = async () => (await call(clerk, submissions, 'GET', '/api/collection-submissions?view=review')).body.submissions;
  const [batch] = await review();
  assert.equal((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'remit', id: batch.id })).status, 200);
  const [clearing] = await query('select clearing_id from clearings');
  const entry = batch.entries[0];
  const saved = await call(clerk, 'app/api/collections/route.ts', 'POST', '/api/collections', {
    branch: 'BR-1', mas: 'Col One', accountableEmployeeId: 'DPE-0001', clearingId: clearing.clearing_id, dateRemitted: today, collectedBy: 'Collector', memberMas: 'Mas Two', paymentMethod: 'Cash', controlTotal: entry.remittance,
    collections: [{ memberNumber: 'PH-2', programId: 'DP-1', monthFrom: entry.monthFrom, monthTo: entry.monthTo, amountCollected: entry.amount, nopFrom: entry.nopFrom, nopTo: entry.nopTo, orNumber: '20006 B', orDate: entry.orDate }],
  });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const [encoded] = await query(`select collection_id from collections where member_number = 'PH-2'`);

  // Not found on member 1's account: Already saved does not close it, but the payment is suggested.
  const [waiting] = await review();
  assert.equal(waiting.alreadySaved.saved.length, 0);
  assert.deepEqual(waiting.alreadySaved.possible.map((item) => item.candidates.map((candidate) => [candidate.id, candidate.memberNumber, candidate.sameMember])), [[[encoded.collection_id, 'PH-2', false]]], 'suggested, on another member');
  assert.match((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'already-saved', id: batch.id })).body.message, /Nothing in this batch is saved yet.*Already encoded: close batch/);
  // The checks: a reason, a real collection, the same total.
  assert.match((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'already-saved', id: batch.id, collectionIds: [encoded.collection_id], reason: 'no' })).body.message, /Say why/);
  assert.match((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'already-saved', id: batch.id, collectionIds: ['COL-NOPE'], reason: 'Encoded on the other member' })).body.message, /COL-NOPE is not a saved collection/);
  await query(`update collections set amount_collected = amount_collected + 1 where collection_id = '${encoded.collection_id}'`);
  assert.match((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'already-saved', id: batch.id, collectionIds: [encoded.collection_id], reason: 'Encoded on the other member' })).body.message, /add up to/);
  await query(`update collections set amount_collected = amount_collected - 1 where collection_id = '${encoded.collection_id}'`);

  const closed = await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'already-saved', id: batch.id, collectionIds: [encoded.collection_id], reason: 'Encoded on the other member' });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  const [row] = await query('select status, collection_ids from collection_submissions');
  assert.deepEqual([row.status, row.collection_ids], ['Saved', encoded.collection_id]);
  assert.equal((await review()).length, 0, 'no longer waiting');
  const [correction] = await query(`select reason from record_corrections where module = 'MAS collection batch closed as already saved'`);
  assert.match(correction.reason, new RegExp(`Encoded another way: ${encoded.collection_id} \\(Encoded on the other member\\)`));
});

test('New Sales: a MAS batch already saved is found by application number or member and program, and a direct save of its sales is refused (November 20, 2026)', async () => {
  const h = harness({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Administrator'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program'], ['DP-2', 'Other']]);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Santos', first_name: 'Ana' }]);
  await seed('sales', [{ sale_id: 'SAL-1', member_number: 'PH-1', program_id: 'DP-1', amount_paid: 350, application_no: '062026-01616' }]);
  const card = (applicationNumber, programId, memberId = '') => ({ applicationNumber, member: { id: memberId, name: { surname: 'Santos', firstName: 'Ana' } }, program: { programId, amountPaid: 350 } });
  await seed('sale_submissions', [{ submission_id: 'SUB-1', branch_id: 'BR-1', branch: 'BR-1', mas_employee_id: 'DPE-0002', mas: 'mas', status: 'Remitted', sales: [card('062026 01616', 'DP-1')], sale_count: 1, total_amount: 350, submitted_at: '2026-11-19T01:00:00Z' },
    { submission_id: 'SUB-2', branch_id: 'BR-1', branch: 'BR-1', mas_employee_id: 'DPE-0002', mas: 'mas', status: 'Submitted', sales: [card('', 'DP-1', 'MEM-1'), card('APP-9', 'DP-2')], sale_count: 2, total_amount: 700, submitted_at: '2026-11-19T02:00:00Z' }]);
  const { savedSales } = h.load('lib/submission-already-saved.ts');
  const found = await savedSales((await query('select submission_id as id, sales from sale_submissions order by row_seq')));
  assert.deepEqual(found.get('SUB-1'), { saved: [{ label: 'Santos, Ana (App 062026 01616)', entryIds: ['SAL-1'] }], total: 1 }, 'by application number, spaces and dashes ignored');
  assert.deepEqual([found.get('SUB-2').saved.length, found.get('SUB-2').total], [1, 2], 'the existing member in the same program; APP-9 is not saved');
  const lib = h.load('lib/sale-submissions.ts');
  assert.match(await lib.waitingSaleSubmissionProblem([{ applicationNo: 'APP-9', memberNumber: '', programId: 'DP-2', label: 'Sale #1' }]), /^Sale #1 is in mas's batch SUB-2, waiting in Submitted by MAS\. Open that batch with Review/);
  assert.equal(await lib.waitingSaleSubmissionProblem([{ applicationNo: 'APP-9', memberNumber: '', programId: 'DP-2', label: 'Sale #1' }], 'SUB-2'), '', 'saving that batch itself');
  assert.match(await lib.waitingSaleSubmissionProblem([{ applicationNo: 'APP-NEW', memberNumber: 'PH-1', programId: 'DP-1', label: 'Sale #2' }]), /Sale #2 is in mas's batch SUB-2/, 'the same member and program');
  assert.equal(await lib.waitingSaleSubmissionProblem([{ applicationNo: 'APP-NEW', memberNumber: 'PH-1', programId: 'DP-3', label: 'Sale #2' }]), '');
  // Closing: all saved closes it; partly saved is refused.
  const close = async (id) => { const response = await h.load('app/api/sale-submissions/route.ts').PATCH(request({ action: 'already-saved', id })); return { status: response.status, body: await response.json() }; };
  assert.match((await close('SUB-2')).body.message, /Only 1 of 2 sales are already saved/);
  const closed = await close('SUB-1');
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.deepEqual([closed.body.saleIds, closed.body.clearingRemoved], [['SAL-1'], false]);
  assert.deepEqual((await query("select status, sale_ids from sale_submissions where submission_id = 'SUB-1'"))[0], { status: 'Saved', sale_ids: 'SAL-1' });
});

test('a Collector earns the MAS incentive only with No Collector on their own account, or when the clerk ticks MAS (November 6, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const realMas = as({ userId: 'USR-M', employeeId: 'DPE-0002', name: 'Mas Two', roleNames: ['MAS'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }]);
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  for (const [number, mas, assigned] of [[1, 'Col One', 'DPE-0001'], [2, 'Col One', null], [3, 'Mas Two', 'DPE-0001'], [4, 'Mas Two', 'DPE-0001']]) {
    await seed('members', [{ member_id: `MEM-${number}`, member_number: `PH-${number}`, surname: 'Santos', first_name: 'Ana' }]);
    await seed('member_programs', [{ enrollment_id: `ENR-${number}`, member_id: `MEM-${number}`, member_number: `PH-${number}`, program_id: 'DP-1', doi, branch: 'BR-1', mas, status: 'Active', collector_employee_id: assigned }]);
  }
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const submissions = 'app/api/collection-submissions/route.ts';
  const submit = (h, id, extra) => call(h, submissions, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: id, months: 1, amount: null, waiver: false }], ...extra });

  // As MAS: the account with a Collector assigned is shown blocked and refused, the one with No Collector goes at the MAS tier.
  const list = (await call(collector, submissions, 'GET', '/api/collection-submissions?view=mine&collectedBy=MAS')).body.accounts;
  assert.deepEqual(list.map((item) => [item.id, Boolean(item.blocked)]).sort(), [['ENR-1', true], ['ENR-2', false]]);
  assert.match((await submit(collector, 'ENR-1', { collectedBy: 'MAS' })).body.message, /has a Collector assigned/);
  assert.equal((await submit(collector, 'ENR-2', { collectedBy: 'MAS' })).status, 201);
  assert.equal((await query("select total_incentive::float8 as incentive from collection_submissions"))[0].incentive, 175, 'the MAS tier, like any MAS');
  // A MAS who is not a Collector still collects their member, whoever is assigned.
  assert.equal((await submit(realMas, 'ENR-4', { collectedBy: 'MAS' })).status, 201);
  // Back to No Collector, the account takes the MAS incentive again.
  await query("update member_programs set collector_employee_id = null where enrollment_id = 'ENR-1'");
  assert.equal((await call(collector, submissions, 'GET', '/api/collection-submissions?view=mine&collectedBy=MAS')).body.accounts.find((item) => item.id === 'ENR-1').blocked, '');
  await query("update member_programs set collector_employee_id = 'DPE-0001' where enrollment_id = 'ENR-1'");

  // Collector mode is automatic: the Collector tier, on the form too, with nothing to tick.
  assert.equal((await submit(collector, 'ENR-1', { collectedBy: 'Collector', memberMasEmployeeId: 'DPE-0001' })).status, 201);
  assert.equal((await submit(collector, 'ENR-3', { collectedBy: 'Collector' })).status, 201);
  const review = (await call(clerk, submissions, 'GET', '/api/collection-submissions?view=review')).body.submissions;
  const own = review.find((item) => item.entries[0].enrollmentId === 'ENR-1'), other = review.find((item) => item.entries[0].enrollmentId === 'ENR-3');
  assert.deepEqual([own.collectedBy, own.totalIncentive, other.collectedBy, other.totalIncentive], ['Collector', 70, 'Collector', 70]);

  // The clerk may tick MAS on the Collector's own accounts, not on another MAS's members.
  for (const batch of [own, other]) assert.equal((await call(clerk, submissions, 'PATCH', '/api/collection-submissions', { action: 'remit', id: batch.id, handover: batch === own ? '' : 'same' })).status, 200);
  const [{ clearing_id: clearingId }] = await query("select clearing_id from clearings where employee_id = 'DPE-0001'");
  const save = (batch, memberNumber, orNumber, collectedBy, memberMas = '') => {
    const [entry] = batch.entries;
    return call(clerk, 'app/api/collections/route.ts', 'POST', '/api/collections', { branch: 'BR-1', mas: 'Col One', accountableEmployeeId: 'DPE-0001', clearingId, submissionId: batch.id, dateRemitted: today, collectedBy, memberMas, paymentMethod: 'Cash', controlTotal: collectedBy === 'MAS' ? 175 : 280,
      collections: [{ memberNumber, programId: 'DP-1', monthFrom: entry.monthFrom, monthTo: entry.monthTo, amountCollected: entry.amount, nopFrom: entry.nopFrom, nopTo: entry.nopTo, orNumber, orDate: entry.orDate }] });
  };
  // The clerk may change Collected by (November 11, 2026), but another MAS's members still cannot go as MAS.
  assert.match((await save(other, 'PH-3', '12346 B', 'MAS')).body.message, /must use its assigned Branch and MAS/);
  const saved = await save(own, 'PH-1', '12345 B', 'MAS');
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const [payment] = await query('select collected_by_role, remittance_amount::float8 as remit, accountable_employee_id from collections');
  assert.deepEqual(payment, { collected_by_role: 'MAS', remit: 175, accountable_employee_id: 'DPE-0001' });

  // A Collector's handover on the clerk's form starts as Collector: the list carries their role.
  const [open] = await clerk.load('lib/clearing.ts').getEncodableClearings();
  assert.deepEqual(open.employeeRoles, ['Collector']);
});

test('a batch the MAS forgot is sent after midnight, OR date the day added, and the clerk is warned (November 4, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'clerk', 'BR-1', 'Entry Clerk', 'active'], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active', '0917-000-0000']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50]];
    return h;
  };
  const mas = as({ userId: 'USR-M', employeeId: 'DPE-0002', name: 'different-mas', roleNames: ['MAS'], permissions: {} });
  const clerk = as({ userId: 'USR-1', employeeId: 'DPE-0001', name: 'clerk', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  const today = mas.load('lib/remittance-deadline.ts').manilaNow().date;
  const daysAgo = (days) => new Date(Date.parse(`${today}T00:00:00Z`) - days * 86400000).toISOString().slice(0, 10);
  for (const [number, surname] of [[1, 'Santos'], [2, 'Reyes'], [3, 'Cruz']]) {
    await seed('members', [{ member_id: `MEM-${number}`, member_number: `PH-${number}`, surname, first_name: 'Ana' }]);
    await seed('member_programs', [{ enrollment_id: `ENR-${number}`, member_id: `MEM-${number}`, member_number: `PH-${number}`, program_id: 'DP-1', doi: daysAgo(3), branch: 'BR-1', mas: 'different-mas', status: 'Active' }]);
  }
  const call = async (h, method, url, body) => {
    const route = h.load('app/api/collection-submissions/route.ts');
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const pick = (id) => ({ enrollmentId: id, months: 1, amount: '', waiver: false });
  const nightly = () => mas.load('lib/encoder-context.ts').runAsSystem(() => mas.load('lib/collection-submissions.ts').autoSubmitCollectionDrafts());
  const draft = async () => (await query('select entries from collection_drafts'))[0]?.entries ?? [];

  assert.equal((await call(mas, 'PUT', '/api/collection-submissions', { entries: [pick('ENR-1'), pick('ENR-2')] })).status, 200);
  assert.deepEqual((await call(mas, 'GET', '/api/collection-submissions?view=mine')).body.draft.entries.map((item) => item.enrollmentId), ['ENR-1', 'ENR-2'], 'the batch comes back from the server');
  assert.deepEqual(await nightly(), { batches: 0, members: 0, held: 0, failed: 0 }, 'members added today wait for the day to end');

  // ENR-1 was added yesterday and forgotten; ENR-2 today. Saving again keeps the day added.
  await query(`update collection_drafts set entries = jsonb_set(entries, '{0,addedOn}', to_jsonb($1::text))`, [daysAgo(1)]);
  await call(mas, 'PUT', '/api/collection-submissions', { entries: [pick('ENR-1'), pick('ENR-2'), pick('ENR-3')] });
  assert.deepEqual((await draft()).map((item) => item.addedOn), [daysAgo(1), today, today]);

  assert.deepEqual(await nightly(), { batches: 1, members: 1, held: 0, failed: 0 });
  const [sent] = await query('select status, auto_submitted, mas_employee_id, entries, encoded_by_name from collection_submissions');
  assert.deepEqual([sent.status, sent.auto_submitted, sent.mas_employee_id, sent.encoded_by_name], ['Submitted', true, 'DPE-0002', 'System']);
  assert.deepEqual([sent.entries.length, sent.entries[0].enrollmentId, sent.entries[0].orDate], [1, 'ENR-1', daysAgo(1)], 'OR date is the day added, not the day sent');
  assert.deepEqual((await draft()).map((item) => item.enrollmentId), ['ENR-2', 'ENR-3'], 'members added today stay in the batch');

  const [review] = (await call(clerk, 'GET', '/api/collection-submissions?view=review')).body.submissions;
  assert.deepEqual([review.autoSubmitted, review.masContact], [true, '0917-000-0000'], 'the clerk sees it was sent automatically, and who to call');

  // Nothing is sent twice, and a member the MAS submits leaves the batch.
  assert.deepEqual(await nightly(), { batches: 0, members: 0, held: 0, failed: 0 });
  const submitted = await call(mas, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-2', months: 1, amount: null, waiver: false }] });
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  assert.deepEqual((await draft()).map((item) => item.enrollmentId), ['ENR-3']);
  assert.equal((await query('select auto_submitted from collection_submissions order by row_seq desc limit 1'))[0].auto_submitted, false);

  // A member in an open batch, or paid since the day added, is dropped rather than sent again.
  await query(`update collection_drafts set entries = jsonb_set(entries, '{0,addedOn}', to_jsonb($1::text))`, [daysAgo(1)]);
  await seed('collections', [{ collection_id: 'COL-PAID', collection_batch_id: 'CBT-P', enrollment_id: 'ENR-3', member_id: 'MEM-3', program_id: 'DP-1', or_number: 'OR-9', or_date: today, month_from: `${today.slice(0, 7)}-01`, month_to: `${today.slice(0, 7)}-01`, nop_from: 1, nop_to: 1, amount_collected: 350, status: 'Posted' }]);
  assert.deepEqual(await nightly(), { batches: 0, members: 0, held: 0, failed: 0 });
  assert.equal(await count('collection_drafts'), 0, 'paid since it was added: nothing left to send');

  // A suspended member: Submit refuses without the Waiver; only the automatic send lets it through, for the clerk to set.
  await seed('members', [{ member_id: 'MEM-4', member_number: 'PH-4', surname: 'Lim', first_name: 'Ana' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-4', member_id: 'MEM-4', member_number: 'PH-4', program_id: 'DP-1', doi: daysAgo(80), branch: 'BR-1', mas: 'different-mas', status: 'Active' }]);
  const refused = await call(mas, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-4', months: 1, amount: null, waiver: false }] });
  assert.equal(refused.status, 400);
  assert.match(refused.body.message, /suspended/);
  await call(mas, 'PUT', '/api/collection-submissions', { entries: [pick('ENR-4')] });
  await query(`update collection_drafts set entries = jsonb_set(entries, '{0,addedOn}', to_jsonb($1::text))`, [daysAgo(1)]);
  assert.deepEqual(await nightly(), { batches: 1, members: 1, held: 0, failed: 0 });
  assert.equal((await query('select entries from collection_submissions order by row_seq desc limit 1'))[0].entries[0].waiver, false, 'not ticked for the MAS');

  // Saved with Fidelity: the MAS sees it on My submissions; an unsaved batch shows none.
  await query(`update collections set fidelity_amount = 75 where collection_id = 'COL-PAID'`);
  await query(`update collection_submissions set status = 'Saved', collection_ids = 'COL-PAID' where submission_id = (select submission_id from collection_submissions order by row_seq desc limit 1)`);
  const [saved, unsaved] = (await call(mas, 'GET', '/api/collection-submissions?view=mine')).body.submissions;
  assert.deepEqual([saved.status, saved.fidelity, unsaved.fidelity], ['Saved', 75, 0]);
});

test('the red number for a rejected batch clears when the MAS sees it, or after 2 days (November 4, 2026)', async () => {
  const h = harness({ userId: 'USR-M', employeeId: 'DPE-0002', name: 'different-mas', roleNames: ['MAS'], permissions: {} });
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows.Employees = [[], ['DPE-0002', 'different-mas', 'BR-1', 'MAS', 'active'], ['DPE-0009', 'someone else', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-2', 'DPE-0002', 'BR-1']];
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0002', 'different-mas']);
  await seed('employees', [{ employee_id: 'DPE-0009', full_name: 'someone else' }], { skipExisting: true });
  const reject = async (table, column, id, employee, when) => query(`insert into ${table} (submission_id, branch_id, branch, mas_employee_id, mas, status, ${column}, ${table === 'sale_submissions' ? 'sale_count' : 'entry_count'}, total_amount, ${table === 'sale_submissions' ? '' : 'total_incentive, '}submitted_at, reviewed_at)
    values ($1, 'BR-1', 'BR-1', $2, 'mas', 'Rejected', '[]', 1, 350, ${table === 'sale_submissions' ? '' : '0, '}now(), now() - $3::interval)`, [id, employee, when]);
  await reject('collection_submissions', 'entries', 'CSUB-1', 'DPE-0002', '1 hour');
  await reject('collection_submissions', 'entries', 'CSUB-OLD', 'DPE-0002', '3 days');
  await reject('collection_submissions', 'entries', 'CSUB-OTHER', 'DPE-0009', '1 hour');
  await reject('sale_submissions', 'sales', 'SSUB-1', 'DPE-0002', '1 hour');
  const counts = async () => {
    const all = await h.load('lib/notifications.ts').getNotificationCounts({ userId: 'USR-M', employeeId: 'DPE-0002', name: 'different-mas', roleNames: ['MAS'], permissions: {} });
    return [all['/mas-collections'] ?? 0, all['/mas-sales'] ?? 0];
  };
  const seen = async (file) => (await h.load(file).PATCH(new Request('http://localhost/api', { method: 'PATCH', body: JSON.stringify({ action: 'seen' }), headers: { 'Content-Type': 'application/json' } }))).status;
  assert.deepEqual(await counts(), [1, 1], 'older than 2 days no longer counts');
  assert.equal(await seen('app/api/collection-submissions/route.ts'), 200);
  assert.deepEqual(await counts(), [0, 1], 'seeing collections leaves New Sales');
  assert.equal(await seen('app/api/sale-submissions/route.ts'), 200);
  assert.deepEqual(await counts(), [0, 0]);
  assert.equal((await query("select rejection_seen_at from collection_submissions where submission_id = 'CSUB-OTHER'"))[0].rejection_seen_at, null, 'only their own batches');
});

test('Submit Collections: a flexible program takes the amount the MAS typed, within the monthly minimum and maximum (November 3, 2026)', () => {
  const { masCollectionQuote } = harness().load('lib/mas-collection-quote.ts');
  const tiers = [{ id: 'T1', role: 'MAS', fromMonth: 1, toMonth: 12, incentiveType: 'percentage', markUp: 0, incentiveAmount: 10 }];
  const account = { basePay: 300, flexible: true, maxMonthlyPayment: 1000, nextMonth: '2026-11', nextNop: 1, tiers };
  assert.equal(masCollectionQuote(account, 2).amount, 600, 'left empty: the minimum');
  assert.equal(masCollectionQuote({ ...account, flexibleBasePay: 400 }, 2).amount, 800, 'left empty with a Base Pay: the Base Pay');
  assert.equal(masCollectionQuote({ ...account, flexibleBasePay: 400 }, 2, undefined, 600).amount, 600, 'a member may still pay the minimum');
  const typed = masCollectionQuote(account, 2, undefined, 1500);
  assert.deepEqual([typed.amount, typed.incentive, typed.remittance], [1500, 150, 1350], 'the incentive follows the amount paid');
  assert.throws(() => masCollectionQuote(account, 2, undefined, 500), /at least the minimum/);
  assert.throws(() => masCollectionQuote(account, 2, undefined, 2500));
  assert.throws(() => masCollectionQuote(account, 2, undefined, Number.NaN), /Type the amount/);
  assert.equal(masCollectionQuote({ ...account, flexible: false }, 2, undefined, 1500).amount, 600, 'a fixed program ignores a typed amount');
});

test('IT writes a System Update, announces it to everyone or chosen roles; each user gets its pop-up once and its guide (November 12, 2026)', async () => {
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Clerk' }, { employee_id: 'DPE-0003', full_name: 'Mas Person' }, { employee_id: 'DPE-0009', full_name: 'IT Person' }]);
  await seed('users', [{ user_id: 'U2', employee_id: 'DPE-0002', password_hash: 'x', status: 'active' }, { user_id: 'U3', employee_id: 'DPE-0003', password_hash: 'x', status: 'active' }, { user_id: 'U9', employee_id: 'DPE-0009', password_hash: 'x', status: 'active' }]);
  const clerk = { userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk', roleNames: ['Entry Clerk'], permissions: {} };
  const mas = { userId: 'U3', employeeId: 'DPE-0003', name: 'Mas Person', roleNames: ['MAS'], permissions: {} };
  const it = { userId: 'U9', employeeId: 'DPE-0009', name: 'IT Person', roleNames: ['IT'], permissions: {} };
  const h = harness(clerk);
  const route = h.load('app/api/updates/route.ts'), notifications = h.load('app/api/notifications/route.ts');
  const popup = async () => (await (await notifications.GET()).json()).update;
  const list = async () => (await route.GET()).json();
  const patch = async (body) => (await route.PATCH(request(body))).json();

  assert.equal((await route.POST(request({ title: 'New', summary: 'Changed' }))).status, 403, 'an Entry Clerk cannot write one');
  assert.equal((await list()).canManage, false);
  h.setUser(it);
  assert.match((await (await route.POST(request({ title: 'x', summary: 'Changed' }))).json()).message, /title/);
  assert.match((await (await route.POST(request({ title: 'Weekly weeks', summary: '' }))).json()).message, /pop-up/);
  const saved = await (await route.POST(request({ title: 'Weekly weeks', summary: 'Weekly reports are now Week 1, 2...', steps: [{ text: 'Open Reports, then Weekly', path: '/reports' }, { text: '', path: '' }, { text: 'Audits pick a month and week', path: '/audit' }], audience: ['Entry Clerk'] }))).json();
  assert.deepEqual([saved.update.status, saved.update.steps.length, saved.update.audience], ['Draft', 2, ['entry clerk']], 'blank steps dropped; roles kept in lowercase');
  const managed = await list();
  assert.equal(managed.canManage, true);
  assert.ok(managed.pages.some((page) => page.href === '/reports') && managed.roles !== undefined);
  h.setUser(clerk);
  assert.equal(await popup(), null, 'a draft shows to nobody');

  h.setUser(it);
  assert.equal((await patch({ action: 'announce', id: saved.update.id })).success, true);
  assert.match((await patch({ action: 'delete', id: saved.update.id })).message, /back to a draft/, 'an announced update is not deleted');
  h.setUser(mas);
  assert.equal(await popup(), null, 'only the roles it is for');
  assert.deepEqual((await list()).updates, []);
  h.setUser(clerk);
  const shown = await popup();
  assert.deepEqual([shown.id, shown.title, shown.steps, shown.announcedBy], [saved.update.id, 'Weekly weeks', 2, 'IT Person']);
  const mine = await list();
  assert.deepEqual(mine.updates.map((update) => [update.seen, update.steps.map((step) => step.canOpen)]), [[false, [true, false]]], 'an Entry Clerk opens Reports, not Audits');
  assert.equal((await patch({ action: 'announce', id: saved.update.id })).success, false, 'only IT announces');
  assert.equal((await patch({ action: 'seen', id: saved.update.id })).success, true);
  assert.equal(await popup(), null, 'closed once: not shown again');
  assert.equal((await list()).updates[0].seen, true);

  // For everyone: the MAS gets it too; taking it back hides it.
  h.setUser(it);
  const everyone = await (await route.POST(request({ title: 'Separated civil status', summary: 'New Sales has Separated.', audience: [] }))).json();
  await patch({ action: 'announce', id: everyone.update.id });
  h.setUser(mas);
  assert.equal((await popup()).id, everyone.update.id);
  assert.equal((await patch({ action: 'opened', id: everyone.update.id })).success, true, 'Go to updates counts as seen');
  assert.equal(await popup(), null);
  h.setUser(it);
  assert.deepEqual((await list()).all.map((update) => [update.title, update.seenCount]), [['Separated civil status', 1], ['Weekly weeks', 1]]);
  await patch({ action: 'withdraw', id: everyone.update.id });
  h.setUser(clerk);
  assert.deepEqual((await list()).updates.map((update) => update.title), ['Weekly weeks'], 'taken back: no longer listed');
  h.setUser(it);
  assert.equal((await patch({ action: 'delete', id: everyone.update.id })).success, true);
  assert.deepEqual(await query("select count(*)::int as n from system_update_views where update_id = $1", [everyone.update.id]), [{ n: 0 }], 'its views go with it');
});

test('Inventory: each Entry Clerk keeps their own list per branch; Administrators and Finance see every clerk list, view only (November 26, 2026)', async () => {
  await seed('branches', [{ branch_id: 'BR-1', branch_name_code: 'Toril' }, { branch_id: 'BR-2', branch_name_code: 'Calinan' }]);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Clerk One', primary_branch: 'Toril' }, { employee_id: 'DPE-0003', full_name: 'Clerk Two', primary_branch: 'Calinan' }, { employee_id: 'DPE-0005', full_name: 'Fin Person' }, { employee_id: 'DPE-0007', full_name: 'Mas Person' }]);
  await seed('employee_branches', [{ assignment_id: 'EBA-1', employee_id: 'DPE-0002', branch_id: 'BR-2', clerk_duty: true, mas_duty: false }]);
  const clerk = { userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} };
  const other = { userId: 'U3', employeeId: 'DPE-0003', name: 'Clerk Two', roleNames: ['Entry Clerk'], permissions: {} };
  const finance = { userId: 'U5', employeeId: 'DPE-0005', name: 'Fin Person', roleNames: ['Finance'], permissions: {} };
  const mas = { userId: 'U7', employeeId: 'DPE-0007', name: 'Mas Person', roleNames: ['MAS'], permissions: {} };
  const h = harness(clerk);
  const route = h.load('app/api/inventory/route.ts');
  const get = async (query = '') => (await route.GET(new Request(`http://localhost/api/inventory${query}`))).json();
  const post = async (body) => (await route.POST(request(body))).json();
  const patch = async (body) => (await route.PATCH(request(body))).json();

  const mine = await get();
  assert.deepEqual([mine.view, mine.canOversee, mine.branches, mine.primaryBranch], ['mine', false, ['Toril', 'Calinan'], 'Toril'], 'primary branch and the branch they clerk');
  const receipts = await post({ name: '  Official  receipt booklet ', quantity: '12', unit: 'booklet', category: 'Forms & receipts', minQuantity: '5', unitCost: '1,250.50' });
  assert.equal(receipts.success, true, receipts.message);
  assert.deepEqual([receipts.item.name, receipts.item.branch, receipts.item.quantity, receipts.item.minQuantity, receipts.item.unitCost, receipts.item.condition, receipts.item.lastCheckedOn], ['Official receipt booklet', 'Toril', 12, 5, 1250.5, 'Good', ''], 'name tidied, primary branch by default');
  assert.match((await post({ name: 'official receipt BOOKLET' })).message, /already on your Toril list/, 'the same item twice in a branch is refused');
  assert.equal((await post({ name: 'Official receipt booklet', branch: 'Calinan', quantity: 3 })).success, true, 'the same item in another of their branches');
  assert.match((await post({ name: 'Stapler', branch: 'Bunawan' })).message, /one of your branches/, 'not a branch of theirs');
  assert.match((await post({ name: 'Stapler', quantity: '2.5' })).message, /whole number/);
  assert.match((await post({ name: 'Stapler', condition: 'Broken' })).message, /Condition is one of/);
  assert.match((await post({ name: 'x' })).message, /name/);

  assert.equal((await patch({ action: 'update', id: receipts.item.id, quantity: 4 })).item.quantity, 4);
  assert.equal((await patch({ action: 'update', id: receipts.item.id, condition: 'Damaged' })).item.condition, 'Damaged');
  assert.equal((await patch({ action: 'update', id: receipts.item.id, unitCost: '' })).item.unitCost, null, 'a cleared cost is none');
  assert.equal((await patch({ action: 'check', branch: 'Toril' })).message, '1 item marked as checked today.', 'only the branch asked');
  const checked = (await get()).items;
  assert.deepEqual(checked.map((item) => [item.branch, Boolean(item.lastCheckedOn)]), [['Calinan', false], ['Toril', true]]);

  h.setUser(other);
  assert.deepEqual((await get()).items, [], 'another clerk sees only their own');
  assert.match((await patch({ action: 'update', id: receipts.item.id, quantity: 99 })).message, /Only the clerk who listed/);
  assert.equal((await get('?view=all')).view, 'mine', 'a clerk cannot ask for every list');
  await post({ name: 'Electric fan', category: 'Equipment', quantity: 1 });

  h.setUser(clerk);
  assert.match((await patch({ action: 'remove', id: receipts.item.id, reason: '' })).message, /why/);
  assert.equal((await patch({ action: 'remove', id: receipts.item.id, reason: 'Used up' })).item.status, 'Removed');
  assert.deepEqual((await get()).items.map((item) => item.branch), ['Calinan'], 'removed items are hidden by default');
  const withRemoved = (await get('?removed=1')).items.find((item) => item.id === receipts.item.id);
  assert.deepEqual([withRemoved.status, withRemoved.removedReason], ['Removed', 'Used up']);
  assert.equal((await patch({ action: 'restore', id: receipts.item.id })).item.status, 'Active');

  h.setUser(finance);
  const all = await get();
  assert.deepEqual([all.view, all.canOversee], ['all', true]);
  assert.deepEqual(all.items.map((item) => [item.branch, item.employeeName, item.name]), [['Calinan', 'Clerk Two', 'Electric fan'], ['Calinan', 'Clerk One', 'Official receipt booklet'], ['Toril', 'Clerk One', 'Official receipt booklet']]);
  assert.match((await patch({ action: 'update', id: receipts.item.id, quantity: 1 })).message, /Only the clerk who listed/, 'Finance sees but does not change');
  assert.match((await post({ name: 'Ledger' })).message, /no branch/, 'Finance without a branch keeps no list');

  h.setUser(mas);
  assert.equal((await route.GET(new Request('http://localhost/api/inventory'))).status, 403, 'a MAS has no Inventory');
  assert.equal((await route.POST(request({ name: 'Bag' }))).status, 403);
});

test('Deceased Members: an Entry Clerk encodes records with checklists, services and files; Administrators and Finance see every record, view only (November 26, 2026)', async () => {
  await seed('branches', [{ branch_id: 'BR-1', branch_name_code: 'Toril' }, { branch_id: 'BR-2', branch_name_code: 'Calinan' }]);
  await seed('employees', [
    { employee_id: 'DPE-0002', full_name: 'Clerk One', primary_branch: 'Toril' }, { employee_id: 'DPE-0003', full_name: 'Clerk Two', primary_branch: 'Calinan' },
    { employee_id: 'DPE-0005', full_name: 'Fin Person' }, { employee_id: 'DPE-0007', full_name: 'Mas Person' },
    { employee_id: 'DPE-0008', full_name: 'Mas Toril', primary_branch: 'Toril', operational_roles: 'MAS', employment_status: 'active' },
    { employee_id: 'DPE-0009', full_name: 'Mas Gone', primary_branch: 'Toril', operational_roles: 'MAS', employment_status: 'resigned' },
    { employee_id: 'DPE-0010', full_name: 'Agent Toril', primary_branch: 'Calinan', operational_roles: 'Collector', employment_status: 'active' },
  ]);
  await seed('employee_branches', [{ assignment_id: 'EBA-10-1', employee_id: 'DPE-0010', branch_id: 'BR-1', mas_duty: false }]);
  await seed('programs', [{ program_id: 'P1', program_code: 'A', program_name: 'Program A', base_pay: 350 }, { program_id: 'P2', program_code: 'B', program_name: 'Program B', base_pay: 500 }]);
  await seed('members', [{ member_id: 'M1', member_number: 'PH-1', surname: 'DELA CRUZ', first_name: 'JUAN' }, { member_id: 'M2', member_number: 'PH-2', surname: 'SANTOS', first_name: 'ANA' }]);
  await seed('member_programs', [
    { enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-1', program_id: 'P1', branch: 'Toril', mas: 'Mas Toril', status: 'Active', account_status: 'Deceased' },
    { enrollment_id: 'E2', member_id: 'M2', member_number: 'PH-2', program_id: 'P2', branch: 'Calinan', mas: 'Mas Toril', status: 'Active' },
  ]);
  const clerk = { userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} };
  const other = { userId: 'U3', employeeId: 'DPE-0003', name: 'Clerk Two', roleNames: ['Entry Clerk'], permissions: {} };
  const finance = { userId: 'U5', employeeId: 'DPE-0005', name: 'Fin Person', roleNames: ['Finance'], permissions: {} };
  const mas = { userId: 'U7', employeeId: 'DPE-0007', name: 'Mas Person', roleNames: ['MAS'], permissions: {} };
  const h = harness(clerk);
  const route = h.load('app/api/deceased-members/route.ts');
  const fileRoute = h.load('app/api/deceased-members/files/route.ts');
  const get = async (query = '') => (await route.GET(new Request(`http://localhost/api/deceased-members${query}`))).json();
  const post = async (body) => (await route.POST(request(body))).json();
  const patch = async (body) => (await route.PATCH(request(body))).json();
  const fileUrl = (id) => `http://localhost/api/deceased-members/files?id=${id}`;
  const attach = async (claimId, name, type, content) => {
    const form = new FormData(); form.append('claimId', claimId); form.append('file', new File([content], name, { type }));
    return (await fileRoute.POST(new Request('http://localhost/api/deceased-members/files', { method: 'POST', body: form }))).json();
  };

  const mine = await get();
  assert.deepEqual([mine.view, mine.canOversee, mine.branches, mine.records], ['mine', false, ['Toril'], []]);
  // Every active employee assigned to the branch, whatever the role or duty (owner, November 28, 2026); not a resigned one.
  assert.deepEqual(mine.mas.Toril.map((item) => item.name), ['Agent Toril', 'Mas Toril'], 'every active employee of the branch, a Collector without MAS duty too');
  assert.deepEqual(mine.programs.map((item) => item.id).sort(), ['P1', 'P2']);
  const choices = await get('?members=1&branch=Toril&mas=mas toril');
  assert.deepEqual(choices.members.map((item) => [item.id, item.name, item.programIds, item.statuses]), [['M1', 'DELA CRUZ, JUAN', ['P1'], ['Deceased']]], 'members of the branch and MAS, whatever the account status');
  assert.match((await get('?members=1&branch=Calinan&mas=Mas Toril')).message, /one of your branches/, 'only their own branches');

  const base = { masEmployeeId: 'DPE-0008', masName: 'Mas Toril', memberId: 'M1', deceasedName: 'DELA CRUZ, JUAN', programId: 'P1', convertedToServices: 'no', nop: '24', totalMonthlyDeposit: '8,400', dateOfDeath: '2026-01-15' };
  assert.match((await post({ ...base, convertedToServices: '' })).message, /Convert to services/);
  assert.match((await post({ ...base, dateOfDeath: '2999-01-01' })).message, /after today/);
  assert.match((await post({ ...base, programId: 'P9' })).message, /program/);
  assert.match((await post({ ...base, requirements: ['Other'] })).message, /other requirement/);
  assert.match((await post({ ...base, convertedToServices: 'yes' })).message, /Choose the service/);
  assert.match((await post({ ...base, dateOfRelease: '2026-01-01' })).message, /before the date of death/);
  const saved = await post({ ...base, requirements: ['Application form', 'Receipts', 'Other', 'Not a requirement'], requirementsOther: 'Affidavit', claims: ['Cash', '10,000'], remarks: 'Released to the son' });
  assert.equal(saved.success, true, saved.message);
  const record = saved.record;
  assert.deepEqual([record.branch, record.masEmployeeId, record.memberId, record.nop, record.totalMonthlyDeposit, record.requirements, record.requirementsOther, record.claims, record.service, record.fullPaymentAmount],
    ['Toril', 'DPE-0008', 'M1', 24, 8400, ['Application form', 'Receipts'], 'Affidavit', ['Cash', '10,000'], '', null], 'checked lists, primary branch by default, no service when not converted');
  assert.match((await post({ ...base, deceasedName: 'dela cruz, juan' })).message, /already encoded/, 'the same person and date of death once');

  const converted = await patch({ action: 'update', id: record.id, ...base, convertedToServices: 'yes', service: 'Other', serviceOther: 'Wooden casket', fullPaymentAmount: '25,000', dateOfRelease: '2026-01-20' });
  assert.deepEqual([converted.record.convertedToServices, converted.record.service, converted.record.serviceOther, converted.record.fullPaymentAmount, converted.record.dateOfRelease, converted.record.requirements], [true, 'Other', 'Wooden casket', 25000, '2026-01-20', []], 'an edit saves the whole form');
  const typed = await post({ ...base, masEmployeeId: '', masName: 'Old Mas', memberId: '', deceasedName: 'REYES, PEDRO', dateOfDeath: '2026-02-01' });
  assert.deepEqual([typed.record.masEmployeeId, typed.record.masName, typed.record.memberId], ['', 'Old Mas', ''], 'a typed MAS and name');

  const pdf = await attach(record.id, 'death-certificate.pdf', 'application/pdf', 'PDF bytes');
  assert.equal(pdf.success, true, pdf.message);
  assert.equal((await attach(record.id, 'photo.jpg', 'image/jpeg', 'JPG bytes')).record.files.length, 2, 'as many files as needed');
  assert.match((await attach(record.id, 'run.exe', 'application/x-msdownload', 'MZ')).message, /cannot be attached/);
  const fileId = pdf.record.files[0].id;
  const opened = await fileRoute.GET(new Request(fileUrl(fileId)));
  assert.deepEqual([opened.status, opened.headers.get('content-type'), await opened.text()], [200, 'application/pdf', 'PDF bytes']);

  h.setUser(other);
  assert.deepEqual((await get()).records, [], 'another clerk sees only their own');
  assert.match((await patch({ action: 'update', id: record.id, ...base })).message, /Only the clerk who encoded/);
  assert.match((await attach(record.id, 'x.pdf', 'application/pdf', 'x')).message, /Only the clerk who encoded/);
  assert.equal((await fileRoute.GET(new Request(fileUrl(fileId)))).status, 404, 'nor opens their files');

  h.setUser(clerk);
  const removedFile = await (await fileRoute.DELETE(request({ id: fileId }))).json();
  assert.equal(removedFile.record.files.length, 1, 'a file taken off the record');
  assert.equal(globalThis.dayongTestStorage.size, 2, 'its stored file stays');
  assert.match((await patch({ action: 'remove', id: typed.record.id, reason: '' })).message, /why/);
  assert.equal((await patch({ action: 'remove', id: typed.record.id, reason: 'Encoded twice' })).record.status, 'Removed');
  assert.deepEqual((await get()).records.map((item) => item.id), [record.id], 'removed records are hidden by default');
  assert.equal((await get('?removed=1')).records.length, 2);
  assert.equal((await patch({ action: 'restore', id: typed.record.id })).record.status, 'Active');

  h.setUser(finance);
  const all = await get();
  assert.deepEqual([all.view, all.canOversee, all.records.length], ['all', true, 2]);
  assert.equal(await (await fileRoute.GET(new Request(fileUrl(removedFile.record.files[0].id)))).text(), 'JPG bytes', 'Finance opens the files');
  assert.match((await patch({ action: 'update', id: record.id, ...base })).message, /Only the clerk who encoded/, 'Finance sees but does not change');

  // Review (owner, November 26, 2026): the member is marked Deceased only when Finance or an Administrator confirms.
  const memberRow = async () => (await query("select status, died_on::text as died_on from members where member_id = 'M1'"))[0];
  assert.deepEqual([record.reviewStatus, (await memberRow()).status], ['Pending', null], 'saved as Pending; the member is not changed yet');
  h.setUser(clerk);
  assert.equal((await route.PATCH(request({ action: 'confirm', id: record.id }))).status, 403, 'a clerk does not confirm');
  h.setUser(finance);
  const confirmed = await patch({ action: 'confirm', id: record.id });
  assert.equal(confirmed.success, true, confirmed.message);
  assert.match(confirmed.message, /now marked Deceased/);
  assert.deepEqual(await memberRow(), { status: 'Deceased', died_on: '2026-01-15' }, 'confirming marks the member Deceased with the date of death');
  assert.deepEqual(await query("select reason, after_json->>'status' as status from record_corrections where module = 'Member status' and record_id = 'M1'"), [{ reason: `Deceased (Deceased Members record ${record.id}, confirmed by Fin Person)`, status: 'Deceased' }]);
  assert.match((await patch({ action: 'confirm', id: record.id })).message, /already confirmed/);
  assert.match((await patch({ action: 'reject', id: typed.record.id })).message, /reason/);
  assert.equal((await patch({ action: 'reject', id: typed.record.id, note: 'Death certificate missing' })).record.reviewStatus, 'Rejected');

  h.setUser(clerk);
  assert.match((await patch({ action: 'remove', id: record.id, reason: 'Mistake' })).message, /confirmed/, 'a confirmed record is not removed by the clerk');
  assert.match((await patch({ action: 'update', id: record.id, ...base, dateOfDeath: '2026-01-14' })).message, /date of death stay/);
  const later = await patch({ action: 'update', id: record.id, ...base, claims: ['Flower'], dateOfRelease: '2026-01-22' });
  assert.deepEqual([later.record.reviewStatus, later.record.claims], ['Confirmed', ['Flower']], 'other fields still change and it stays confirmed');
  const fixed = await patch({ action: 'update', id: typed.record.id, ...base, masEmployeeId: '', masName: 'Old Mas', memberId: '', deceasedName: 'REYES, PEDRO', dateOfDeath: '2026-02-01', requirements: ['Certified true copy of death certificate'] });
  assert.equal(fixed.record.reviewStatus, 'Pending', 'a fixed rejected record goes back for confirmation');

  h.setUser(finance);
  assert.match((await patch({ action: 'confirm', id: typed.record.id })).message, /no member status was changed/, 'a typed name changes no member');
  assert.match((await patch({ action: 'reopen', id: record.id })).message, /reason/);
  const reopened = await patch({ action: 'reopen', id: record.id, note: 'Wrong member' });
  assert.equal(reopened.record.reviewStatus, 'Pending');
  assert.deepEqual(await memberRow(), { status: 'Active', died_on: null }, 'reopening puts the member status back');

  h.setUser(mas);
  assert.equal((await route.GET(new Request('http://localhost/api/deceased-members'))).status, 403, 'a MAS has no Deceased Members');
  assert.equal((await route.POST(request(base))).status, 403);
});

test('Deceased Members: a beneficiary who died on the member\'s program leaves the member Active and ends only that account (December 5, 2026)', async () => {
  await seed('branches', [{ branch_id: 'BR-1', branch_name_code: 'Toril' }]);
  await seed('employees', [
    { employee_id: 'DPE-0002', full_name: 'Clerk One', primary_branch: 'Toril' }, { employee_id: 'DPE-0005', full_name: 'Fin Person' },
    { employee_id: 'DPE-0008', full_name: 'Mas Toril', primary_branch: 'Toril', operational_roles: 'MAS', employment_status: 'active' },
  ]);
  await seed('programs', [{ program_id: 'P1', program_code: 'A', program_name: 'Program A', base_pay: 350 }, { program_id: 'P2', program_code: 'B', program_name: 'Program B', base_pay: 500 }]);
  await seed('members', [{ member_id: 'M1', member_number: 'PH-1', surname: 'SANTOS', first_name: 'MARIA', status: 'Active' }]);
  await seed('member_programs', [
    { enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-1', program_id: 'P1', branch: 'Toril', mas: 'Mas Toril', status: 'Active' },
    { enrollment_id: 'E2', member_id: 'M1', member_number: 'PH-1', program_id: 'P2', branch: 'Toril', mas: 'Mas Toril', status: 'Active' },
  ]);
  const clerk = { userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} };
  const finance = { userId: 'U5', employeeId: 'DPE-0005', name: 'Fin Person', roleNames: ['Finance'], permissions: {} };
  const h = harness(clerk);
  const route = h.load('app/api/deceased-members/route.ts');
  const post = async (body) => (await route.POST(request(body))).json();
  const patch = async (body) => (await route.PATCH(request(body))).json();
  const base = { deceasedIs: 'Beneficiary', masEmployeeId: 'DPE-0008', masName: 'Mas Toril', memberId: 'M1', memberName: 'SANTOS, MARIA', deceasedName: 'SANTOS, PEDRO', beneficiaryRelationship: 'Son', programId: 'P1', convertedToServices: 'no', dateOfDeath: '2026-11-20' };
  assert.match((await post({ ...base, beneficiaryRelationship: '' })).message, /who the beneficiary was/);
  assert.match((await post({ ...base, memberName: '' })).message, /Choose the member/);
  assert.match((await post({ ...base, deceasedName: 'SANTOS, MARIA' })).message, /same name/);
  const saved = await post(base);
  assert.equal(saved.success, true, saved.message);
  assert.deepEqual([saved.record.deceasedIs, saved.record.memberName, saved.record.beneficiaryRelationship, saved.record.deceasedName], ['Beneficiary', 'SANTOS, MARIA', 'Son', 'SANTOS, PEDRO']);

  const accounts = async () => (await query("select enrollment_id, status, deactivated_on is not null as ended from member_programs order by enrollment_id")).map((row) => [row.enrollment_id, row.status, row.ended]);
  const memberStatus = async () => (await query("select status, died_on from members where member_id = 'M1'"))[0];
  // An entry still waiting on a remittance holds the confirmation back.
  await seed('collections', [{ collection_id: 'C1', collection_batch_id: 'CBT-1', enrollment_id: 'E1', member_id: 'M1', member_number: 'PH-1', program_id: 'P1', amount_collected: 350, status: 'Posted', remittance_status: 'Outstanding' }]);
  h.setUser(finance);
  assert.match((await patch({ action: 'confirm', id: saved.record.id })).message, /waiting on a remittance/);
  await query("update collections set remittance_status = 'Remitted' where collection_id = 'C1'");
  const confirmed = await patch({ action: 'confirm', id: saved.record.id });
  assert.equal(confirmed.success, true, confirmed.message);
  assert.match(confirmed.message, /not marked Deceased.*account \(E1\) is ended/);
  assert.deepEqual(await memberStatus(), { status: 'Active', died_on: null }, 'the member stays Active');
  assert.deepEqual(await accounts(), [['E1', 'Deactivated', true], ['E2', 'Active', false]], 'only the account of the program used ends');
  assert.equal(confirmed.record.accountEnrollmentId, 'E1');
  assert.deepEqual(await query("select reason, after_json->>'status' as status from record_corrections where module = 'Program account status' and record_id = 'E1'"), [{ reason: `Used for the deceased beneficiary SANTOS, PEDRO (Deceased Members record ${saved.record.id}, confirmed by Fin Person)`, status: 'Deactivated' }]);

  h.setUser(clerk);
  assert.match((await patch({ action: 'update', id: saved.record.id, ...base, deceasedIs: 'Member', deceasedName: 'SANTOS, MARIA' })).message, /who died/, 'a confirmed record keeps who died');

  h.setUser(finance);
  const reopened = await patch({ action: 'reopen', id: saved.record.id, note: 'Wrong program' });
  assert.match(reopened.message, /open again/);
  assert.deepEqual(await accounts(), [['E1', 'Active', false], ['E2', 'Active', false]], 'reopening opens the account again');
  assert.equal(reopened.record.accountEnrollmentId, '');

  // A typed member: no account ends.
  h.setUser(clerk);
  const typed = await post({ ...base, memberId: '', memberName: 'REYES, ANA', deceasedName: 'REYES, JOSE', dateOfDeath: '2026-11-21' });
  h.setUser(finance);
  assert.match((await patch({ action: 'confirm', id: typed.record.id })).message, /typed, not picked, so no account was ended/);
  assert.deepEqual(await accounts(), [['E1', 'Active', false], ['E2', 'Active', false]]);
});

test('Deceased Members: the full payment for services goes to the Entry Clerk report the day it is recorded, cash or by bank (December 4, 2026)', async () => {
  await seed('branches', [{ branch_id: 'BR-1', branch_name_code: 'Toril' }]);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Clerk One', primary_branch: 'Toril' }, { employee_id: 'DPE-0008', full_name: 'Mas Toril', primary_branch: 'Toril', operational_roles: 'MAS', employment_status: 'active' }]);
  await seed('programs', [{ program_id: 'P1', program_code: 'A', program_name: 'Program A', base_pay: 350 }]);
  const clerk = { userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} };
  const h = harness(clerk);
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
  await h.sync();
  const route = h.load('app/api/deceased-members/route.ts');
  const post = async (body) => (await route.POST(request(body))).json();
  const patch = async (body) => (await route.PATCH(request(body))).json();
  const today = h.load('lib/manila-date.ts').manilaToday();
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const cashOf = async () => (await buildClerkReport('daily', today, { employeeId: 'DPE-0002', name: 'Clerk One', branch: 'Toril' }, 'Toril')).cash;
  const deposits = () => query("select amount::float8 as amount, non_cash, transfer_type, status, remarks from bank_deposits order by deposit_id");
  const base = { masEmployeeId: 'DPE-0008', masName: 'Mas Toril', deceasedName: 'DELA CRUZ, JUAN', programId: 'P1', dateOfDeath: '2026-11-30', convertedToServices: 'yes', service: 'Full glass' };

  assert.equal((await route.GET(new Request('http://localhost/api/deceased-members'))).status, 200);
  const choices = await (await route.GET(new Request('http://localhost/api/deceased-members'))).json();
  assert.deepEqual(choices.paymentMethods, ['GCash'], 'Paid by lists the active bank and e-wallet methods');
  const before = await cashOf();
  const saved = await post({ ...base, fullPaymentAmount: '25,000' });
  assert.equal(saved.success, true, saved.message);
  assert.match(saved.message, /in your report for .* as cash received/);
  assert.deepEqual([saved.record.fullPaymentOn, saved.record.fullPaymentPaidBy], [today, ''], 'cash, counted today');
  const cash = await cashOf();
  assert.deepEqual([cash.deceasedFullPayment, cash.totalCashIn - before.totalCashIn, cash.remainingCashOnHand - before.remainingCashOnHand], [25000, 25000, 25000], 'cash received: Total Cash In and the cash on hand go up');
  assert.deepEqual(await deposits(), [], 'a cash full payment has no Bank Deposits record');

  assert.match((await patch({ action: 'update', id: saved.record.id, ...base, fullPaymentAmount: '25000', fullPaymentPaidBy: 'GCash' })).message, /reference no\. of the full payment/);
  const bank = await patch({ action: 'update', id: saved.record.id, ...base, fullPaymentAmount: '24000', fullPaymentPaidBy: 'GCash', fullPaymentReference: '998877' });
  assert.equal(bank.success, true, bank.message);
  const byBank = await cashOf();
  assert.deepEqual([byBank.deceasedFullPayment, byBank.deceasedFullPaymentNonCash, byBank.nonCashNet, byBank.totalCashIn], [0, 24000, 24000, before.totalCashIn], 'by GCash: with the bank receipts, not cash');
  assert.deepEqual((await deposits()).map((item) => [item.amount, item.non_cash, item.transfer_type, item.status]), [[24000, true, 'GCash', 'Posted']], 'its own non-cash Bank Deposits record');
  assert.match((await deposits())[0].remarks, /^Ref 998877 · Deceased Members DEC-/);

  const notConverted = await patch({ action: 'update', id: saved.record.id, ...base, convertedToServices: 'no' });
  assert.deepEqual([notConverted.record.fullPaymentAmount, notConverted.record.fullPaymentOn], [null, ''], 'not converted: no full payment');
  assert.deepEqual((await deposits()).map((item) => item.status), ['Voided'], 'its record is voided');
  assert.equal((await cashOf()).nonCashNet, 0);

  const again = await patch({ action: 'update', id: saved.record.id, ...base, fullPaymentAmount: '20000' });
  assert.equal((await cashOf()).deceasedFullPayment, 20000);
  assert.equal((await patch({ action: 'remove', id: again.record.id, reason: 'Encoded twice' })).success, true);
  assert.equal((await cashOf()).deceasedFullPayment, 0, 'a removed record leaves the report');
  assert.equal((await patch({ action: 'restore', id: again.record.id })).success, true);
  assert.equal((await cashOf()).deceasedFullPayment, 20000, 'restored: back in the report');

  // An approved audit locks the day: the full payment cannot change any more.
  await seed('daily_audits', [{ audit_id: 'AUD-1', report_date: today, employee_id: 'DPE-0002', employee_name: 'Clerk One', status: 'Approved', figures_json: {}, findings: '', result: 'Balanced' }]);
  assert.match((await patch({ action: 'update', id: again.record.id, ...base, fullPaymentAmount: '1' })).message, /approved in the audit and locked/);
  assert.match((await patch({ action: 'remove', id: again.record.id, reason: 'Mistake' })).message, /approved in the audit and locked/);
  assert.equal((await patch({ action: 'update', id: again.record.id, ...base, fullPaymentAmount: '20000', remarks: 'Released' })).success, true, 'other fields still change');

  // Saved before December 4, 2026 (no report day): out of the reports until the backfill gives it one; editing keeps it out.
  await query("update deceased_claims set full_payment_on = null where claim_id = $1", [again.record.id]);
  await query("delete from daily_audits");
  const legacy = await patch({ action: 'update', id: again.record.id, ...base, fullPaymentAmount: '20000', remarks: 'Old record' });
  assert.deepEqual([legacy.record.fullPaymentOn, (await cashOf()).deceasedFullPayment], ['', 0], 'an old record stays out while its amount is the same');
});

test('Deceased Members is in the sidebar for Administrators, Finance and Entry Clerks, kept when their pages were configured before it (November 26, 2026)', () => {
  const { visibleNavigation } = harness().load('lib/navigation.ts');
  const permissions = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const has = (role, rolePages) => visibleNavigation(role, { roleNames: [role], permissions, rolePages }).some((section) => section.items.some((item) => item.href === '/deceased-members'));
  for (const role of ['Administrator', 'Finance', 'Entry Clerk']) assert.ok(has(role), `${role} has Deceased Members`);
  assert.ok(has('Entry Clerk', { 'entry clerk': ['/new-sales'] }), 'kept with configured pages');
  assert.ok(!has('MAS'));
});

test('Incident Reports: an Entry Clerk reports incidents in their branch; Administrators, HR, Finance and IT move them Open, In progress, Resolved (December 4, 2026)', async () => {
  await seed('branches', [{ branch_id: 'BR-1', branch_name_code: 'Toril' }, { branch_id: 'BR-2', branch_name_code: 'Calinan' }]);
  await seed('employees', [
    { employee_id: 'DPE-0002', full_name: 'Clerk One', primary_branch: 'Toril' }, { employee_id: 'DPE-0003', full_name: 'Clerk Two', primary_branch: 'Calinan' },
    { employee_id: 'DPE-0004', full_name: 'Hr Person' }, { employee_id: 'DPE-0005', full_name: 'Fin Person' }, { employee_id: 'DPE-0006', full_name: 'It Person' },
    { employee_id: 'DPE-0007', full_name: 'Mas Person' },
  ]);
  const clerk = { userId: 'U2', employeeId: 'DPE-0002', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} };
  const other = { userId: 'U3', employeeId: 'DPE-0003', name: 'Clerk Two', roleNames: ['Entry Clerk'], permissions: {} };
  const hr = { userId: 'U4', employeeId: 'DPE-0004', name: 'Hr Person', roleNames: ['HR Officer'], permissions: {} };
  const finance = { userId: 'U5', employeeId: 'DPE-0005', name: 'Fin Person', roleNames: ['Finance'], permissions: {} };
  const it = { userId: 'U6', employeeId: 'DPE-0006', name: 'It Person', roleNames: ['IT Clerk'], permissions: {} };
  const mas = { userId: 'U7', employeeId: 'DPE-0007', name: 'Mas Person', roleNames: ['MAS'], permissions: {} };
  const h = harness(clerk);
  const route = h.load('app/api/incident-reports/route.ts');
  const fileRoute = h.load('app/api/incident-reports/files/route.ts');
  const get = async (query = '') => (await route.GET(new Request(`http://localhost/api/incident-reports${query}`))).json();
  const post = async (body) => (await route.POST(request(body))).json();
  const patch = async (body) => (await route.PATCH(request(body))).json();
  const attach = async (reportId, name, type, content) => {
    const form = new FormData(); form.append('reportId', reportId); form.append('file', new File([content], name, { type }));
    return (await fileRoute.POST(new Request('http://localhost/api/incident-reports/files', { method: 'POST', body: form }))).json();
  };
  const counts = async (user) => (await h.load('lib/notifications.ts').getNotificationCounts(user))['/incident-reports'] ?? 0;

  const mine = await get();
  assert.deepEqual([mine.view, mine.canHandle, mine.branches, mine.reports], ['mine', false, ['Toril'], []]);
  const base = { category: 'Broken or damaged equipment', severity: 'Major', title: 'Aircon not cooling', occurredOn: '2026-12-03', occurredTime: '09:30', description: 'The aircon in the office stopped cooling this morning.' };
  assert.match((await post({ ...base, category: '' })).message, /kind of incident/);
  assert.match((await post({ ...base, category: 'Other' })).message, /Type what kind/);
  assert.match((await post({ ...base, severity: 'Huge' })).message, /Minor, Major or Urgent/);
  assert.match((await post({ ...base, title: 'AC' })).message, /short title/);
  assert.match((await post({ ...base, occurredOn: '2999-01-01' })).message, /after today/);
  assert.match((await post({ ...base, occurredTime: '25:00' })).message, /valid time/);
  assert.match((await post({ ...base, description: 'Broken' })).message, /what happened/);
  assert.match((await post({ ...base, branch: 'Calinan' })).message, /one of your branches/, 'only their own branches');
  const sent = await post({ ...base, location: 'Counter', estimatedCost: '3,500', peopleInvolved: 'Clerk One' });
  assert.equal(sent.success, true, sent.message);
  const report = sent.report;
  assert.deepEqual([report.branch, report.progress, report.severity, report.estimatedCost, report.location, report.unseenUpdate], ['Toril', 'Open', 'Major', 3500, 'Counter', false], 'primary branch by default, Open');
  const typed = await post({ ...base, category: 'Other', categoryOther: 'Rats in the storage', severity: 'Minor', title: 'Rats in storage room' });
  assert.equal(typed.report.categoryOther, 'Rats in the storage');

  const photo = await attach(report.id, 'aircon.jpg', 'image/jpeg', 'JPG bytes');
  assert.equal(photo.success, true, photo.message);
  assert.match((await attach(report.id, 'run.exe', 'application/x-msdownload', 'MZ')).message, /cannot be attached/);
  const edited = await patch({ action: 'update', id: report.id, ...base, severity: 'Urgent' });
  assert.equal(edited.report.severity, 'Urgent', 'Open: the clerk changes the details');

  h.setUser(other);
  assert.deepEqual((await get()).reports, [], 'another clerk sees only their own');
  assert.match((await patch({ action: 'update', id: report.id, ...base })).message, /Only the clerk who filed/);
  assert.match((await patch({ action: 'note', id: report.id, note: 'Hello' })).message, /Only the clerk who filed/);
  assert.equal((await fileRoute.GET(new Request(`http://localhost/api/incident-reports/files?id=${photo.report.files[0].id}`))).status, 404, 'nor opens their files');
  assert.equal((await route.PATCH(request({ action: 'start', id: report.id }))).status, 403, 'a clerk does not move a report');

  for (const handler of [hr, finance, it]) {
    h.setUser(handler);
    const all = await get();
    assert.deepEqual([all.view, all.canHandle, all.reports.length], ['all', true, 2], `${handler.roleNames[0]} sees every report`);
    assert.equal(await counts(handler), 2, `${handler.roleNames[0]}: two reports still Open in the sidebar`);
  }
  const opened = await fileRoute.GET(new Request(`http://localhost/api/incident-reports/files?id=${photo.report.files[0].id}`));
  assert.equal(await opened.text(), 'JPG bytes', 'a handler opens the files');
  assert.match((await patch({ action: 'update', id: report.id, ...base })).message, /Only the clerk who filed/, 'a handler does not change the details');

  h.setUser(hr);
  const started = await patch({ action: 'start', id: report.id, note: 'Technician coming Friday' });
  assert.equal(started.success, true, started.message);
  assert.deepEqual([started.report.progress, started.report.handledBy, started.report.notes.map((note) => [note.progressTo, note.body, note.byHandler])], ['In progress', 'Hr Person', [['In progress', 'Technician coming Friday', true]]]);
  assert.match((await patch({ action: 'start', id: report.id })).message, /already in progress/);
  assert.equal(await counts(hr), 1, 'a started report no longer counts as Open');

  h.setUser(clerk);
  assert.equal(await counts(clerk), 1, 'the clerk sees one report updated');
  assert.equal((await get()).reports.find((item) => item.id === report.id).unseenUpdate, true);
  assert.equal((await patch({ action: 'seen', id: report.id })).success, true);
  assert.equal(await counts(clerk), 0, 'opened: seen');
  assert.match((await patch({ action: 'update', id: report.id, ...base })).message, /already in progress/, 'details stay once started');
  assert.match((await patch({ action: 'remove', id: report.id, reason: 'Mistake' })).message, /already in progress/);
  assert.match((await patch({ action: 'note', id: report.id, note: '' })).message, /Type the note/);
  const followUp = await patch({ action: 'note', id: report.id, note: 'Still warm today' });
  assert.deepEqual(followUp.report.notes.map((note) => [note.body, note.byHandler]).at(-1), ['Still warm today', false]);
  assert.equal(await counts(clerk), 0, "the clerk's own note is no update for them");

  h.setUser(it);
  const receipt = await attach(report.id, 'repair-receipt.pdf', 'application/pdf', 'PDF bytes');
  assert.equal(receipt.report.files.length, 2, 'a handler attaches a file too');
  assert.match((await patch({ action: 'resolve', id: report.id, note: '' })).message, /what was done/);
  const resolved = await patch({ action: 'resolve', id: report.id, note: 'Compressor replaced' });
  assert.deepEqual([resolved.report.progress, resolved.report.resolution, resolved.report.handledBy], ['Resolved', 'Compressor replaced', 'It Person']);
  assert.match((await patch({ action: 'reopen', id: report.id })).message, /reason/);
  const reopened = await patch({ action: 'reopen', id: report.id, note: 'Clerk says still warm' });
  assert.deepEqual([reopened.report.progress, reopened.report.resolution], ['In progress', '']);
  assert.match((await patch({ action: 'reopen', id: report.id, note: 'again' })).message, /Only a resolved report/);
  assert.equal((await patch({ action: 'resolve', id: typed.report.id, note: 'Pest control came' })).report.progress, 'Resolved', 'an Open report is resolved directly');

  h.setUser(clerk);
  assert.equal(await counts(clerk), 2, 'both reports updated by handlers');
  const clerkFiles = (await get()).reports.find((item) => item.id === report.id).files;
  const itsReceipt = clerkFiles.find((file) => file.name === 'repair-receipt.pdf');
  assert.match((await (await fileRoute.DELETE(request({ id: itsReceipt.id }))).json()).message, /whoever attached/, 'only whoever attached a file removes it');
  assert.equal((await (await fileRoute.DELETE(request({ id: photo.report.files[0].id }))).json()).report.files.length, 1);
  assert.equal(globalThis.dayongTestStorage.size, 2, 'the stored file stays');
  const third = await post({ ...base, title: 'Filed twice by mistake' });
  assert.match((await patch({ action: 'remove', id: third.report.id, reason: '' })).message, /why/);
  assert.equal((await patch({ action: 'remove', id: third.report.id, reason: 'Filed twice' })).report.status, 'Removed');
  assert.equal((await get()).reports.length, 2, 'removed reports are hidden by default');
  assert.equal((await get('?removed=1')).reports.length, 3);
  h.setUser(finance);
  assert.match((await patch({ action: 'start', id: third.report.id })).message, /removed by the clerk/);
  h.setUser(clerk);
  assert.equal((await patch({ action: 'restore', id: third.report.id })).report.status, 'Active');

  h.setUser(mas);
  assert.equal((await route.GET(new Request('http://localhost/api/incident-reports'))).status, 403, 'a MAS has no Incident Reports');
  assert.equal((await route.POST(request(base))).status, 403);
});

test('Fidelity Bond summary by year: old-system years, this system by year, withdrawn with its percentage, remaining (December 4, 2026)', () => {
  const { fidelitySummary, yearColumns, OLD_YEARS } = harness().load('lib/fidelity-summary.ts');
  const accounts = [
    { masEmployeeId: 'E1', masName: 'Alacre, Annie', employmentStatus: 'active' },
    { masEmployeeId: 'E2', masName: 'Abenoja, Jessica', employmentStatus: 'active' },
    { masEmployeeId: 'E3', masName: 'Alburo, Merafe', employmentStatus: 'resigned' },
    { masEmployeeId: 'E4', masName: 'No Fidelity', employmentStatus: 'active' },
  ];
  const tx = (id, fields) => ({ masEmployeeId: id, status: 'Approved', direction: 'in', type: 'Contribution', date: '2026-11-10', remarks: '', ...fields });
  const rows = fidelitySummary(accounts, [
    tx('E1', { type: 'Opening Balance (old system)', date: '2026-09-30', amount: 16782.6, yearAmounts: { 2024: 1579, 2025: 7704.8, 2026: 7498.8 } }),
    tx('E1', { type: 'Withdrawal (old system)', date: '2026-09-30', direction: 'out', status: 'Released', amount: 4333.9, remarks: 'Withdrawn in the old system (50%), sheet row 3.' }),
    tx('E1', { amount: 100 }),
    tx('E1', { amount: 50, status: 'Pending Approval' }),
    tx('E1', { type: 'Manual Addition', date: '2027-01-05', amount: 20 }),
    // An opening balance whose years were not saved, and one whose years do not add up: shown apart, not guessed.
    tx('E2', { type: 'Opening Balance (old system)', date: '2026-09-30', amount: 21237.1 }),
    tx('E3', { type: 'Opening Balance (old system)', date: '2026-09-30', amount: 4808.5, yearAmounts: { '2022-2023': 1327, 2024: 1920, 2025: 1497.1, 2026: 64.4 } }),
    tx('E3', { type: 'Base Withdrawal', direction: 'out', status: 'Released', amount: 2346.55, remarks: '50% of ₱4,693.10' }),
    tx('E3', { amount: 10, date: '2023-05-01' }),
  ]);
  assert.deepEqual(rows.map((row) => row.masName), ['Abenoja, Jessica', 'Alacre, Annie', 'Alburo, Merafe'], 'by name; nobody without Fidelity');
  const [abenoja, alacre, alburo] = rows;
  assert.deepEqual(alacre.years, { 2024: 1579, 2025: 7704.8, 2026: 7598.8, 2027: 20 }, "old-system years, then this system's approved Fidelity by its year; pending left out");
  assert.deepEqual([alacre.total, alacre.withdrawnLabel, alacre.withdrawn, alacre.remaining, alacre.status], [16902.6, '50%', 4333.9, 12568.7, 'Active']);
  assert.deepEqual([abenoja.years, abenoja.unsplit, abenoja.total, abenoja.withdrawnLabel, abenoja.remaining], [{}, 21237.1, 21237.1, '', 21237.1], 'years not kept: shown apart');
  assert.deepEqual([alburo.years[OLD_YEARS], alburo.total, alburo.withdrawnLabel, alburo.remaining, alburo.status], [1337, 4818.5, '50%', 2471.95, 'Resigned'], '2023 and before go to 2022-2023');
  assert.deepEqual(yearColumns(rows, 2026), ['2022-2023', '2024', '2025', '2026', '2027'], 'a column for each year up to the latest');
  assert.deepEqual(fidelitySummary([accounts[0]], [tx('E1', { type: 'Opening Balance (old system)', amount: 100, yearAmounts: { 2024: 60 } })])[0].unsplit, 100, 'years that do not add up are not used');
});

test('Salary deduction: a DTO batch paid from the employee salary is not cash in the clerk report, needs no reference, makes no Bank Deposits record, and Finance approves its slip (December 4, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/account-rules.ts');
  const today = rules.todayInManila(), month = today.slice(0, 7);
  const next = rules.monthName(rules.monthIndex(month) + 1);
  h.rows.Employees = [[], ['DPE-0001', '=encoder', 'BR-1', 'Entry Clerk', 'active'], ['DPE-0005', 'Fin Person', 'BR-1', 'Finance', 'active'], ['MAS-2', 'MAS-2', 'BR-1', 'MAS', 'active']];
  h.rows['Employee Branches'] = [[], ['EBA-MAS-2', 'MAS-2', 'BR-1', 'both']];
  h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active'], ['PMT-SALARY-DEDUCTION', 'Salary deduction', false, false, 'active']];
  await seedAccount({ doi: month + '-01' });
  await seed('employees', [{ employee_id: 'DPE-0001', full_name: '=encoder' }]);
  await seedConfirmedCount();
  const entry = { memberNumber: 'PH-1', programId: 'DP-1', monthFrom: next, monthTo: next, amountCollected: 350, nopFrom: 2, nopTo: 2, orNumber: '3001 C', orDate: today };
  const batch = { dto: true, branch: 'BR-1', mas: '', accountableEmployeeId: '', dateRemitted: today, collectedBy: 'DTO', paymentMethod: 'Salary deduction', controlTotal: 350, collections: [entry] };
  const route = h.load('app/api/collections/route.ts');
  const notDto = await route.POST(request({ ...batch, dto: false, collectedBy: 'MAS', mas: 'MAS-2', accountableEmployeeId: 'MAS-2' }));
  const refusedBody = await notDto.json();
  assert.match(refusedBody.message ?? refusedBody.error ?? '', /Salary deduction is for a DTO batch/, 'only on a DTO batch');
  globalThis.dayongClearingNotRequired = false;
  try {
    const saved = await route.POST(request(batch));
    const body = await saved.json();
    assert.equal(saved.status, 201, JSON.stringify(body));
  } finally { globalThis.dayongClearingNotRequired = true; }
  const [row] = await query("select collection_id, remittance_method, payment_reference from collections");
  assert.deepEqual([row.remittance_method, row.payment_reference ?? ''], ['Salary deduction', ''], 'no reference needed');
  assert.equal(await count('bank_deposits'), 0, 'no Bank Deposits record');
  const { cash } = await h.load('lib/clerk-report.ts').buildClerkReport('daily', today, { employeeId: 'DPE-0001', name: '=encoder', branch: 'BR-1' });
  assert.deepEqual([cash.collectionNet, cash.salaryDeduction, cash.nonCashNet, cash.totalCashIn - cash.cashBeg], [0, 350, 350, 0], 'not cash: out of the cash on hand, shown as salary deduction');

  // Finance approves the slip paid by salary deduction, not a cash slip.
  // No receipt photo needed: Finance checks it against the payroll deduction, so it goes for approval when saved.
  const slip = await lastSlip();
  assert.equal(slip?.status, 'Pending Approval', 'sent for approval without a photo');
  const finance = { userId: 'U5', employeeId: 'DPE-0005', name: 'Fin Person', roleNames: ['Finance'], permissions: {} };
  h.setUser(finance);
  const remittances = h.load('app/api/remittances/route.ts');
  const dashboard = await (await remittances.GET(new Request('http://localhost/api/remittances'))).json();
  assert.deepEqual([dashboard.canApprove, dashboard.canApproveSalary], [false, true]);
  await seed('remittances', [{ remittance_id: 'REM-CASH', branch: 'BR-1', status: 'Pending Approval', remittance_type: 'Collections', total_remittance: 100, gross_collection: 100, difference: 0 }]);
  const refused = await (await remittances.PATCH(request({ decision: 'approve', remittanceId: 'REM-CASH' }))).json();
  assert.match(refused.error ?? '', /only remittances paid by salary deduction/, 'a cash slip stays with the approvers');
  const approved = await remittances.PATCH(request({ decision: 'approve', remittanceId: slip.id }));
  const result = await approved.json();
  assert.equal(approved.status, 200, JSON.stringify(result));
  assert.equal((await slipOf(slip.id)).status, 'Approved');
  h.setUser({ userId: 'U7', employeeId: 'DPE-0007', name: 'Mas', roleNames: ['MAS'], permissions: {} });
  assert.equal((await remittances.PATCH(request({ decision: 'approve', remittanceId: slip.id }))).status, 403, 'nobody else');

  // Kept out of the other method lists: Mark remitted, pending cash, the Deceased Members full payment.
  const { activeHandoverMethods } = h.load('lib/mas-handover.ts');
  assert.ok(!(await activeHandoverMethods()).some((item) => item.name === 'Salary deduction'));
  assert.deepEqual(await h.load('lib/deceased-members.ts').fullPaymentMethods(), ['GCash']);
});

test('Incident Reports is in the sidebar for Entry Clerks, Administrators, HR, Finance and IT, kept when their pages were configured before it (December 4, 2026)', () => {
  const { visibleNavigation } = harness().load('lib/navigation.ts');
  const permissions = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const has = (role, rolePages) => visibleNavigation(role, { roleNames: [role], permissions, rolePages }).some((section) => section.items.some((item) => item.href === '/incident-reports'));
  for (const role of ['Administrator', 'Finance', 'Finance-Auditor', 'Entry Clerk', 'HR Officer', 'IT Clerk']) assert.ok(has(role), `${role} has Incident Reports`);
  assert.ok(has('Entry Clerk', { 'entry clerk': ['/new-sales'] }), 'kept with configured pages');
  assert.ok(has('HR Officer', { 'hr officer': ['/employees'] }));
  assert.ok(!has('MAS'));
  assert.ok(!has('CEO'));
});

test('Inventory has its own sidebar section for Administrators, Finance and Entry Clerks, kept when their pages were configured before it (November 26, 2026)', () => {
  const { visibleNavigation } = harness().load('lib/navigation.ts');
  const permissions = { manageUsers: false, manageAttendance: false, viewAttendanceReports: false };
  const context = (roleNames, rolePages) => ({ roleNames, permissions, rolePages });
  const sections = (role, rolePages) => visibleNavigation(role, context([role], rolePages));
  for (const role of ["Administrator", "Finance", "Entry Clerk"]) assert.ok(sections(role).some((section) => section.title === "Inventory" && section.items[0].href === "/inventory"), `${role} has the Inventory section`);
  assert.ok(sections("Entry Clerk", { "entry clerk": ["/new-sales"] }).some((section) => section.title === "Inventory"), "kept in the menu with configured pages");
  assert.ok(!sections("MAS").some((section) => section.title === "Inventory"));
});

test('handover rules: method lines, cash from the pieces, merging, how the batches are saved (owner, November 28, 2026)', () => {
  const rules = harness().load('lib/handover-rules.ts');
  const methods = [{ name: 'Cash', isCash: true, requiresReference: false }, { name: 'GCash', isCash: false, requiresReference: true }];
  const clean = rules.cleanHandoverLines([{ method: 'cash', counts: { 1000: '2', 500: '2' } }, { method: 'GCash', amount: '2220', reference: '1234567' }], methods);
  assert.equal(clean.problem, '');
  assert.deepEqual(clean.lines, [{ method: 'Cash', cash: true, amount: 3000, reference: '', counts: { 500: 2, 1000: 2 } }, { method: 'GCash', cash: false, amount: 2220, reference: '1234567' }]);
  assert.equal(rules.handoverReceived(clean.lines), 5220);
  assert.equal(rules.handoverCash(clean.lines), 3000);
  assert.equal(rules.handoverText(clean.lines), 'Cash ₱3,000.00 (₱1,000×2, ₱500×2) · GCash ₱2,220.00 ref 1234567');
  assert.match(rules.cleanHandoverLines([], methods).problem, /Choose how the MAS remitted/);
  assert.match(rules.cleanHandoverLines([{ method: 'Cash', counts: {} }], methods).problem, /Count the cash/);
  assert.match(rules.cleanHandoverLines([{ method: 'Cash', amount: 500, counts: {} }], methods).problem, /Count the cash/, 'a typed cash amount is not taken');
  assert.match(rules.cleanHandoverLines([{ method: 'GCash', amount: 100, reference: '' }], methods).problem, /GCash reference no/);
  assert.match(rules.cleanHandoverLines([{ method: 'GCash', amount: 0, reference: '1234567' }], methods).problem, /Enter the GCash amount/);
  assert.match(rules.cleanHandoverLines([{ method: 'Bank' }], methods).problem, /not an active remittance method/);
  // Several transfers by one method (December 1, 2026): each on its own line with its own reference no.
  const twice = rules.cleanHandoverLines([{ method: 'GCash', amount: 1, reference: '1234567' }, { method: 'gcash', amount: 2, reference: '7654321' }], methods);
  assert.equal(twice.problem, '');
  assert.deepEqual(twice.lines.map((line) => [line.method, line.amount, line.reference]), [['GCash', 1, '1234567'], ['GCash', 2, '7654321']]);
  assert.match(rules.cleanHandoverLines([{ method: 'GCash', amount: 1, reference: '1234567' }, { method: 'GCash', amount: 2, reference: '1234567' }], methods).problem, /Reference no\. 1234567 is on two lines/);
  assert.match(rules.cleanHandoverLines([{ method: 'Cash', counts: { 100: 1 } }, { method: 'Cash', counts: { 100: 1 } }], methods).problem, /Only one cash line/);
  assert.match(rules.cleanHandoverLines(Array.from({ length: 13 }, (_, at) => ({ method: 'GCash', amount: 1, reference: `100000${at}` })), methods).problem, /12 lines at most/);
  // Cash in it, or two methods: saved as cash (the bank part goes to Bank Deposits); one bank method alone: that method,
  // with every reference when it was paid in several transfers (while they fit the reference no. field).
  assert.deepEqual(rules.handoverBatchMethod(clean.lines), { method: 'Cash', reference: '', cash: true });
  assert.deepEqual(rules.handoverBatchMethod([clean.lines[1]]), { method: 'GCash', reference: '1234567', cash: false });
  assert.deepEqual(rules.handoverBatchMethod(twice.lines), { method: 'GCash', reference: '1234567 / 7654321', cash: false });
  assert.equal(rules.handoverBatchMethod([...twice.lines, { method: 'Bank', cash: false, amount: 1, reference: '5555555' }]).cash, true, 'two methods: as cash');
  assert.equal(rules.handoverBatchMethod(Array.from({ length: 12 }, (_, at) => ({ method: 'GCash', cash: false, amount: 1, reference: `REF-0000000${at}` }))).cash, true, 'too many references for the field: as cash');
  // Part of the earlier handover: the same method adds up, cash pieces too.
  const merged = rules.mergeHandoverLines(clean.lines, [{ method: 'Cash', cash: true, amount: 200, reference: '', counts: { 100: 2, 500: 0 } }]);
  assert.deepEqual(merged[0], { method: 'Cash', cash: true, amount: 3200, reference: '', counts: { 500: 2, 1000: 2, 100: 2 } });
  assert.equal(clean.lines[0].amount, 3000, 'the earlier lines are not changed');
  const controls = harness().load('lib/entry-controls.ts');
  assert.equal(controls.varianceSource(rules.handoverVarianceNote('CLR-1', clean.lines, 5230, 'New Sales + Collections', '')), 'Handover count');
  assert.equal(rules.handoverCountOn('2026-11-30'), false);
  assert.equal(rules.handoverCountOn('2026-12-01'), true);
});

test('Mark remitted: only the batches sent on the day of the one pressed start ticked; another day is asked (owner, December 10, 2026)', () => {
  const { handoverDaySplit } = harness().load('lib/handover-rules.ts');
  const batches = [{ id: 'C-DEC9', submittedDay: '2026-12-09' }, { id: 'C-DEC10', submittedDay: '2026-12-10' }, { id: 'S-DEC10', submittedDay: '2026-12-10' }];
  const ids = (list) => list.map((batch) => batch.id);
  const today = handoverDaySplit(batches, 'C-DEC10');
  assert.equal(today.day, '2026-12-10');
  assert.deepEqual(ids(today.sameDay), ['C-DEC10', 'S-DEC10'], 'New Sales of the same day goes with it');
  assert.deepEqual(ids(today.otherDays), ['C-DEC9']);
  const yesterday = handoverDaySplit(batches, 'C-DEC9');
  assert.deepEqual(ids(yesterday.sameDay), ['C-DEC9']);
  assert.deepEqual(ids(yesterday.otherDays), ['C-DEC10', 'S-DEC10']);
  assert.deepEqual(ids(handoverDaySplit(batches).sameDay), ['C-DEC10', 'S-DEC10'], 'without the batch pressed: the latest day');
  assert.deepEqual(ids(handoverDaySplit(batches, 'GONE').otherDays), ['C-DEC9'], 'a batch no longer waiting: the latest day');
  assert.deepEqual(handoverDaySplit([], 'C-1'), { day: '', sameDay: [], otherDays: [] });
});

test('Mark remitted from December 1: one handover with method lines and count, the short worked out once when the last batch is saved (owner, November 28, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }, { employee_id: 'DPE-0003', full_name: 'Clerk Three' }], { skipExisting: true });
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Santos', first_name: 'Ana' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' }]);
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const submissions = 'app/api/collection-submissions/route.ts', handover = 'app/api/mas-handover/route.ts';
  assert.equal((await call(collector, submissions, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' })).status, 201);
  const [batch] = (await call(clerk, submissions, 'GET', '/api/collection-submissions?view=review')).body.submissions;
  const lines = [{ method: 'Cash', counts: { 100: '2' } }, { method: 'GCash', amount: 70, reference: '9876543' }];
  try {
    // Before December 1 the window is not used.
    globalThis.dayongHandoverStart = '2999-01-01';
    assert.match((await call(clerk, handover, 'POST', '/api/mas-handover', { employeeId: 'DPE-0001', branchId: 'BR-1', batchIds: [batch.id], lines, note: 'MAS short' })).body.message, /starts on December 1, 2026/);
    globalThis.dayongHandoverStart = '2000-01-01';
    const options = (await call(clerk, handover, 'GET', '/api/mas-handover?employeeId=DPE-0001&branchId=BR-1')).body;
    assert.equal(options.success, true, JSON.stringify(options));
    assert.deepEqual(options.batches.map((item) => [item.kind, item.id, item.toRemit]), [['Collections', batch.id, 280]]);
    assert.deepEqual(options.methods.map((item) => item.name), ['Cash', 'GCash']);
    // ₱200 cash + ₱70 GCash for ₱280: short by ₱10, which needs a note.
    assert.match((await call(clerk, handover, 'POST', '/api/mas-handover', { employeeId: 'DPE-0001', branchId: 'BR-1', batchIds: [batch.id], lines })).body.message, /Short by ₱10\.00: write a note/);
    const marked = await call(clerk, handover, 'POST', '/api/mas-handover', { employeeId: 'DPE-0001', branchId: 'BR-1', batchIds: [batch.id], lines, note: 'MAS to pay Monday' });
    assert.equal(marked.status, 200, JSON.stringify(marked.body));
    assert.match(marked.body.message, /marked remitted at .* Short by ₱10\.00 for now/);
    const [clearing] = await query('select clearing_id, covers, amount::float8 as amount, handover_lines, handover_note from clearings');
    assert.deepEqual([clearing.covers, clearing.amount, clearing.handover_note], ['Collections', 270, 'MAS to pay Monday']);
    assert.equal(clearing.handover_lines.length, 2);
    assert.deepEqual(await query('select status, clearing_id from collection_submissions'), [{ status: 'Remitted', clearing_id: clearing.clearing_id }]);
    // Marking it again is refused: it is no longer waiting.
    assert.match((await call(clerk, handover, 'POST', '/api/mas-handover', { employeeId: 'DPE-0001', branchId: 'BR-1', batchIds: [batch.id], lines, note: 'again' })).body.message, /no longer waiting/);

    // Saved with no method, cash count or control total: the handover gives them; the short is recorded once, here.
    const [entry] = batch.entries;
    const saved = await call(clerk, 'app/api/collections/route.ts', 'POST', '/api/collections', {
      branch: 'BR-1', mas: 'Col One', accountableEmployeeId: 'DPE-0001', clearingId: clearing.clearing_id, submissionId: batch.id, dateRemitted: today, collectedBy: 'Collector', memberMas: 'Mas Two',
      collections: [{ memberNumber: 'PH-1', programId: 'DP-1', monthFrom: entry.monthFrom, monthTo: entry.monthTo, amountCollected: entry.amount, nopFrom: entry.nopFrom, nopTo: entry.nopTo, orNumber: '12345 B', orDate: entry.orDate }],
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.match(saved.body.message, /Handover count short by ₱10\.00/);
    assert.deepEqual(await query('select remittance_method, remittance_amount::float8 as remit from collections'), [{ remittance_method: 'Cash', remit: 280 }]);
    const [variance] = await query('select control_total::float8 as control, system_total::float8 as system, difference::float8 as difference, note from turnover_variances');
    assert.deepEqual([variance.control, variance.system, variance.difference], [270, 280, -10]);
    assert.match(variance.note, /^Handover CLR-.*: received ₱270\.00 \(Cash ₱200\.00 \(₱100×2\) · GCash ₱70\.00 ref 9876543\) for Collections, expected ₱280\.00: MAS to pay Monday$/);
    // The GCash part came with the batch, not as cash (owner, December 2, 2026): non-cash, linked to the handover, taken
    // out of the cash receipts (not a bank deposit), so cash on hand is the ₱200 counted.
    assert.deepEqual(await query('select amount::float8 as amount, transfer_type, non_cash, mas, handover_clearing_id = $1 as linked from bank_deposits', [clearing.clearing_id]), [{ amount: 70, transfer_type: 'GCash', non_cash: true, mas: 'Col One', linked: true }]);
    const [closed] = await query('select handover_closed_at is not null as closed, handover_variance_id from clearings');
    assert.equal(closed.closed, true);
    assert.equal(closed.handover_variance_id, saved.body.varianceId);
    // A closed handover takes no more batches.
    await assert.rejects(clerk.load('lib/mas-handover.ts').handoverForSave(clearing.clearing_id), /already counted and closed/);
  } finally { delete globalThis.dayongHandoverStart; }
});

test('a short the MAS pays later: approved as owed, collected at Mark remitted or with MAS paid now, in the report of the clerk who received it (owner, December 10, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerkUser = { userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} };
  const clerk = as(clerkUser);
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }, { employee_id: 'DPE-0003', full_name: 'Clerk Three' }], { skipExisting: true });
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const yesterday = new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Santos', first_name: 'Ana' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' }]);
  const asClerk = async (work) => (await clerk.load('lib/encoder-context.ts').withEncoder(async () => Response.json((await work()) ?? null))(request({}))).json();
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  // Yesterday's shorts, encoded by another clerk; the approver keeps the first owed (MAS will pay later).
  const short = (id, difference, remittanceId) => ({ variance_id: id, kind: 'Collections', entry_ids: [`COL-${id}`], branch: 'BR-1', mas: 'Col One', accountable_employee_id: 'DPE-0001', date_remitted: yesterday, control_total: 1000 + difference, system_total: 1000, difference, status: 'Open', remittance_id: remittanceId, encoded_by_employee_id: 'DPE-0009', encoded_by_name: 'Other Clerk', encoded_at: `${yesterday}T03:00:00.000Z` });
  await seed('turnover_variances', [short('TOV-A', -34, 'REM-A'), short('TOV-B', -50, 'REM-B'), short('TOV-C', 20, 'REM-C')]);
  const variance = clerk.load('lib/turnover-variance.ts');
  const db = clerk.load('lib/db.ts');
  await asClerk(() => db.inTransaction((tx) => variance.decideVariance(tx, 'REM-A', 'approve', 'MAS pays tomorrow', 'later')));
  await asClerk(() => db.inTransaction((tx) => variance.decideVariance(tx, 'REM-B', 'approve', 'MAS pays tomorrow', 'later')));
  await asClerk(() => db.inTransaction((tx) => variance.decideVariance(tx, 'REM-C', 'approve', 'an over is not owed', 'later')));
  assert.deepEqual(await query("select variance_id, status, settlement, settled_cash::float8 as cash, settled_on::text as settled_on from turnover_variances order by variance_id"), [
    { variance_id: 'TOV-A', status: 'Resolved', settlement: 'Owed by MAS', cash: 0, settled_on: null },
    { variance_id: 'TOV-B', status: 'Resolved', settlement: 'Owed by MAS', cash: 0, settled_on: null },
    { variance_id: 'TOV-C', status: 'Resolved', settlement: 'No cash', cash: 0, settled_on: today },
  ]);
  const owed = clerk.load('lib/owed-shorts.ts');
  assert.deepEqual((await owed.owedShorts({ branch: 'br-1', masEmployeeId: 'DPE-0001' })).map((item) => [item.id, item.amount]), [['TOV-A', 34], ['TOV-B', 50]]);

  const handover = 'app/api/mas-handover/route.ts', submissions = 'app/api/collection-submissions/route.ts';
  assert.equal((await call(collector, submissions, 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' })).status, 201);
  const [batch] = (await call(clerk, submissions, 'GET', '/api/collection-submissions?view=review')).body.submissions;
  try {
    globalThis.dayongHandoverStart = '2000-01-01';
    // Mark remitted lists the owed shorts; one ticked is in what is expected: ₱280 + ₱34 = ₱314, so no note is asked.
    const options = (await call(clerk, handover, 'GET', '/api/mas-handover?employeeId=DPE-0001&branchId=BR-1')).body;
    assert.deepEqual(options.owed.map((item) => [item.id, item.amount]), [['TOV-A', 34], ['TOV-B', 50]]);
    const lines = [{ method: 'Cash', counts: { 100: '3', 10: '1', 1: '4' } }];
    assert.match((await call(clerk, handover, 'POST', '/api/mas-handover', { employeeId: 'DPE-0001', branchId: 'BR-1', batchIds: [batch.id], owedIds: ['TOV-X'], lines })).body.message, /no longer owed/);
    const marked = await call(clerk, handover, 'POST', '/api/mas-handover', { employeeId: 'DPE-0001', branchId: 'BR-1', batchIds: [batch.id], owedIds: ['TOV-A'], lines });
    assert.equal(marked.status, 200, JSON.stringify(marked.body));
    assert.match(marked.body.message, /short of ₱34\.00 the MAS owed is recorded as paid/);
    const [clearing] = await query('select clearing_id from clearings');
    const [paidA] = await query("select settlement, settled_cash::float8 as cash, settled_on::text as settled_on, settled_by_employee_id as by, settled_method, settled_clearing_id from turnover_variances where variance_id = 'TOV-A'");
    assert.deepEqual(paidA, { settlement: 'Paid by MAS', cash: 34, settled_on: today, by: 'DPE-0003', settled_method: null, settled_clearing_id: clearing.clearing_id });
    // Saved: the ₱34 is in what the handover received, so it is not an over.
    const [entry] = batch.entries;
    const saved = await call(clerk, 'app/api/collections/route.ts', 'POST', '/api/collections', {
      branch: 'BR-1', mas: 'Col One', accountableEmployeeId: 'DPE-0001', clearingId: clearing.clearing_id, submissionId: batch.id, dateRemitted: today, collectedBy: 'Collector', memberMas: 'Mas Two',
      collections: [{ memberNumber: 'PH-1', programId: 'DP-1', monthFrom: entry.monthFrom, monthTo: entry.monthTo, amountCollected: entry.amount, nopFrom: entry.nopFrom, nopTo: entry.nopTo, orNumber: '12345 B', orDate: entry.orDate }],
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.equal((await query("select count(*)::int as n from turnover_variances"))[0].n, 3, 'no handover short or over');
  } finally { delete globalThis.dayongHandoverStart; }

  // MAS paid now on the report: GCash needs its reference no.; with the bank receipts, plus its own non-cash record.
  await assert.rejects(() => asClerk(() => owed.payOwedShort(clerkUser, { varianceId: 'TOV-B', method: 'GCash', reference: '' })), /reference/i);
  const paidB = await asClerk(() => owed.payOwedShort(clerkUser, { varianceId: 'TOV-B', method: 'GCash', reference: '5551234' }));
  assert.equal(paidB.amount, 50, JSON.stringify(paidB));
  assert.deepEqual(await query("select amount::float8 as amount, non_cash, transfer_type from bank_deposits where remarks like '%TOV-B%'"), [{ amount: 50, non_cash: true, transfer_type: 'GCash' }]);
  await assert.rejects(() => asClerk(() => owed.payOwedShort(clerkUser, { varianceId: 'TOV-B' })), /already paid/);
  assert.deepEqual(await owed.owedShorts({ branch: 'BR-1' }), [], 'nothing owed any more');

  // In the report of the clerk who received it, today: ₱34 cash (Turnover settled), ₱50 GCash with the bank receipts.
  const turnover = await variance.clerkTurnover('DPE-0003', today, today);
  assert.deepEqual([turnover.settledCash, turnover.settledNonCash], [34, 50]);
  assert.deepEqual([(await variance.clerkTurnover('DPE-0009', today, today)).settledCash, (await variance.clerkTurnover('DPE-0009', yesterday, yesterday)).shortOver], [0, -64], 'the clerk who encoded them keeps the shorts and the over of their day, not the cash paid later');
  // An approval undone after the short was paid later leaves it paid.
  await asClerk(() => db.inTransaction((tx) => variance.reopenVariance(tx, 'REM-B')));
  assert.equal((await query("select settlement from turnover_variances where variance_id = 'TOV-B'"))[0].settlement, 'Paid by MAS');
});

test('Mark remitted on either page lists both kinds; a batch marked later as part of the earlier handover keeps its time, and the short waits for the last batch (owner, November 28, 2026)', async () => {
  const as = (user) => {
    const h = harness(user);
    h.rows.Branches = [[], ['BR-1', 'BR-1', '', '', '', '', '', '', '', '', '', '', 'active']];
    h.rows.Employees = [[], ['DPE-0001', 'Col One', 'BR-1', 'Collector', 'active'], ['DPE-0002', 'Mas Two', 'BR-1', 'MAS', 'active'], ['DPE-0003', 'Clerk Three', 'BR-1', 'Entry Clerk', 'active']];
    h.rows['Employee Branches'] = [[], ['EBA-1', 'DPE-0001', 'BR-1'], ['EBA-2', 'DPE-0002', 'BR-1'], ['EBA-3', 'DPE-0003', 'BR-1']];
    h.rows.Programs = [[], ['DP-1', 'CODE', 'Program', 350, 'active', '', '', '', '', '', 'No', 0, 0]];
    h.rows['Program Incentives'] = [[], ['INC-1', 'DP-1', 'MAS', 1, 12, 'percentage', 0, 50], ['INC-2', 'DP-1', 'Collector', 1, 12, 'percentage', 0, 20]];
    h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active'], ['PMT-GCASH', 'GCash', false, true, 'active']];
    return h;
  };
  const collector = as({ userId: 'USR-C', employeeId: 'DPE-0001', name: 'Col One', roleNames: ['Collector'], permissions: {} });
  const clerk = as({ userId: 'USR-K', employeeId: 'DPE-0003', name: 'Clerk Three', roleNames: ['Entry Clerk'], permissions: {} });
  await seedSaleLinks([['DP-1', 'Program']], ['DPE-0001', 'Col One']);
  await seed('employees', [{ employee_id: 'DPE-0002', full_name: 'Mas Two' }, { employee_id: 'DPE-0003', full_name: 'Clerk Three' }], { skipExisting: true });
  const today = collector.load('lib/remittance-deadline.ts').manilaNow().date;
  const doi = new Date(Date.parse(`${today}T00:00:00Z`) - 3 * 86400000).toISOString().slice(0, 10);
  await seed('members', [{ member_id: 'MEM-1', member_number: 'PH-1', surname: 'Santos', first_name: 'Ana' }]);
  await seed('member_programs', [{ enrollment_id: 'ENR-1', member_id: 'MEM-1', member_number: 'PH-1', program_id: 'DP-1', doi, branch: 'BR-1', mas: 'Mas Two', status: 'Active', collector_employee_id: 'DPE-0001' }]);
  // A New Sales batch of the same person waiting in the branch.
  await seed('sale_submissions', [{ submission_id: 'MSS-1', branch_id: 'BR-1', branch: 'BR-1', mas_employee_id: 'DPE-0001', mas: 'Col One', status: 'Submitted', sales: [{ id: 'card-1', orDate: today, program: { programId: 'DP-1', amountPaid: 350 } }], sale_count: 1, total_amount: 350, submitted_at: new Date().toISOString() }]);
  const call = async (h, file, method, url, body) => {
    const route = h.load(file);
    const response = await route[method](new Request(`http://localhost${url}`, method === 'GET' ? {} : { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }));
    return { status: response.status, body: await response.json() };
  };
  const handover = 'app/api/mas-handover/route.ts';
  assert.equal((await call(collector, 'app/api/collection-submissions/route.ts', 'POST', '/api/collection-submissions', { entries: [{ enrollmentId: 'ENR-1', months: 1, amount: null, waiver: false }], collectedBy: 'Collector' })).status, 201);
  try {
    globalThis.dayongHandoverStart = '2000-01-01';
    const options = (await call(clerk, handover, 'GET', '/api/mas-handover?employeeId=DPE-0001&branchId=BR-1')).body;
    assert.equal(options.success, true, JSON.stringify(options));
    assert.deepEqual(options.batches.map((item) => item.kind), ['New Sales', 'Collections'], 'both kinds, whichever page it was opened from');
    const collections = options.batches.find((item) => item.kind === 'Collections');
    // The Collections money now (New Sales unticked: not paid yet), exact.
    const first = await call(clerk, handover, 'POST', '/api/mas-handover', { employeeId: 'DPE-0001', branchId: 'BR-1', batchIds: [collections.id], lines: [{ method: 'Cash', counts: { 100: '2', 20: '4' } }] });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.deepEqual(await query('select status from sale_submissions'), [{ status: 'Submitted' }], 'the unticked batch stays waiting');
    const [clearing] = await query('select clearing_id, cleared_at, covers from clearings');
    assert.equal(clearing.covers, 'Collections');
    // The New Sales money later: the window offers the earlier handover; part of it keeps its time and adds the cash.
    const later = (await call(clerk, handover, 'GET', '/api/mas-handover?employeeId=DPE-0001&branchId=BR-1')).body;
    assert.deepEqual(later.earlier.map((item) => [item.id, item.closed, item.received]), [[clearing.clearing_id, false, 280]]);
    const second = await call(clerk, handover, 'POST', '/api/mas-handover', { employeeId: 'DPE-0001', branchId: 'BR-1', batchIds: ['MSS-1'], handover: clearing.clearing_id, lines: [{ method: 'Cash', counts: { 100: '3', 50: '1' } }], note: 'checked twice' });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    const [after] = await query('select count(*)::int as clearings, max(covers) as covers, max(amount)::float8 as amount from clearings');
    assert.deepEqual(after, { clearings: 1, covers: 'Both', amount: 630 }, 'one handover for both kinds');
    const [line] = (await query('select handover_lines from clearings'))[0].handover_lines;
    assert.deepEqual([line.method, line.amount, line.counts], ['Cash', 630, { 20: 4, 50: 1, 100: 5 }]);
    const [sale] = await query('select status, clearing_id, remitted_at from sale_submissions');
    assert.deepEqual([sale.status, sale.clearing_id], ['Remitted', clearing.clearing_id]);
    assert.equal(new Date(sale.remitted_at).getTime(), new Date(clearing.cleared_at).getTime(), 'it keeps the earlier time');
    // Collections saved first: nothing recorded yet, the New Sales batch is still to save.
    const [batch] = (await call(clerk, 'app/api/collection-submissions/route.ts', 'GET', '/api/collection-submissions?view=review')).body.submissions;
    const [entry] = batch.entries;
    const saved = await call(clerk, 'app/api/collections/route.ts', 'POST', '/api/collections', {
      branch: 'BR-1', mas: 'Col One', accountableEmployeeId: 'DPE-0001', clearingId: clearing.clearing_id, submissionId: batch.id, dateRemitted: today, collectedBy: 'Collector', memberMas: 'Mas Two',
      collections: [{ memberNumber: 'PH-1', programId: 'DP-1', monthFrom: entry.monthFrom, monthTo: entry.monthTo, amountCollected: entry.amount, nopFrom: entry.nopFrom, nopTo: entry.nopTo, orNumber: '12345 B', orDate: entry.orDate }],
    });
    assert.equal(saved.status, 201, JSON.stringify(saved.body));
    assert.match(saved.body.message, /worked out when its other batch is saved \(1 still to save\)/);
    assert.deepEqual(await query('select count(*)::int as n from turnover_variances'), [{ n: 0 }]);
    assert.deepEqual(await query('select handover_closed_at is null as open from clearings'), [{ open: true }]);

    // Edit while open (December 1, 2026): the summary carries the lines and the methods for the Edit window.
    const shown = (await call(clerk, handover, 'GET', `/api/mas-handover?clearingId=${clearing.clearing_id}`)).body;
    assert.deepEqual([shown.handover.lines.length, shown.methods.map((item) => item.name)], [1, ['Cash', 'GCash']]);
    const edit = (body) => call(clerk, handover, 'PATCH', '/api/mas-handover', { clearingId: clearing.clearing_id, ...body });
    // The Collections batch is saved as cash: switching the handover to GCash only would save the other batch differently.
    assert.match((await edit({ lines: [{ method: 'GCash', amount: 630, reference: '1234567' }] })).body.message, /already saved as cash/);
    assert.match((await edit({ lines: [{ method: 'Cash', counts: {} }] })).body.message, /Count the cash/);
    const corrected = await edit({ lines: [{ method: 'Cash', counts: { 100: '5', 20: '4' } }, { method: 'GCash', amount: 30, reference: '1111111' }, { method: 'GCash', amount: 20, reference: '2222222' }], note: 'recounted' });
    assert.equal(corrected.status, 200, JSON.stringify(corrected.body));
    assert.match(corrected.body.message, /updated: Cash ₱580\.00 .* GCash ₱30\.00 ref 1111111 · GCash ₱20\.00 ref 2222222, received ₱630\.00\. Its time stays/);
    const [edited] = await query('select amount::float8 as amount, handover_note, cleared_at, jsonb_array_length(handover_lines) as lines from clearings');
    assert.deepEqual([edited.amount, edited.handover_note, edited.lines], [630, 'recounted', 3]);
    assert.equal(new Date(edited.cleared_at).getTime(), new Date(clearing.cleared_at).getTime(), 'the time stays');
    // Another clerk's branch is refused; a closed handover cannot be edited.
    const other = as({ userId: 'USR-O', employeeId: 'DPE-0009', name: 'Other', roleNames: ['Entry Clerk'], permissions: {} });
    assert.match((await call(other, handover, 'PATCH', '/api/mas-handover', { clearingId: clearing.clearing_id, lines: [{ method: 'Cash', counts: { 100: '1' } }] })).body.message, /not assigned to as Entry Clerk/);
    await query("update clearings set handover_closed_at = now()");
    assert.match((await edit({ lines: [{ method: 'Cash', counts: { 100: '1' } }] })).body.message, /can no longer be edited/);
  } finally { delete globalThis.dayongHandoverStart; }
});

test('Remitted whole amount: cash to Finance rounded up to whole pesos counts the centavos as cash in, so the cash on hand ends at zero and the next day starts at zero (owner, November 28, 2026)', async () => {
  const h = harness();
  const rules = h.load('lib/cash-turnover.ts');
  assert.equal(rules.remittedOver(13421, 13420.53), 0.47);
  assert.equal(rules.remittedOver(13000, 13420.53), 0, 'less than the cash on hand is not over');
  assert.equal(rules.canRemitWholeAmount(13421, 0.47), true);
  assert.equal(rules.canRemitWholeAmount(13421.5, 0.47), false, 'only a whole-peso amount');
  assert.equal(rules.canRemitWholeAmount(13422, 1.47), false, 'only centavos');
  assert.match(rules.wholeAmountProblem(13422, 1.47), /only for centavos/);
  assert.match(rules.wholeAmountProblem(13421.5, 0.47), /whole-peso amount/);
  assert.equal(rules.wholeAmountProblem(13421, 0.47), '');

  // Dec 1: a cash count of 0 confirmed, 900.53 collected in cash, 901 handed to Finance with 0.47 added.
  const row = (id, day, amount, remittance) => { const item = Array(41).fill(''); Object.assign(item, { 0: id, 5: 'DP-1', 6: 'AGDAO', 7: 'Maria', 9: day, 10: amount, 19: 'Posted', 20: `${day}T02:00:00.000Z`, 22: 'DPE-7', 24: `${day}T02:00:00.000Z`, 26: remittance, 28: 'Outstanding', 31: 'Maria', 33: 'Cash' }); return item; };
  h.rows.Collections = [[], row('COL-1', '2026-12-01', 1000, 900.53)];
  h.rows.Programs = [[], ['DP-1', 'CODE', 'Program']];
  h.rows['Remittance Methods'] = [[], ['PMT-CASH', 'Cash', true, false, 'active']];
  await h.sync();
  await seed('employees', [{ employee_id: 'DPE-7', full_name: 'Clerk' }], { skipExisting: true });
  const { runAsSystem } = h.load('lib/encoder-context.ts');
  const { recordCashCount, decideCashCount } = h.load('lib/cash-position.ts');
  const { addDeposit } = h.load('lib/clerk-cash.ts');
  const clerk = { employeeId: 'DPE-7', name: 'Clerk', branch: 'AGDAO' };
  const { id } = await runAsSystem(() => recordCashCount(clerk, { branch: 'AGDAO', date: '2026-12-01', amount: 0 }, '2026-12-01'));
  await runAsSystem(() => decideCashCount(id, 'confirm', '', { employeeId: 'FIN-1', name: 'Finance', isAdmin: false }));
  const finance = (extra) => ({ date: '2026-12-01', amount: 901, bankAccount: 'Finance Officer', transferType: 'Turned over to Finance', remarks: '', ...extra });
  await assert.rejects(() => runAsSystem(() => addDeposit(finance({ amount: 902, wholeAmountAdded: 1.47 }), clerk)), /only for centavos/);
  await assert.rejects(() => runAsSystem(() => addDeposit(finance({ amount: 900.75, wholeAmountAdded: 0.22 }), clerk)), /whole-peso amount/);
  await runAsSystem(() => addDeposit(finance({ wholeAmountAdded: 0.47 }), clerk));
  // A bank deposit never takes centavos added.
  await runAsSystem(() => addDeposit({ date: '2026-12-01', amount: 10, bankAccount: 'RCBC', transferType: 'RCBC', remarks: 'Ref 1234567', wholeAmountAdded: 0.5 }, clerk));
  assert.deepEqual(await query('select amount::float8 as amount, whole_amount_added::float8 as added from bank_deposits order by amount'), [{ amount: 10, added: null }, { amount: 901, added: 0.47 }]);
  await query("update bank_deposits set status = 'Voided' where amount = 10");
  const { buildClerkReport } = h.load('lib/clerk-report.ts');
  const day1 = await buildClerkReport('daily', '2026-12-01', clerk, 'AGDAO');
  assert.deepEqual([day1.cash.collectionNet, day1.cash.wholeAmountAdded, day1.cash.turnedOverToFinance, day1.cash.remainingCashOnHand], [900.53, 0.47, 901, 0], 'ends at zero, not −0.47');
  assert.equal(day1.deposits.find((item) => item.amount === 901).wholeAmountAdded, 0.47);
  assert.equal((await buildClerkReport('daily', '2026-12-02', clerk, 'AGDAO')).cash.cashBeg, 0, 'the next day is carried from zero');
});

test('from December 1, 2026 an audit waits for a confirmed cash count, and Received by (Finance) is an employee with the Finance role (December 1, 2026)', async () => {
  const h = harness({ userId: 'USR-3', employeeId: 'MD-3', name: 'Clerk One', roleNames: ['Entry Clerk'], permissions: {} });
  h.rows.Users = [['user_id', 'employee_id', 'full_name', 'password_hash', 'status', 'created_at', 'role_id'], ['USR-3', 'MD-3', 'Clerk One', 'x', 'active', '', 'R-EC']];
  h.rows.Roles = [[], ['R-EC', 'Entry Clerk', '', false, false, false, 'active'], ['R-FIN', 'Finance', '', false, false, false, 'active']];
  h.rows['User Roles'] = [[], ['USR-3', 'R-EC']];
  h.rows.Employees = [[], ['MD-3', 'Clerk One', 'MATINA', 'Entry Clerk', 'active'], ['MD-8', 'Finance Person', 'TORIL', 'Finance', 'active'], ['MD-9', 'Old Finance', 'TORIL', 'Finance', 'resigned'], ['MD-4', 'A MAS', 'MATINA', 'MAS', 'active']];
  h.rows.Branches = [[], ['MATINA', 'MATINA', '', '', '', '', '', '', '', '', '', '', 'active']];
  h.rows['Employee Branches'] = [[]];
  await h.sync();
  const audit = h.load('lib/daily-audit.ts');
  // Before December 1 nothing changes; from it, no confirmed count stops the audit.
  await assert.rejects(audit.saveDailyAudit({ date: '2026-09-28', employeeId: 'MD-3', findings: '', result: 'With findings' }), /Describe the findings/);
  await assert.rejects(audit.saveDailyAudit({ date: '2026-12-01', employeeId: 'MD-3', findings: '', result: 'Balanced' }), /no cash count confirmed by Finance yet/);
  await seed('cash_counts', [{ count_id: 'CNT-P', employee_id: 'MD-3', branch: 'MATINA', count_date: '2026-12-01', amount: 500, status: 'Pending' }]);
  await assert.rejects(audit.saveDailyAudit({ date: '2026-12-01', employeeId: 'MD-3', findings: '', result: 'Balanced' }), /no cash count confirmed/, 'a count waiting for Finance does not count');
  // Any confirmed count, even one after the report's day (owner, December 3, 2026: counts are only for today).
  await query("update cash_counts set status = 'Confirmed', count_date = '2026-12-03'");
  assert.equal((await audit.saveDailyAudit({ date: '2026-12-01', employeeId: 'MD-3', findings: '', result: 'Balanced' })).status, 'Draft');

  const report = h.load('app/api/clerk-report/route.ts');
  const shown = await (await report.GET(new Request('http://localhost/api/clerk-report?kind=daily&date=2026-12-01'))).json();
  assert.deepEqual(shown.financeChoices, [{ id: 'MD-8', name: 'Finance Person' }], 'active employees with the Finance role only');
  const finance = (bankAccount) => report.POST(request({ action: 'add-deposit', date: h.load('lib/account-rules.ts').todayInManila(), amount: 100, bankAccount, transferType: 'Turned over to Finance', remarks: '' }));
  const typed = await (await finance('Someone')).json();
  assert.match(typed.message, /Choose who in Finance received the cash from the list/);
  const old = await (await finance('Old Finance')).json();
  assert.match(old.message, /Choose who in Finance received the cash from the list/, 'a resigned Finance employee is not on the list');
  // The same cash to Finance again within 3 days is asked about first, and saved only when confirmed (December 3, 2026).
  const first = await finance('Finance Person');
  assert.equal(first.status, 200, JSON.stringify(await first.clone().json()));
  const again = await finance('Finance Person');
  assert.equal(again.status, 409);
  assert.match((await again.json()).confirm, /₱100\.00 to Finance is already recorded .*\(DEP-.*\)\. The same cash is recorded once/);
  const confirmed = await report.POST(request({ action: 'add-deposit', date: h.load('lib/account-rules.ts').todayInManila(), amount: 100, bankAccount: 'Finance Person', transferType: 'Turned over to Finance', remarks: '', confirmed: true }));
  assert.equal(confirmed.status, 200, JSON.stringify(await confirmed.clone().json()));
  assert.equal((await query("select count(*)::int as n from bank_deposits where transfer_type = 'Turned over to Finance'"))[0].n, 2);
  // Confirmed cash counts for Cash Transactions: confirmed ones only.
  assert.deepEqual((await h.load('lib/cash-position.ts').confirmedCashCounts()).map((item) => [item.id, item.date, item.amount]), [['CNT-P', '2026-12-03', 500]]);
});

test('the MAS Report downloads as a PDF: the heading, every MAS and the total, on as many pages as needed (December 1, 2026)', async () => {
  const h = harness();
  const { masReportPdf, masReportFileName } = h.load('lib/mas-report-pdf.ts');
  const line = (accounts, gross) => ({ accounts, gross, incentives: gross / 10, net: gross - gross / 10 });
  const rows = Array.from({ length: 30 }, (_, index) => ({ name: `Mas ${index + 1}`, assigned: true, sales: line(1, 350), collections: line(2, 700) }));
  const input = { company: { name: 'Company', address: 'Address' }, heading: 'Monthly report format for officers and team heads', monthLabel: 'MONTH:', monthCell: 'December 2026', periodText: '12/1-31/2026',
    branch: 'BR-1', officer: 'Officer', rows, total: { sales: line(30, 10500), collections: line(60, 21000) }, from: '2026-12-01', to: '2026-12-31', entryCount: 90 };
  const pdf = Buffer.from(masReportPdf(input)).toString('latin1');
  assert.match(pdf, /^%PDF-1\.4/);
  assert.match(pdf, /\/Count 2 >>/, 'thirty MAS run onto a second page');
  for (const value of ['(Company)', '(MONTHLY REPORT FORMAT FOR OFFICERS AND TEAM HEADS)', '(MAS 30)', '(TOTAL)', '(10,500.00)', '(18,900.00)', '(Page 2 of 2)']) assert.ok(pdf.includes(value), value);
  assert.match(pdf, /startxref\n\d+\n%%EOF\n$/);
  assert.equal(masReportFileName(input), 'mas-report-BR-1-2026-12-01-to-2026-12-31.pdf');
});
