import { Router } from 'express';
import { asyncHandler } from '../middlewares/asyncHandler.js';
import { requireAuth } from '../middlewares/auth.middleware.js';
import * as monthlyReportController from '../controllers/monthlyReportPage.controller.js';

const router = Router();
router.use(requireAuth);
router.get('/', asyncHandler(monthlyReportController.getReport));
router.get('/deployed-detail', asyncHandler(monthlyReportController.getDeployedDetail));

export default router;
