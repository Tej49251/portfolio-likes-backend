/**
 * src/repositories/analyticsRepository.js
 *
 * All data access for analytics tables.
 * Uses parameterized queries throughout — no raw user input in SQL.
 */

'use strict';

// ── Writes ──────────────────────────────────────────────────────────────────

export async function insertVisit(db, { ip, ipHash, isOwner, browser, os, screenSize, referrer, timezone }) {
  const visitorIp = ip || ipHash || 'unknown';
  const ownerFlag = Boolean(isOwner);
  await db.query(
    `INSERT INTO visits (ip, ip_hash, is_owner, browser, os, screen_size, referrer, timezone, visited_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
    [visitorIp, visitorIp, ownerFlag, browser || null, os || null, screenSize || null, referrer || null, timezone || null]
  );
}

export async function insertSectionView(db, ip, section, isOwner = false) {
  const visitorIp = ip || 'unknown';
  const ownerFlag = Boolean(isOwner);
  // Prevent abuse: max 1 row per ip+section per 10 minutes
  const existing = await db.query(
    `SELECT id FROM section_views
     WHERE (ip = $1 OR ip_hash = $1) AND section = $2 AND viewed_at > NOW() - INTERVAL '10 minutes'
     LIMIT 1`,
    [visitorIp, section]
  );
  if (existing.rows.length > 0) return; // deduplicate
  await db.query(
    `INSERT INTO section_views (ip, ip_hash, section, is_owner, viewed_at) VALUES ($1, $1, $2, $3, NOW())`,
    [visitorIp, section, ownerFlag]
  );
}

export async function insertLike(db, ip, isOwner = false) {
  const visitorIp = ip || 'unknown';
  const ownerFlag = Boolean(isOwner);
  await db.query(
    `INSERT INTO likes_log (ip, ip_hash, is_owner, liked_at) VALUES ($1, $1, $2, NOW())`,
    [visitorIp, ownerFlag]
  );
}

// ── Stats ────────────────────────────────────────────────────────────────────

export async function getStats(db) {
  const result = await db.query(`
    SELECT
      (SELECT COUNT(*)                     FROM visits)                                                   AS total_visits,
      (SELECT COUNT(DISTINCT COALESCE(ip, ip_hash)) FROM visits)                                          AS unique_visitors,
      (SELECT COUNT(*)                     FROM likes_log)                                                AS total_likes,
      (SELECT COUNT(*)                     FROM section_views)                                            AS total_section_views,
      (SELECT COUNT(*)                     FROM visits    WHERE visited_at > NOW() - INTERVAL '24 hours') AS today_visits,
      (SELECT COUNT(*)                     FROM likes_log WHERE liked_at   > NOW() - INTERVAL '24 hours') AS today_likes
  `);
  const r = result.rows[0];
  return {
    totalVisits:      parseInt(r.total_visits,       10),
    uniqueVisitors:   parseInt(r.unique_visitors,    10),
    totalLikes:       parseInt(r.total_likes,        10),
    totalSectionViews:parseInt(r.total_section_views,10),
    todayVisits:      parseInt(r.today_visits,       10),
    todayLikes:       parseInt(r.today_likes,        10),
  };
}

export async function getTopSections(db) {
  const result = await db.query(`
    SELECT section, COUNT(*) AS views
    FROM section_views
    GROUP BY section
    ORDER BY views DESC
    LIMIT 10
  `);
  return result.rows.map(r => ({ section: r.section, views: parseInt(r.views, 10) }));
}

// ── Combined log feed (visits + likes + section_views merged by time) ─────────

export async function getLogFeed(db, limit = 200) {
  const safe = Math.min(Math.max(1, parseInt(limit, 10) || 200), 1000);
  const result = await db.query(`
    SELECT 'VISIT'   AS type, id, COALESCE(ip, ip_hash) AS ip, is_owner,
           visited_at  AS ts,
           browser, os, screen_size AS screen, referrer, timezone,
           NULL AS section
    FROM visits
    UNION ALL
    SELECT 'LIKE'    AS type, id, COALESCE(ip, ip_hash) AS ip, is_owner,
           liked_at    AS ts,
           NULL, NULL, NULL, NULL, NULL, NULL
    FROM likes_log
    UNION ALL
    SELECT 'SECTION' AS type, id, COALESCE(ip, ip_hash) AS ip, is_owner,
           viewed_at   AS ts,
           NULL, NULL, NULL, NULL, NULL, section
    FROM section_views
    ORDER BY ts DESC
    LIMIT $1
  `, [safe]);
  return result.rows;
}

// ── IP Labels (custom nicknames/tags) ────────────────────────────────────────

export async function getIpLabels(db) {
  try {
    const result = await db.query(`SELECT ip, label, color, updated_at FROM ip_labels ORDER BY updated_at DESC`);
    const map = {};
    for (const row of result.rows) {
      map[row.ip] = { label: row.label, color: row.color || '#fbbf24' };
    }
    return map;
  } catch {
    return {};
  }
}

export async function setIpLabel(db, ip, label, color = '#fbbf24') {
  if (!ip || !label) return null;
  const cleanIp = String(ip).trim();
  const cleanLabel = String(label).trim().slice(0, 50);
  const cleanColor = String(color).trim().slice(0, 20);

  await db.query(`
    INSERT INTO ip_labels (ip, label, color, updated_at)
    VALUES ($1, $2, $3, NOW())
    ON CONFLICT (ip) DO UPDATE
      SET label = EXCLUDED.label,
          color = EXCLUDED.color,
          updated_at = NOW()
  `, [cleanIp, cleanLabel, cleanColor]);

  return { ip: cleanIp, label: cleanLabel, color: cleanColor };
}

export async function deleteIpLabel(db, ip) {
  if (!ip) return false;
  await db.query(`DELETE FROM ip_labels WHERE ip = $1`, [String(ip).trim()]);
  return true;
}

// ── Starred logs (protected from deletion) ───────────────────────────────────

export async function getStarredLogs(db) {
  try {
    const result = await db.query(`SELECT item_key FROM starred_logs`);
    return result.rows.map(r => r.item_key);
  } catch {
    return [];
  }
}

export async function setStarredLog(db, itemKey, isStarred) {
  if (!itemKey) return false;
  const key = String(itemKey).trim();
  if (isStarred) {
    await db.query(
      `INSERT INTO starred_logs (item_key, starred_at) VALUES ($1, NOW()) ON CONFLICT (item_key) DO NOTHING`,
      [key]
    );
  } else {
    await db.query(`DELETE FROM starred_logs WHERE item_key = $1`, [key]);
  }
  return true;
}

// ── Delete logs ──────────────────────────────────────────────────────────────

export async function deleteLogEntries(db, items = []) {
  if (!Array.isArray(items) || items.length === 0) return 0;

  const visitIds = [];
  const likeIds = [];
  const sectionIds = [];

  for (const item of items) {
    if (!item || !item.id || !item.type) continue;
    const id = parseInt(item.id, 10);
    if (isNaN(id)) continue;

    const type = String(item.type).toUpperCase();
    if (type === 'VISIT') visitIds.push(id);
    else if (type === 'LIKE') likeIds.push(id);
    else if (type === 'SECTION') sectionIds.push(id);
  }

  let totalDeleted = 0;

  if (visitIds.length > 0) {
    const res = await db.query(`DELETE FROM visits WHERE id = ANY($1::int[])`, [visitIds]);
    totalDeleted += res.rowCount || 0;
  }
  if (likeIds.length > 0) {
    const res = await db.query(`DELETE FROM likes_log WHERE id = ANY($1::int[])`, [likeIds]);
    totalDeleted += res.rowCount || 0;
  }
  if (sectionIds.length > 0) {
    const res = await db.query(`DELETE FROM section_views WHERE id = ANY($1::int[])`, [sectionIds]);
    totalDeleted += res.rowCount || 0;
  }

  return totalDeleted;
}

export async function deleteLogsByIp(db, ip) {
  if (!ip) return 0;
  const targetIp = String(ip).trim();
  let totalDeleted = 0;

  const res1 = await db.query(`DELETE FROM visits WHERE ip = $1 OR ip_hash = $1`, [targetIp]);
  totalDeleted += res1.rowCount || 0;

  const res2 = await db.query(`DELETE FROM likes_log WHERE ip = $1 OR ip_hash = $1`, [targetIp]);
  totalDeleted += res2.rowCount || 0;

  const res3 = await db.query(`DELETE FROM section_views WHERE ip = $1 OR ip_hash = $1`, [targetIp]);
  totalDeleted += res3.rowCount || 0;

  return totalDeleted;
}
