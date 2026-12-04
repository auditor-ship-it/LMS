import { Router } from 'express';
import { asyncHandler } from '../middlewares/asyncHandler.js';
import * as inspectionApprovalReviewController from '../controllers/inspectionApprovalReview.controller.js';

/**
 * No-login Stage 4A (Inspection Approval) review — explicit request
 * 2026-12-04 ("link kiya tho bina login password ke dirct woh open hoye").
 * Reached only via a signed link (?rowNum=&containerNo=&token=) minted by
 * offlease.service.js's _mintInspectionApprovalReviewLink — same
 * no-session convention as refundReview.routes.js: deliberately NOT behind
 * requireAuth, the token itself is the authorization.
 */
const router = Router();

router.get('/', asyncHandler(inspectionApprovalReviewController.getForReview));
router.post('/decide', asyncHandler(inspectionApprovalReviewController.decideViaLink));

export default router;
