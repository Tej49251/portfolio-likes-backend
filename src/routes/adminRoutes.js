/**
 * src/routes/adminRoutes.js
 *
 * Admin API routes — all protected by adminAuth middleware.
 * Only called from the local admin server at 127.0.0.1.
 */

'use strict';

import { Router } from 'express';
import { adminAuth } from '../middleware/adminAuth.js';
import {
  getAnalytics,
  deleteLogs,
  setIpLabel,
  deleteIpLabel,
  starLog,
} from '../controllers/adminController.js';

const router = Router();

router.use(adminAuth);

// GET /admin/analytics?limit=N
router.get('/analytics', getAnalytics);

// POST /admin/delete-logs
router.post('/delete-logs', deleteLogs);

// POST /admin/star-log
router.post('/star-log', starLog);

// POST /admin/ip-label
router.post('/ip-label', setIpLabel);

// DELETE /admin/ip-label/:ip
router.delete('/ip-label/:ip?', deleteIpLabel);

export default router;
