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
  saveNodeExecs, saveRunIo, counts, getMeta, decodeCursor,
  insightRuns, insightNodes, runMeta, setNodeFetch,
} from './store.mjs';
import { buildInsights, sampleMissing, SAMPLE_BATCH } from './insights.mjs';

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
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 1e6) { req.destroy(); reject(new Error('body too large')); } });
  req.on('end', () => resolve(data));
  req.on('error', reject);
});
const hydrateRun = (r) => (r ? { ...r, inputs: parseJson(r.inputs), outputs: parseJson(r.outputs) } : r);
const hydrateNode = (n) => ({ ...n, inputs: parseJson(n.inputs), outputs: parseJson(n.outputs), process_data: parseJson(n.process_data) });

/**
 * 批量补充一批运行的输入/输出：逐条拉远端 node-executions 的 start/end 节点，写回 runs 表。
 * 已缓存过 node-executions 的直接读库，避免重复请求远程。并发 10 + source 层超时兜底。
 */
async function enrichRuns(appId, ids) {
  const concurrency = 10;
  let next = 0;
  const results = [];
  const worker = async () => {
    while (next < ids.length) {
      const id = ids[next++];
      try {
        const meta = runMeta(id);
        // 对话消息：节点轨迹挂在 workflow_run_id 上；输入输出已随消息同步，不覆盖
        const isChat = meta?.triggered_from === 'advanced-chat' || meta?.conversation_id != null;
        let nodes;
        if (hasNodeExecs(id)) {
          nodes = runWithNodes(appId, id).nodes.map(hydrateNode);
        } else {
          const remoteId = isChat ? meta?.workflow_run_id : id;
          try {
            nodes = remoteId ? await source.nodeExecutions(appId, remoteId) : [];
          } catch (e) {
            if (/-> 404/.test(e.message)) nodes = []; else throw e;
          }
          if (nodes.length) saveNodeExecs(appId, id, nodes); // 顺带缓存，点击行时无需再拉
          setNodeFetch(id, nodes.length ? 'ok' : 'none');
        }
        if (isChat) { results.push({ id, ok: true, inputs: null, outputs: null }); continue; }
        const start = nodes.find((n) => n.node_type === 'start');
        const end = nodes.find((n) => n.node_type === 'end' && n.status === 'succeeded')
          || [...nodes].reverse().find((n) => n.status === 'succeeded');
        const inputs = start?.inputs ?? null;
        const outputs = end?.outputs ?? null;
        if (inputs || outputs) saveRunIo(appId, id, inputs, outputs);
        results.push({ id, ok: true, inputs, outputs });
      } catch (e) {
        results.push({ id, ok: false, error: e.message });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

async function api(req, res, url) {
  const p = url.pathname;

  if (p === '/api/bootstrap') {
    return json(res, 200, {
      apps: listApps(),
      source: source.base,
      counts: counts(),
      lastSync: getMeta('last_sync'),
      lastSyncRuns: Number(getMeta('last_sync_runs') || 0),
      syncing: globalThis.__syncRunning === true,
    });
  }

  if (p === '/api/sync' && req.method === 'POST') {
    const days = Number(url.searchParams.get('days') || 30);
    // 可选：body {appIds:[...]} 只同步选中的应用；不传则同步全部
    let appIds = null;
    try {
      const body = JSON.parse(await readBody(req));
      if (Array.isArray(body?.appIds) && body.appIds.length) appIds = body.appIds.slice(0, 200);
    } catch { /* 无 body → 全量同步 */ }
    if (globalThis.__syncRunning) return json(res, 409, { error: '同步已在运行中' });
    globalThis.__syncRunning = true;
    // 后台执行，接口立即返回；前端轮询 bootstrap.syncing/lastSync 感知完成
    syncAll({ days, appIds, log: (m) => console.log('[sync]', m) })
      .then((r) => { globalThis.__syncRunning = false; console.log('[sync] done', JSON.stringify(r)); })
      .catch((e) => { globalThis.__syncRunning = false; console.error('[sync] failed:', e); });
    return json(res, 200, { started: true, days, appIds });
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
    const status = rawStatus === 'succeeded' || rawStatus === 'failed' || rawStatus === 'partial-succeeded' ? rawStatus : null;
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

  // 批量补充运行的真实输入/输出（app-logs 不带，需逐条拉 node-executions 的 start/end 节点）
  m = p.match(/^\/api\/apps\/([^/]+)\/runs\/enrich$/);
  if (m && req.method === 'POST') {
    let ids = [];
    try { ids = JSON.parse(await readBody(req)).ids; } catch { /* fallthrough */ }
    if (!Array.isArray(ids) || !ids.length) return json(res, 400, { error: 'ids required' });
    ids = ids.slice(0, 50);
    const results = await enrichRuns(m[1], ids);
    return json(res, 200, { done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results });
  }

  // 看板2：输入/输出洞察。每次请求先为均匀抽样中缺轨迹的运行补拉一批节点执行（SAMPLE_BATCH 条），
  // 返回 sample.pending，前端据此继续请求直到抽样补齐
  m = p.match(/^\/api\/apps\/([^/]+)\/insights$/);
  if (m) {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') || 7), 1), 90);
    const appId = m[1];
    const app = listApps().find((a) => a.id === appId);
    if (!app) return json(res, 404, { error: 'app not found' });
    const { missing } = sampleMissing(insightRuns(appId, days));
    const batch = missing.slice(0, SAMPLE_BATCH);
    const results = batch.length ? await enrichRuns(appId, batch) : [];
    const rows = insightRuns(appId, days);
    const after = sampleMissing(rows);
    const failed = results.filter((r) => !r.ok).length;
    const data = buildInsights({ rows, nodeRows: insightNodes(appId, days), graph: appGraph(appId), days, mode: app.mode });
    return json(res, 200, { appId, ...data, sample: { want: after.want, pending: failed ? 0 : after.missing.length, fetched: results.length - failed, failed } });
  }

  m = p.match(/^\/api\/runs\/([^/]+)\/nodes$/);
  if (m) {
    const runId = m[1];
    const appId = url.searchParams.get('appId');
    if (!appId) return json(res, 400, { error: 'appId required' });
    const first = runWithNodes(appId, runId);
    if (!first?.run) return json(res, 404, { error: 'run not found' });
    // 对话/聊天流应用的消息运行没有 workflow node-executions，追踪走 chat-messages 会话详情
    const isChat = first.run.conversation_id != null || first.run.triggered_from === 'advanced-chat';
    if (!isChat && !hasNodeExecs(runId)) {
      let nodes = [];
      try {
        nodes = await source.nodeExecutions(appId, runId);
      } catch { /* 无节点执行数据时返回空即可 */ }
      if (nodes.length) saveNodeExecs(appId, runId, nodes);
    }
    const data = runWithNodes(appId, runId);
    // 顺带回填该运行的输入/输出摘要（start/end），让列表页输入/输出列展示真实数据
    const start = data.nodes.find((n) => n.node_type === 'start');
    const end = data.nodes.find((n) => n.node_type === 'end' && n.status === 'succeeded')
      || [...data.nodes].reverse().find((n) => n.status === 'succeeded');
    const inputs = parseJson(start?.inputs);
    const outputs = parseJson(end?.outputs);
    if (!isChat && (inputs || outputs)) saveRunIo(appId, runId, inputs, outputs);
    let messages = null;
    if (isChat && first.run.conversation_id) {
      try { messages = await source.chatMessages(appId, first.run.conversation_id, 10); } catch { /* 拉取失败不阻断弹窗 */ }
    }
    return json(res, 200, { run: hydrateRun(data.run), nodes: data.nodes.map(hydrateNode), messages });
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
    try {
      const r = await syncAll({ days: 30, log: (m) => console.log('[sync]', m) });
      console.log('synced', r);
    } catch (e) {
      // 首次同步失败（如离线/VPN 未连）不阻断启动：空数据也能开界面，点「同步」可重试
      console.error('first sync failed, starting with empty store:', e.message);
    }
  }
  server.listen(PORT, '127.0.0.1', () => {
    console.log(`dify-ops on http://127.0.0.1:${PORT}  (source: ${source.base})`);
  });
}

boot().catch((e) => { console.error('boot failed:', e); process.exit(1); });


