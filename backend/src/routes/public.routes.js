import { Router } from 'express';
import { asyncHandler } from '../middlewares/asyncHandler.js';
import { requirePublicApiKey } from '../middlewares/publicApiAuth.middleware.js';
import * as verifyController from '../controllers/verify.controller.js';
import * as approveController from '../controllers/approve.controller.js';
import * as expiryController from '../controllers/expiry.controller.js';
import * as offLeaseController from '../controllers/offlease.controller.js';
import * as salesOsRenewalController from '../controllers/salesOsRenewal.controller.js';
import * as refundsController from '../controllers/refunds.controller.js';
import * as dashboardController from '../controllers/dashboard.controller.js';
import * as approvalPendingController from '../controllers/approvalPending.controller.js';
import * as monthlyReportController from '../controllers/monthlyReportPage.controller.js';

/**
 * Public, key-gated API (see publicApiAuth.middleware.js — the X-Api-Key
 * header, issued/scoped from the API Access admin screen, is the only auth
 * here; no LMS session/login is involved). Read endpoints (GET) need only a
 * matching read scope; write endpoints (POST) additionally need that
 * domain's `:write` scope AND run "acts as" a real LMS user named on the key
 * (apiKeys.service.js's `actsAsEmail`) — see `reuse()` below and
 * apiKeys.service.js's header comment for why. `accounts` has no write
 * routes at all (WRITE_CAPABLE_DOMAINS) — LMS never writes ledger data.
 *
 * Every handler below reuses the SAME controller function the internal,
 * session-authenticated route calls (see `reuse()`), so this can never
 * quietly drift into a second, out-of-sync copy of the read/write logic — a
 * change to what /api/offlease/dashboard returns, or what saving a stage
 * validates, automatically applies here too.
 */
const router = Router();

/**
 * Runs `controllerFn(shimReq, shimRes)` and forwards whatever it res.json()'d.
 *
 * Reads: `user: null` mirrors an unauthenticated caller; every read path
 * reused here already treats a null user as "unscoped" (see
 * salePersonScopeFor in salePersonAccess.service.js), so a public caller
 * sees the same unfiltered data an unscoped admin session would —
 * consistent with every domain here being fully exposed by design.
 *
 * Writes (`write: true`): `user: { email: req.actsAsEmail }`, set by
 * requirePublicApiKey's write check — the controller (and anything it calls,
 * including offlease.service.js's internal checkActionPermission) runs
 * exactly as if that real LMS user made the call themselves, body included.
 *
 * `rateViaApiKey: true` (deployed-summary/detail only — explicit request
 * 2026-11-16, "deployed sheet api acess for rate data" + "api key"): sets
 * `user.viaApiKey`, which dashboard.service.js's canSeeRate() treats as
 * equivalent to one of its three named logins — Rate is pricing data,
 * hidden from every OTHER public/session caller by design, so this is
 * deliberately opt-in per route, never a blanket "null user sees
 * everything" change.
 */
function reuse(controllerFn, { write = false, rateViaApiKey = false } = {}) {
  return (req, res, next) => {
    const user = write ? { email: req.actsAsEmail } : rateViaApiKey ? { viaApiKey: true } : null;
    const shimReq = { user, query: req.query, params: req.params, body: req.body };
    const shimRes = { json: (data) => res.json(data), status() { return this; } };
    Promise.resolve(controllerFn(shimReq, shimRes)).catch(next);
  };
}

/* ---------------- leases (Verify / Approve / Expiry) ---------------- */
router.get('/leases/verify', requirePublicApiKey('leases'), asyncHandler(reuse(verifyController.getData)));
router.get('/leases/approve', requirePublicApiKey('leases'), asyncHandler(reuse(approveController.getData)));
router.get('/leases/approve/history', requirePublicApiKey('leases'), asyncHandler(reuse(approveController.getHistory)));
// ?filter=pending|expired|... — same query param as the internal endpoint.
router.get('/leases/expiry', requirePublicApiKey('leases'), asyncHandler(reuse(expiryController.list)));

/* ---- leases: write (requires leases:write or all:write — see reuse() above) ---- */
// Body: { timestamp, status, billingType, invoiceType, linkContainer }
router.post('/leases/verify/:containerNo/action', requirePublicApiKey('leases', { write: true }), asyncHandler(reuse(verifyController.saveAction, { write: true })));
// Body: { timestamp, status } — status: 'Approved' | 'Rejected'
router.post('/leases/approve/:containerNo/action', requirePublicApiKey('leases', { write: true }), asyncHandler(reuse(approveController.saveByRow, { write: true })));
// Body: { rowId, timestamp, status }
router.post('/leases/expiry/action', requirePublicApiKey('leases', { write: true }), asyncHandler(reuse(expiryController.saveAction, { write: true })));

/* ---------------- off-lease pipeline ---------------- */
router.get('/offlease/dashboard', requirePublicApiKey('offlease'), asyncHandler(reuse(offLeaseController.getDashboardData)));
// ?stage=1..8 — same query param as the internal endpoint.
router.get('/offlease/stage', requirePublicApiKey('offlease'), asyncHandler(reuse(offLeaseController.getData)));
router.get('/offlease/approval', requirePublicApiKey('offlease'), asyncHandler(reuse(offLeaseController.getApprovalData)));
// ?leaseId= optional, same as the internal endpoint.
router.get('/offlease/:containerNo/detail', requirePublicApiKey('offlease'), asyncHandler(reuse(offLeaseController.getContainerDetail)));

/* ---- off-lease: write (requires offlease:write or all:write) ----
   Both of these check permission a SECOND time internally against
   actsAsEmail (offlease.service.js's checkActionPermission for the specific
   stage / the approval gate) — a key acting as someone without that
   specific stage's permission gets ACCESS_DENIED here even with a
   write-scoped key, same as if that person tried it in the app. */
// Body: whatever that stage's form fields are (same shape as the internal form).
router.post('/offlease/:containerNo/stage/:stage', requirePublicApiKey('offlease', { write: true }), asyncHandler(reuse(offLeaseController.saveStage, { write: true })));
// Body: { status } — status: 'Approved' | 'Rejected'
router.post('/offlease/:containerNo/approval', requirePublicApiKey('offlease', { write: true }), asyncHandler(reuse(offLeaseController.saveApprovalAction, { write: true })));

/* ---------------- accounts / invoice ledger (read-only — see WRITE_CAPABLE_DOMAINS) ---------------- */
// ?clientName= optional, same as the internal endpoint.
router.get('/accounts/:containerNo/outstanding', requirePublicApiKey('accounts'), asyncHandler(reuse(offLeaseController.getOutstanding)));

/* ---------------- off-lease efficiency (read-only — see WRITE_CAPABLE_DOMAINS) ---------------- */
// No params — same aggregate every internal caller of GET /offlease/efficiency sees.
router.get('/offlease/efficiency', requirePublicApiKey('offleaseefficiency'), asyncHandler(reuse(offLeaseController.getEfficiencyData)));

/* ---------------- Sales OS renewal handoff (read-only) ----------------
   The renewals themselves are SAVED via the session-authenticated SSO flow
   (routes/sso.routes.js) — this is the read-back Sales OS's own server
   polls to display what was renewed. ?existingLeadId= or ?from=&to=&employeeCode=. */
router.get('/sales-os/renewals', requirePublicApiKey('salesos'), asyncHandler(reuse(salesOsRenewalController.listRenewals)));
// ?companyNames=Name+A,Name+B,... — lets Sales OS's own backend batch-check
// which KAM companies have a Lease match, to drive a "Lease" nav filter.
router.get('/sales-os/company-match', requirePublicApiKey('salesos'), asyncHandler(reuse(salesOsRenewalController.companyMatch)));
// ?employeeCode=X or ?employeeCodes=X,Y,Z — per-salesperson dashboard numbers.
router.get('/sales-os/renewal-stats', requirePublicApiKey('salesos'), asyncHandler(reuse(salesOsRenewalController.renewalStats)));
// ?employeeCode=X&year=&month= — the "Total renewals" scorecard's count + detail rows.
router.get('/sales-os/renewal-log', requirePublicApiKey('salesos'), asyncHandler(reuse(salesOsRenewalController.renewalLog)));
// ?employeeCode=X or ?employeeCodes=X,Y,Z — draft/rejected/awaiting-approval/
// approved renewals, sourced from Lease's own live pages (not just the ones
// submitted via the SSO flow). See salesOsRenewal.service.js#getRenewalPipeline.
router.get('/sales-os/renewal-pipeline', requirePublicApiKey('salesos'), asyncHandler(reuse(salesOsRenewalController.renewalPipeline)));

/* ---------------- refunds (read-only — see WRITE_CAPABLE_DOMAINS) ----------------
   refundsController.list's own doc comment covers why a null (public) caller
   is safe here — getRefundEntries treats it as already-authorized by the key's
   domain scope, same as every other read below. */
router.get('/refunds', requirePublicApiKey('refunds'), asyncHandler(reuse(refundsController.list)));

/* ---------------- renew & document (read-only) ----------------
   Same underlying expiryController.list the 'leases' domain's own
   /leases/expiry route reuses (see above) — but the filter is FORCED here,
   not taken from the caller's query string, so a key scoped to only
   'renewdocument' can't widen it into 'pending'/'expired' (the 'leases'
   domain's own concern) just by passing a different ?filter=. */
router.get('/renew-document', requirePublicApiKey('renewdocument'), asyncHandler((req, res, next) => {
  req.query = { ...req.query, filter: 'documents' };
  return reuse(expiryController.list)(req, res, next);
}));
router.get('/renew-document/approval-pending', requirePublicApiKey('renewdocument'), asyncHandler((req, res, next) => {
  req.query = { ...req.query, filter: 'approval' };
  return reuse(expiryController.list)(req, res, next);
}));

/* ---------------- deployed summary (read-only) ---------------- */
router.get('/deployed-summary', requirePublicApiKey('deployedsummary'), asyncHandler(reuse(dashboardController.getDeployedSummary)));
// ?month=&category=&type=&size= — same query params as the internal endpoint.
// Includes Rate (see reuse()'s rateViaApiKey doc comment above) — unlike
// every other caller of this same function, a valid 'deployedsummary'-scoped
// API key sees real Rate values instead of ''.
router.get('/deployed-summary/detail', requirePublicApiKey('deployedsummary'), asyncHandler(reuse(dashboardController.getDeployedDetail, { rateViaApiKey: true })));

/* ---------------- reports (read-only) ----------------
   The Reports page's own Off-Lease section is GET /offlease/dashboard,
   already covered by the 'offlease' domain above — not duplicated here.
   reports/off-lease below is a DIFFERENT shape for the same underlying
   data: a flat { data, count } row list (same convention as the two
   renewal/new-lease reports here), for a reporting/BI consumer that wants
   the plain record list rather than the Dashboard's nested { kpis, items }
   — explicit request 2026-10-30 ("report not aese api for total
   offlease"). Still gated on the 'reports' key domain, not 'offlease'. */
router.get('/reports/renewal-log', requirePublicApiKey('reports'), asyncHandler(reuse(expiryController.renewalLog)));
router.get('/reports/new-lease', requirePublicApiKey('reports'), asyncHandler(reuse(expiryController.newLeaseReport)));
router.get('/reports/off-lease', requirePublicApiKey('reports'), asyncHandler(reuse(offLeaseController.getTotalReport)));

/* ---------------- monthly report (read-only) ----------------
   Same two endpoints the Monthly Report page uses (monthlyReportPage.controller.js):
   ?month=YYYY-MM for every tab's data, and ?month=&category= for the containers
   behind a Deployed Summary figure. Counts and lists only — Rate is never in it. */
router.get('/monthly-report', requirePublicApiKey('monthlyreport'), asyncHandler(reuse(monthlyReportController.getReport)));
router.get('/monthly-report/deployed-detail', requirePublicApiKey('monthlyreport'), asyncHandler(reuse(monthlyReportController.getDeployedDetail)));

/* ---------------- approval pending (CEO refunds + Inspection approvals) ----------------
   Read: both queues. Write (approvalpending:write, acts as the key's LMS user):
   bulk-approve many items in one call — see approvalPending.controller.js. */
router.get('/approval-pending', requirePublicApiKey('approvalpending'), asyncHandler(reuse(approvalPendingController.list)));
// Body: { decision?: "approve"|"reject" (default approve), remarks (required for reject), items: [{ type: "ceo", rowNum }, { type: "inspection", container, rowNum }] }
router.post('/approval-pending/approve', requirePublicApiKey('approvalpending', { write: true }), asyncHandler(reuse(approvalPendingController.bulkApprove, { write: true })));

export default router;
