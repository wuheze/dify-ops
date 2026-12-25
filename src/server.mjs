/**
 * Dify 工作流运营台（多用户 + 工作空间服务器版）
 *
 *   node src/server.mjs
 *
 * 架构：
 *   - 平台库 data/platform.db：用户（含各自 Dify 账号）、登录会话
 *   - 业务库按 Dify 工作空间隔离：data/workspaces/<workspaceId>.db（历史主工作空间沿用 data/dify-ops.db）
 *   - 每个用户用自己配置的 Dify 账号访问，界面可切换该账号可见的工作空间
 *   - 登录：Dify 邮箱密码直接登录，或管理员创建的账号密码
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

import './env.mjs';
import { makeSource, verifyDifyLogin } from './source.mjs';
import { syncAll } from './sync.mjs';
import { openStore } from './store.mjs';
import { createPlatform, verifyPassword, publicUser, publicTenant } from './platform.mjs';
import { buildInsights, sampleMissing, SAMPLE_BATCH, parseDsl } from './insights.mjs';
import { buildErrorGroups, classifyErrorDetail } from './errors.mjs';
import { startScheduler, scheduleInfo, prevFire } from './scheduler.mjs';
import { makeAlerts } from './alerts.mjs';

const SYNC_DAYS = Number(process.env.SYNC_DAYS || 2);
/** 单次同步整体上限：远端接口慢/挂时强制收尾释放锁，避免“同步中”无限占用（默认 30 分钟） */
const SYNC_MAX_MS = Number(process.env.SYNC_MAX_MS || 30 * 60_000);
/** 单次同步最多回填轨迹的失败运行数，余量留给下次定时同步（默认 150 条） */
const ENRICH_MAX = Number(process.env.SYNC_ENRICH_MAX || 150);
const RISK_SYNC_DAYS = Number(process.env.RISK_SYNC_DAYS || 1);
const RISK_MAX_PAGES = Number(process.env.RISK_MAX_PAGES || 5);
const RISK_ENRICH_MAX = Number(process.env.RISK_ENRICH_MAX || 80);

const PORT = Number(process.env.PORT || 4190);
const HOST = process.env.HOST || '0.0.0.0';
const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const WEB = join(ROOT, 'web', 'dist');
const DATA_DIR = process.env.DIFY_OPS_DATA_DIR || join(ROOT, 'data');
const PLATFORM_DB = process.env.DIFY_PLATFORM_DB || join(DATA_DIR, 'platform.db');
const LEGACY_DB = process.env.DIFY_OPS_DB || join(DATA_DIR, 'dify-ops.db');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

const platform = createPlatform(PLATFORM_DB);

/* ---------- 用户 + 工作空间运行时（按需打开，账号变更时重建） ---------- */
const runtimes = new Map();
// 看板2 结果缓存（key 含 last_sync，数据变化后自动失效）
const insightsCache = new Map();
// 正在后台补样本的 key，避免重复并发拉取
const insightsEnriching = new Set();
// 运营总览缓存
const overviewCache = new Map();
// Token/模型用量缓存
const tokenCache = new Map();
// 同一数据库的预警检测/发送串行化，避免并发重复推送
const alertChains = new Map();
function withAlertLock(rt, fn) {
  const key = rt.dbPath || rt.wsId || 'default';
  const prev = alertChains.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  alertChains.set(key, tail);
  tail.finally(() => { if (alertChains.get(key) === tail) alertChains.delete(key); });
  return run;
}
/** 历史单机数据所属工作空间（沿用旧库 data/dify-ops.db，避免百万级历史数据迁移） */
const LEGACY_WORKSPACE_ID = process.env.DIFY_WORKSPACE_ID || '3c4aba69-6c25-447d-b72d-4a9a5b2d26ac';
const runtimeKey = (userId, wsId) => `${userId}::${wsId || ''}`;

/** 工作空间 -> 业务库路径：历史工作空间沿用旧库；其他工作空间各自独立 data/workspaces/<wsId>.db */
function runtimeDbPath(wsId) {
  if (wsId === LEGACY_WORKSPACE_ID) return LEGACY_DB;
  return join(DATA_DIR, 'workspaces', `${wsId || 'default'}.db`);
}

/** 用户配置的 Dify 账号（没配则回落到进程环境变量，即默认账号） */
function difyCredsFor(user) {
  return {
    baseUrl: user?.difyBaseUrl || process.env.DIFY_BASE_URL || 'http://127.0.0.1:4191',
    email: user?.difyEmail || process.env.DIFY_EMAIL || '',
    password: user?.difyPassword || process.env.DIFY_PASSWORD || '',
    token: user?.difyToken || process.env.DIFY_TOKEN || '',
  };
}

function makeRuntime(user, wsId = '') {
  const dbPath = runtimeDbPath(wsId);
  const store = openStore(dbPath);
  const creds = difyCredsFor(user);
  const source = makeSource({
    baseUrl: creds.baseUrl,
    email: creds.email,
    password: creds.password,
    token: creds.token || undefined,
    workspaceId: wsId,
    noDefaults: true,
  });
  const alerts = makeAlerts({
    store,
    // 每个账号只用自己的告警通道，绝不回落到全局默认（否则会串到别人的 webhook）
    webhookUrl: user?.alertWebhookUrl || '',
    webhookType: user?.alertWebhookType || '',
    webhookSecret: user?.alertWebhookSecret || '',
  });
  return {
    user, wsId, dbPath, store, source, alerts,
    syncing: false, alerting: false, riskTimer: null, riskRunning: false, riskGen: 0, progress: null,
  };
}

function getRuntime(userOrId, wsId = '') {
  const user = typeof userOrId === 'string' ? platform.getUser(userOrId) : userOrId;
  if (!user) return null;
  const key = runtimeKey(user.id, wsId);
  const cached = runtimes.get(key);
  if (cached) return cached;
  const rt = makeRuntime(user, wsId);
  runtimes.set(key, rt);
  return rt;
}

/** 某账号在某工作空间勾选的应用（按账号存于工作空间库 meta）；
 *  返回 null 表示没有保存过（=全部），返回数组（可为空）表示明确的勾选范围 */
function watchedAppsOf(rt) {
  try {
    const raw = rt.store.getMeta(`watched_apps:${rt.user?.id || ''}`);
    if (raw == null || raw === '') return null;
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : null;
  } catch { return null; }
}

/** 释放某用户的全部运行时（含所有工作空间） */
function disposeRuntime(userId) {
  for (const [key, rt] of [...runtimes.entries()]) {
    if (!key.startsWith(`${userId}::`)) continue;
    if (rt.riskTimer) clearTimeout(rt.riskTimer);
    rt.riskTimer = null;
    try { rt.store.close(); } catch { /* ignore */ }
    runtimes.delete(key);
  }
}

/** 更新某用户已打开运行时的账号信息与告警通道（不关闭业务库，避免打断正在进行的同步） */
function refreshUserRuntimes(user) {
  for (const [key, rt] of runtimes.entries()) {
    if (!key.startsWith(`${user.id}::`)) continue;
    rt.user = user;
    rt.alerts = makeAlerts({
      store: rt.store,
      // 只跟随该账号自己的配置，不回落到全局默认
      webhookUrl: user?.alertWebhookUrl || '',
      webhookType: user?.alertWebhookType || '',
      webhookSecret: user?.alertWebhookSecret || '',
    });
  }
}

/* ---------- 用户（工作空间）的同步 / 告警 / 检测 ---------- */
const parseJson = (v) => {
  if (typeof v !== 'string') return v ?? null;
  try { return JSON.parse(v); } catch { return v; }
};
const hydrateRun = (r) => (r ? { ...r, inputs: parseJson(r.inputs), outputs: parseJson(r.outputs) } : r);
const hydrateNode = (n) => ({ ...n, inputs: parseJson(n.inputs), outputs: parseJson(n.outputs), process_data: parseJson(n.process_data) });

/**
 * 批量补充一批运行的输入/输出：逐条拉远端 node-executions 的 start/end 节点，写回 runs 表。
 */
async function enrichRuns(rt, appId, ids, { deadline = 0, timeout = 10_000, attempts = 2 } = {}) {
  const { store, source } = rt;
  const concurrency = 25;
  let next = 0;
  const results = [];
  const worker = async () => {
    while (next < ids.length) {
      // 超过时间预算就不再发起新的远端请求，避免看板长时间卡住
      if (deadline && Date.now() > deadline) return;
      const id = ids[next++];
      try {
        const meta = store.runMeta(id);
        const isChat = meta?.triggered_from === 'advanced-chat' || meta?.conversation_id != null;
        let nodes;
        if (store.hasNodeExecs(id)) {
          nodes = store.runWithNodes(appId, id).nodes.map(hydrateNode);
        } else {
          const remoteId = isChat ? meta?.workflow_run_id : id;
          try {
            nodes = remoteId ? await source.nodeExecutions(appId, remoteId, { timeout, attempts }) : [];
          } catch (e) {
            if (/-> 404/.test(e.message)) nodes = []; else throw e;
          }
          if (nodes.length) store.saveNodeExecs(appId, id, nodes);
          store.setNodeFetch(id, nodes.length ? 'ok' : 'none');
        }
        if (isChat) { results.push({ id, ok: true, inputs: null, outputs: null }); continue; }
        const start = nodes.find((n) => n.node_type === 'start');
        const end = nodes.find((n) => n.node_type === 'end' && n.status === 'succeeded')
          || [...nodes].reverse().find((n) => n.status === 'succeeded');
        const inputs = start?.inputs ?? null;
        const outputs = end?.outputs ?? null;
        if (inputs || outputs) store.saveRunIo(appId, id, inputs, outputs);
        results.push({ id, ok: true, inputs, outputs });
      } catch (e) {
        results.push({ id, ok: false, error: e.message });
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

/** 一次完整同步（手动 / 定时 / 启动共用） */
async function runSync(rt, { trigger, days, appIds = null, maxPagesPerApp = 40 }) {
  if (rt.syncing) return { skipped: true };
  rt.syncing = true;
  rt.progress = { phase: 'list', index: 0, total: 0, appName: '拉取应用列表…', runs: 0, startedAt: Date.now() };
  const { store, source, alerts, user } = rt;
  const logId = store.syncLogStart(trigger);
  const before = store.failedRunCount();
  const who = user?.displayName || user?.username || 'user';
  const log = (m) => console.log(`[sync:${trigger}][${who}]`, m);
  const onProgress = (p) => { rt.progress = { ...p, startedAt: rt.progress?.startedAt || Date.now() }; };
  try {
    const work = (async () => {
      const r = await syncAll({ source, store, days, appIds, maxPagesPerApp, log, onProgress });
      const pending = store.failedRunsWithoutNodes(days).filter((x) => !appIds || appIds.includes(x.app_id)).slice(0, ENRICH_MAX);
      const byApp = new Map();
      for (const x of pending) byApp.set(x.app_id, [...(byApp.get(x.app_id) || []), x.id]);
      let ei = 0;
      const eArr = [...byApp];
      for (const [appId, ids] of eArr) {
        ei++;
        rt.progress = { phase: 'enrich', index: ei, total: eArr.length, appName: `补充失败节点输入输出`, runs: r.runs, startedAt: rt.progress?.startedAt || Date.now() };
        await enrichRuns(rt, appId, ids);
      }
      const newFailed = Math.max(0, store.failedRunCount() - before);
      store.syncLogEnd(logId, { status: 'ok', apps: r.apps, runs: r.runs, newFailed });
      log(`done: ${r.runs} runs, 新增失败 ${newFailed}，定位失败节点 ${pending.length} 条`);
      await alertFromStore(rt, appIds).catch((e) => console.error('[risk] after sync failed:', e.message));
      rearmRiskMonitor(rt);
      return { ...r, newFailed };
    })();
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(Object.assign(new Error(`同步超过 ${SYNC_MAX_MS / 60000} 分钟，已自动终止`), { timedOut: true })), SYNC_MAX_MS));
    return await Promise.race([work, timeout]);
  } catch (e) {
    store.syncLogEnd(logId, { status: 'failed', error: e.message });
    throw e;
  } finally {
    rt.syncing = false;
    rt.progress = null;
  }
}

async function alertFromStore(rt, appIds = null) {
  // 同一 workspace 数据库串行执行，防止多个运行时/定时任务并发重复推送
  return withAlertLock(rt, async () => {
    if (rt.alerting) return { skipped: true };
    rt.alerting = true;
    try {
      const { alerts, store } = rt;
      const r = alerts.detectAndStoreRisks({ appIds });
      const sent = r.alerting.length ? await alerts.sendRiskAlerts(r.alerting) : { ok: true, skipped: true };
      if (sent.ok) for (const e of r.alerting) store.markRiskAlerted(e.id);
      store.setMeta('last_risk_check', new Date().toISOString());
      if (r.candidates.length || (!sent.ok && !sent.skipped)) {
        console.log(`[risk][${rt.user?.displayName || rt.user?.username || 'user'}] 候选 ${r.candidates.length}，告警 ${r.alerting.length}${sent.error ? `，发送失败：${sent.error}` : ''}`);
      }
      return { ...r, alert: sent };
    } finally {
      rt.alerting = false;
    }
  });
}

async function runRiskCheck(rt) {
  if (rt.syncing || rt.riskRunning) return { skipped: true };
  rt.riskRunning = true;
  const log = (m) => console.log(`[risk-sync][${rt.user?.displayName || rt.user?.username || 'user'}]`, m);
  const appIds = watchedAppsOf(rt);
  try {
    try {
      const r = await syncAll({ source: rt.source, store: rt.store, days: RISK_SYNC_DAYS, maxPagesPerApp: RISK_MAX_PAGES, skipGraph: true, touchMeta: false, log, appIds });
      log(`${r.runs} runs`);
    } catch (e) {
      log(`同步失败，仅用本地数据检测：${e.message}`);
    }
    const pending = rt.store.failedRunsWithoutNodes(RISK_SYNC_DAYS).filter((x) => !appIds || appIds.includes(x.app_id)).slice(0, RISK_ENRICH_MAX);
    const byApp = new Map();
    for (const x of pending) byApp.set(x.app_id, [...(byApp.get(x.app_id) || []), x.id]);
    for (const [appId, ids] of byApp) await enrichRuns(rt, appId, ids);
    return await alertFromStore(rt, appIds);
  } finally {
    rt.riskRunning = false;
  }
}

const riskIntervalOf = (rt) => {
  const st = rt.alerts.getAlertSettings();
  return st.checkIntervalMin > 0 ? st.checkIntervalMin : 0;
};

function rearmRiskMonitor(rt) {
  if (rt.riskTimer) { clearTimeout(rt.riskTimer); rt.riskTimer = null; }
  const min = riskIntervalOf(rt);
  if (!min) return;
  const gen = (rt.riskGen = (rt.riskGen || 0) + 1);
  const arm = () => {
    if (rt.riskGen !== gen) return; // 已被重新排期，停止旧定时链，避免多个链并存导致重复检测
    rt.riskTimer = setTimeout(async () => {
      try { await runRiskCheck(rt); } catch (e) { console.error(`[risk][${rt.user?.displayName || rt.user?.username || 'user'}] check failed:`, e.message); }
      arm();
    }, Math.max(1, riskIntervalOf(rt)) * 60_000);
  };
  arm();
}

function startRiskMonitor(rt) {
  if (rt.riskTimer) { clearTimeout(rt.riskTimer); rt.riskTimer = null; }
  if (!riskIntervalOf(rt)) { console.log(`[risk][${rt.user?.displayName || rt.user?.username || 'user'}] 高频检测已关闭`); return; }
  rearmRiskMonitor(rt);
  console.log(`[risk][${rt.user?.displayName || rt.user?.username || 'user'}] 每 ${riskIntervalOf(rt)} 分钟增量检测失败并推送告警`);
}

/* ---------- HTTP 工具 ---------- */
const json = (res, code, body, extraHeaders = {}) => {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(body));
};
const readBody = (req) => new Promise((resolve, reject) => {
  let data = '';
  req.on('data', (c) => { data += c; if (data.length > 1e6) { req.destroy(); reject(new Error('body too large')); } });
  req.on('end', () => resolve(data));
  req.on('error', reject);
});
const readJson = async (req) => {
  try { return JSON.parse(await readBody(req)) || {}; } catch { return null; }
};
const parseCookies = (req) => {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
};
const SESSION_COOKIE = 'difyops_sid';
const sessionTokenOf = (req) => {
  const c = parseCookies(req)[SESSION_COOKIE];
  if (c) return c;
  const h = String(req.headers.authorization || '');
  return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
};
const clientIp = (req) => req.socket?.remoteAddress || '';

/* 简单登录限流：同一 IP 连续失败 10 次锁 5 分钟 */
const loginFails = new Map();
const loginBlocked = (ip) => {
  const x = loginFails.get(ip);
  return x && x.until > Date.now();
};
const recordLoginFail = (ip) => {
  const x = loginFails.get(ip) || { n: 0, until: 0 };
  x.n += 1;
  if (x.n >= 10) { x.n = 0; x.until = Date.now() + 5 * 60_000; }
  loginFails.set(ip, x);
};

// ---- 最小 ZIP 打包（STORED 不压缩 + CRC32，零依赖），供 DSL 导出用 ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

class ZipWriter {
  constructor() {
    const now = new Date();
    this.dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    this.dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    this.entries = [];
    this.offset = 0;
  }
  file(name, data) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(this.dosTime, 10);
    local.writeUInt16LE(this.dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(0, 10);
    central.writeUInt16LE(this.dosTime, 12); central.writeUInt16LE(this.dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(this.offset, 42);
    this.entries.push({ central, nameBuf });
    this.offset += 30 + nameBuf.length + data.length;
    return Buffer.concat([local, nameBuf, data]);
  }
  end() {
    const centralSize = this.entries.reduce((n, e) => n + 46 + e.nameBuf.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(this.entries.length, 8);
    eocd.writeUInt16LE(this.entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(this.offset, 16);
    return Buffer.concat([...this.entries.map((e) => Buffer.concat([e.central, e.nameBuf])), eocd]);
  }
}

const dslFileName = (name, id) => `${String(name || 'unnamed').replace(/[\\/:*?"<>|\r\n\t ]+/g, '_').slice(0, 80)}__${id}.yml`;

/* ---------- 鉴权 ---------- */
const authOf = (req) => {
  const token = sessionTokenOf(req);
  const sess = platform.getSession(token);
  return sess ? { user: sess.user, token, workspaceId: sess.workspaceId, workspaceTenant: sess.workspaceTenant } : null;
};

/** 当前会话生效的工作空间：会话里选的工作空间，未选则为空（后续按账号当前工作空间解析） */
function activeWorkspaceId(auth) {
  return auth?.workspaceId || '';
}

/* ---------- API ---------- */
async function api(req, res, url) {
  const p = url.pathname;

  /* ---- 公开：登录 ---- */
  // 登录页预填的默认 Dify 地址
  if (p === '/api/login-config' && req.method === 'GET') {
    return json(res, 200, { difyBaseUrl: process.env.DIFY_BASE_URL || 'http://127.0.0.1:4191' });
  }

  if (p === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (loginBlocked(ip)) return json(res, 429, { error: '登录失败次数过多，请 5 分钟后再试' });
    const body = await readJson(req);
    if (!body) return json(res, 400, { error: 'bad json' });
    const username = String(body.username || '').trim().toLowerCase();
    const password = String(body.password || '');
    const providedBase = String(body.difyBaseUrl || '').trim().replace(/\/+$/, '');
    if (providedBase && !/^https?:\/\//i.test(providedBase)) {
      return json(res, 400, { error: 'Dify 地址需以 http:// 或 https:// 开头' });
    }
    let user = platform.getUserByUsername(username);
    let authed = Boolean(user && verifyPassword(password, user.passwordHash));
    const envBase = process.env.DIFY_BASE_URL || 'http://127.0.0.1:4191';

    // 也支持直接用 Dify 账号（邮箱 + 密码）登录：向 Dify 登录接口校验
    if (!authed && username.includes('@')) {
      const loginBase = providedBase || (user && user.difyBaseUrl) || envBase;
      const ok = await verifyDifyLogin({ baseUrl: loginBase, email: username, password });
      if (ok) {
        if (!user) {
          try {
            user = platform.createUser({
              username, password: randomBytes(18).toString('hex'), displayName: username.split('@')[0],
              role: 'user', difyBaseUrl: loginBase, difyEmail: username, difyPassword: password,
            });
          } catch { user = platform.getUserByUsername(username); }
        }
        if (user && !user.enabled) return json(res, 403, { error: '账号已被禁用，请联系管理员' });
        if (user) {
          const patch = {};
          if (providedBase && user.difyBaseUrl !== loginBase) patch.difyBaseUrl = loginBase;
          if (!user.difyEmail || !user.difyPassword || (providedBase && user.difyBaseUrl !== loginBase)) {
            patch.difyEmail = username; patch.difyPassword = password;
          }
          if (Object.keys(patch).length) user = platform.updateUser(user.id, patch);
        }
        authed = Boolean(user);
      }
    }

    if (!authed) {
      recordLoginFail(ip);
      return json(res, 401, { error: '用户名或密码错误' });
    }
    if (!user.enabled) return json(res, 403, { error: '账号已被禁用，请联系管理员' });
    loginFails.delete(ip);
    platform.touchLogin(user.id);

    // 尽力从 Dify 同步登录人姓名与当前工作空间（失败不影响登录）
    let defaultWs = '';
    try {
      const src = makeSource({ ...difyCredsFor(user), workspaceId: '', noDefaults: true });
      const [profile, workspaces] = await Promise.all([
        src.profile().catch(() => null),
        src.workspaces().catch(() => []),
      ]);
      if (profile?.name && profile.name !== user.displayName) {
        user = platform.updateUser(user.id, { displayName: profile.name });
      }
      const cur = workspaces.find((w) => w.current) || workspaces[0];
      defaultWs = cur?.id || '';
    } catch { /* ignore */ }

    const sess = platform.createSession(user.id);
    if (defaultWs) platform.setSessionWorkspace(sess.token, user.id, defaultWs);
    return json(res, 200, { user: publicUser(user), workspaceId: defaultWs }, {
      'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(sess.token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}`,
    });
  }

  if (p === '/api/logout' && req.method === 'POST') {
    platform.deleteSession(sessionTokenOf(req));
    return json(res, 200, { ok: true }, { 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
  }

  /* ---- 以下接口都需要登录 ---- */
  const auth = authOf(req);
  if (!auth) return json(res, 401, { error: '未登录' });
  const { user } = auth;
  const isAdmin = user.role === 'admin';

  if (p === '/api/me') {
    return json(res, 200, { user: publicUser(user), isAdmin });
  }

  /* ---- 管理后台：用户（仅管理员） ---- */
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin) return json(res, 403, { error: '需要管理员权限' });

    if (p === '/api/admin/overview') {
      return json(res, 200, {
        users: platform.listUsers().map((u) => publicUser(u)),
        schedule: scheduleInfo(),
      });
    }

    if (p === '/api/admin/users' && req.method === 'POST') {
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: 'bad json' });
      try {
        const u = platform.createUser(body);
        return json(res, 200, { ok: true, user: publicUser(u) });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    let m = p.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (m && req.method === 'PUT') {
      const body = await readJson(req);
      if (!body) return json(res, 400, { error: 'bad json' });
      const cur = platform.getUser(m[1]);
      if (!cur) return json(res, 404, { error: '用户不存在' });
      if (cur.id === user.id && (body.role === 'user' || body.enabled === false)) {
        return json(res, 400, { error: '不能降级或禁用当前登录的管理员账号' });
      }
      const patch = { ...body };
      if (patch.password === '') delete patch.password;
      if (patch.difyPassword === '') delete patch.difyPassword;
      if (patch.difyToken === '') delete patch.difyToken;
      if (patch.alertWebhookSecret === '') delete patch.alertWebhookSecret;
      if (patch.clearAlertWebhookSecret) patch.alertWebhookSecret = '';
      try {
        const u = platform.updateUser(m[1], patch);
        disposeRuntime(m[1]);
        return json(res, 200, { ok: true, user: publicUser(u) });
      } catch (e) { return json(res, 400, { error: e.message }); }
    }
    if (m && req.method === 'DELETE') {
      const cur = platform.getUser(m[1]);
      if (!cur) return json(res, 404, { error: '用户不存在' });
      if (cur.id === user.id) return json(res, 400, { error: '不能删除当前登录账号' });
      if (cur.role === 'admin' && platform.countAdmins() <= 1) return json(res, 400, { error: '至少保留一个管理员' });
      disposeRuntime(m[1]);
      platform.deleteUser(m[1]);
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'unknown admin api' });
  }

  /* ---- 业务接口：当前登录用户 + 当前工作空间 ---- */
  let wsId = activeWorkspaceId(auth);
  let rt = getRuntime(user, wsId);
  // 会话里还没有工作空间（比如老会话）：按账号当前工作空间解析一次并写入会话
  if (!wsId) {
    try {
      const list = await rt.source.workspaces();
      const cur = list.find((w) => w.current) || list[0];
      if (cur) {
        wsId = cur.id;
        platform.setSessionWorkspace(auth.token, user.id, wsId);
        rt = getRuntime(user, wsId);
      }
    } catch { /* 拿不到就先用空（默认库） */ }
  }
  const { store, source, alerts } = rt;

  if (p === '/api/bootstrap') {
    return json(res, 200, {
      apps: store.listApps(),
      source: source.base,
      counts: store.counts(),
      lastSync: store.getMeta('last_sync'),
      lastSyncRuns: Number(store.getMeta('last_sync_runs') || 0),
      riskCheck: store.getMeta('last_risk_check'),
      syncing: rt.syncing === true,
      syncProgress: rt.progress || null,
      schedule: scheduleInfo(),
      user: publicUser(user),
      workspaceId: rt.wsId || '',
      watched: watchedAppsOf(rt),
      isAdmin,
    });
  }

  // 当前账号在本工作空间勾选的应用（用于同步/预警范围）
  if (p === '/api/apps/selection' && req.method === 'POST') {
    const body = await readJson(req);
    const ids = Array.isArray(body?.appIds) ? [...new Set(body.appIds.map(String))].slice(0, 2000) : [];
    store.setMeta(`watched_apps:${user.id}`, JSON.stringify(ids));
    return json(res, 200, { ok: true, appIds: ids });
  }

  // 当前登录用户的 Dify 账号可见的工作空间列表（实时调用 Dify 接口）
  if (p === '/api/workspaces') {
    try {
      const workspaces = await source.workspaces();
      const active = workspaces.find((w) => w.id === rt.wsId) || workspaces.find((w) => w.current) || workspaces[0] || null;
      return json(res, 200, { workspaces, activeId: active?.id || rt.wsId || '', active });
    } catch (e) {
      return json(res, 502, { error: `读取工作空间列表失败：${e.message}` });
    }
  }

  // 切换工作空间（写入会话；该工作空间首次访问时若有空库则自动同步）
  if (p === '/api/workspace/switch' && req.method === 'POST') {
    const body = await readJson(req);
    const targetId = String(body?.workspaceId || '').trim();
    if (!targetId) return json(res, 400, { error: 'workspaceId 必填' });
    try {
      const workspaces = await source.workspaces();
      const found = workspaces.find((w) => w.id === targetId);
      if (!found) return json(res, 400, { error: '工作空间不存在或当前账号无权限' });
      platform.setSessionWorkspace(auth.token, user.id, targetId);
      const targetRt = getRuntime(user, targetId);
      if (riskIntervalOf(targetRt) > 0 && !targetRt.riskTimer) rearmRiskMonitor(targetRt);
      let syncing = false;
      if (targetRt.store.counts().apps === 0 && !targetRt.syncing) {
        syncing = true;
        runSync(targetRt, { trigger: 'manual', days: 7 }).catch((e) => console.error(`[sync][${user?.username || user?.id}/${targetId}] failed:`, e.message));
      }
      return json(res, 200, { ok: true, workspace: found, syncing });
    } catch (e) {
      return json(res, 502, { error: `切换工作空间失败：${e.message}` });
    }
  }

  if (p === '/api/workspace') {
    try {
      const [profile, workspaces, members] = await Promise.all([
        source.profile().catch(() => null),
        source.workspaces().catch(() => []),
        source.members().catch(() => []),
      ]);
      const current = workspaces.find((w) => w.id === rt.wsId) || workspaces.find((w) => w.current) || null;
      return json(res, 200, {
        profile, workspaces, members,
        current,
        activeId: current?.id || rt.wsId || '',
        source: source.base,
        fetchedAt: new Date().toISOString(),
      });
    } catch (e) {
      return json(res, 502, { error: `读取工作空间失败：${e.message}` });
    }
  }

  if (p === '/api/datasets') {
    try {
      const r = await source.datasets({ all: true });
      return json(res, 200, { ...r, fetchedAt: new Date().toISOString() });
    } catch (e) {
      return json(res, 502, { error: `读取知识库失败：${e.message}` });
    }
  }

  const dsDocMatch = p.match(/^\/api\/datasets\/([^/]+)\/documents$/);
  if (dsDocMatch) {
    const pageNo = Math.max(Math.floor(Number(url.searchParams.get('page')) || 1), 1);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200);
    const keyword = String(url.searchParams.get('keyword') || '').trim().slice(0, 100);
    try {
      const r = await source.documents(dsDocMatch[1], { page: pageNo, limit, keyword });
      return json(res, 200, { ...r, page: pageNo, pageSize: limit });
    } catch (e) {
      return json(res, 502, { error: `读取知识库文档失败：${e.message}` });
    }
  }

  if (p === '/api/sync' && req.method === 'POST') {
    const days = Number(url.searchParams.get('days') || 30);
    let appIds = null;
    let provided = false;
    try {
      const body = JSON.parse(await readBody(req));
      if (Array.isArray(body?.appIds)) { appIds = body.appIds.slice(0, 2000); provided = true; }
    } catch { /* 无 body → 按服务端保存的勾选 */ }
    // 未显式传 appIds 时，按该账号在本工作空间勾选的应用同步（空数组=不同步任何应用）
    if (!provided) appIds = watchedAppsOf(rt);
    if (rt.syncing) return json(res, 409, { error: '同步已在运行中' });
    runSync(rt, { trigger: 'manual', days, appIds }).catch((e) => console.error('[sync] failed:', e));
    return json(res, 200, { started: true, days, appIds });
  }

  // 运营总览：影响面 Top / 峰值时段 / 组件不稳定 / 不活跃应用 / 异常类型
  if (p === '/api/overview') {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') || 7), 1), 90);
    const key = `ov|${rt.wsId}|${days}|${store.getMeta('last_sync') || ''}`;
    const cached = overviewCache.get(key);
    if (cached && Date.now() - cached.at < 120_000) return json(res, 200, cached.payload);
    try {
      const byApp = store.overviewByApp(days);
      const appsAct = store.appsActivity(days);
      const hourlyRaw = store.overviewHourly(days);
      const nodes = store.nodeFailStats(days, 12);
      const errs = store.failedRunErrors(days, 5000);

      const r0 = (x) => Math.round(x * 1000) / 1000;
      let totalRuns = 0; let totalFailed = 0;
      const topImpact = byApp.map((a) => {
        const runs = a.runs; const failed = a.failed || 0;
        const failRate = runs ? failed / runs : 0;
        totalRuns += runs; totalFailed += failed;
        return { appId: a.appId, appName: a.appName, mode: a.mode, runs, failed, failRate: r0(failRate), lastSeen: a.lastSeen };
      }).map((a) => ({ ...a, impact: Math.round(a.failed * (0.5 + a.failRate)) }))
        .sort((x, y) => y.impact - x.impact)
        .slice(0, 10)
        .map((a) => ({ ...a, advice: a.failRate >= 0.3 ? '失败率偏高，优先排查' : a.failed >= 100 ? '失败量较大，安排治理' : '持续观察' }));

      // 峰值时段（补齐 0-23）
      const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, runs: 0, failed: 0 }));
      for (const r of hourlyRaw) {
        if (r.hour == null) continue;
        byHour[r.hour] = { hour: r.hour, runs: r.runs, failed: r.failed || 0 };
      }
      const hourly = byHour.map((h) => ({ ...h, failRate: h.runs ? r0(h.failed / h.runs) : 0 }));

      // 组件不稳定排行 + 建议
      const typeAdvice = (t) => {
        if (/code/.test(t)) return '代码节点异常：检查入参/空值处理';
        if (/document-extractor|tool|extractor/.test(t)) return '抽取/工具节点不稳：检查依赖与超时、加重试';
        if (/llm/.test(t)) return '模型节点：降并发 / 换模型 / 加超时';
        if (/knowledge-retrieval/.test(t)) return '检索节点：优化知识库与召回';
        if (/http-request|http/.test(t)) return '外部接口：检查对方可用性与超时';
        return '定位该节点失败原因';
      };
      const unstable = nodes.map((n) => {
        const exec = n.exec; const failed = n.failed || 0;
        return { type: n.type, title: n.title || n.type, exec, failed, failRate: r0(exec ? failed / exec : 0), avgMs: Math.round(n.avgMs || 0), advice: typeAdvice(n.type) };
      });

      // 不活跃应用（近 N 天调用为 0，按最后活跃时间倒序展示最近活跃的）
      const inactive = appsAct.filter((a) => !a.runs).map((a) => ({ appId: a.appId, appName: a.appName, mode: a.mode, lastSeen: a.lastSeen }))
        .sort((x, y) => String(y.lastSeen || '').localeCompare(String(x.lastSeen || '')))
        .slice(0, 30);

      // 异常类型分布（细分） + 每类高发应用
      const catCount = new Map();
      for (const e of errs) {
        const c = classifyErrorDetail(e.error || '');
        let x = catCount.get(c.key);
        if (!x) { x = { key: c.key, label: c.label, advice: c.advice, count: 0, apps: new Map() }; catCount.set(c.key, x); }
        x.count++;
        x.apps.set(e.appName, (x.apps.get(e.appName) || 0) + 1);
      }
      const errTotal = [...catCount.values()].reduce((a, b) => a + b.count, 0);
      const errorTypes = [...catCount.values()].sort((a, b) => b.count - a.count).map((x) => ({
        category: x.key, label: x.label, count: x.count, share: r0(errTotal ? x.count / errTotal : 0), advice: x.advice,
        topApps: [...x.apps.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([appName, count]) => ({ appName, count })),
      }));

      const payload = {
        days,
        kpi: {
          runs: totalRuns, failed: totalFailed, failRate: r0(totalRuns ? totalFailed / totalRuns : 0),
          apps: appsAct.length, activeApps: byApp.length, inactiveApps: appsAct.filter((a) => !a.runs).length,
        },
        topImpact, hourly, unstable, inactive, errorTypes,
      };
      if (overviewCache.size > 40) overviewCache.clear();
      overviewCache.set(key, { at: Date.now(), payload });
      return json(res, 200, payload);
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  // Token / 模型用量：按工作流 / 按模型统计
  if (p === '/api/tokens') {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') || 7), 1), 90);
    const key = `tk|${rt.wsId}|${days}|${store.getMeta('last_sync') || ''}`;
    const cached = tokenCache.get(key);
    if (cached && Date.now() - cached.at < 120_000) return json(res, 200, cached.payload);
    try {
      const byApp = store.tokenByApp(days);
      const daily = store.tokenDaily(days);
      const nodeTokens = store.nodeTokensByNode(days);

      // appId -> { nodeId -> tokens }
      const byAppNodes = new Map();
      for (const n of nodeTokens) {
        if (!byAppNodes.has(n.appId)) byAppNodes.set(n.appId, new Map());
        byAppNodes.get(n.appId).set(n.nodeId, (byAppNodes.get(n.appId).get(n.nodeId) || 0) + n.tokens);
      }

      // 每个应用：解析 DSL，把节点 token 归到模型
      const modelTotals = new Map(); // model -> { tokens, apps:Set }
      const appModel = new Map();    // appId -> [{model, tokens}]
      for (const [appId, nodeMap] of byAppNodes) {
        let dsl = null;
        try { dsl = parseDsl(store.appGraph(appId)); } catch { dsl = null; }
        const nodeModel = new Map();
        for (const nd of dsl?.nodes || []) nodeModel.set(nd.id, nd.cfg?.model || null);
        const perModel = new Map();
        for (const [nodeId, tk] of nodeMap) {
          const model = nodeModel.get(nodeId) || '未知模型';
          perModel.set(model, (perModel.get(model) || 0) + tk);
        }
        const list = [...perModel.entries()].map(([model, tokens]) => ({ model, tokens })).sort((a, b) => b.tokens - a.tokens);
        appModel.set(appId, list);
        for (const { model, tokens } of list) {
          if (!modelTotals.has(model)) modelTotals.set(model, { tokens: 0, apps: new Set() });
          const m = modelTotals.get(model);
          m.tokens += tokens; m.apps.add(appId);
        }
      }

      let totalTokens = 0; let totalRuns = 0; let totalPrice = 0;
      const apps = byApp.map((a) => {
        const tokens = a.tokens || 0; const runs = a.runs || 0; const price = a.price || 0;
        totalTokens += tokens; totalRuns += runs; totalPrice += price;
        const models = appModel.get(a.appId) || [];
        return {
          appId: a.appId, appName: a.appName, mode: a.mode,
          runs, tokens, avgTokens: runs ? Math.round(tokens / runs) : 0, price: Math.round(price * 10000) / 10000,
          topModel: models[0]?.model || '', models,
        };
      });

      const modelSum = [...modelTotals.values()].reduce((s, m) => s + m.tokens, 0);
      const byModel = [...modelTotals.entries()].map(([model, v]) => ({
        model, tokens: v.tokens, share: modelSum ? v.tokens / modelSum : 0, apps: v.apps.size,
      })).sort((a, b) => b.tokens - a.tokens);

      const payload = {
        days,
        kpi: { tokens: totalTokens, runs: totalRuns, price: Math.round(totalPrice * 10000) / 10000, apps: apps.length, models: modelTotals.size },
        byApp: apps,
        byModel,
        daily,
        modelSampleBased: true,
      };
      if (tokenCache.size > 40) tokenCache.clear();
      tokenCache.set(key, { at: Date.now(), payload });
      return json(res, 200, payload);
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  if (p === '/api/errors') {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') || 7), 1), 90);
    const status = url.searchParams.get('status') || 'open';
    const appFilter = url.searchParams.get('app') || '';
    const rawDate = url.searchParams.get('date') || '';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
    const all = buildErrorGroups(store.errorRuns(days, date), store.errorStates());
    const isOpen = (g) => g.status !== 'resolved';
    const byApp = store.errorByApp(days, date).map((a) => ({ ...a, rate: a.total ? a.failed / a.total : 0 }));
    const total = byApp.reduce((n, a) => n + a.total, 0);
    const failed = byApp.reduce((n, a) => n + a.failed, 0);
    const scoped = appFilter ? all.filter((g) => g.appId === appFilter) : all;
    return json(res, 200, {
      days, date,
      schedule: scheduleInfo(),
      syncLogs: store.recentSyncLogs(),
      kpi: {
        runs: total, failed, failRate: total ? failed / total : 0,
        apps: byApp.filter((a) => a.failed).length,
        groups: all.length, open: all.filter(isOpen).length,
        recent24h: all.reduce((n, g) => n + g.last24h, 0),
      },
      daily: store.errorDaily(days),
      byApp,
      counts: { open: scoped.filter(isOpen).length, resolved: scoped.length - scoped.filter(isOpen).length, all: scoped.length },
      groups: scoped.filter((g) => status === 'all' || (status === 'resolved' ? !isOpen(g) : isOpen(g))),
    });
  }

  if (p === '/api/errors/state' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json(res, 400, { error: 'bad json' });
    if (!body?.appId || !body?.sig || !['open', 'resolved'].includes(body.status)) return json(res, 400, { error: 'appId / sig / status 必填' });
    store.setErrorState(String(body.appId), String(body.sig), body.status, body.note ? String(body.note).slice(0, 500) : null);
    return json(res, 200, { ok: true });
  }

  /* ---- 失败预警 ---- */
  if (p === '/api/alerts') {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') || 7), 1), 90);
    const status = url.searchParams.get('status') || 'open';
    const all = store.listRiskEvents(days);
    const isOpen = (e) => e.status !== 'resolved';
    const events = all.filter((e) => status === 'all' || (status === 'resolved' ? !isOpen(e) : isOpen(e)));
    const st = alerts.getAlertSettings();
    return json(res, 200, {
      days, status,
      kpi: store.riskKpi(days),
      counts: { open: all.filter(isOpen).length, resolved: all.length - all.filter(isOpen).length, all: all.length },
      events,
      config: alerts.alertConfig(),
      monitor: {
        enabled: st.checkIntervalMin > 0,
        intervalMin: st.checkIntervalMin,
        lastCheck: store.getMeta('last_risk_check'),
        windowHours: st.windowHours,
        baselineDays: st.baselineDays,
        cooldownMin: st.cooldownMin,
      },
    });
  }

  if (p === '/api/alerts/settings' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body || typeof body !== 'object') return json(res, 400, { error: 'bad body' });
    const patch = {};
    for (const k of ['windowHours', 'baselineDays', 'cooldownMin', 'checkIntervalMin', 'cardPageSize']) {
      if (body[k] !== undefined && body[k] !== null && body[k] !== '') patch[k] = Number(body[k]);
    }
    if (body.minLevel !== undefined) patch.minLevel = String(body.minLevel);
    if (body.cardTitle !== undefined) patch.cardTitle = String(body.cardTitle);
    if (body.cardLayout !== undefined) patch.cardLayout = String(body.cardLayout);
    if (body.cardColumns && typeof body.cardColumns === 'object') {
      patch.cardColumns = {
        total: body.cardColumns.total !== false,
        failed: body.cardColumns.failed !== false,
        last: body.cardColumns.last !== false,
        lastId: body.cardColumns.lastId !== false,
        lastErrorType: body.cardColumns.lastErrorType !== false,
        lastError: body.cardColumns.lastError !== false,
      };
    }
    if (Array.isArray(body.customColumns)) {
      patch.customColumns = body.customColumns.filter((c) => c && c.field && c.name).map((c) => ({
        field: String(c.field), name: String(c.name).slice(0, 30), width: String(c.width || 'auto'),
      }));
    }
    const saved = alerts.saveAlertSettings(patch);
    if (patch.checkIntervalMin !== undefined) startRiskMonitor(rt);
    return json(res, 200, { ok: true, settings: saved, config: alerts.alertConfig() });
  }

  // 保存当前登录账号自己的飞书 / IM 告警机器人配置（每个账号独立）
  if (p === '/api/alerts/webhook' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json(res, 400, { error: 'bad json' });
    const url = String(body.webhookUrl || '').trim();
    if (url && !/^https?:\/\//i.test(url)) return json(res, 400, { error: 'Webhook 地址需以 http:// 或 https:// 开头' });
    const patch = { alertWebhookUrl: url };
    if (body.webhookSecret !== undefined && body.webhookSecret !== '') patch.alertWebhookSecret = String(body.webhookSecret).trim();
    if (body.clearWebhookSecret) patch.alertWebhookSecret = '';
    try {
      const u = platform.updateUser(user.id, patch);
      refreshUserRuntimes(u);
      const newRt = getRuntime(u, rt.wsId);
      if (riskIntervalOf(newRt) > 0 && !newRt.riskTimer) rearmRiskMonitor(newRt);
      return json(res, 200, { ok: true, config: newRt.alerts.alertConfig(), user: publicUser(u) });
    } catch (e) { return json(res, 400, { error: e.message }); }
  }

  // 生成飞书卡片预览（有未处理预警用真实数据，没有则用示例事件）
  if (p === '/api/alerts/preview' && req.method === 'POST') {
    try {
      const st = alerts.getAlertSettings();
      let events = store.listRiskEvents(7)
        .filter((e) => e.status !== 'resolved')
        .slice(0, 50)
        .map((e) => ({ ...e, appId: e.appId ?? e.app_id, appName: e.appName ?? e.app_name, kindLabel: e.kind }));
      let sample = false;
      if (!events.length) {
        sample = true;
        const now = new Date().toISOString();
        events = [{
          level: 'high', appId: 'demo', appName: '示例工作流', kind: 'new_error', kindLabel: '新错误',
          title: '示例事件', lastSeen: now,
          metric: {
            recent: 1, today: 3, todayTotal: 12, todayFailed: 3, baseline: 0,
            windowHours: st.windowHours, baselineDays: st.baselineDays,
            nodeTitle: '示例节点', nodeType: 'code', category: 'code',
            sample: "KeyError: 'file_url'（示例报错原文，用于预览卡片样式）",
            runId: 'demo-run-0001', runAt: now, elapsedTime: 1234,
          },
        }];
      }
      // 返回原始事件数据（前端自行组装卡片，支持自定义列）
      const fields = events.map((e) => ({
        app: e.appName || e.appId || '-',
        total: String(e.metric?.todayTotal ?? e.metric?.today ?? 0),
        failed: String(e.metric?.todayFailed ?? e.metric?.today ?? 0),
        last: e.metric?.runAt ? new Date(e.metric.runAt).toLocaleTimeString('sv-SE', { hour12: false, hour: '2-digit', minute: '2-digit' }) : '—',
        lastId: e.metric?.runId || '-',
        lastErrorType: e.metric?.category || 'other',
        lastError: String(e.metric?.sample || '').slice(0, 200) || '-',
        level: e.level || 'mid',
        kind: e.kindLabel || e.kind || '',
        nodeTitle: e.metric?.nodeTitle || '-',
        recent: String(e.metric?.recent ?? 0),
        baseline: String(e.metric?.baseline ?? 0),
      }));
      return json(res, 200, { events: fields, sample, settings: st, title: st.cardTitle || 'Dify 失败预警', pageSize: st.cardPageSize || 20 });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  }

  if (p === '/api/alerts/state' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) return json(res, 400, { error: 'bad json' });
    if (!body?.appId || !body?.sig || !['open', 'resolved'].includes(body.status)) return json(res, 400, { error: 'appId / sig / status 必填' });
    const ok = store.setRiskState(String(body.appId), String(body.sig), body.status, body.note ? String(body.note).slice(0, 500) : null);
    return ok ? json(res, 200, { ok: true }) : json(res, 404, { error: 'event not found' });
  }

  if (p === '/api/alerts/test' && req.method === 'POST') {
    const r = await alerts.sendTestAlert();
    return json(res, r.ok ? 200 : 400, r);
  }

  /* ---- DSL 导出页 ---- */
  const exportCreds = (b = {}) => {
    const c = difyCredsFor(user);
    return {
      baseUrl: typeof b.baseUrl === 'string' && b.baseUrl.trim() ? b.baseUrl.trim() : c.baseUrl,
      email: typeof b.email === 'string' && b.email.trim() ? b.email.trim() : c.email,
      password: typeof b.password === 'string' && b.password ? b.password : c.password,
      token: c.token || undefined,
    };
  };

  if (p === '/api/export-login' && req.method === 'POST') {
    const body = await readJson(req) || {};
    try {
      const s = makeSource(exportCreds(body));
      const apps = await s.apps();
      return json(res, 200, { ok: true, apps: apps.map((a) => ({ id: a.id, name: a.name, mode: a.mode })), base: s.base });
    } catch (e) {
      return json(res, 401, { error: `登录失败：${e.message}` });
    }
  }

  if (p === '/api/export-dsl' && req.method === 'POST') {
    const body = await readJson(req) || {};
    const s = makeSource(exportCreds(body));
    const log = (m) => console.log('[export]', m);
    res.on('error', () => {});
    log(`request: source=${s.base}`);
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Disposition': 'attachment; filename="dify-dsl.zip"',
      'Cache-Control': 'no-store',
    });
    const zip = new ZipWriter();
    let files = 0;
    try {
      const apps = await s.apps();
      const want = Array.isArray(body.appIds) && body.appIds.length
        ? new Set(body.appIds.filter((x) => typeof x === 'string').slice(0, 200)) : null;
      log(`apps: ${apps.length}${want ? `，选中 ${want.size}` : '，全部'}（source: ${s.base}）`);
      for (const a of apps) {
        if (want && !want.has(a.id)) continue;
        const yaml = await s.dsl(a.id).catch((e) => { log(`${a.name}: ${e.message}`); return null; });
        if (yaml && yaml.trim()) {
          res.write(zip.file(dslFileName(a.name, a.id), Buffer.from(yaml, 'utf8')));
          files++;
        }
      }
      res.end(zip.end());
      log(`done: ${files} files`);
    } catch (e) {
      log(`failed after ${files} files: ${e.message}`);
      res.destroy(e);
    }
    return;
  }

  let m = p.match(/^\/api\/apps\/([^/]+)\/summary$/);
  if (m) {
    const days = Number(url.searchParams.get('days') || 7);
    return json(res, 200, { appId: m[1], days, ...store.summary(m[1], days) });
  }

  m = p.match(/^\/api\/apps\/([^/]+)\/graph$/);
  if (m) {
    const graph = store.appGraph(m[1]);
    if (!graph) return json(res, 404, { error: 'no graph for this app' });
    return json(res, 200, graph);
  }

  m = p.match(/^\/api\/apps\/([^/]+)\/runs$/);
  if (m) {
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200);
    const days = Number(url.searchParams.get('days') || 7);
    const rawStatus = url.searchParams.get('status');
    const status = rawStatus === 'succeeded' || rawStatus === 'failed' || rawStatus === 'partial-succeeded' ? rawStatus : null;
    const pageNo = Math.max(Math.floor(Number(url.searchParams.get('page')) || 1), 1);
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 100);
    const { runs, total } = store.listRuns(m[1], { limit, days, status, offset: (pageNo - 1) * limit, q });
    return json(res, 200, {
      runs: runs.map(hydrateRun),
      total, page: pageNo, pageSize: limit,
      filter: { days, status, limit, q },
    });
  }

  m = p.match(/^\/api\/apps\/([^/]+)\/runs\/enrich$/);
  if (m && req.method === 'POST') {
    let ids = [];
    try { ids = JSON.parse(await readBody(req)).ids; } catch { /* fallthrough */ }
    if (!Array.isArray(ids) || !ids.length) return json(res, 400, { error: 'ids required' });
    ids = ids.slice(0, 50);
    const results = await enrichRuns(rt, m[1], ids);
    return json(res, 200, { done: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, results });
  }

  m = p.match(/^\/api\/apps\/([^/]+)\/insights$/);
  if (m) {
    const days = Math.min(Math.max(Number(url.searchParams.get('days') || 7), 1), 90);
    const appId = m[1];
    const app = store.listApps().find((a) => a.id === appId);
    if (!app) return json(res, 404, { error: 'app not found' });

    // 结果缓存：同一工作空间/应用/天数且数据未同步变化时直接返回，避免重复聚类与拉取
    const cacheKey = `${rt.wsId}|${appId}|${days}|${store.getMeta('last_sync') || ''}`;
    const cached = insightsCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 120_000) return json(res, 200, cached.payload);

    const beforeRows = store.insightRuns(appId, days);
    const { missing } = sampleMissing(beforeRows);
    // 如果已有可用的输入/节点数据，就先返回（不阻塞），样本在后台逐步补
    const hasData = beforeRows.some((r) => r.inputs != null || r.has_nodes);
    let rows = beforeRows;
    if (missing.length) {
      const batch = missing.slice(0, SAMPLE_BATCH);
      if (hasData) {
        if (!insightsEnriching.has(cacheKey)) {
          insightsEnriching.add(cacheKey);
          enrichRuns(rt, appId, batch, { deadline: Date.now() + 8000, timeout: 6000, attempts: 1 })
            .catch(() => {})
            .finally(() => insightsEnriching.delete(cacheKey));
        }
      } else {
        // 冷数据（还没任何样本）：限时补一小批，保证词云有内容
        await enrichRuns(rt, appId, batch, { deadline: Date.now() + 4000, timeout: 5000, attempts: 1 });
        rows = store.insightRuns(appId, days);
      }
    }
    const after = sampleMissing(rows);
    const failed = 0;
    const data = buildInsights({ rows, nodeRows: store.insightNodes(appId, days), graph: store.appGraph(appId), days, mode: app.mode });
    const payload = { appId, ...data, sample: { want: after.want, pending: after.missing.length, fetched: 0, failed } };
    // 有数据就缓存（含部分样本），后续 2 分钟内直接命中；后台补样本会在下次重算时体现
    if (rows.some((r) => r.inputs != null || r.has_nodes)) {
      if (insightsCache.size > 60) insightsCache.clear();
      insightsCache.set(cacheKey, { at: Date.now(), payload });
    }
    return json(res, 200, payload);
  }

  m = p.match(/^\/api\/runs\/([^/]+)\/nodes$/);
  if (m) {
    const runId = m[1];
    const appId = url.searchParams.get('appId');
    if (!appId) return json(res, 400, { error: 'appId required' });
    const first = store.runWithNodes(appId, runId);
    if (!first?.run) return json(res, 404, { error: 'run not found' });
    const isChat = first.run.conversation_id != null || first.run.triggered_from === 'advanced-chat';
    if (!isChat && !store.hasNodeExecs(runId)) {
      let nodes = [];
      try { nodes = await source.nodeExecutions(appId, runId); } catch { /* ignore */ }
      if (nodes.length) store.saveNodeExecs(appId, runId, nodes);
    }
    const data = store.runWithNodes(appId, runId);
    const start = data.nodes.find((n) => n.node_type === 'start');
    const end = data.nodes.find((n) => n.node_type === 'end' && n.status === 'succeeded')
      || [...data.nodes].reverse().find((n) => n.status === 'succeeded');
    const inputs = parseJson(start?.inputs);
    const outputs = parseJson(end?.outputs);
    if (!isChat && (inputs || outputs)) store.saveRunIo(appId, runId, inputs, outputs);
    let messages = null;
    if (isChat && first.run.conversation_id) {
      try { messages = await source.chatMessages(appId, first.run.conversation_id, 10); } catch { /* ignore */ }
    }
    return json(res, 200, { run: hydrateRun(data.run), nodes: data.nodes.map(hydrateNode), messages });
  }

  return json(res, 404, { error: 'unknown api' });
}

async function serveStatic(req, res, pathname) {
  if (pathname === '/') {
    if (!authOf(req)) {
      res.writeHead(302, { Location: '/login.html' });
      res.end();
      return;
    }
  }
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
    return await serveStatic(req, res, url.pathname);
  } catch (err) {
    console.error(err);
    json(res, 500, { error: err.message });
  }
});

/* ---------- 启动 ---------- */
function ensureAdmin() {
  if (platform.countAdmins() > 0) return;
  const username = String(process.env.ADMIN_USER || 'admin').trim().toLowerCase();
  const password = String(process.env.ADMIN_PASSWORD || 'admin123');
  platform.createUser({
    username, password, displayName: '管理员', role: 'admin',
    difyBaseUrl: process.env.DIFY_BASE_URL || '',
    difyEmail: process.env.DIFY_EMAIL || '',
    difyPassword: process.env.DIFY_PASSWORD || '',
  });
  console.log(`[platform] 创建初始管理员账号：${username} / ${password}${process.env.ADMIN_PASSWORD ? '' : '（请尽快在管理后台修改密码）'}`);
}

/** 老数据兼容：给还没配置 Dify 账号的用户补上环境变量里的默认 Dify 账号（管理员 / 邮箱同名用户） */
function migrateUserDifyCreds() {
  const envEmail = String(process.env.DIFY_EMAIL || '').trim();
  if (!envEmail || !process.env.DIFY_PASSWORD) return;
  for (const u of platform.listUsers()) {
    if (u.difyEmail && u.difyPassword) continue;
    if (u.role !== 'admin' && u.username !== envEmail.toLowerCase()) continue;
    platform.updateUser(u.id, {
      difyBaseUrl: u.difyBaseUrl || process.env.DIFY_BASE_URL || '',
      difyEmail: envEmail,
      difyPassword: process.env.DIFY_PASSWORD,
    });
  }
}

/** 唯一 Dify 账号列表（同账号多用户只同步一次） */
function uniqueDifyAccounts() {
  const map = new Map();
  for (const u of platform.listUsers()) {
    if (!u.enabled) continue;
    const c = difyCredsFor(u);
    if (!c.token && (!c.email || !c.password)) continue;
    const key = `${c.baseUrl}|${c.email}|${c.token}`;
    if (!map.has(key)) map.set(key, u);
  }
  return [...map.values()];
}

async function resolveUserWorkspace(user) {
  const src = makeSource({ ...difyCredsFor(user), workspaceId: '', noDefaults: true });
  const workspaces = await src.workspaces();
  const cur = workspaces.find((w) => w.current) || workspaces[0];
  return cur?.id || '';
}

async function boot() {
  ensureAdmin();
  migrateUserDifyCreds();
  platform.pruneSessions();

  server.listen(PORT, HOST, () => {
    console.log(`dify-ops listening on http://${HOST}:${PORT}  (users: ${platform.listUsers().length}, platform db: ${PLATFORM_DB})`);
  });

  // 启动后台任务：解析各账号当前工作空间，空库首次同步，开启预警检测
  setTimeout(async () => {
    for (const u of uniqueDifyAccounts()) {
      try {
        const wsId = await resolveUserWorkspace(u);
        if (!wsId) continue;
        const rt = getRuntime(u, wsId);
        console.log(`[workspace] ${u.displayName || u.username} -> ws=${wsId} db=${rt.dbPath}`);
        if (rt.store.counts().apps === 0 && !rt.syncing) {
          runSync(rt, { trigger: 'boot', days: 30, appIds: watchedAppsOf(rt) }).catch((e) => console.error(`[sync][${u.username}] boot sync failed:`, e.message));
        }
        startRiskMonitor(rt);
      } catch (e) {
        console.error(`[boot][${u.username}] 初始化工作空间失败:`, e.message);
      }
    }
  }, 1500);

  // 全局定时同步：遍历所有用户 Dify 账号可见的全部工作空间（同账号去重）
  const scheduled = async () => {
    for (const u of uniqueDifyAccounts()) {
      let wsIds = [];
      try {
        const src = makeSource({ ...difyCredsFor(u), workspaceId: '', noDefaults: true });
        const workspaces = await src.workspaces();
        wsIds = workspaces.map((w) => w.id);
      } catch (e) {
        console.error(`[schedule][${u.username}] 获取工作空间列表失败:`, e.message);
        continue;
      }
      for (const wsId of wsIds) {
        const rt = getRuntime(u, wsId);
        if (riskIntervalOf(rt) > 0 && !rt.riskTimer) rearmRiskMonitor(rt);
        try { await runSync(rt, { trigger: 'schedule', days: SYNC_DAYS, maxPagesPerApp: 200, appIds: watchedAppsOf(rt) }); }
        catch (e) { console.error(`[schedule][${u.username}/${wsId}] 同步失败:`, e.message); }
      }
    }
    platform.setMeta('last_schedule', new Date().toISOString());
  };
  startScheduler(scheduled);
  const last = platform.getMeta('last_schedule');
  const missed = prevFire();
  if (missed && (!last || new Date(last) < missed)) {
    console.log(`[schedule] 错过了 ${missed.toLocaleString()} 的定时同步，启动后补跑`);
    setTimeout(() => scheduled().catch((e) => console.error('[schedule] 补跑失败:', e.message)), 5000);
  }
}

boot().catch((e) => { console.error('boot failed:', e); process.exit(1); });
