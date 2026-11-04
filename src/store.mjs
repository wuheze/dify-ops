/**
 * Local store (node:sqlite). Only what the dashboard needs.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

const DB_PATH = process.env.DIFY_OPS_DB || join(process.cwd(), 'data', 'dify-ops.db');
mkdirSync(dirname(DB_PATH), { recursive: true });

export const db = new DatabaseSync(DB_PATH);

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS apps (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    mode TEXT,
    description TEXT,
    graph TEXT,
    synced_at TEXT
  );
  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    status TEXT,
    total_tokens INTEGER DEFAULT 0,
    total_price REAL DEFAULT 0,
    elapsed_time INTEGER DEFAULT 0,
    created_at TEXT NOT NULL,
    conversation_id TEXT,
    inputs TEXT,
    outputs TEXT,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_runs_app_created ON runs(app_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_keyset ON runs(app_id, created_at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS node_execs (
    run_id TEXT NOT NULL,
    app_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    node_type TEXT,
    title TEXT,
    idx INTEGER,
    status TEXT,
    elapsed_time INTEGER DEFAULT 0,
    tokens INTEGER DEFAULT 0,
    inputs TEXT,
    outputs TEXT,
    process_data TEXT,
    error TEXT,
    fetched_at TEXT,
    PRIMARY KEY (run_id, node_id)
  );
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`);

// 增量加列：老库升级无需重建表
const runCols = db.prepare('PRAGMA table_info(runs)').all().map((c) => c.name);
const addRunCol = (name, def) => {
  if (!runCols.includes(name)) db.exec(`ALTER TABLE runs ADD COLUMN ${name} ${def}`);
};
addRunCol('triggered_from', 'TEXT');
addRunCol('total_steps', 'INTEGER');
addRunCol('exceptions_count', 'INTEGER');
addRunCol('created_by', 'TEXT');
addRunCol('created_from', 'TEXT');
addRunCol('version', 'TEXT');
addRunCol('workflow_run_id', 'TEXT'); // 对话消息对应的 workflow run，用于拉 chatflow 节点轨迹
addRunCol('node_fetch', 'TEXT'); // 节点轨迹拉取结果：ok / none（远端无轨迹，不再重试）

const upsertAppStmt = db.prepare(`
  INSERT INTO apps (id, name, mode, description, graph, synced_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, mode = excluded.mode, description = excluded.description,
    graph = COALESCE(excluded.graph, apps.graph), synced_at = excluded.synced_at
`);

const upsertRunStmt = db.prepare(`
  INSERT INTO runs (id, app_id, status, total_tokens, total_price, elapsed_time, created_at, conversation_id, inputs, outputs, error, triggered_from, total_steps, exceptions_count, created_by, created_from, version, workflow_run_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    status = excluded.status, total_tokens = excluded.total_tokens, total_price = excluded.total_price,
    elapsed_time = excluded.elapsed_time,
    -- app-logs 不带 inputs/outputs（恒为 null），COALESCE 保留 enrich 写入的真实输入输出
    inputs = COALESCE(excluded.inputs, runs.inputs), outputs = COALESCE(excluded.outputs, runs.outputs),
    error = excluded.error,
    triggered_from = excluded.triggered_from, total_steps = excluded.total_steps, exceptions_count = excluded.exceptions_count,
    created_by = excluded.created_by, created_from = excluded.created_from, version = excluded.version,
    workflow_run_id = COALESCE(excluded.workflow_run_id, runs.workflow_run_id)
`);

const upsertNodeStmt = db.prepare(`
  INSERT INTO node_execs (run_id, app_id, node_id, node_type, title, idx, status, elapsed_time, tokens, inputs, outputs, process_data, error, fetched_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(run_id, node_id) DO UPDATE SET
    node_type = excluded.node_type, title = excluded.title, idx = excluded.idx, status = excluded.status,
    elapsed_time = excluded.elapsed_time, tokens = excluded.tokens, inputs = excluded.inputs,
    outputs = excluded.outputs, process_data = excluded.process_data, error = excluded.error, fetched_at = excluded.fetched_at
`);

export function saveApp(a) {
  upsertAppStmt.run(a.id, a.name, a.mode ?? null, a.description ?? null, a.graph ? JSON.stringify(a.graph) : null, new Date().toISOString());
}

export function saveRuns(appId, runs) {
  db.exec('BEGIN');
  try {
    for (const r of runs) {
      upsertRunStmt.run(
        r.id, appId, r.status ?? null, r.total_tokens ?? 0, r.total_price ?? 0, r.elapsed_time ?? 0,
        r.created_at, r.conversation_id ?? null,
        r.inputs ? JSON.stringify(r.inputs) : null,
        r.outputs ? JSON.stringify(r.outputs) : null,
        r.error ?? null,
        r.triggered_from ?? null, r.total_steps ?? null, r.exceptions_count ?? null,
        r.created_by ?? null, r.created_from ?? null, r.version ?? null, r.workflow_run_id ?? null,
      );
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

/** enrich 后回填真实输入/输出摘要（仅更新这两列，不动其他字段） */
export function saveRunIo(appId, runId, inputs, outputs) {
  db.prepare('UPDATE runs SET inputs = ?, outputs = ? WHERE id = ? AND app_id = ?')
    .run(inputs ? JSON.stringify(inputs) : null, outputs ? JSON.stringify(outputs) : null, runId, appId);
}

export function saveNodeExecs(appId, runId, nodes) {
  db.exec('BEGIN');
  try {
    for (const n of nodes) {
      upsertNodeStmt.run(
        runId, appId, n.node_id, n.node_type ?? null, n.title ?? null, n.index ?? n.idx ?? 0,
        n.status ?? null, n.elapsed_time ?? 0, n.execution_metadata?.total_tokens ?? n.tokens ?? 0,
        n.inputs ? JSON.stringify(n.inputs) : null,
        n.outputs ? JSON.stringify(n.outputs) : null,
        n.process_data ? JSON.stringify(n.process_data) : null,
        n.error ?? null, new Date().toISOString(),
      );
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

export function listApps() {
  return db.prepare(`
    SELECT a.id, a.name, a.mode, a.description,
           (SELECT COUNT(*) FROM runs r WHERE r.app_id = a.id) AS run_count
    FROM apps a ORDER BY run_count DESC
  `).all();
}

export function appGraph(appId) {
  const row = db.prepare('SELECT graph FROM apps WHERE id = ?').get(appId);
  return row?.graph ? JSON.parse(row.graph) : null;
}

export function summary(appId, days) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const kpi = db.prepare(`
    SELECT COUNT(*) AS runs,
           SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS ok,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           SUM(CASE WHEN status = 'partial-succeeded' THEN 1 ELSE 0 END) AS partial,
           SUM(total_tokens) AS tokens,
           SUM(total_price) AS price,
           AVG(elapsed_time) AS avg_ms
    FROM runs WHERE app_id = ? AND created_at >= ?
  `).get(appId, since) || {};
  const p95 = db.prepare(`
    SELECT elapsed_time FROM runs WHERE app_id = ? AND created_at >= ?
    ORDER BY elapsed_time ASC LIMIT 1 OFFSET (
      SELECT CAST(COUNT(*) * 0.95 AS INTEGER) FROM runs WHERE app_id = ? AND created_at >= ?
    )
  `).get(appId, since, appId, since);
  const daily = db.prepare(`
    SELECT substr(created_at, 1, 10) AS date,
           COUNT(*) AS runs,
           SUM(total_tokens) AS tokens,
           SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed,
           CAST(AVG(elapsed_time) AS INTEGER) AS avg_ms
    FROM runs WHERE app_id = ? AND created_at >= ?
    GROUP BY date ORDER BY date ASC
  `).all(appId, since);
  return { kpi, p95: p95?.elapsed_time ?? null, daily };
}

/** 看板2：时间范围内的全部运行（含是否已有节点轨迹） */
export function insightRuns(appId, days) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare(`
    SELECT r.id, r.status, r.total_tokens, r.elapsed_time, r.created_at, r.inputs, r.outputs, r.error,
           r.conversation_id, r.triggered_from, r.workflow_run_id, r.node_fetch,
           EXISTS (SELECT 1 FROM node_execs n WHERE n.run_id = r.id) AS has_nodes
    FROM runs r WHERE r.app_id = ? AND r.created_at >= ?
    ORDER BY r.created_at DESC
  `).all(appId, since);
}

/** 看板2：时间范围内已缓存的节点执行（只取分支/检索节点的输出，避免读入大段 LLM 文本） */
export function insightNodes(appId, days) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare(`
    SELECT n.run_id, n.node_id, n.node_type, n.title, n.status, n.elapsed_time, n.tokens, n.error,
           CASE WHEN n.node_type IN ('knowledge-retrieval', 'if-else', 'question-classifier') THEN n.outputs END AS outputs
    FROM node_execs n JOIN runs r ON r.id = n.run_id
    WHERE r.app_id = ? AND r.created_at >= ?
  `).all(appId, since);
}

export function runMeta(runId) {
  return db.prepare('SELECT id, conversation_id, triggered_from, workflow_run_id FROM runs WHERE id = ?').get(runId) || null;
}

export function setNodeFetch(runId, value) {
  db.prepare('UPDATE runs SET node_fetch = ? WHERE id = ?').run(value, runId);
}

/**
 * Keyset pagination over (created_at DESC, id DESC).
 * The cursor is opaque to the client: {t, id} of the last row already shown.
 */
export function encodeCursor(row) {
  return Buffer.from(JSON.stringify({ t: row.created_at, id: row.id }), 'utf8').toString('base64url');
}
export function decodeCursor(raw) {
  if (!raw) return null;
  try {
    const obj = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (typeof obj?.t === 'string' && typeof obj?.id === 'string') return obj;
  } catch { /* fallthrough */ }
  return null;
}

export function listRuns(appId, { limit = 50, days = 7, status = null, cursor = null } = {}) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const where = ['app_id = ?', 'created_at >= ?'];
  const params = [appId, since];
  if (status) { where.push('status = ?'); params.push(status); }
  if (cursor) {
    where.push('(created_at < ? OR (created_at = ? AND id < ?))');
    params.push(cursor.t, cursor.t, cursor.id);
  }
  const rows = db.prepare(`
    SELECT id, status, total_tokens, elapsed_time, created_at, conversation_id, inputs, outputs, error,
           triggered_from, total_steps, exceptions_count, created_by, created_from, version
    FROM runs WHERE ${where.join(' AND ')}
    ORDER BY created_at DESC, id DESC LIMIT ?
  `).all(...params, limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  return { runs: page, nextCursor: hasMore && last ? encodeCursor(last) : null };
}

export function runWithNodes(appId, runId) {
  const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  if (!run) return null;
  const nodes = db.prepare('SELECT * FROM node_execs WHERE run_id = ? ORDER BY idx ASC').all(runId);
  return { run, nodes };
}

export function hasNodeExecs(runId) {
  return Boolean(db.prepare('SELECT 1 FROM node_execs WHERE run_id = ? LIMIT 1').get(runId));
}

export function setMeta(key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
export function getMeta(key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}
export function counts() {
  const apps = db.prepare('SELECT COUNT(*) AS c FROM apps').get().c;
  const runs = db.prepare('SELECT COUNT(*) AS c FROM runs').get().c;
  return { apps, runs };
}

/* ---------- 定时同步记录 / 错误看板 ---------- */
db.exec(`
  CREATE TABLE IF NOT EXISTS sync_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    trigger TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL DEFAULT 'running',
    apps INTEGER,
    runs INTEGER,
    new_failed INTEGER,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS error_state (
    app_id TEXT NOT NULL,
    sig TEXT NOT NULL,
    status TEXT NOT NULL,
    note TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (app_id, sig)
  );
  CREATE INDEX IF NOT EXISTS idx_runs_status_created ON runs(status, created_at DESC);
`);
// 上次进程异常退出时残留的 running 记录
db.prepare("UPDATE sync_log SET status = 'failed', error = '进程中断' WHERE status = 'running'").run();

export function syncLogStart(trigger) {
  return Number(db.prepare('INSERT INTO sync_log (trigger, started_at) VALUES (?, ?)').run(trigger, new Date().toISOString()).lastInsertRowid);
}
export function syncLogEnd(id, { status, apps = null, runs = null, newFailed = null, error = null }) {
  db.prepare('UPDATE sync_log SET finished_at = ?, status = ?, apps = ?, runs = ?, new_failed = ?, error = ? WHERE id = ?')
    .run(new Date().toISOString(), status, apps, runs, newFailed, error, id);
}
export function recentSyncLogs(limit = 12) {
  return db.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT ?').all(limit);
}
export function lastSyncOf(trigger) {
  return db.prepare("SELECT * FROM sync_log WHERE trigger = ? AND status = 'ok' ORDER BY id DESC LIMIT 1").get(trigger) || null;
}
export function failedRunCount() {
  return db.prepare("SELECT COUNT(*) AS c FROM runs WHERE status = 'failed'").get().c;
}
/** 近 N 天还没拉过节点轨迹的失败运行（用于定位失败节点） */
export function failedRunsWithoutNodes(days, limit = 500) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare(`
    SELECT r.id, r.app_id FROM runs r
    WHERE r.status = 'failed' AND r.created_at >= ? AND r.node_fetch IS NULL
      AND NOT EXISTS (SELECT 1 FROM node_execs n WHERE n.run_id = r.id)
    ORDER BY r.created_at DESC LIMIT ?
  `).all(since, limit);
}
/** 失败运行 + 第一个失败节点 */
export function errorRuns(days) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare(`
    SELECT r.id, r.app_id, a.name AS app_name, a.mode, r.created_at, r.error, r.elapsed_time, r.total_tokens,
           n.node_id, n.title AS node_title, n.node_type, n.error AS node_error
    FROM runs r
    JOIN apps a ON a.id = r.app_id
    LEFT JOIN node_execs n ON n.rowid = (
      SELECT n2.rowid FROM node_execs n2 WHERE n2.run_id = r.id AND n2.status IN ('failed', 'exception') ORDER BY n2.idx LIMIT 1
    )
    WHERE r.status = 'failed' AND r.created_at >= ?
    ORDER BY r.created_at DESC
  `).all(since);
}
export function errorDaily(days) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare(`
    SELECT substr(created_at, 1, 10) AS date, COUNT(*) AS total, SUM(status = 'failed') AS failed
    FROM runs WHERE created_at >= ? GROUP BY date ORDER BY date
  `).all(since);
}
export function errorByApp(days) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare(`
    SELECT a.id AS app_id, a.name AS app_name, a.mode, COUNT(r.id) AS total, COALESCE(SUM(r.status = 'failed'), 0) AS failed
    FROM apps a LEFT JOIN runs r ON r.app_id = a.id AND r.created_at >= ?
    GROUP BY a.id ORDER BY failed DESC, total DESC
  `).all(since);
}
export function errorStates() {
  return db.prepare('SELECT * FROM error_state').all();
}
export function setErrorState(appId, sig, status, note) {
  db.prepare(`
    INSERT INTO error_state (app_id, sig, status, note, updated_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(app_id, sig) DO UPDATE SET status = excluded.status, note = excluded.note, updated_at = excluded.updated_at
  `).run(appId, sig, status, note ?? null, new Date().toISOString());
}
