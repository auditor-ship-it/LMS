import { Router } from 'express';
import { asyncHandler } from '../middlewares/asyncHandler.js';
import * as controller from '../controllers/finalConfirmationInvoiceLink.controller.js';

/**
 * No-login Accounts invoice page for Stage 4.5 — explicit request 2026-12-19.
 * Reached only via the signed link in the "please raise PI / Tax Invoice"
 * mail. Same posture as inspectionApprovalReview.routes.js: deliberately NOT
 * behind requireAuth, the token itself is the authorization.
 */
const router = Router();

router.get('/', asyncHandler(controller.getForLink));
router.post('/save', asyncHandler(controller.saveViaLink));
router.post('/note', asyncHandler(controller.addNoteViaLink));

export default router;
