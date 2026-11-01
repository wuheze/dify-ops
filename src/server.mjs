/**
 * Dify 瀹搞儰缍斿ù浣界箥閽€銉ュ酱 閳?local prototype server.
 *
 *   node src/server.mjs            # then open http://127.0.0.1:4190
 *   PORT=4190 DIFY_BASE_URL=http://127.0.0.1:4191 node src/server.mjs
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

import { source } from './source.mjs';
import { syncAll } from './sync.mjs';
import {
  listApps, appGraph, summary, listRuns, runWithNodes, hasNodeExecs,
  saveNodeExecs, counts, getMeta, decodeCursor,
} from './store.mjs';

const PORT = Number(process.env.PORT || 4190);
const WEB = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'web');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

const json = (res, code, body) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

const parseJson = (v) => {
  if (typeof v !== 'string') return v ?? null;
  try { return JSON.parse(v); } catch { return v; }
};
const hydrateRun = (r) => (r ? { ...r, inputs: parseJson(r.inputs), outputs: parseJson(r.outputs) } : r);
const hydrateNode = (n) => ({ ...n, inputs: parseJson(n.inputs), outputs: parseJson(n.outputs), process_data: parseJson(n.process_data) });

async function api(req, res, url) {
  const p = url.pathname;

  if (p === '/api/bootstrap') {
    return json(res, 200, {
      apps: listApps(),
      source: source.base,
      counts: counts(),
      lastSync: getMeta('last_sync'),
      lastSyncRuns: Number(getMeta('last_sync_runs') || 0),
    });
  }

  if (p === '/api/sync' && req.method === 'POST') {
    const days = Number(url.searchParams.get('days') || 30);
    const result = await syncAll({ days, log: (m) => console.log('[sync]', m) });
    return json(res, 200, result);
  }

  let m = p.match(/^\/api\/apps\/([^/]+)\/summary$/);
  if (m) {
    const days = Number(url.searchParams.get('days') || 7);
    return json(res, 200, { appId: m[1], days, ...summary(m[1], days) });
  }

  m = p.match(/^\/api\/apps\/([^/]+)\/graph$/);
  if (m) {
    const graph = appGraph(m[1]);
    if (!graph) return json(res, 404, { error: 'no graph for this app' });
    return json(res, 200, graph);
  }

  m = p.match(/^\/api\/apps\/([^/]+)\/runs$/);
  if (m) {
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200);
    const days = Number(url.searchParams.get('days') || 7);
    const rawStatus = url.searchParams.get('status');
    const status = rawStatus === 'succeeded' || rawStatus === 'failed' ? rawStatus : null;
    const rawCursor = url.searchParams.get('cursor');
    const cursor = decodeCursor(rawCursor);
    if (rawCursor && !cursor) return json(res, 400, { error: 'invalid cursor' });
    const page = listRuns(m[1], { limit, days, status, cursor });
    return json(res, 200, {
      runs: page.runs.map(hydrateRun),
      nextCursor: page.nextCursor,
      filter: { days, status, limit },
    });
  }

  m = p.match(/^\/api\/runs\/([^/]+)\/nodes$/);
  if (m) {
    const runId = m[1];
    const appId = url.searchParams.get('appId');
    if (!appId) return json(res, 400, { error: 'appId required' });
    if (!hasNodeExecs(runId)) {
      const nodes = await source.nodeExecutions(appId, runId);
      saveNodeExecs(appId, runId, nodes);
    }
    const data = runWithNodes(appId, runId);
    return json(res, 200, { run: hydrateRun(data.run), nodes: data.nodes.map(hydrateNode) });
  }

  return json(res, 404, { error: 'unknown api' });
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
  const safe = normalize(rel).replace(/^(\.\.[/\\])+/, '');
  const file = join(WEB, safe);
  if (!file.startsWith(WEB)) return json(res, 403, { error: 'forbidden' });
  try {
    const buf = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store, must-revalidate',
    });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    return await serveStatic(res, url.pathname);
  } catch (err) {
    console.error(err);
    json(res, 500, { error: err.message });
  }
});

async function boot() {
  const c = counts();
  if (!c.apps) {
    console.log('empty store, first sync...');
    const r = await syncAll({ days: 30, log: (m) => console.log('[sync]', m) });
    console.log('synced', r);
  }
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`dify-ops on http://127.0.0.1:${PORT}  (source: ${source.base})`);
  });
}

boot().catch((e) => { console.error('boot failed:', e); process.exit(1); });


