/**
 * 平台库（平台级数据，不含业务日志）：产品线（租户）、用户、登录会话。
 * 每个产品线的业务数据（apps / runs / node_execs …）各自独立一个 SQLite 文件，
 * 由 store.mjs 按产品线打开，实现产品线之间的数据隔离。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual, createHash } from 'node:crypto';

const SCRYPT_KEYLEN = 32;

export function hashPassword(pw) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(pw), salt, SCRYPT_KEYLEN).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function verifyPassword(pw, stored) {
  try {
    const [algo, salt, hash] = String(stored || '').split('$');
    if (algo !== 'scrypt' || !salt || !hash) return false;
    const a = Buffer.from(hash, 'hex');
    const b = scryptSync(String(pw), salt, SCRYPT_KEYLEN);
    return a.length === b.length && timingSafeEqual(a, b);
  } catch { return false; }
}

const newId = (prefix) => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');

const mapTenant = (r) => (r ? {
  id: r.id,
  name: r.name,
  description: r.description || '',
  baseUrl: r.dify_base_url || '',
  email: r.dify_email || '',
  password: r.dify_password || '',
  token: r.dify_token || '',
  webhookUrl: r.alert_webhook_url || '',
  webhookType: r.alert_webhook_type || '',
  webhookSecret: r.alert_webhook_secret || '',
  dbPath: r.db_path || '',
  workspaceId: r.dify_workspace_id || '',
  workspaceName: r.dify_workspace_name || '',
  enabled: r.enabled !== 0,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
} : null);

const mapUser = (r) => (r ? {
  id: r.id,
  username: r.username,
  passwordHash: r.password_hash,
  displayName: r.display_name || '',
  role: r.role || 'user',
  tenantId: r.tenant_id || null,
  difyBaseUrl: r.dify_base_url || '',
  difyEmail: r.dify_email || '',
  difyPassword: r.dify_password || '',
  difyToken: r.dify_token || '',
  alertWebhookUrl: r.alert_webhook_url || '',
  alertWebhookType: r.alert_webhook_type || '',
  alertWebhookSecret: r.alert_webhook_secret || '',
  enabled: r.enabled !== 0,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  lastLoginAt: r.last_login_at || null,
} : null);

export function createPlatform(dbPath) {
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS tenants (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      dify_base_url TEXT,
      dify_email TEXT,
      dify_password TEXT,
      dify_token TEXT,
      alert_webhook_url TEXT,
      alert_webhook_type TEXT,
      alert_webhook_secret TEXT,
      db_path TEXT,
      dify_workspace_id TEXT,
      dify_workspace_name TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      tenant_id TEXT,
      dify_base_url TEXT,
      dify_email TEXT,
      dify_password TEXT,
      dify_token TEXT,
      alert_webhook_url TEXT,
      alert_webhook_type TEXT,
      alert_webhook_secret TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      workspace_id TEXT,
      workspace_tenant TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_users_tenant ON users(tenant_id);
    CREATE TABLE IF NOT EXISTS platform_meta (key TEXT PRIMARY KEY, value TEXT);
  `);
  // 增量加列：老平台库升级无需重建
  const tenantCols = db.prepare('PRAGMA table_info(tenants)').all().map((c) => c.name);
  if (!tenantCols.includes('db_path')) db.exec('ALTER TABLE tenants ADD COLUMN db_path TEXT');
  if (!tenantCols.includes('dify_workspace_id')) db.exec('ALTER TABLE tenants ADD COLUMN dify_workspace_id TEXT');
  if (!tenantCols.includes('dify_workspace_name')) db.exec('ALTER TABLE tenants ADD COLUMN dify_workspace_name TEXT');
  const sessionCols = db.prepare('PRAGMA table_info(sessions)').all().map((c) => c.name);
  if (!sessionCols.includes('workspace_id')) db.exec('ALTER TABLE sessions ADD COLUMN workspace_id TEXT');
  if (!sessionCols.includes('workspace_tenant')) db.exec('ALTER TABLE sessions ADD COLUMN workspace_tenant TEXT');
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  for (const c of ['dify_base_url', 'dify_email', 'dify_password', 'dify_token', 'alert_webhook_url', 'alert_webhook_type', 'alert_webhook_secret']) {
    if (!userCols.includes(c)) db.exec(`ALTER TABLE users ADD COLUMN ${c} TEXT`);
  }

  const now = () => new Date().toISOString();

  /* ---------- tenants ---------- */
  const listTenants = () => db.prepare('SELECT * FROM tenants ORDER BY created_at ASC').all().map(mapTenant);
  const getTenant = (id) => mapTenant(db.prepare('SELECT * FROM tenants WHERE id = ?').get(id));
  const countTenants = () => db.prepare('SELECT COUNT(*) AS c FROM tenants').get().c;

  function createTenant(t = {}) {
    const id = t.id || newId('t');
    const ts = now();
    db.prepare(`
      INSERT INTO tenants (id, name, description, dify_base_url, dify_email, dify_password, dify_token,
        alert_webhook_url, alert_webhook_type, alert_webhook_secret, db_path, dify_workspace_id, dify_workspace_name, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, String(t.name || '未命名产品线').trim().slice(0, 60), t.description || '',
      t.baseUrl || '', t.email || '', t.password || '', t.token || '',
      t.webhookUrl || '', t.webhookType || '', t.webhookSecret || '', t.dbPath || '',
      t.workspaceId || '', t.workspaceName || '',
      t.enabled === false ? 0 : 1, ts, ts,
    );
    return getTenant(id);
  }

  function updateTenant(id, patch = {}) {
    const cur = getTenant(id);
    if (!cur) return null;
    const pick = (k) => (Object.prototype.hasOwnProperty.call(patch, k) ? patch[k] : cur[k]);
    const next = {
      name: String(pick('name') ?? cur.name).trim().slice(0, 60) || cur.name,
      description: String(pick('description') ?? '').slice(0, 300),
      baseUrl: String(pick('baseUrl') ?? '').trim(),
      email: String(pick('email') ?? '').trim(),
      password: String(pick('password') ?? ''),
      token: String(pick('token') ?? '').trim(),
      webhookUrl: String(pick('webhookUrl') ?? '').trim(),
      webhookType: String(pick('webhookType') ?? '').trim(),
      webhookSecret: String(pick('webhookSecret') ?? '').trim(),
      dbPath: String(pick('dbPath') ?? cur.dbPath ?? '').trim(),
      workspaceId: String(pick('workspaceId') ?? '').trim(),
      workspaceName: String(pick('workspaceName') ?? '').trim(),
      enabled: pick('enabled') !== false,
    };
    db.prepare(`
      UPDATE tenants SET name = ?, description = ?, dify_base_url = ?, dify_email = ?, dify_password = ?, dify_token = ?,
        alert_webhook_url = ?, alert_webhook_type = ?, alert_webhook_secret = ?, db_path = ?,
        dify_workspace_id = ?, dify_workspace_name = ?, enabled = ?, updated_at = ?
      WHERE id = ?
    `).run(next.name, next.description, next.baseUrl, next.email, next.password, next.token,
      next.webhookUrl, next.webhookType, next.webhookSecret, next.dbPath,
      next.workspaceId, next.workspaceName, next.enabled ? 1 : 0, now(), id);
    return getTenant(id);
  }

  function deleteTenant(id) {
    return db.prepare('DELETE FROM tenants WHERE id = ?').run(id).changes > 0;
  }

  /* ---------- users ---------- */
  const listUsers = () => db.prepare('SELECT * FROM users ORDER BY created_at ASC').all().map(mapUser);
  const getUser = (id) => mapUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
  const getUserByUsername = (username) => mapUser(db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || '').trim().toLowerCase()));
  const countUsersOfTenant = (tenantId) => db.prepare('SELECT COUNT(*) AS c FROM users WHERE tenant_id = ?').get(tenantId).c;

  function createUser(u = {}) {
    const id = u.id || newId('u');
    const ts = now();
    const username = String(u.username || '').trim().toLowerCase();
    if (!username) throw new Error('用户名必填');
    if (!/^[a-z0-9_.@+-]{2,64}$/.test(username)) throw new Error('用户名仅支持 2-64 位小写字母、数字、_ . - @ +（可用邮箱）');
    if (!u.password || String(u.password).length < 6) throw new Error('密码至少 6 位');
    const role = u.role === 'admin' ? 'admin' : 'user';
    const tenantId = role === 'admin' ? null : (u.tenantId || null);
    if (tenantId && !getTenant(tenantId)) throw new Error('产品线不存在');
    if (getUserByUsername(username)) throw new Error('用户名已存在');
    db.prepare(`
      INSERT INTO users (id, username, password_hash, display_name, role, tenant_id, dify_base_url, dify_email, dify_password, dify_token,
        alert_webhook_url, alert_webhook_type, alert_webhook_secret, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, username, hashPassword(u.password), String(u.displayName || '').trim().slice(0, 40), role, tenantId,
      String(u.difyBaseUrl || '').trim(), String(u.difyEmail || '').trim(), String(u.difyPassword || ''), String(u.difyToken || '').trim(),
      String(u.alertWebhookUrl || '').trim(), String(u.alertWebhookType || '').trim(), String(u.alertWebhookSecret || '').trim(),
      u.enabled === false ? 0 : 1, ts, ts);
    return getUser(id);
  }

  function updateUser(id, patch = {}) {
    const cur = getUser(id);
    if (!cur) return null;
    const pick = (k) => (Object.prototype.hasOwnProperty.call(patch, k) ? patch[k] : cur[k]);
    const role = pick('role') === 'admin' ? 'admin' : 'user';
    let tenantId = role === 'admin' ? null : (pick('tenantId') || null);
    if (tenantId && !getTenant(tenantId)) throw new Error('产品线不存在');
    const displayName = String(pick('displayName') ?? '').trim().slice(0, 40);
    const enabled = pick('enabled') !== false;
    const password = patch.password ? String(patch.password) : null;
    if (password && password.length < 6) throw new Error('密码至少 6 位');
    const difyBaseUrl = String(pick('difyBaseUrl') ?? '').trim();
    const difyEmail = String(pick('difyEmail') ?? '').trim();
    const difyPassword = String(pick('difyPassword') ?? '');
    const difyToken = String(pick('difyToken') ?? '').trim();
    const alertWebhookUrl = String(pick('alertWebhookUrl') ?? '').trim();
    const alertWebhookType = String(pick('alertWebhookType') ?? '').trim();
    const alertWebhookSecret = String(pick('alertWebhookSecret') ?? '').trim();
    db.prepare(`
      UPDATE users SET display_name = ?, role = ?, tenant_id = ?, enabled = ?, password_hash = ?,
        dify_base_url = ?, dify_email = ?, dify_password = ?, dify_token = ?,
        alert_webhook_url = ?, alert_webhook_type = ?, alert_webhook_secret = ?, updated_at = ?
      WHERE id = ?
    `).run(displayName, role, tenantId, enabled ? 1 : 0, password ? hashPassword(password) : cur.passwordHash,
      difyBaseUrl, difyEmail, difyPassword, difyToken,
      alertWebhookUrl, alertWebhookType, alertWebhookSecret, now(), id);
    if (!enabled || password) deleteSessionsOfUser(id);
    return getUser(id);
  }

  function deleteUser(id) {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    return db.prepare('DELETE FROM users WHERE id = ?').run(id).changes > 0;
  }

  function touchLogin(id) {
    db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now(), id);
  }

  function countAdmins() {
    return db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND enabled = 1").get().c;
  }

  /* ---------- sessions ---------- */
  function createSession(userId, ttlHours = 24 * 7) {
    const token = randomBytes(32).toString('hex');
    const created = new Date();
    const expires = new Date(created.getTime() + ttlHours * 3600_000);
    db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(sha256(token), userId, created.toISOString(), expires.toISOString());
    return { token, expiresAt: expires.toISOString() };
  }

  function getSession(token) {
    if (!token) return null;
    const row = db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(sha256(token));
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(row.token_hash);
      return null;
    }
    const user = getUser(row.user_id);
    if (!user || !user.enabled) return null;
    return {
      user,
      expiresAt: row.expires_at,
      workspaceId: row.workspace_id || null,
      workspaceTenant: row.workspace_tenant || null,
    };
  }

  /** 记录当前会话选择的工作空间（按产品线隔离，切换产品线时不会串用） */
  function setSessionWorkspace(token, tenantId, workspaceId) {
    const r = db.prepare('UPDATE sessions SET workspace_id = ?, workspace_tenant = ? WHERE token_hash = ?')
      .run(workspaceId || null, workspaceId ? (tenantId || null) : null, sha256(token));
    return r.changes > 0;
  }

  function deleteSession(token) {
    if (!token) return;
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  function deleteSessionsOfUser(userId) {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }

  function pruneSessions() {
    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now());
  }

  function getMeta(key) {
    return db.prepare('SELECT value FROM platform_meta WHERE key = ?').get(key)?.value ?? null;
  }
  function setMeta(key, value) {
    db.prepare('INSERT INTO platform_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  return {
    db,
    listTenants, getTenant, countTenants, createTenant, updateTenant, deleteTenant,
    listUsers, getUser, getUserByUsername, countUsersOfTenant, createUser, updateUser, deleteUser, touchLogin, countAdmins,
    createSession, getSession, deleteSession, deleteSessionsOfUser, pruneSessions, setSessionWorkspace,
    getMeta, setMeta,
    close: () => { try { db.close(); } catch { /* ignore */ } },
  };
}

export const publicUser = (u) => (u ? {
  id: u.id, username: u.username, displayName: u.displayName, role: u.role,
  tenantId: u.tenantId, enabled: u.enabled, createdAt: u.createdAt, updatedAt: u.updatedAt, lastLoginAt: u.lastLoginAt,
  difyEmail: u.difyEmail || '', difyBaseUrl: u.difyBaseUrl || '', hasDifyPassword: Boolean(u.difyPassword), hasDifyToken: Boolean(u.difyToken),
  alertWebhookUrl: u.alertWebhookUrl || '', alertWebhookType: u.alertWebhookType || '', hasAlertWebhookSecret: Boolean(u.alertWebhookSecret),
} : null);

export const publicTenant = (t) => (t ? {
  id: t.id, name: t.name, description: t.description, baseUrl: t.baseUrl, email: t.email,
  hasPassword: Boolean(t.password), hasToken: Boolean(t.token),
  webhookUrl: t.webhookUrl, webhookType: t.webhookType, hasWebhookSecret: Boolean(t.webhookSecret),
  workspaceId: t.workspaceId || '', workspaceName: t.workspaceName || '',
  enabled: t.enabled, createdAt: t.createdAt, updatedAt: t.updatedAt,
} : null);
