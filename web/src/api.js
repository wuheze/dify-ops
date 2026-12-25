/** API 客户端：统一鉴权、错误处理、401 跳登录 */

async function get(url) {
  const r = await fetch(url);
  if (r.status === 401) { location.replace('/login.html'); throw new Error('未登录'); }
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

async function post(url, body = {}) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (r.status === 401) { location.replace('/login.html'); throw new Error('未登录'); }
  return { ok: r.ok, status: r.status, data: await r.json().catch(() => ({})) };
}

export const api = {
  // ---- 鉴权 ----
  async me() { return get('/api/me'); },
  async login(username, password) { return post('/api/login', { username, password }); },
  async logout() { return post('/api/logout'); },

  // ---- 数据 ----
  async bootstrap() { return get('/api/bootstrap'); },
  async sync(days, appIds) { return post(`/api/sync?days=${days}`, appIds ? { appIds } : {}); },
  async saveSelection(appIds) { return post('/api/apps/selection', { appIds }); },
  async summary(appId, days) { return get(`/api/apps/${appId}/summary?days=${days}`); },
  async runs(appId, { page = 1, limit = 50, days = 7, status = null, q = '' } = {}) {
    const params = new URLSearchParams({ page: String(page), limit: String(limit), days: String(days) });
    if (status) params.set('status', status);
    if (q) params.set('q', q);
    return get(`/api/apps/${appId}/runs?${params}`);
  },
  async enrichRuns(appId, ids) { return post(`/api/apps/${appId}/runs/enrich`, { ids }); },
  async runNodes(appId, runId) { return get(`/api/runs/${runId}/nodes?appId=${appId}`); },

  // ---- 错误看板 ----
  async errors(days, { status = 'open', app = '', date = '' } = {}) {
    const params = new URLSearchParams({ days: String(days), status });
    if (app) params.set('app', app);
    if (date) params.set('date', date);
    return get(`/api/errors?${params}`);
  },
  async setErrorState(appId, sig, status, note) { return post('/api/errors/state', { appId, sig, status, note }); },

  // ---- 预警 ----
  async alerts(days, status = 'open') { return get(`/api/alerts?days=${days}&status=${status}`); },
  async alertsSettings(patch) { return post('/api/alerts/settings', patch); },
  async alertsWebhook(patch) { return post('/api/alerts/webhook', patch); },
  async alertsTest() { return post('/api/alerts/test'); },
  async alertsPreview() { return post('/api/alerts/preview'); },
  async setAlertState(appId, sig, status, note) { return post('/api/alerts/state', { appId, sig, status, note }); },

  // ---- 工作空间 / 知识库 ----
  async workspaces() { return get('/api/workspaces'); },
  async switchWorkspace(workspaceId) { return post('/api/workspace/switch', { workspaceId }); },
  async workspace() { return get('/api/workspace'); },
  async datasets() { return get('/api/datasets'); },
  async documents(datasetId, { page = 1, limit = 50, keyword = '' } = {}) {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (keyword) params.set('keyword', keyword);
    return get(`/api/datasets/${datasetId}/documents?${params}`);
  },

  // ---- 运营总览 ----
  async overview(days) { return get(`/api/overview?days=${days}`); },
  async tokens(days) { return get(`/api/tokens?days=${days}`); },
  async insights(appId, days) { return get(`/api/apps/${appId}/insights?days=${days}`); },
};
