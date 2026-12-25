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
const DEFAULTS = {
  base: process.env.DIFY_BASE_URL || 'http://127.0.0.1:4191',
  email: process.env.DIFY_EMAIL || '',
  password: process.env.DIFY_PASSWORD || '',
  token: process.env.DIFY_TOKEN || '',
};
const INSECURE = process.env.DIFY_INSECURE === '1';
// Node 自带 fetch 默认没有超时，远端无响应时会无限挂起（enrich/sync 都会卡死），这里统一加超时。
// 30s 对列表接口（100 条 detail）够宽裕，对 enrich 的逐条 node-executions 仍能兜底防挂死。
const REQUEST_TIMEOUT_MS = Number(process.env.DIFY_TIMEOUT_MS || 30000);

if (INSECURE) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

// Dify Console API（含 bundled mock）：时间戳为 Unix 秒，elapsed_time / latency 为秒；本地统一存 ISO 和毫秒
const toIso = (v) => (typeof v === 'number' ? new Date(v * 1000).toISOString() : v);
const toMs = (sec) => Math.round(Number(sec || 0) * 1000);

/** ISO timestamp with the local UTC offset, e.g. 2026-11-02T00:00:00+08:00. */
const localIsoWithOffset = (d) => {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const abs = Math.abs(off);
  const pad = (n) => String(n).padStart(2, '0');
  const wall = new Date(d.getTime() + off * 60_000).toISOString().slice(0, 19);
  return `${wall}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
};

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

/** 消息的总 token / 耗时：chatflow 的 message_tokens / answer_tokens 可能为 0，优先取 metadata.usage */
const msgTokens = (m) => Number(m.metadata?.usage?.total_tokens ?? (m.message_tokens ?? 0) + (m.answer_tokens ?? 0));
const msgLatency = (m) => m.provider_response_latency ?? m.metadata?.usage?.latency ?? 0;

/** 对话消息 → 运行记录 */
function chatMessageToRun(m) {
  // advanced-chat：query 是用户输入，inputs 只是额外参数 → 合并展示，query 优先
  const extra = m.inputs && typeof m.inputs === 'object' && !Array.isArray(m.inputs) ? m.inputs : {};
  return {
    id: m.id,
    status: m.status === 'error' ? 'failed' : 'succeeded',
    total_tokens: msgTokens(m),
    total_price: Number(m.metadata?.usage?.total_price ?? 0),
    elapsed_time: toMs(msgLatency(m)),
    created_at: toIso(m.created_at),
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

// 同一 Dify 账号切换工作空间是账号级状态，多请求并发时串行化“切换 + 请求”，避免互相踩
const accountLocks = new Map();
function withAccountLock(key, fn) {
  const prev = accountLocks.get(key) || Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  accountLocks.set(key, tail);
  tail.finally(() => { if (accountLocks.get(key) === tail) accountLocks.delete(key); });
  return run;
}
// 账号当前已切换到的 { token, workspace }（跨 source 实例共享，防止账号被别的实例切走后状态过期）
const accountWorkspaceState = new Map();

/**
 * 创建一个 Dify Console API 客户端。不传参数时用环境变量（服务默认实例）；
 * export.html 的“登录并导出”按请求传 {baseUrl, email, password} 建独立实例。
 * workspaceId：指定工作空间时，每次请求前自动切换到该工作空间（Dify 账号可属于多个工作空间）。
 */
export function makeSource(overrides = {}) {
  // 多产品线场景：显式传 noDefaults 时完全不回落到进程级环境变量，避免串用其他产品线的 Dify 账号
  const D = overrides.noDefaults
    ? { base: '', email: '', password: '', token: '' }
    : DEFAULTS;
  const BASE = (overrides.baseUrl || D.base || 'http://127.0.0.1:4191').replace(/\/+$/, '');
  const EMAIL = overrides.email || D.email;
  const PASSWORD = overrides.password || D.password;
  const STATIC_TOKEN = overrides.token || D.token;
  let desiredWorkspace = overrides.workspaceId || '';
  const lockKey = `${BASE}|${EMAIL}|${STATIC_TOKEN}`;
  let token = STATIC_TOKEN || null;
  let tokenExpiry = 0;
  // 部分 Dify 部署用 access_token 会话 Cookie + CSRF 校验（而非纯 Bearer）
  let cookieName = '';
  let csrfToken = '';

  /** 统一鉴权头：有 CSRF Cookie 的部署需要带 Cookie + X-CSRF-Token；否则走 Bearer */
  function authHeaders(t, extra = {}) {
    const h = { Authorization: `Bearer ${t}`, Accept: 'application/json', ...extra };
    if (csrfToken && cookieName && t) {
      h.Cookie = `${cookieName}=${t}; csrf_token=${csrfToken}`;
      h['X-CSRF-Token'] = csrfToken;
    }
    return h;
  }

  function parseCookies(res) {
    const list = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie')] : []);
    const jar = {};
    for (const c of list) {
      const first = String(c).split(';')[0];
      const i = first.indexOf('=');
      if (i > 0) jar[first.slice(0, i).trim()] = first.slice(i + 1).trim();
    }
    if (jar['__Host-access_token']) { token = jar['__Host-access_token']; cookieName = '__Host-access_token'; }
    else if (jar.access_token) { token = jar.access_token; cookieName = 'access_token'; }
    csrfToken = jar.csrf_token || '';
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
      body: JSON.stringify({ email: EMAIL, password: Buffer.from(PASSWORD, 'utf8').toString('base64'), language: 'zh-Hans', remember_me: true }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`login failed: HTTP ${res.status}`);
    // Newer Dify returns the token in a Set-Cookie header, older/mock in JSON body.
    parseCookies(res);
    if (!token) {
      const json = await res.json();
      const data = json.data || json;
      token = data.access_token || data.accessToken;
    }
    if (!token) throw new Error('login response had no access_token');
    tokenExpiry = Date.now() + 50 * 60_000;
    return token;
  }

  async function switchTo(t, workspaceId) {
    if (!workspaceId) return null;
    const st = accountWorkspaceState.get(lockKey);
    if (st && st.token === t && st.workspace === workspaceId) return null;
    const res = await fetchRetry(`${BASE}/console/api/workspaces/switch`, {
      method: 'POST',
      headers: authHeaders(t, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ tenant_id: workspaceId }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`切换工作空间失败: HTTP ${res.status}（可能无权限或工作空间不存在）`);
    const json = await res.json().catch(() => ({}));
    accountWorkspaceState.set(lockKey, { token: t, workspace: workspaceId });
    return json;
  }

  async function get(path, { timeout = REQUEST_TIMEOUT_MS, attempts = 3, skipSwitch = false } = {}) {
    const doGet = async () => {
      const t = await login();
      if (!skipSwitch) await switchTo(t, desiredWorkspace);
      const res = await fetchRetry(`${BASE}${path}`, { headers: authHeaders(t), signal: AbortSignal.timeout(timeout) }, attempts);
      if (res.status === 401) {
        token = null; tokenExpiry = 0;
        accountWorkspaceState.delete(lockKey);
        const t2 = await login();
        if (!skipSwitch) await switchTo(t2, desiredWorkspace);
        const retry = await fetchRetry(`${BASE}${path}`, { headers: authHeaders(t2), signal: AbortSignal.timeout(timeout) }, attempts);
        if (!retry.ok) throw new Error(`GET ${path} -> ${retry.status}`);
        return retry.json();
      }
      if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
      return res.json();
    };
    return desiredWorkspace && !skipSwitch ? withAccountLock(lockKey, doGet) : doGet();
  }

  return {
    base: BASE,
    get workspaceId() { return desiredWorkspace; },
    /** 当前账号可见的工作空间列表 */
    async workspaces() {
      const json = await get('/console/api/workspaces', { skipSwitch: true });
      return (json.workspaces || []).map((w) => ({
        id: w.id, name: w.name, plan: w.plan ?? null, status: w.status ?? null,
        role: w.role ?? null, current: !!w.current, createdAt: toIso(w.created_at), lastOpenedAt: toIso(w.last_opened_at),
      }));
    },
    /** 切换工作空间（修改本客户端后续请求的目标工作空间） */
    async switchWorkspace(workspaceId) {
      const t = await login();
      return withAccountLock(lockKey, async () => {
        await switchTo(t, workspaceId || '');
        desiredWorkspace = workspaceId || '';
        return true;
      });
    },
    /** 只把 Dify 账号当前工作空间切回某个空间（不改变本客户端后续请求目标），用于同步结束恢复账号状态 */
    async switchAccountWorkspace(workspaceId) {
      if (!workspaceId) return false;
      const t = await login();
      await withAccountLock(lockKey, async () => { await switchTo(t, workspaceId); });
      return true;
    },
    /** 当前登录账号信息 */
    async profile() {
      const p = await get('/console/api/account/profile', { skipSwitch: true });
      return {
        id: p.id, name: p.name, email: p.email, interfaceLanguage: p.interface_language,
        timezone: p.timezone, createdAt: toIso(p.created_at), lastLoginAt: toIso(p.last_login_at), lastLoginIp: p.last_login_ip || null,
      };
    },
    /** 当前工作空间成员 */
    async members() {
      const json = await get('/console/api/workspaces/current/members');
      return (json.accounts || []).map((a) => ({
        id: a.id, name: a.name, email: a.email, role: a.role, status: a.status,
        lastLoginAt: toIso(a.last_login_at), lastActiveAt: toIso(a.last_active_at), createdAt: toIso(a.created_at),
      }));
    },
    /** 知识库（数据集）列表；all=true 时自动翻页拉全量 */
    async datasets({ page = 1, limit = 100, all = false } = {}) {
      const mapDs = (d) => ({
        id: d.id, name: d.name, description: d.description || '', provider: d.provider || '', permission: d.permission || '',
        documentCount: d.document_count ?? 0, wordCount: d.word_count ?? 0, appCount: d.app_count ?? 0,
        authorName: d.author_name || '', createdBy: d.created_by || '',
        createdAt: toIso(d.created_at), updatedAt: toIso(d.updated_at),
        embeddingModel: d.embedding_model || '', embeddingModelProvider: d.embedding_model_provider || '',
        retrieval: d.retrieval_model_dict || null,
        tags: Array.isArray(d.tags) ? d.tags.map((t) => (typeof t === 'string' ? t : t.name)).filter(Boolean) : [],
      });
      if (!all) {
        const json = await get(`/console/api/datasets?page=${page}&limit=${limit}`);
        return { data: (json.data || []).map(mapDs), total: json.total ?? (json.data || []).length, hasMore: !!json.has_more };
      }
      const byId = new Map();
      let total = 0;
      for (let p = 1; p <= 200; p++) {
        const json = await get(`/console/api/datasets?page=${p}&limit=${Math.min(limit, 100)}`);
        const rows = json.data || [];
        total = json.total ?? total;
        for (const d of rows) byId.set(d.id, mapDs(d));
        if (!rows.length || json.has_more === false || rows.length < Math.min(limit, 100)) break;
      }
      return { data: [...byId.values()], total: total || byId.size, hasMore: false };
    },
    /** 某知识库下的文档（分页） */
    async documents(datasetId, { page = 1, limit = 50, keyword = '' } = {}) {
      const params = new URLSearchParams({ page: String(page), limit: String(limit) });
      if (keyword) params.set('keyword', keyword);
      const json = await get(`/console/api/datasets/${encodeURIComponent(datasetId)}/documents?${params}`);
      return {
        data: (json.data || []).map((d) => ({
          id: d.id, name: d.name || '（未命名）', position: d.position ?? null,
          wordCount: d.word_count ?? 0, tokens: d.tokens ?? 0, segmentCount: d.segment_count ?? null,
          hitCount: d.hit_count ?? null, indexingStatus: d.indexing_status || '', enabled: d.enabled !== false,
          createdFrom: d.created_from || '', createdAt: toIso(d.created_at), updatedAt: toIso(d.updated_at), error: d.error || null,
        })),
        total: json.total ?? (json.data || []).length,
        hasMore: !!json.has_more,
      };
    },
    async apps() {
      // 分页拉全量应用：单个工作空间可能有 100+ 个应用，只取第 1 页会漏
      const byId = new Map();
      for (let page = 1; page <= 200; page++) {
        const json = await get(`/console/api/apps?page=${page}&limit=100`);
        const data = json.data || [];
        for (const a of data) {
          const tags = Array.isArray(a.tags)
            ? a.tags.map((t) => ({ id: t.id, name: t.name, type: t.type || 'app' })).filter((t) => t.name)
            : [];
          byId.set(a.id, { id: a.id, name: a.name, mode: a.mode, description: a.description || '', tags });
        }
        if (!data.length) break;
        if (json.has_more === false) break;
        if (json.has_more === undefined && data.length < 100) break;
      }
      return [...byId.values()];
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
    /** 应用 DSL 导出（YAML 文本）；includeSecret=true 时连同模型密钥一起导出 */
    async dsl(appId, { includeSecret = false } = {}) {
      const json = await get(`/console/api/apps/${appId}/export?include_secret=${includeSecret ? 'true' : 'false'}`);
      return typeof json?.data === 'string' ? json.data : null;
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
            created_at: toIso(r.created_at),
            elapsed_time: toMs(r.elapsed_time),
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
        created_at: toIso(m.created_at),
        total_tokens: msgTokens(m),
        elapsed_time: toMs(msgLatency(m)),
      }));
    },
    /** 节点轨迹：逐条回填用，接口慢时快速失败（10s × 2 次），避免拖垮整次同步 */
    async nodeExecutions(appId, runId, { timeout = 10_000, attempts = 2 } = {}) {
      const json = await get(`/console/api/apps/${appId}/workflow-runs/${runId}/node-executions`, { timeout, attempts });
      return (json.data || []).map((n) => ({
        ...n,
        elapsed_time: toMs(n.elapsed_time),
      }));
    },
  };
}

export const source = makeSource();

/** 直接校验某个 Dify 控制台账号密码（用于运营台“用 Dify 账号登录”） */
export async function verifyDifyLogin({ baseUrl, email, password, timeout = 10_000 }) {
  const base = String(baseUrl || 'http://127.0.0.1:4191').replace(/\/+$/, '');
  if (!email || !password) return false;
  const attempt = async (pw) => {
    try {
      const res = await fetch(`${base}/console/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: pw, language: 'zh-Hans', remember_me: true }),
        signal: AbortSignal.timeout(timeout),
      });
      return res.ok;
    } catch { return false; }
  };
  // 标准 Dify 需要 base64 密码（FieldEncryption）；少数部署接受明文，做兜底
  const b64 = Buffer.from(String(password), 'utf8').toString('base64');
  if (await attempt(b64)) return true;
  if (b64 !== String(password)) return attempt(String(password));
  return false;
}
