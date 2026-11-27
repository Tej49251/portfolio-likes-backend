/**
 * local-admin-server/server.js
 *
 * Local-only admin proxy server.
 *
 * - Listens ONLY on 127.0.0.1 — never accessible from the network
 * - Reads ADMIN_SECRET from local .env file
 * - Serves the dashboard HTML/CSS/JS
 * - Proxies authenticated requests to the Render API
 */

'use strict';

import { config as dotenvConfig } from 'dotenv';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createServer } from 'http';
import { readFileSync } from 'fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

dotenvConfig({ path: join(__dirname, '.env') });

const ADMIN_SECRET  = process.env.ADMIN_SECRET;
const RENDER_API_URL = process.env.RENDER_API_URL;
const PORT          = parseInt(process.env.DASHBOARD_PORT || '3001', 10);
const LOCAL_HOST    = '127.0.0.1';

if (!ADMIN_SECRET || ADMIN_SECRET.length < 32) {
  console.error('ERROR: ADMIN_SECRET missing or too short in local-admin-server/.env');
  process.exit(1);
}
if (!RENDER_API_URL || !/^https:\/\//.test(RENDER_API_URL)) {
  console.error('ERROR: RENDER_API_URL must be set (e.g., https://your-app.onrender.com)');
  process.exit(1);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${LOCAL_HOST}:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/') {
    const html = readFileSync(join(__dirname, '..', 'dashboard', 'index.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(html);
  }
  if (req.method === 'GET' && url.pathname === '/dashboard.css') {
    const css = readFileSync(join(__dirname, '..', 'dashboard', 'dashboard.css'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
    return res.end(css);
  }
  if (req.method === 'GET' && url.pathname === '/dashboard.js') {
    const js = readFileSync(join(__dirname, '..', 'dashboard', 'dashboard.js'), 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    return res.end(js);
  }

  // ── Proxy: /proxy/* → Render /admin/* ────────────────────────────────────
  if (url.pathname.startsWith('/proxy/')) {
    const adminPath = url.pathname.replace(/^\/proxy/, '');
    const targetUrl = `${RENDER_API_URL}/admin${adminPath}${url.search}`;

    try {
      let reqBody = undefined;
      if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
        reqBody = await new Promise((resolve) => {
          let chunks = [];
          req.on('data', c => chunks.push(c));
          req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        });
      }

      const headers = {
        Authorization: `Bearer ${ADMIN_SECRET}`,
        Accept: 'application/json',
      };
      if (reqBody) {
        headers['Content-Type'] = 'application/json';
      }

      const apiRes = await fetch(targetUrl, {
        method: req.method,
        headers,
        body: reqBody || undefined,
        signal: AbortSignal.timeout(30_000),
      });

      const body = await apiRes.text();
      res.writeHead(apiRes.status, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(body);
    } catch (err) {
      const isTimeout = err.name === 'TimeoutError' || err.name === 'AbortError';
      console.error('Proxy error:', err.message);
      res.writeHead(isTimeout ? 504 : 502, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        message: isTimeout
          ? 'Render is waking up (cold start). Please wait 30–60 seconds and refresh.'
          : `Could not connect to Render API: ${err.message}`,
      }));
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, LOCAL_HOST, () => {
  console.log(`\n✅ Admin dashboard → http://${LOCAL_HOST}:${PORT}/`);
  console.log(`   Render API: ${RENDER_API_URL}`);
  console.log(`   Press Ctrl+C to stop.\n`);
});
