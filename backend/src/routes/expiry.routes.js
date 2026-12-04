import { Router } from 'express';
import { asyncHandler } from '../middlewares/asyncHandler.js';
import { requireAuth } from '../middlewares/auth.middleware.js';
import { requirePermission } from '../middlewares/permission.middleware.js';
import * as expiryController from '../controllers/expiry.controller.js';

const router = Router();
router.use(requireAuth);

// Read-only — no dedicated permission gate in the original (getExpiryDataByFilter).
router.get('/', asyncHandler(expiryController.list));

/* Renewal Log as report rows, for the month-wise Renewal report. Read-only,
   so it follows the same open-read convention as the list above. */
router.get('/renewal-log', asyncHandler(expiryController.renewalLog));
router.get('/new-lease-report', asyncHandler(expiryController.newLeaseReport));

/* Read-only refresh of the Sales CRM salesperson map — it mutates nothing,
   in this app or the CRM, so it follows the same open-read convention as the
   GETs above rather than sitting behind an action permission. POST (not GET)
   because it must bust the cached reads, which responseCache only does for
   non-GET requests. */
router.post('/sale-person/refresh', asyncHandler(expiryController.refreshSalePersons));

router.post('/documents/upload', requirePermission('document'), asyncHandler(expiryController.uploadDocument));
router.post('/documents/complete', requirePermission('document'), asyncHandler(expiryController.completeDocumentStage));

router.post('/action', requirePermission('expiry'), asyncHandler(expiryController.saveAction));
/* Synchronous (non-Fast) variant — used ONLY by callers that immediately
   follow this with a live-Sheets-dependent read (see saveActionSync's own
   doc comment on the backend for the exact bug this fixes). */
router.post('/action-sync', requirePermission('expiry'), asyncHandler(expiryController.saveActionSync));
/* Reverses saveAction — explicit request 2026-09-30, see
   sendExpiryToPendingFast's own doc comment on the backend. */
router.post('/renewal/send-back-to-pending', requirePermission('expiry'), asyncHandler(expiryController.sendBackToPending));

router.post('/remark', requirePermission('expiry'), asyncHandler(expiryController.saveRemark));

router.post('/renewal/complete-document-stage', requirePermission('renew'), asyncHandler(expiryController.completeRenewalDocStage));
router.post('/renewal/save-document-draft', requirePermission('renew'), asyncHandler(expiryController.saveRenewalDraft));
/* Approval gate itself is enforced inside decideRenewalApproval
   (checkActionPermission('renewApproval', ...)) — no requirePermission(...)
   here, same "per-action, not per-route" pattern offlease.routes.js uses for
   its own per-stage actions. */
router.post('/renewal/decide-approval', asyncHandler(expiryController.decideRenewalApproval));

/* "Renew via Sales CRM" handoff. The picker list is read-only (same
   open-read convention as the GETs above); minting the actual signed link
   sits behind the 'renew' permission — same gate as the renewal workflow's
   other action above, since a minted link identifies the caller to another
   system. */
router.get('/renewal-companies/containers', asyncHandler(expiryController.companyContainers));
router.post('/renewal-link', requirePermission('renew'), asyncHandler(expiryController.renewalLink));

/* Renewal Submission Log — explicit request 2026-12-03, see
   expiry.controller.js's own comment. Same "no route-level permission gate"
   pattern as decide-approval just above: checkActionPermission('renewApproval', ...)
   is enforced inside decideRenewalSubmissionLog itself; the GET is read-only
   so it follows the open-read convention the rest of this file's GETs use. */
router.get('/renewal-submission-log/pending', asyncHandler(expiryController.renewalSubmissionLogPending));
router.post('/renewal-submission-log/:id/decide', asyncHandler(expiryController.decideRenewalSubmissionLog));

/* Renew Approval Pending's own live-comment thread, explicit request
   2026-10-05 — same "no route-level permission gate" pattern as Off-Lease's
   own remarks (offlease.routes.js): who may post is checked inside the
   service (document/renew/renewApproval), and the GET's visibility is scoped
   to the caller's own Approval Pending rows (see renewRemarks.service.js's
   assertVisible), not a blanket route permission. */
router.get('/renewal/:containerNo/remarks', asyncHandler(expiryController.getRenewRemarkThread));
router.post('/renewal/:containerNo/remarks', asyncHandler(expiryController.addRenewRemark));
router.put('/renewal/remarks/:remarkId', asyncHandler(expiryController.updateRenewRemark));
router.delete('/renewal/remarks/:remarkId', asyncHandler(expiryController.deleteRenewRemark));

export default router;
