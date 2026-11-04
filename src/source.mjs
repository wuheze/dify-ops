/**
 * Dify Console API adapter.
 *
 * Works against the bundled mock or a real instance:
 *   DIFY_BASE_URL=https://dify.example.com
 *   DIFY_EMAIL=... DIFY_PASSWORD=...      (console login)
 *   or DIFY_TOKEN=<existing console jwt>
 *
 * Only read endpoints are used.
 */
const BASE = (process.env.DIFY_BASE_URL || 'http://127.0.0.1:4191').replace(/\/+$/, '');
const EMAIL = process.env.DIFY_EMAIL || '';
const PASSWORD = process.env.DIFY_PASSWORD || '';
const STATIC_TOKEN = process.env.DIFY_TOKEN || '';
const INSECURE = process.env.DIFY_INSECURE === '1';
// Node 自带 fetch 默认没有超时，远端无响应时会无限挂起（enrich/sync 都会卡死），这里统一加超时。
// 30s 对列表接口（100 条 detail）够宽裕，对 enrich 的逐条 node-executions 仍能兜底防挂死。
const REQUEST_TIMEOUT_MS = Number(process.env.DIFY_TIMEOUT_MS || 30000);

if (INSECURE) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// This Dify (v1.x) returns timestamps in Unix seconds and elapsed_time in seconds;
// the bundled mock mimics the older format (ISO strings, milliseconds).
const SECONDS_FORMAT = !BASE.includes('127.0.0.1:4191');

/** ISO timestamp with the local UTC offset, e.g. 2026-11-02T00:00:00+08:00. */
const localIsoWithOffset = (d) => {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const pad = (n) => String(n).padStart(2, '0');
  const wall = new Date(d.getTime() + off * 60_000).toISOString().slice(0, 19);
  return `${wall}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};

let token = STATIC_TOKEN || null;
let tokenExpiry = 0;

/** 网络层瞬时错误（DNS 解析失败/连接重置/超时）自动重试；HTTP 状态码错误不重试 */
async function fetchRetry(url, options, attempts = 3) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, options);
    } catch (e) {
      lastErr = e;
      if (i < attempts) await new Promise((r) => setTimeout(r, 500 * i));
    }
  }
  throw lastErr;
}

async function login() {
  if (token && Date.now() < tokenExpiry) return token;
  if (STATIC_TOKEN) { token = STATIC_TOKEN; tokenExpiry = Date.now() + 3600_000; return token; }
  if (!EMAIL || !PASSWORD) {
    // The bundled mock accepts any bearer token.
    if (BASE.includes('127.0.0.1:4191')) { token = 'mock-token'; tokenExpiry = Date.now() + 3600_000; return token; }
    throw new Error('Need DIFY_TOKEN or DIFY_EMAIL/DIFY_PASSWORD');
  }
  const res = await fetchRetry(`${BASE}/console/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // Dify v1.x expects the password base64-encoded (FieldEncryption).
    body: JSON.stringify({ email: EMAIL, password: Buffer.from(PASSWORD, 'utf8').toString('base64'), remember_me: true }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`login failed: HTTP ${res.status}`);
  // Newer Dify returns the token in a Set-Cookie header, older/mock in JSON body.
  const cookie = res.headers.get('set-cookie') || '';
  const m = cookie.match(/__Host-access_token=([^;]+)/);
  if (m) token = m[1];
  if (!token) {
    const json = await res.json();
    const data = json.data || json;
    token = data.access_token || data.accessToken;
  }
  if (!token) throw new Error('login response had no access_token');
  tokenExpiry = Date.now() + 50 * 60_000;
  return token;
}

async function get(path) {
  const t = await login();
  const res = await fetchRetry(`${BASE}${path}`, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (res.status === 401) {
    token = null; tokenExpiry = 0;
    const t2 = await login();
    const retry = await fetchRetry(`${BASE}${path}`, { headers: { Authorization: `Bearer ${t2}`, Accept: 'application/json' }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!retry.ok) throw new Error(`GET ${path} -> ${retry.status}`);
    return retry.json();
  }
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
}

/** 对话消息 → 运行记录。真实 Dify 的时间戳是 Unix 秒、latency 是秒；mock 用老格式（ISO / 毫秒） */
function chatMessageToRun(m) {
  const isReal = SECONDS_FORMAT;
  const elapsed = isReal ? (m.latency ?? m.elapsed_time ?? 0) : (m.elapsed_time ?? m.latency ?? 0);
  // advanced-chat：query 是用户输入，inputs 只是额外参数 → 合并展示，query 优先
  const extra = m.inputs && typeof m.inputs === 'object' && !Array.isArray(m.inputs) ? m.inputs : {};
  return {
    id: m.id,
    status: m.status === 'error' ? 'failed' : 'succeeded',
    total_tokens: Number(m.total_token_count ?? (m.message_tokens ?? 0) + (m.answer_tokens ?? 0)),
    total_price: 0,
    elapsed_time: isReal ? Math.round(elapsed * 1000) : elapsed,
    created_at: typeof m.created_at === 'number' ? new Date(m.created_at * 1000).toISOString() : m.created_at,
    conversation_id: m.conversation_id ?? null,
    inputs: { ...extra, query: m.query ?? '' },
    outputs: m.status === 'error' || m.answer == null ? null : { answer: m.answer },
    error: m.error ?? null,
    triggered_from: 'advanced-chat',
    total_steps: null,
    exceptions_count: m.status === 'error' ? 1 : 0,
    created_by: null,
    version: null,
    workflow_run_id: m.workflow_run_id ?? null,
  };
}

export const source = {
  base: BASE,
  async apps() {
    const json = await get('/console/api/apps?page=1&limit=100');
    return (json.data || []).map((a) => ({
      id: a.id, name: a.name, mode: a.mode, description: a.description || '',
    }));
  },
  async graph(appId) {
    try {
      const json = await get(`/console/api/apps/${appId}/workflows/draft`);
      const graph = json.graph || json.data?.graph;
      if (graph) return graph;
    } catch { /* draft may not exist for chat apps */ }
    try {
      const json = await get(`/console/api/apps/${appId}/workflows`);
      const first = (json.data || json.items || [])[0];
      if (first?.graph) return first.graph;
    } catch { /* ignore */ }
    return null;
  },
  async runs(appId, page = 1, limit = 100, { after = null, mode = null } = {}) {
    // 对话/聊天流应用（chatflow、普通对话）没有 workflow-app-logs，日志走会话/消息接口
    if (mode === 'advanced-chat' || mode === 'chat') {
      return this.chatRuns(appId, page, limit, { after });
    }
    // Production call logs live under workflow-app-logs, not workflow-runs.
    const params = new URLSearchParams({ page: String(page), limit: String(limit), detail: 'true' });
    if (after) params.set('created_at__after', localIsoWithOffset(new Date(after)));
    const json = await get(`/console/api/apps/${appId}/workflow-app-logs?${params}`);
    const rows = json.data || [];
    return {
      data: rows.map((entry) => {
        const r = entry.workflow_run ?? entry;
        return {
          ...r,
          // app-logs 在 workflow_run 之外还携带调用侧信息
          created_from: entry.created_from ?? null,
          created_by: entry.created_by_end_user?.session_id ?? entry.created_by_end_user?.id ?? null,
          created_at: typeof r.created_at === 'number' ? new Date(r.created_at * 1000).toISOString() : r.created_at,
          elapsed_time: SECONDS_FORMAT ? Math.round(r.elapsed_time * 1000) : r.elapsed_time,
        };
      }),
      total: json.total ?? rows.length,
      done: rows.length < limit,
    };
  },

  /**
   * 对话应用日志：分页拉会话（chat-conversations），再逐会话拉消息（chat-messages），
   * 一条消息 = 一次运行。start/end 用本地时间 "YYYY-MM-DD HH:MM" 格式（与 Dify 控制台一致）。
   */
  async chatRuns(appId, page = 1, limit = 100, { after = null } = {}) {
    const fmt = (d) => {
      const p = (n) => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    };
    const params = new URLSearchParams({
      page: String(page), limit: String(limit),
      start: after ? fmt(new Date(after)) : '',
      end: fmt(new Date()),
      sort_by: '-created_at', annotation_status: 'all',
    });
    const json = await get(`/console/api/apps/${appId}/chat-conversations?${params}`);
    const convs = json.data || [];
    const rows = [];
    for (const c of convs) {
      if (!c.id) continue;
      try {
        const msgs = await get(`/console/api/apps/${appId}/chat-messages?conversation_id=${encodeURIComponent(c.id)}&page=1&limit=100`);
        for (const m of msgs.data || []) {
          const run = chatMessageToRun(m);
          if (run.id) rows.push(run);
        }
      } catch { /* 单个会话拉取失败不阻断整页 */ }
    }
    const total = Number(json.total || 0);
    return { data: rows, total, done: convs.length < limit || page * limit >= total };
  },

  /** 对话消息详情：一个会话的消息列表（每条含用户提问与助手回复），用作追踪时间线 */
  async chatMessages(appId, conversationId, limit = 10) {
    const json = await get(`/console/api/apps/${appId}/chat-messages?conversation_id=${encodeURIComponent(conversationId)}&limit=${limit}`);
    return (json.data || []).map((m) => ({
      id: m.id,
      status: m.status === 'error' ? 'failed' : 'succeeded',
      query: m.query ?? '',
      answer: m.answer ?? null,
      error: m.error ?? null,
      created_at: typeof m.created_at === 'number' ? new Date(m.created_at * 1000).toISOString() : m.created_at,
      total_tokens: Number(m.total_token_count ?? (m.message_tokens ?? 0) + (m.answer_tokens ?? 0)),
      elapsed_time: SECONDS_FORMAT ? Math.round((m.latency ?? m.elapsed_time ?? 0) * 1000) : (m.elapsed_time ?? m.latency ?? 0),
    }));
  },
  async nodeExecutions(appId, runId) {
    const json = await get(`/console/api/apps/${appId}/workflow-runs/${runId}/node-executions`);
    return (json.data || []).map((n) => ({
      ...n,
      elapsed_time: SECONDS_FORMAT ? Math.round(n.elapsed_time * 1000) : n.elapsed_time,
    }));
  },
};
