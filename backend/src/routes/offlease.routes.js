import { Router } from 'express';
import { asyncHandler } from '../middlewares/asyncHandler.js';
import { requireAuth } from '../middlewares/auth.middleware.js';
import * as offLeaseController from '../controllers/offlease.controller.js';

const router = Router();
router.use(requireAuth);

/* Core pipeline (1,2,3,4,5,6,7 displayed — internal 1,6,7,3,5,11,8). Per-stage
   permission (offlease1..offlease8, offlease11) is dynamic on the :stage
   param, so it's enforced inside the service rather than via a static
   requirePermission(...) at the route level. */
router.get('/', asyncHandler(offLeaseController.getData)); // ?stage=1..8,11
router.get('/next-lease-id', asyncHandler(offLeaseController.nextLeaseId));
/* Pending count per stage, for the tab badges. */
router.get('/stage-counts', asyncHandler(offLeaseController.getStageCounts));

/* Stage 9 — container movement log (append-only, its own sheet, outside the
   1..8 pipeline). Declared BEFORE the '/:containerNo/...' routes so a literal
   'stage2'/'stage9' first segment can never be read as a container number. */
router.get('/stage2/containers', asyncHandler(offLeaseController.getMovementSources));
router.get('/stage2/container/:containerNo', asyncHandler(offLeaseController.getMovementSource));
router.get('/stage9/movements', asyncHandler(offLeaseController.getMovements));
router.post('/stage9/movements', asyncHandler(offLeaseController.saveMovement));

/* Dashboard live remarks — a comment thread per record, not stage data. */
router.get('/:containerNo/remarks', asyncHandler(offLeaseController.getRemarkThread));
router.post('/:containerNo/remarks', asyncHandler(offLeaseController.addRemark));
router.put('/:containerNo/remarks/:remarkId', asyncHandler(offLeaseController.updateRemark));
router.delete('/:containerNo/remarks/:remarkId', asyncHandler(offLeaseController.deleteRemark));

router.get('/:containerNo/stage/:stage', asyncHandler(offLeaseController.getStageDetail));
router.post('/:containerNo/stage/:stage', asyncHandler(offLeaseController.saveStage));

/* Order No / Agreement PDF / PO PDF / Transportation One Way & Return Way —
 * fetched separately from the stage detail above so the modal isn't slowed
 * down waiting on these (see getOffLeaseCardEnrichment's doc comment). */
router.get('/:containerNo/enrichment', asyncHandler(offLeaseController.getCardEnrichment));

/* Agreement/PO PDF only, no Order No/Transportation — fast lookup for
 * Pending Approval's detail view (OffLeasePage.jsx's ApprovalDetail), which
 * must not wait on the slower multi-sheet Order No fallback the full
 * enrichment above can trigger. See getOffLeaseAgreementPoPdf's doc comment. */
router.get('/:containerNo/agreement-po-pdf', asyncHandler(offLeaseController.getAgreementPoPdf));

/* Gate-Out photos + merged PDF from the depot's Gate Entry Google Form,
 * explicit request 2026-12-07 — shown on the Stage 1 (Intimation) and Stage
 * 1A (Approval) forms. The second route proxies one file's bytes; see
 * getGateOutFile's doc comment for why a proxy and not a Drive link. */
router.get('/:containerNo/gate-out-photos', asyncHandler(offLeaseController.getGateOutPhotos));
router.get('/:containerNo/gate-out-file/:fileId', asyncHandler(offLeaseController.getGateOutFile));

/* Stage 6 (SD Refunds, internal 11) — this container's own SD Refund
 * entries + HOD/CEO/Accounts status, explicit request 2026-10-01. See
 * getSdRefundsForContainer's own doc comment for why this calls
 * refundsService directly rather than through offlease.service.js. */
router.get('/:containerNo/sd-refunds', asyncHandler(offLeaseController.getSdRefundsForContainer));

/* Stage 2 (Transportation) "Move To Stage" / Send Back — manual alternate-
   disposition move. Declared here, not under /:containerNo/stage/:stage,
   since neither is a normal stage-column save (see saveOffLeaseMoveToStage's
   doc comment in offlease.service.js). */
router.post('/:containerNo/move-to-stage', asyncHandler(offLeaseController.saveMoveToStage));
/* Stage 2's "Client to Client" DO-first flow — explicit request 2026-09-24;
   see saveOffLeaseMoveToStageClientToClientPending's own doc comment. */
router.post('/:containerNo/move-to-stage/client-to-client-pending', asyncHandler(offLeaseController.saveMoveToStageClientToClientPending));
router.post('/:containerNo/send-back', asyncHandler(offLeaseController.saveSendBack));
router.get('/:containerNo/move-history', asyncHandler(offLeaseController.getMoveHistoryForContainer));

/* Stage 1 (Intimation) Hold / Send Back To Stage 1 — same "same row, no
   duplicate" shape as Move To Stage above, declared alongside it for the
   same reason (see saveOffLeaseHold's doc comment in offlease.service.js). */
router.post('/:containerNo/hold', asyncHandler(offLeaseController.saveHold));
/* Dispute — Hold's sibling, added 2026-12-08. Same parking behaviour, its
   own columns, shares the Hold view. Stages 1-3 only. */
router.post('/:containerNo/dispute', asyncHandler(offLeaseController.saveDispute));
router.post('/:containerNo/hold/send-back', asyncHandler(offLeaseController.saveSendBackToStage1));

/* Stage 7 (Payment Status)'s own "Voucher Raised" step — explicit request
   2026-10-03 (see saveOffLeaseVoucherRaised's doc comment in
   offlease.service.js). */
router.post('/:containerNo/voucher-raised', asyncHandler(offLeaseController.saveVoucherRaised));
router.post('/:containerNo/payment-done', asyncHandler(offLeaseController.savePaymentDone));

/* Stage 1 (Intimation) Reject tab's own Send Back — reverses a Rejected
   approval decision AND reopens Stage 1 itself (see
   saveOffLeaseSendRejectedToStage1's doc comment). The Reject action itself
   has no separate route: it's the existing /:containerNo/approval endpoint
   with status = 'Rejected', now also accepting an optional `remarks` body
   field (RejectModal, frontend). */
router.post('/:containerNo/reject/send-back', asyncHandler(offLeaseController.sendRejectedToStage1));

/* Pending Approval queue (between Stage 1 and Stage 2) */
router.get('/approval', asyncHandler(offLeaseController.getApprovalData));
router.post('/:containerNo/approval', asyncHandler(offLeaseController.saveApprovalAction));
/* "Send Back" directly from the Approval desk — reopens Stage 1 for editing
   without cancelling the off-lease request at all (contrast the Reject
   action above, which now cancels it outright). Explicit request
   2026-09-11; see saveOffLeaseSendBackFromApproval's doc comment. */
router.post('/:containerNo/approval/send-back', asyncHandler(offLeaseController.sendBackFromApproval));
/* Stage 1A's "Client to Client" decision — explicit request 2026-09-23; see
   saveOffLeaseApprovalClientToClient's own doc comment. */
router.post('/:containerNo/approval/client-to-client', asyncHandler(offLeaseController.saveApprovalClientToClient));

/* Stage 5 (Billing Reconciliation) "Send Back" to Stage 1 — reopens both
   stages (see saveOffLeaseSendBackFromBilling's doc comment). Declared
   alongside the approval one above for the same reason (not a normal
   stage-column save). */
router.post('/:containerNo/billing/send-back', asyncHandler(offLeaseController.sendBackFromBilling));

/* Shared "Billing multiple" batch code across several containers. NOT under
   /:containerNo — it is about a GROUP, and the containers travel in the
   body. Safe at this position: every /:containerNo route in this file is
   two-segment (/:containerNo/<action>), so none of them can match this
   single-segment path. Adding a bare router.post('/:containerNo') later
   WOULD shadow it, and would have to be declared after this line. */
router.post('/billing-multiple', asyncHandler(offLeaseController.stampBillingMultiple));

/* Stage 4A (Inspection Approval) queue — explicit request 2026-12-02. See
   getOffLeaseInspectionApprovalData/saveOffLeaseInspectionApprovalAction(Fast)'s
   own doc comments in offlease.service.js. Reject IS the send-back here (no
   separate endpoint, unlike Stage 1A's own two-route shape above) — one
   decision call handles both outcomes. */
router.get('/inspection-approval', asyncHandler(offLeaseController.getInspectionApprovalData));
router.post('/:containerNo/inspection-approval', asyncHandler(offLeaseController.saveInspectionApprovalAction));
router.get('/:containerNo/inspection-approval-link', asyncHandler(offLeaseController.getInspectionApprovalReviewLink));

/* Stage 4.5 (Final Confirmation) queue — explicit request 2026-12-03. See
   getOffLeaseFinalConfirmationData/saveOffLeaseFinalConfirmationAction(Fast)'s
   own doc comments in offlease.service.js. Same single-decision shape as
   Stage 4A's own route pair just above. */
router.get('/final-confirmation', asyncHandler(offLeaseController.getFinalConfirmationData));
router.post('/:containerNo/final-confirmation', asyncHandler(offLeaseController.saveFinalConfirmationAction));
router.post('/:containerNo/final-confirmation-table', asyncHandler(offLeaseController.saveFinalConfirmationTable));
router.get('/:containerNo/final-confirmation-table', asyncHandler(offLeaseController.getFinalConfirmationTable));

/* Damage Estimate Report — explicit request 2026-12-02. See
   getOffLeaseDamageEstimateReport's own doc comment. */
router.get('/damage-estimate-report', asyncHandler(offLeaseController.getDamageEstimateReport));

/* Dashboard: pipeline overview (all containers) + single-container lookup */
router.get('/dashboard', asyncHandler(offLeaseController.getDashboardData));
router.get('/efficiency', asyncHandler(offLeaseController.getEfficiencyData));
router.get('/tat-report', asyncHandler(offLeaseController.getTatReport));
router.get('/:containerNo/detail', asyncHandler(offLeaseController.getContainerDetail));
router.get('/:containerNo/outstanding', asyncHandler(offLeaseController.getOutstanding));

/* Tracking-sheet bootstrap — moves a container off "Deployed" onto Off-Lease Tracking */
router.post('/tracking', asyncHandler(offLeaseController.addToTracking));

/* Admin-only: one-time maintenance / repair tools + diagnostics
   (ROLES_ADMIN_EMAILS gate enforced inside each controller via assertRolesAdmin) */
router.post('/admin/copy-approved-data', asyncHandler(offLeaseController.runCopyApprovedData));
router.get('/admin/fms-auto-create/preview', asyncHandler(offLeaseController.previewAutoCreateFromFms));
router.post('/admin/fms-auto-create/run', asyncHandler(offLeaseController.runAutoCreateFromFms));
router.get('/admin/dump-headers', asyncHandler(offLeaseController.dumpHeaders));
router.post('/admin/restore-header-row', asyncHandler(offLeaseController.restoreHeaderRow));
router.post('/admin/fix-email-collision', asyncHandler(offLeaseController.fixEmailCollision));
router.post('/admin/reorder-columns', asyncHandler(offLeaseController.reorderColumns));
router.post('/admin/fix-stage-headers', asyncHandler(offLeaseController.fixStageHeaders));
router.post('/admin/relink-inspection-approvals', asyncHandler(offLeaseController.relinkInspectionApprovals));
router.get('/admin/debug-order-nos/:containerNo', asyncHandler(offLeaseController.debugOrderNos));
router.get('/admin/trace-order-no/:containerNo', asyncHandler(offLeaseController.traceOrder));
router.get('/admin/feeds-new-lease-reff', asyncHandler(offLeaseController.feedsNewLeaseReff));
router.get('/admin/feeds-all-sheets', asyncHandler(offLeaseController.feedsAllSheets));

export default router;
