/**
 * src/controllers/adminController.js
 *
 * Admin API — protected by adminAuth middleware.
 * Returns full analytics: stats, top sections, and a merged chronological log feed.
 */

'use strict';

import {
  getStats,
  getTopSections,
  getLogFeed,
  getIpLabels,
  setIpLabel as repoSetIpLabel,
  deleteIpLabel as repoDeleteIpLabel,
  deleteLogEntries,
  deleteLogsByIp as repoDeleteLogsByIp,
  getStarredLogs,
  setStarredLog as repoSetStarredLog,
} from '../repositories/analyticsRepository.js';
import { getPool } from '../config/database.js';
import logger from '../config/logger.js';

/**
 * GET /admin/analytics?limit=N
 * Returns: { stats, topSections, logFeed, ipLabels, starredLogs }
 */
export async function getAnalytics(req, res, next) {
  try {
    const limit = parseInt(req.query.limit, 10) || 200;
    const db = getPool();

    const [stats, topSections, logFeed, ipLabels, starredLogs] = await Promise.all([
      getStats(db),
      getTopSections(db),
      getLogFeed(db, limit),
      getIpLabels(db),
      getStarredLogs(db),
    ]);

    logger.info('Admin: analytics fetched', { logEntries: logFeed.length });

    res.status(200).json({ stats, topSections, logFeed, ipLabels, starredLogs });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /admin/star-log
 * Body: { itemKey: string, isStarred: boolean }
 */
export async function starLog(req, res, next) {
  try {
    const { itemKey, isStarred } = req.body || {};
    if (!itemKey) {
      return res.status(400).json({ message: 'itemKey is required.' });
    }
    const db = getPool();
    await repoSetStarredLog(db, itemKey, Boolean(isStarred));
    logger.info('Admin: set starred log', { itemKey, isStarred: Boolean(isStarred) });
    res.status(200).json({ success: true, itemKey, isStarred: Boolean(isStarred) });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /admin/delete-logs
 * Body: { items: [{ type: 'VISIT'|'LIKE'|'SECTION', id: 123 }, ...] }
 */
export async function deleteLogs(req, res, next) {
  try {
    const { items, ip } = req.body || {};
    const db = getPool();
    let deletedCount = 0;

    if (ip) {
      deletedCount = await repoDeleteLogsByIp(db, ip);
      logger.info('Admin: deleted logs by IP', { ip, deletedCount });
    } else if (Array.isArray(items) && items.length > 0) {
      deletedCount = await deleteLogEntries(db, items);
      logger.info('Admin: deleted selected logs', { count: items.length, deletedCount });
    } else {
      return res.status(400).json({ message: 'Must provide items array or ip to delete.' });
    }

    res.status(200).json({ success: true, deletedCount });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /admin/ip-label
 * Body: { ip: string, label: string, color?: string }
 */
export async function setIpLabel(req, res, next) {
  try {
    const { ip, label, color } = req.body || {};
    if (!ip || !label) {
      return res.status(400).json({ message: 'ip and label are required.' });
    }
    const db = getPool();
    const result = await repoSetIpLabel(db, ip, label, color);
    logger.info('Admin: set IP label', { ip, label });
    res.status(200).json({ success: true, ...result });
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /admin/ip-label/:ip
 */
export async function deleteIpLabel(req, res, next) {
  try {
    const ip = req.params.ip || req.query.ip || (req.body && req.body.ip);
    if (!ip) {
      return res.status(400).json({ message: 'ip is required.' });
    }
    const db = getPool();
    await repoDeleteIpLabel(db, ip);
    logger.info('Admin: removed IP label', { ip });
    res.status(200).json({ success: true, ip });
  } catch (err) {
    next(err);
  }
}
