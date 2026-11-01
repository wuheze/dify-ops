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

if (INSECURE) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

let token = STATIC_TOKEN || null;
let tokenExpiry = 0;

async function login() {
  if (token && Date.now() < tokenExpiry) return token;
  if (STATIC_TOKEN) { token = STATIC_TOKEN; tokenExpiry = Date.now() + 3600_000; return token; }
  if (!EMAIL || !PASSWORD) {
    // The bundled mock accepts any bearer token.
    if (BASE.includes('127.0.0.1:4191')) { token = 'mock-token'; tokenExpiry = Date.now() + 3600_000; return token; }
    throw new Error('Need DIFY_TOKEN or DIFY_EMAIL/DIFY_PASSWORD');
  }
  const res = await fetch(`${BASE}/console/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD, remember_me: true }),
  });
  if (!res.ok) throw new Error(`login failed: HTTP ${res.status}`);
  const json = await res.json();
  const data = json.data || json;
  token = data.access_token || data.accessToken;
  if (!token) throw new Error('login response had no access_token');
  tokenExpiry = Date.now() + 50 * 60_000;
  return token;
}

async function get(path) {
  const t = await login();
  const res = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${t}`, Accept: 'application/json' } });
  if (res.status === 401) {
    token = null; tokenExpiry = 0;
    const t2 = await login();
    const retry = await fetch(`${BASE}${path}`, { headers: { Authorization: `Bearer ${t2}`, Accept: 'application/json' } });
    if (!retry.ok) throw new Error(`GET ${path} -> ${retry.status}`);
    return retry.json();
  }
  if (!res.ok) throw new Error(`GET ${path} -> ${res.status}`);
  return res.json();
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
  async runs(appId, page = 1, limit = 100) {
    const json = await get(`/console/api/apps/${appId}/workflow-runs?page=${page}&limit=${limit}`);
    return { data: json.data || [], total: json.total ?? (json.data || []).length };
  },
  async nodeExecutions(appId, runId) {
    const json = await get(`/console/api/apps/${appId}/workflow-runs/${runId}/node-executions`);
    return json.data || [];
  },
};
