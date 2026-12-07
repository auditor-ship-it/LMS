/**
 * Ported from LMS.js lines ~264-520: dynamic, admin-editable Roles & Access
 * system. Originally layered ADDITIVELY on top of a static hardcoded
 * ACTION_PERMISSIONS map (config/permissions.config.js) — that map was
 * retired 2026-09-16 (migrated into these sheets via
 * scripts/migrate-legacy-permissions.mjs; see permissions.service.js's
 * userHasAction). This IS the whole authorization system now, not an
 * add-on layer.
 *
 * Sheets (auto-created + seeded on first use):
 *   "Team Accounts"  — Email | Name | All Access | one column per PERMISSION_KEYS
 *   "Sidebar Access" — Email | one column per SIDEBAR_KEYS
 */
import {
  getSheetData,
  insertSheetIfMissing,
  deleteSheetIfExists,
  appendRow,
  updateCell,
  updateRange,
  deleteRows,
  colLetter,
  ensureColumnCount
} from './googleSheets.service.js';
import { withSheetLock } from '../utils/sheetMutex.js';
import { SHEETS } from '../config/sheets.config.js';
import { PERMISSION_KEYS, SIDEBAR_KEYS } from '../config/permissions.config.js';
import { safeStr } from '../utils/format.js';
import { cacheRemove, cacheGetOrLoad } from '../utils/memoryCache.js';
import { accessDenied } from '../utils/AppError.js';
import { isOutboxReplay } from '../utils/replayContext.js';
import { getSheetDataFromMongo, patchMongoMirrorRow, patchMongoMirrorRowByKey, upsertMongoMirrorRowByKey, softDeleteMongoMirrorByKey } from './mongoSheetData.service.js';
import { normalizeKey } from '../config/mongoSheetMapping.js';
import { enqueueSheetReplay } from './outbox.service.js';

/**
 * MONGO-FIRST (restored again — see loadTeamPermTable/loadSidebarTable's own
 * comments for why this is safe this time, unlike the 2026-09-16 regression
 * that reverted it to live Sheets reads). Permission-CHECKING reads
 * (loadTeamPermTable/loadSidebarTable) go through the Mongo mirror; every
 * write below patches that same mirror synchronously before returning, so an
 * app-driven edit is never stale on the next read. Row-RESOLUTION for writes
 * (findRowIndexByEmail, the header-widening functions) stays live-Sheets-only
 * on purpose — same row-number safety invariant auth.service.js's
 * authFindLive documents for the USER sheet: Mongo's mirror doc order isn't
 * guaranteed to match the live sheet's row order, so a row number derived
 * from Mongo could target the wrong row on a live write.
 */

const TEAM_SHEET = SHEETS.TEAM_ACCOUNTS;
const SIDEBAR_SHEET = SHEETS.SIDEBAR_ACCESS;
/* READ/WRITE SPLIT (2026-12-05, explicit request — "ismia hai na read and
   write ka bhi, ka yah deo proper table mai"): each permission key used to be
   a single bit (gates the action itself — "write"). A second bit, "Read"
   (view-only visibility, no ability to act), is added per key so the admin
   grid can grant either independently. Appended as a WHOLE SECOND BLOCK after
   every existing write column, never interleaved — PERMISSION_KEYS is read
   POSITIONALLY against the live sheet (see that file's own header comment),
   so inserting a Read column next to its Write column would shift every
   later key's column and silently corrupt existing grants. Appending instead
   lets the same self-heal _ensureTeamHeaderWidth below pick this up on an
   already-seeded live sheet exactly like every other past column addition.
   Every existing WRITE column's position is completely untouched — zero risk
   to dynamicHasPermission/hasDirectPermission or any of the 40+ canAct()
   call sites across the app, which only ever read the write bit. */
const TEAM_HEADER = [
  'Email', 'Name', 'All Access',
  ...PERMISSION_KEYS.map((p) => p.label),
  ...PERMISSION_KEYS.map((p) => `${p.label} (Read)`)
];
const TEAM_WRITE_BASE = 3;
const TEAM_READ_BASE = 3 + PERMISSION_KEYS.length;
const SIDEBAR_HEADER = ['Email', ...SIDEBAR_KEYS.map((p) => p.label)];

/**
 * REWORKED 2026-09-16: used to check a hardcoded ROLES_ADMIN_EMAILS array —
 * "who administers Roles & Access" had no representation in Roles & Access
 * itself. Now a real dynamic permission (`rolesAdmin`, PERMISSION_KEYS),
 * editable in the same grid it governs, with NO hardcoded fallback
 * (deliberate choice: a lockout is recovered by editing the live sheet
 * directly, same as any other permission mistake, not a code-level escape
 * hatch — see the migration script that seeded every prior
 * ROLES_ADMIN_EMAILS member's rolesAdmin column true before this shipped).
 * Both now async — every call site needs `await`.
 *
 * Uses hasDirectPermission, NOT dynamicHasPermission — see that function's
 * own doc comment for the privilege-escalation bug that distinction fixes
 * (an All-Access user must not automatically become a Roles Admin too).
 */
export async function isRolesAdmin(email) {
  return hasDirectPermission(email, 'rolesAdmin');
}

export async function assertRolesAdmin(email) {
  // Same reasoning as permissions.service.js's checkActionPermission: the
  // *SheetWrite replay targets below start with this guard, which the
  // matching fast path already ran at submit time — see
  // utils/replayContext.js.
  if (isOutboxReplay()) return;
  if (!(await isRolesAdmin(email))) throw accessDenied('ACCESS_DENIED: Roles & Access is restricted to admins.');
}

function vec(trueKeys) {
  const o = {};
  for (const p of PERMISSION_KEYS) o[p.key] = trueKeys.includes(p.key);
  return o;
}

function accessSeedData() {
  const ALL = PERMISSION_KEYS.map((p) => p.key);
  const OFFLEASE_ALL = ['offlease1', 'offlease2', 'offlease3', 'offlease4', 'offlease5', 'offlease6', 'offlease7', 'offlease8', 'offlease9'];
  return [
    { email: 'intern@crystalgroup.in', perms: vec(ALL), allAccess: false },
    { email: 'shivani.dhall@crystalgroup.in', perms: vec(ALL), allAccess: false },
    { email: 'pushpa.shetty@crystalgroup.in', perms: vec(ALL), allAccess: false },
    { email: 'swati.barot@crystalgroup.in', perms: vec(ALL), allAccess: false },
    { email: 'support@crystalgroup.in', perms: vec(ALL), allAccess: false },
    { email: 'pc@crystalgroup.in', perms: vec(ALL), allAccess: false },
    { email: 'crystaladmin@crystalgroup.in', perms: vec(ALL.filter((k) => k !== 'offlease7')), allAccess: false },
    { email: 'sc@crystalgroup.in', perms: vec(['verify', 'approve', 'expiry', 'renew', 'document'].concat(OFFLEASE_ALL)), allAccess: false },
    { email: 'crm@crystalgroup.in', perms: vec(['expiry', 'renew', 'document', 'offleaseapproval'].concat(OFFLEASE_ALL)), allAccess: false },
    { email: 'dmo@crystalgroup.in', perms: vec(['expiry', 'renew', 'document', 'offleaseapproval', 'billing'].concat(OFFLEASE_ALL)), allAccess: false },
    { email: 'mansi.agarwal@crystalgroup.in', perms: vec(['renew', 'document', 'offleaseapproval', 'billing'].concat(OFFLEASE_ALL)), allAccess: false },
    { email: 'ar@crystalgroup.in', perms: vec(['renew', 'document', 'offleaseapproval', 'receivables'].concat(OFFLEASE_ALL)), allAccess: false },
    { email: 'kshirod.khatua@crystalgroup.in', perms: vec(OFFLEASE_ALL), allAccess: false },
    { email: 'service@crystalgroup.in', perms: vec(OFFLEASE_ALL), allAccess: false },
    { email: 'aa@crystalgroup.in', perms: vec(ALL), allAccess: true }
  ];
}

let seeded = false;
let sidebarHeaderChecked = false;
let teamHeaderChecked = false;

/**
 * BUG FOUND AND FIXED 2026-09-30: PERMISSION_KEYS grew repeatedly this
 * session (renewApproval, refunds, refundsApprovalHod/Ceo/Accounts) with no
 * equivalent of _ensureSidebarHeaderWidth below to widen the live "Team
 * Accounts" sheet to match — insertSheetIfMissing only writes a header row
 * when the sheet doesn't exist yet, so a config-only change never reached
 * the already-seeded live sheet. The live sheet was still 26 columns wide
 * (through Z) while TEAM_HEADER had grown past it, so any write targeting
 * a PERMISSION_KEYS column beyond Z (e.g. 'Team Accounts'!AC2) failed with
 * "Range ... exceeds grid limits" — confirmed live in the Roles & Access UI.
 *
 * Backfills existing rows with FALSE for the new column(s), not TRUE — the
 * opposite of _ensureSidebarHeaderWidth's backfill, because PERMISSION_KEYS'
 * own established convention (rolesAdmin/apiAdmin/renewApproval/refunds*)
 * is "no hardcoded baseline, defaults to false for everyone until explicitly
 * granted" — unlike SIDEBAR_KEYS' "visible until explicitly hidden".
 */
// KNOWN GAP, not fixed here (out of scope for the Mongo-read migration this
// file went through): this function and _ensureSidebarHeaderWidth below
// still read/write the live Sheet ONLY and do not patch the Mongo mirror
// when backfilling existing rows' new column(s). That was invisible while
// loadTeamPermTable/loadSidebarTable also read live — now that those read
// Mongo-first, the NEXT time PERMISSION_KEYS/SIDEBAR_KEYS grows, existing
// rows' new column could read the wrong default (stale/missing in the
// mirror) for up to ~5 minutes until the next background reconcile cycle.
// Not triggered by anything today (no new keys added). Whoever adds the
// next key should extend these two functions with the same
// upsertMongoMirrorRowByKey backfill the write functions above use.
async function _ensureTeamHeaderWidth() {
  if (teamHeaderChecked) return;
  teamHeaderChecked = true;
  const { headers, rows } = await getSheetData(TEAM_SHEET).catch(() => ({ headers: [], rows: [] }));
  if (!headers.length) return; // sheet doesn't exist yet — insertSheetIfMissing elsewhere handles that case
  if (headers.length >= TEAM_HEADER.length) return;
  const startCol = headers.length;
  const missing = TEAM_HEADER.slice(startCol);
  // The values API cannot write outside the sheet's actual grid dimensions —
  // it fails with this exact "exceeds grid limits" error rather than growing
  // the sheet, regardless of read vs write. Must widen the grid itself first.
  await ensureColumnCount(TEAM_SHEET, TEAM_HEADER.length);
  await updateRange(TEAM_SHEET, `${colLetter(startCol)}1:${colLetter(TEAM_HEADER.length - 1)}1`, [missing]);

  if (rows.length) {
    const fillRow = new Array(missing.length).fill(false);
    const values = rows.map(() => fillRow);
    await updateRange(TEAM_SHEET, `${colLetter(startCol)}2:${colLetter(TEAM_HEADER.length - 1)}${rows.length + 1}`, values);
  }
}

/**
 * SIDEBAR_KEYS grew (renewDocument/offLease appended) after the live
 * "Sidebar Access" sheet was already seeded in production — insertSheetIfMissing
 * only writes a header row when the sheet doesn't exist yet, so a plain config
 * change here would never reach the live sheet. Same self-heal pattern as
 * offlease.service.js's _ensureOffLeaseSheet: compare live header width to
 * SIDEBAR_HEADER.length, append whatever's missing. Runs once per process.
 *
 * ALSO backfills every EXISTING row's new column(s) with TRUE (added
 * 2026-09-10, offLeaseEfficiency) — loadSidebarTable() reads a cell as
 * visible only via `row[1 + k] === true`, so a row with nothing at all in
 * the new column would read as `false` (hidden) the instant the header
 * widens, silently hiding the new nav item for every existing user. New
 * accounts already start every key TRUE (ensureRolesSeeded's seed rows) —
 * this keeps a column added to an already-seeded sheet consistent with that
 * same "visible until explicitly hidden" convention.
 */
async function _ensureSidebarHeaderWidth() {
  if (sidebarHeaderChecked) return;
  sidebarHeaderChecked = true;
  const { headers, rows } = await getSheetData(SIDEBAR_SHEET).catch(() => ({ headers: [], rows: [] }));
  if (!headers.length) return; // sheet doesn't exist yet — insertSheetIfMissing above handles that case
  if (headers.length >= SIDEBAR_HEADER.length) return;
  const startCol = headers.length;
  const missing = SIDEBAR_HEADER.slice(startCol);
  // Same latent bug _ensureTeamHeaderWidth below was just found to have —
  // not yet hit here since SIDEBAR_KEYS hasn't crossed 26 columns, but the
  // values API would fail identically ("exceeds grid limits") the moment it
  // does. Defensive, no-op when the grid is already wide enough.
  await ensureColumnCount(SIDEBAR_SHEET, SIDEBAR_HEADER.length);
  await updateRange(SIDEBAR_SHEET, `${colLetter(startCol)}1:${colLetter(SIDEBAR_HEADER.length - 1)}1`, [missing]);

  if (rows.length) {
    const fillRow = new Array(missing.length).fill(true);
    const values = rows.map(() => fillRow);
    await updateRange(SIDEBAR_SHEET, `${colLetter(startCol)}2:${colLetter(SIDEBAR_HEADER.length - 1)}${rows.length + 1}`, values);
  }
}

/**
 * Seeds the two sheets once (only if Team Accounts has no data rows yet).
 *
 * BUG FOUND AND FIXED 2026-09-30: this whole check-then-seed sequence ran
 * with no lock at all — unlike every other write path in this file/codebase.
 * Two calls landing close together (e.g. right after a server restart, when
 * several concurrent requests each call this before any of them has
 * finished seeding) both read `team.rows.length === 0`, both fell through
 * the "already seeded" guard, and both appended the full seed list —
 * confirmed live: Team Accounts and Sidebar Access ended up with every
 * account duplicated (30 rows for 15 real accounts) after a restart raced
 * a second process's own read of the same empty sheet. withSheetLock is
 * single-process only (see its own header comment) so this only closes the
 * "multiple requests within one server process" version of the race, but
 * that's the realistic one — the old code had no protection against even that.
 */
export async function ensureRolesSeeded() {
  await _ensureSidebarHeaderWidth();
  await _ensureTeamHeaderWidth();
  if (seeded) return;

  await withSheetLock(TEAM_SHEET, async () => {
    if (seeded) return; // a concurrent call already finished while we waited for the lock

    // Migration guard: an old ROLE-based schema (Email | Name | Role) may exist.
    // Detect by 3rd header ("Role" vs "All Access") and wipe + reseed fresh.
    const existing = await getSheetData(TEAM_SHEET).catch(() => null);
    if (existing && existing.headers.length) {
      const hdr3 = safeStr(existing.headers[2]).trim().toLowerCase();
      if (hdr3 === 'role') {
        await deleteSheetIfExists(TEAM_SHEET);
        await deleteSheetIfExists(SIDEBAR_SHEET);
        await deleteSheetIfExists(SHEETS.ROLE_PERMISSIONS_LEGACY);
      }
    }

    await insertSheetIfMissing(TEAM_SHEET, TEAM_HEADER);
    const team = await getSheetData(TEAM_SHEET);
    if (team.rows.length >= 1) { seeded = true; return; } // already seeded

    await insertSheetIfMissing(SIDEBAR_SHEET, SIDEBAR_HEADER);

    const seed = accessSeedData();
    // Read defaults false for every seed account — same "no baseline" rule
    // the write half already follows; an admin opts a given email into
    // read-only visibility explicitly, same as any other grant.
    const teamRows = seed.map((r) => [
      r.email, '', r.allAccess,
      ...PERMISSION_KEYS.map((p) => !!r.perms[p.key]),
      ...PERMISSION_KEYS.map(() => false)
    ]);
    const sidebarRows = seed.map((r) => [r.email, ...SIDEBAR_KEYS.map(() => true)]);

    for (const row of teamRows) {
      await appendRow(TEAM_SHEET, row);
      await upsertMongoMirrorRowByKey(TEAM_SHEET, normalizeKey(TEAM_SHEET, row[0]), row);
    }
    for (const row of sidebarRows) {
      await appendRow(SIDEBAR_SHEET, row);
      await upsertMongoMirrorRowByKey(SIDEBAR_SHEET, normalizeKey(SIDEBAR_SHEET, row[0]), row);
    }

    seeded = true;
  });
}

const TEAM_CACHE_KEY = 'access_team_v2';
const SIDEBAR_CACHE_KEY = 'access_sidebar_v2';
// 30s — shortened from 450s (2026-08-26's widening) now that the read
// underneath is Mongo-first, not live Sheets: 450s was sized to protect the
// Sheets quota, which no longer applies here. An admin's own edit is already
// instant regardless of this value (clearRolesCache() below), so this TTL
// only bounds how fast a direct manual edit to the raw spreadsheet (outside
// the app) surfaces.
const ROLES_CACHE_TTL = 30;

export function clearRolesCache() {
  cacheRemove(TEAM_CACHE_KEY);
  cacheRemove(SIDEBAR_CACHE_KEY);
}

/** email(lowercased) -> { name, allAccess, perms:{key:bool} } */
export async function loadTeamPermTable() {
  return cacheGetOrLoad(TEAM_CACHE_KEY, ROLES_CACHE_TTL, async () => {
    await ensureRolesSeeded();
    // MONGO-FIRST (restored, safely this time): the 2026-09-16 regression
    // this comment used to describe happened because the mirror could be up
    // to 5 minutes stale after an admin edit, even though clearRolesCache()
    // correctly evicted the cache ABOVE the mirror on every write. That gap
    // is closed now by patching the mirror itself, synchronously, inside
    // every write below (saveEmailPermission/saveEmailSidebar/
    // addTeamAccount/removeTeamAccount/ensureRolesSeeded) — so this read is
    // never stale after an app-driven edit, only after a direct manual edit
    // to the raw spreadsheet outside the app (same ~5-min reconcile wait as
    // every other Mongo-mirrored sheet in this codebase). Row-resolution for
    // WRITES (findRowIndexByEmail) stays a live Sheets read — see this
    // file's header comment.
    const { rows } = await getSheetDataFromMongo(TEAM_SHEET);
    const out = {};
    for (const row of rows) {
      const email = safeStr(row[0]).trim().toLowerCase();
      if (!email) continue;
      const perms = {};
      const permsRead = {};
      PERMISSION_KEYS.forEach((p, k) => {
        perms[p.key] = row[TEAM_WRITE_BASE + k] === true;
        permsRead[p.key] = row[TEAM_READ_BASE + k] === true;
      });
      out[email] = { name: safeStr(row[1]), allAccess: row[2] === true, perms, permsRead };
    }
    return out;
  });
}

export async function isKnownTeamAccount(email) {
  try {
    const table = await loadTeamPermTable();
    return !!table[String(email).trim().toLowerCase()];
  } catch (e) { return false; }
}

/** email(lowercased) -> { sidebarKey: bool } */
export async function loadSidebarTable() {
  return cacheGetOrLoad(SIDEBAR_CACHE_KEY, ROLES_CACHE_TTL, async () => {
    await ensureRolesSeeded();
    // Same Mongo-first-but-safe pattern as loadTeamPermTable above — see its
    // comment.
    const { rows } = await getSheetDataFromMongo(SIDEBAR_SHEET);
    const out = {};
    for (const row of rows) {
      const email = safeStr(row[0]).trim().toLowerCase();
      if (!email) continue;
      const vis = {};
      SIDEBAR_KEYS.forEach((s, k) => { vis[s.key] = row[1 + k] === true; });
      out[email] = vis;
    }
    return out;
  });
}

/** The single source every feature-permission check consults (removed
 *  2026-09-16: previously OR'd with a hardcoded ACTION_PERMISSIONS
 *  baseline — see permissions.config.js's header comment). "All Access"
 *  bypasses every key here, by design: it's the grid's own blanket-grant
 *  checkbox for ordinary feature permissions. Do NOT use this for
 *  rolesAdmin/apiAdmin — see hasDirectPermission below for why. */
export async function dynamicHasPermission(email, type) {
  try {
    const table = await loadTeamPermTable();
    const acct = table[String(email).trim().toLowerCase()];
    if (!acct) return false;
    if (acct.allAccess) return true;
    return !!acct.perms[type];
  } catch (e) { return false; }
}

/**
 * BUG FOUND AND FIXED 2026-09-16: isRolesAdmin originally called
 * dynamicHasPermission(email, 'rolesAdmin') — but that function's "All
 * Access" shortcut applies to EVERY key, so anyone with All Access checked
 * (a normal, common grant for ordinary feature permissions — verify/expiry/
 * off-lease stages/etc.) was silently ALSO treated as a Roles & Access
 * admin, with no way to grant one without the other. Confirmed live:
 * key.accounts@crystalgroup.in (Sagar) has All Access for their own
 * sale-person-scoped work, which made isRolesAdmin() return true for them —
 * and since salePersonScopeFor treats "is a roles admin" as "sees
 * everyone's data" (isRolesAdmin(email) return null case), Sagar's Lease
 * Expiry started showing every salesperson's rows instead of just their
 * own. This is the SAME independence the original hardcoded
 * ALL_ACCESS_EMAILS/ROLES_ADMIN_EMAILS arrays always had (see the old
 * ALL_ACCESS_EMAILS comment: "Does NOT grant API Key / API Kit admin —
 * that stays gated to API_SUPER_ADMIN only") — preserved here by reading
 * the permission column DIRECTLY, bypassing the All Access shortcut.
 * rolesAdmin/apiAdmin must be granted explicitly, never inherited.
 */
export async function hasDirectPermission(email, type) {
  try {
    const table = await loadTeamPermTable();
    const acct = table[String(email).trim().toLowerCase()];
    return !!acct?.perms[type];
  } catch (e) { return false; }
}

/** Returns null ("no opinion") if the email isn't in the sheet at all. */
export async function dynamicSidebarVisible(email, tabId) {
  try {
    const table = await loadSidebarTable();
    const vis = table[String(email).trim().toLowerCase()];
    if (!vis || !(tabId in vis)) return null;
    return !!vis[tabId];
  } catch (e) { return null; }
}

/* ==== Admin-facing CRUD — every call re-asserts admin; every write clears the cache. ==== */

/**
 * SIDEBAR_KEYS (permissions.config.js) is the FULL 15-column schema shared
 * with the original app (Dashboard/Billing Sales/Pending Billing/Receivables/
 * Monthly Statement/Outstanding View/Report/Billing Approval/Dispute
 * Approval/Approval Summary — Accounts & Collection's pages, not this app's).
 * Lease Management's own Sidebar.jsx only ever reads 4 of these keys
 * (myTask/verify/approve/expiry — see constants/nav.js's sidebarKey fields);
 * every other column in the admin's Sidebar grid toggled something with no
 * effect here, which is exactly what was reported as confusing/broken.
 *
 * Fix is display-only, on purpose: this filters what the ADMIN UI *shows*,
 * not SIDEBAR_KEYS itself — loadSidebarTable()/saveEmailSidebar() below still
 * index into the full, unfiltered array, so the live Sheet's column
 * positions (fixed by the original app's schema) are untouched. Filtering
 * the source array instead would shift every later key onto the wrong
 * column and silently corrupt Sidebar Access data.
 *
 * Same problem, same fix, on the action-permissions grid: PERMISSION_KEYS'
 * billing/receivables entries gate Accounts & Collection's own pages —
 * confirmed unused anywhere in this app's frontend (no canAct('billing')/
 * canAct('receivables') call exists here) — so they're excluded from display
 * the same way, leaving saveEmailPermission's column math against the full
 * array untouched.
 *
 * offlease2/offlease4 joined them 2026-08-18 for the same reason, confirmed
 * the same way: Stage 2 (Lifting/Arrival) and Stage 4 (Quotation/Order) were
 * retired from the live workflow, StagePageBase is only ever reached with a
 * stage number OffLeasePage's own tab strip offers (constants/stages.js'
 * STAGES, which excludes both), and no other route passes stageNumber 2 or 4
 * — so canAct('offlease2')/canAct('offlease4') can never be evaluated by any
 * reachable screen. Their DATA is still preserved and shown on the container
 * report; only the now-meaningless permission toggle is hidden.
 *
 * offlease9 is DIFFERENT and included at the requester's explicit choice, not
 * by the same "confirmed unused" reasoning as the other three: Stage9Page.jsx
 * actively calls canAct('offlease9') and is routed — hiding it here does not
 * disable that check, it only removes the admin's ability to grant/revoke it
 * through this grid. Whoever is in ACTION_PERMISSIONS.offleasedashboard's
 * sibling, offlease9, in permissions.config.js keeps working exactly as
 * today; nobody's access changes, but a NEW hire can no longer be added to
 * Stage 9 without a code change (or offlease9 being taken back out of this
 * set) until this is revisited.
 */
// 'approve' removed 2026-09-11 — Approve Lease no longer has a sidebar
// entry (nav.js) at all, so a toggle for it here would control nothing,
// exactly the "confusing/broken" dead-toggle problem this filter exists to
// avoid (see this const's own doc comment above). The sidebarKey column
// itself is left in SIDEBAR_KEYS/the live sheet untouched — only what the
// admin UI displays changed.
// rolesAccess/apiAccess added 2026-09-30 — see their own SIDEBAR_KEYS entry
// comment (permissions.config.js) for why these now have a real toggle here,
// unlike 'approve' above which deliberately never got one.
// reports/refunds/refundsApproval/approvalPending added 2026-10-01, same
// reasoning — explicit request to make these admin-toggleable too.
const RELEVANT_SIDEBAR_KEYS = new Set([
  'myTask', 'verify', 'expiry', 'renewDocument', 'offLease', 'deployedSummary', 'offLeaseEfficiency',
  'rolesAccess', 'apiAccess', 'reports', 'refunds', 'refundsApproval', 'approvalPending'
]);
const IRRELEVANT_PERMISSION_KEYS = new Set(['approve', 'billing', 'receivables', 'offlease2', 'offlease4', 'offlease9']);

export async function getRolesAndAccessData(callerEmail) {
  await assertRolesAdmin(callerEmail);
  await ensureRolesSeeded();
  const team = await loadTeamPermTable();
  const sidebar = await loadSidebarTable();
  const emails = Object.keys(team).sort();
  const teamList = emails.map((e) => ({ email: e, name: team[e].name }));
  const visibleSidebarKeys = SIDEBAR_KEYS.filter((k) => RELEVANT_SIDEBAR_KEYS.has(k.key));
  const visiblePermKeys = PERMISSION_KEYS.filter((k) => !IRRELEVANT_PERMISSION_KEYS.has(k.key));
  return { emails, permKeys: visiblePermKeys, sidebarKeys: visibleSidebarKeys, emailPerms: team, emailSidebar: sidebar, team: teamList };
}

async function findRowIndexByEmail(sheetName, email) {
  const { rows } = await getSheetData(sheetName);
  for (let i = 0; i < rows.length; i++) {
    if (safeStr(rows[i][0]).trim().toLowerCase() === email) return i + 2; // 1-based, +1 for header
  }
  return -1;
}

/* MONGO-FIRST — explicit report 2026-12-05 (screenshot: toggling a Roles &
   Access checkbox surfaced a raw "Google Sheets API rate limit was hit"
   error banner, blocking the admin from saving at all): these four writes
   used to resolve the row and write the cell on LIVE Sheets synchronously,
   in the request path, before ever touching the Mongo mirror — the one
   corner of the app that had NOT yet gotten the Mongo-first + outbox-replay
   treatment every other domain already has (offlease.service.js,
   offleaseRemarks.service.js, refunds.service.js, newLeaseQueue.service.js;
   see outboxRegistry.js's own header comment — roles was always next in
   line). Same fix, same shape: patch the Mongo mirror (what
   loadTeamPermTable/loadSidebarTable already read from) directly by its
   known natural key — TEAM_ACCOUNTS/SIDEBAR_ACCESS are both keyed by
   normalized email (mongoSheetMapping.js), so no live-Sheets read is needed
   to find the row at all — and return at once; the real live-Sheets write is
   queued for the outbox worker (jobs/outboxWorker.js, ~7s poll) to replay
   once quota allows, via the renamed *SheetWrite functions below (registered
   in jobs/outboxRegistry.js). patchMongoMirrorRowByKey is NOT best-effort —
   unlike the live write's own patchMongoMirrorRow call, nothing has reached
   Sheets yet at this point, so a failure here must still surface (e.g. a
   genuinely unknown email), exactly like the old "Email not found" error did. */
/** mode: 'write' (default, the original action-gating bit — unchanged
 *  behavior for every existing caller that doesn't pass one) or 'read'
 *  (the new view-only bit, appended block — see TEAM_HEADER's own comment).
 *  'allAccess' ignores mode entirely — it's a single bypass-everything bit,
 *  same as before. */
function _teamPermCol0(key, mode) {
  if (key === 'allAccess') return 2;
  const idx = PERMISSION_KEYS.findIndex((p) => p.key === key);
  if (idx === -1) throw new Error('Unknown permission key');
  return (mode === 'read' ? TEAM_READ_BASE : TEAM_WRITE_BASE) + idx;
}

export async function saveEmailPermission(callerEmail, email, key, value, mode = 'write') {
  await assertRolesAdmin(callerEmail);
  email = safeStr(email).trim().toLowerCase();
  const col0 = _teamPermCol0(key, mode);

  await patchMongoMirrorRowByKey(TEAM_SHEET, normalizeKey(TEAM_SHEET, email), { [col0]: !!value });
  clearRolesCache();
  await enqueueSheetReplay('roles.saveEmailPermission', [callerEmail, email, key, value, mode], { actor: callerEmail });
  return 'OK';
}

/** The outbox replay target for saveEmailPermission above (registered in
 *  jobs/outboxRegistry.js) — the real live-Sheets write only; the Mongo
 *  mirror is already patched above. Resolves the row fresh from a live
 *  read, same as every other replay target in this codebase. */
export async function saveEmailPermissionSheetWrite(callerEmail, email, key, value, mode = 'write') {
  await assertRolesAdmin(callerEmail);
  email = safeStr(email).trim().toLowerCase();
  const col0 = _teamPermCol0(key, mode);

  await withSheetLock(TEAM_SHEET, async () => {
    const targetRow = await findRowIndexByEmail(TEAM_SHEET, email);
    if (targetRow === -1) throw new Error(`Email not found: ${email}`);
    await updateCell(TEAM_SHEET, targetRow, col0, !!value);
    await patchMongoMirrorRow(
      TEAM_SHEET, targetRow,
      [{ range: `'${TEAM_SHEET}'!${colLetter(col0)}${targetRow}`, values: [[!!value]] }],
      { key: normalizeKey(TEAM_SHEET, email) }
    );
  });
}

export async function saveEmailSidebar(callerEmail, email, key, value) {
  await assertRolesAdmin(callerEmail);
  email = safeStr(email).trim().toLowerCase();
  const keys = SIDEBAR_KEYS.map((p) => p.key);
  const idx = keys.indexOf(key);
  if (idx === -1) throw new Error('Unknown sidebar key');

  await patchMongoMirrorRowByKey(SIDEBAR_SHEET, normalizeKey(SIDEBAR_SHEET, email), { [1 + idx]: !!value });
  clearRolesCache();
  await enqueueSheetReplay('roles.saveEmailSidebar', [callerEmail, email, key, value], { actor: callerEmail });
  return 'OK';
}

/** The outbox replay target for saveEmailSidebar above — same shape as
 *  saveEmailPermissionSheetWrite's own doc comment. */
export async function saveEmailSidebarSheetWrite(callerEmail, email, key, value) {
  await assertRolesAdmin(callerEmail);
  email = safeStr(email).trim().toLowerCase();
  const keys = SIDEBAR_KEYS.map((p) => p.key);
  const idx = keys.indexOf(key);

  await withSheetLock(SIDEBAR_SHEET, async () => {
    const targetRow = await findRowIndexByEmail(SIDEBAR_SHEET, email);
    if (targetRow === -1) throw new Error(`Email not found: ${email}`);
    await updateCell(SIDEBAR_SHEET, targetRow, 1 + idx, !!value);
    await patchMongoMirrorRow(
      SIDEBAR_SHEET, targetRow,
      [{ range: `'${SIDEBAR_SHEET}'!${colLetter(1 + idx)}${targetRow}`, values: [[!!value]] }],
      { key: normalizeKey(SIDEBAR_SHEET, email) }
    );
  });
}

export async function addTeamAccount(callerEmail, email, name) {
  await assertRolesAdmin(callerEmail);
  email = safeStr(email).trim().toLowerCase();
  name = safeStr(name).trim();
  if (!email || !email.includes('@')) throw new Error('Valid email is required');
  const table = await loadTeamPermTable();
  if (table[email]) throw new Error(`Email already exists: ${email}`);

  const tRow = [email, name, false, ...PERMISSION_KEYS.map(() => false), ...PERMISSION_KEYS.map(() => false)];
  await upsertMongoMirrorRowByKey(TEAM_SHEET, normalizeKey(TEAM_SHEET, email), tRow);

  const sRow = [email, ...SIDEBAR_KEYS.map(() => true)];
  await upsertMongoMirrorRowByKey(SIDEBAR_SHEET, normalizeKey(SIDEBAR_SHEET, email), sRow);

  clearRolesCache();
  await enqueueSheetReplay('roles.addTeamAccount', [callerEmail, email, name], { actor: callerEmail });
  return 'OK';
}

/** The outbox replay target for addTeamAccount above — the real live-Sheets
 *  appends only; the Mongo mirror is already upserted above. */
export async function addTeamAccountSheetWrite(callerEmail, email, name) {
  await assertRolesAdmin(callerEmail);
  email = safeStr(email).trim().toLowerCase();
  name = safeStr(name).trim();

  const tRow = [email, name, false, ...PERMISSION_KEYS.map(() => false), ...PERMISSION_KEYS.map(() => false)];
  await withSheetLock(TEAM_SHEET, () => appendRow(TEAM_SHEET, tRow));

  const sRow = [email, ...SIDEBAR_KEYS.map(() => true)];
  await withSheetLock(SIDEBAR_SHEET, () => appendRow(SIDEBAR_SHEET, sRow));
}

export async function removeTeamAccount(callerEmail, email) {
  await assertRolesAdmin(callerEmail);
  email = safeStr(email).trim().toLowerCase();

  const table = await loadTeamPermTable();
  if (!table[email]) throw new Error(`Email not found: ${email}`);

  await softDeleteMongoMirrorByKey(TEAM_SHEET, normalizeKey(TEAM_SHEET, email));
  await softDeleteMongoMirrorByKey(SIDEBAR_SHEET, normalizeKey(SIDEBAR_SHEET, email));

  clearRolesCache();
  await enqueueSheetReplay('roles.removeTeamAccount', [callerEmail, email], { actor: callerEmail });
  return 'OK';
}

/** The outbox replay target for removeTeamAccount above — the real
 *  live-Sheets row deletes only; the Mongo mirror is already soft-deleted
 *  above. Resolves rows fresh from a live read, same as every other replay
 *  target in this codebase. */
export async function removeTeamAccountSheetWrite(callerEmail, email) {
  await assertRolesAdmin(callerEmail);
  email = safeStr(email).trim().toLowerCase();

  await withSheetLock(TEAM_SHEET, async () => {
    const targetRow = await findRowIndexByEmail(TEAM_SHEET, email);
    if (targetRow !== -1) await deleteRows(TEAM_SHEET, [targetRow]);
  });

  await withSheetLock(SIDEBAR_SHEET, async () => {
    const targetRow = await findRowIndexByEmail(SIDEBAR_SHEET, email);
    if (targetRow !== -1) await deleteRows(SIDEBAR_SHEET, [targetRow]);
  });
}
