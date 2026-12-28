/**
 * Port of LMS.js lines 1234-1356: getMyTasks, getEmployeeTasks (the "My Task"
 * pending-work counts + per-employee-code task lookup).
 *
 * LEASE-MANAGEMENT BACKEND NOTE: the original getMyTasks() also sourced
 * pendingBilling/receivablesPending/receivablesAmount/disputesPending via
 * dashboard.service.js/receivables.service.js/disputes.service.js —
 * Collections-domain modules that don't exist in this standalone backend.
 * Those 4 fields were dropped from the output below because
 * lease-management's own MyTaskPage.jsx no longer renders tiles for them
 * (removed earlier) — pendingVerify/pendingApprovals/expiring7/expired now
 * come directly from this backend's own verify/approve/expiry services
 * instead of routing through the dashboard aggregate.
 */
import { SHEETS } from '../config/sheets.config.js';
import { cacheRemove, cacheGetOrLoad } from '../utils/memoryCache.js';
import { AppError } from '../utils/AppError.js';
import { getApproveData } from './approve.service.js';
import { getExpiryDataByFilter } from './expiry.service.js';
import { getVerifyData } from './verify.service.js';
import { getOffLeaseStageCounts, getOffLeaseData, getOffLeaseDashboardData } from './offlease.service.js';
import { getRefundStageCounts } from './refunds.service.js';
import { countNewLeaseQueuePending } from './newLeaseQueue.service.js';
import { getSheetDataFromMongo } from './mongoSheetData.service.js';
import { salePersonScopeFor, scopeCacheKey } from './salePersonAccess.service.js';

const MYTASKS_CACHE_KEY = 'mytasks_v1';

/** Task ownership per email — mirror of the UI's MY_TASK_BY_EMAIL (keep both in sync). */
const MY_TASK_BY_EMAIL_BACKEND = {
  'pushpa.shetty@crystalgroup.in': ['approve', 'offleaseApproval'],
  'sc@crystalgroup.in': ['verify', 'olStage1'],
  'shivani.dhall@crystalgroup.in': ['billing', 'olStage5'],
  'kshirod.khatua@crystalgroup.in': ['olStage2', 'olStage6']
};

/** task key -> [human label, field name in getMyTasks() output] */
const MY_TASK_KEY_META = {
  verify: ['Pending Verify', 'pendingVerify'],
  approve: ['Pending Approvals', 'pendingApprovals'],
  offleaseApproval: ['Off-Lease Pending Approval', 'offleaseApproval'],
  billing: ['Pending Billing', 'pendingBilling'],
  disputes: ['Disputes Pending', 'disputesPending'],
  expiring7: ['Expiring in 7 Days', 'expiring7'],
  expired: ['Already Expired', 'expired'],
  receivables: ['Pending Receivables', 'receivablesPending'],
  renewPending: ['Renew Pending', 'renewPending'],
  renewApprovalPending: ['Renew Approval Pending', 'renewApprovalPending'],
  // Added 2026-11-16 — "New Lease" sidebar badge (newLeaseQueue.service.js).
  newLeasePending: ['New Lease Pending', 'newLeasePending'],
  /* Labels only, updated 2026-08-18 to match the live workflow order in
   * frontend/src/constants/stages.js (WORKFLOW = [1,6,7,3,5,8]) — see the
   * identical fix and full explanation in permissions.config.js's
   * PERMISSION_KEYS. The `olStage1..8` KEYS still map 1:1 to
   * offlease.service.js's OL_STAGE_INFO internal stage numbers and are
   * unchanged; only the human-readable text changes. */
  olStage1: ['Off-Lease Stage 1: Intimation', 'olStage1'],
  // Explicit request 2026-09-29 — a separate card for Stage 1's own Hold
  // sub-queue (see offlease.service.js's getOffLeaseData `filter: 'hold'`
  // branch), distinct from olStage1's plain pending count above.
  olStage1Hold: ['Off-Lease Stage 1 Hold', 'olStage1Hold'],
  olStage2: ['Off-Lease (Retired) Lifting / Arrival', 'olStage2'],
  olStage3: ['Off-Lease Stage 5: Inspection Checklist', 'olStage3'],
  olStage4: ['Off-Lease (Retired) Quotation / Order', 'olStage4'],
  olStage5: ['Off-Lease Stage 6: Final Billing', 'olStage5'],
  olStage6: ['Off-Lease Stage 2: Transportation', 'olStage6'],
  olStage7: ['Off-Lease Stage 4: Gate In', 'olStage7'],
  // RELABELED 2026-10-05 "FMS Closed" -> "Payment Status", matching the
  // Off-Lease dashboard's own Stage 7 card (PipelineDashboard.jsx).
  olStage8: ['Off-Lease Stage 7: Payment Status', 'olStage8'],
  // ADDED 2026-10-05 (explicit request) — internal stage 11 (SD Refunds,
  // display Stage 6) plus its approval gates, matching the Off-Lease
  // dashboard scorecards. REWORKED 2026-10-07: HOD (6A) -> Accounts (6B) ->
  // CEO (6C), CEO conditional on the SD Amount to be Refunded.
  olStage11: ['Off-Lease Stage 6: SD Refunds', 'olStage11'],
  sdRefundsHod: ['Off-Lease Stage 6A: HOD Approval', 'sdRefundsHod'],
  sdRefundsAccounts: ['Off-Lease Stage 6B: Accounts Approval', 'sdRefundsAccounts'],
  sdRefundsCeo: ['Off-Lease Stage 6C: CEO Approval', 'sdRefundsCeo'],
  // Added 2026-11-20 — "Stage 1.1 · Billing Send Back" (see
  // out.billingSendBackPending's own doc comment above).
  billingSendBackPending: ['Off-Lease Stage 1.1: Billing Send Back', 'billingSendBackPending']
};

/**
 * "My Task" counts — the pending work across the app, in ONE call. Most
 * getters are read-only DESK totals with no permission check, matching the
 * original: the UI decides WHICH cards to show based on what the user is
 * allowed to act on (verify/approve/billing/off-lease stages are whole-desk
 * work, not owned by one person, so they stay global for every caller).
 *
 * `expired` and `renewPending` are the exception: they are Lease Expiry /
 * Renew & Document counts, and those two pages are user-wise filtered by
 * Sale Person (salePersonAccess.service.js) — so the two "My Task" cards
 * that mirror them must show the SAME scoped number the page itself would,
 * or the sidebar badge and the page it links to would disagree.
 *
 * Because these two fields now vary by caller, the 90s cache is keyed by
 * scope (one of 5 values: the 4 mapped names, or 'all') instead of a single
 * global key — otherwise the first request of the minute would freeze its
 * scope's numbers into what every other caller sees for the next 90s.
 */
export async function getMyTasks(user, force) {
  const scope = await salePersonScopeFor(user);
  const cacheKey = `${MYTASKS_CACHE_KEY}:${scopeCacheKey(scope)}`;
  if (force) { cacheRemove(cacheKey); cacheRemove('dash_v1'); } // force fresh counts

  // cacheGetOrLoad, not a manual get-then-fetch: My Task is this app's
  // landing page, so several browser tabs/users opening it in the same
  // moment used to mean several full, independent copies of everything
  // below (which itself calls getVerifyData/getApproveData/
  // getExpiryDataByFilter x2/getOffLeaseStageCounts — five-plus live Sheets
  // reads) all running at once instead of sharing one.
  return cacheGetOrLoad(cacheKey, 90, async () => {
    const out = {
      pendingVerify: 0, pendingApprovals: 0, offleaseApproval: 0,
      expiring7: 0, expired: 0, renewPending: 0, renewApprovalPending: 0, newLeasePending: 0,
      olStage1: 0, olStage1Hold: 0, olStage2: 0, olStage3: 0, olStage4: 0, olStage5: 0, olStage6: 0, olStage7: 0, olStage8: 0,
      olStage11: 0, sdRefundsHod: 0, sdRefundsAccounts: 0, sdRefundsCeo: 0,
      // "Stage 1.1 · Billing Send Back" — explicit request 2026-11-20 ("add
      // the stage 4.5 offlease"), for the Daily WhatsApp Report's own
      // pipeline table (dailyWhatsappReportService.js). Not an
      // OL_ACTIVE_STAGE_NUMS entry (see PipelineDashboard.jsx's own doc
      // comment on this StatCard — it's a relabeled view of Stage 1 data,
      // not a real new stage), so it can't come from getOffLeaseStageCounts
      // above like the others; sourced straight from
      // getOffLeaseDashboardData's own kpis.billingSendBackPending below
      // instead, so this can never disagree with the live dashboard card.
      billingSendBackPending: 0,
      // Added 2026-12-28 (explicit request: "all offlease scorecard all stage")
      // — the Off-Lease dashboard's remaining cards that My Task lacked.
      // Sourced from the SAME getOffLeaseDashboardData kpis the dashboard cards
      // read, so the two can never disagree.
      olInspectionApproval: 0, olFinalConfirmation: 0, olStage12: 0,
      /* Which cards the caller should see, or null for "show everything" (the
       * pre-existing, still-default behaviour for anyone not in this map).
       *
       * A Sale-Person-scoped login (salePersonScopeFor — Gauri/Kedar/Sagar/
       * Sapna today) owns leases, not a workflow desk: "Pending Verify
       * (Christopher)" or an Off-Lease stage card is someone else's job and was
       * confusing noise on their own My Task page, so they only get the three
       * cards that are actually theirs — the same three counts
       * salePersonAccess.service.js already scopes above.
       *
       * Deliberately NOT extended to the pre-existing desk-role entries in
       * MY_TASK_BY_EMAIL_BACKEND (Pushpa/Christopher/Shivani/Kshirod) — that map
       * was already used elsewhere (getEmployeeTasks) but never by this page,
       * so restricting it here now would be a first-time behaviour change for
       * four people who did not ask for it. Scoped narrowly to the identical
       * axis already shipped for Lease Expiry / Renew & Document. */
      visibleKeys: scope ? ['expiring7', 'expired', 'renewPending'] : null
    };

    try { out.pendingVerify = ((await getVerifyData()).data || []).length; } catch (e) { /* noop */ }
    try { out.pendingApprovals = ((await getApproveData()).data || []).length; } catch (e) { /* noop */ }

    /* Same "pending" list Lease Expiry's own page bands client-side —
       mirror that banding here so the tile counts always agree with it. */
    try {
      const pending = (await getExpiryDataByFilter('pending', user)).data || [];
      out.expiring7 = pending.filter((r) => r.band === 'critical').length;
      out.expired = pending.filter((r) => r.band === 'overdue').length;
    } catch (e) { /* noop */ }

    /* Count from the EXACT same source as the Renew -> Documents tab ("Awaiting
       Completion"), so the Renew Pending card always matches that list. */
    try { out.renewPending = ((await getExpiryDataByFilter('documents', user)).data || []).length; } catch (e) { /* noop */ }

    /* Renew Approval Pending sidebar badge — explicit request 2026-10-05.
       Same source (filter: 'approval') the ApprovalPendingPage.jsx list
       itself reads, so the badge always matches the page it links to. */
    try { out.renewApprovalPending = ((await getExpiryDataByFilter('approval', user)).data || []).length; } catch (e) { /* noop */ }

    /* "New Lease" sidebar badge — explicit request 2026-11-16. */
    try { out.newLeasePending = await countNewLeaseQueuePending(); } catch (e) { /* noop */ }

    /* olStageN keys map 1:1 to INTERNAL stage numbers — see the mapping comment
       on MY_TASK_KEY_META above. Stages 2 and 4 are retired (no active queue,
       never in OL_ACTIVE_STAGE_NUMS) and simply stay at the 0 default above.
       10 ("LR & Return Transportation") added 2026-09-18 as "Stage 3",
       REMOVED 2026-09-22 (explicit request — Stage 3 itself, and its Invoice
       fields, taken back out of the pipeline entirely). */
    try {
      const { counts: olc, approval } = await getOffLeaseStageCounts();
      out.offleaseApproval = approval ?? 0;
      for (const n of [1, 3, 5, 6, 7, 8, 11]) out[`olStage${n}`] = olc[n] ?? 0;
    } catch (e) { /* noop */ }

    /* Stage 1's own Hold sub-queue — explicit request 2026-09-29, same
       source OffLeasePage.jsx's own Hold tab reads. */
    try { out.olStage1Hold = ((await getOffLeaseData(1, { filter: 'hold' }, user)).data || []).length; } catch (e) { /* noop */ }

    /* "Stage 1.1 · Billing Send Back" — see out.billingSendBackPending's own
       doc comment above for why this goes through getOffLeaseDashboardData
       instead of getOffLeaseStageCounts. Cached 20s on that function's own
       side (OL_DASHBOARD_CACHE_KEY), so this rarely costs a fresh read on
       top of whatever else on the page just triggered one.
       BUG FOUND AND FIXED 2026-11-20 (explicit report, "stage 1 mai pending
       galt hai" — the WhatsApp report's own Stage 1 row read 37, the live
       dashboard's own Stage 1 card reads 17): olStage1 just above is
       getOffLeaseStageCounts' own RAW Stage 1 queue length, which still
       INCLUDES every billing-send-back record (currentStageNum===1 with a
       billingSendBackNote) — PipelineDashboard.jsx's own Stage 1 StatCard
       already subtracts billingSendBackPending from this exact same raw
       number client-side (`kpis.byStage[1] - kpis.billingSendBackPending`,
       see that card's own doc comment, "stage 1 mai fir stage 5 ke send
       back nahi dikhne chahiye hai") — but nothing on THIS backend side
       ever applied that same subtraction, so My Task's own Stage 1 card and
       this report both still showed the undercount-inclusive 37 = 17 + 20.
       Subtracting here fixes it at the source for both. */
    try {
      const kpis = (await getOffLeaseDashboardData(user)).kpis || {};
      out.billingSendBackPending = kpis.billingSendBackPending ?? 0;
      out.olInspectionApproval = kpis.inspectionApproval ?? 0;                                  // Stage 4A (Akash)
      out.olFinalConfirmation = (kpis.finalConfirmation ?? 0) + (kpis.finalConfirmationSentBack ?? 0); // Stage 4.5, same sum as the dashboard card
      out.olStage12 = kpis.byStage?.[12] ?? 0;                                                  // Stage 8 · Payment Done
    } catch (e) { /* noop */ }
    out.olStage1 = Math.max(0, out.olStage1 - out.billingSendBackPending);

    /* Stage 6A/6B/6C — SD Refunds is a separate backend system (own sheet,
       own currentStage field, see refunds.service.js), so its own fetch
       rather than part of getOffLeaseStageCounts above. */
    try {
      const { hod, accounts, ceo } = await getRefundStageCounts();
      out.sdRefundsHod = hod;
      out.sdRefundsAccounts = accounts;
      out.sdRefundsCeo = ceo;
    } catch (e) { /* noop */ }

    return out;
  }); // single-flight: concurrent opens in the same 90s window share one fetch
}

/* ==================== PER-EMPLOYEE TASKS ====================
   The lease data rows carry NO employee code (tasks are owned per WORKFLOW
   POINT, not per data row). The bridge to an employee is the USER sheet:
   employee code (col B) -> email (col D) -> task set -> counts (getMyTasks).
   Some desks (e.g. AR / Receivables) are whole-desk, not per person ->
   assigned=false. */

/** Resolve an employee CODE (USER sheet col B) -> that person's pending-task
 *  counts. Returns null if the code is unknown. force=true bypasses the 90s
 *  task cache. */
export async function getEmployeeTasks(employeeCode, force) {
  const code = String(employeeCode == null ? '' : employeeCode).trim();
  if (!code) throw new AppError('employeeCode is required');

  // --- resolve code -> name + email via the USER sheet (A=name B=id C=pass D=email) ---
  // Read-only lookup, no write follows — safe for the Mongo mirror.
  const { rows } = await getSheetDataFromMongo(SHEETS.USER);
  let name = '', email = '';
  for (const r of rows) {
    if (String(r[1]).trim() === code) {
      name = String(r[0]).trim();
      email = String(r[3]).trim().toLowerCase();
      break;
    }
  }
  if (!email) return null; // unknown employee code

  // --- which tasks belong to this person, with counts from getMyTasks() ---
  const keys = MY_TASK_BY_EMAIL_BACKEND[email];
  /* Scoped to the LOOKED-UP employee (`email`), not whoever is calling this
     endpoint — "Kedar's tasks" must mean Kedar's numbers regardless of who
     asked to see them. */
  const t = (await getMyTasks({ email }, force === true)) || {};
  const tasks = [];
  let total = 0;
  if (keys && keys.length) {
    for (const k of keys) {
      const meta = MY_TASK_KEY_META[k];
      if (!meta) continue;
      const n = t[meta[1]] || 0;
      total += n;
      tasks.push({ key: k, label: meta[0], count: n });
    }
  }
  return {
    employeeCode: code,
    name,
    email,
    assigned: !!(keys && keys.length), // false -> no per-person tasks (e.g. AR desk is whole-desk)
    tasks,
    totalPending: total
  };
}
