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

const upsertAppStmt = db.prepare(`
  INSERT INTO apps (id, name, mode, description, graph, synced_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, mode = excluded.mode, description = excluded.description,
    graph = COALESCE(excluded.graph, apps.graph), synced_at = excluded.synced_at
`);

const upsertRunStmt = db.prepare(`
  INSERT INTO runs (id, app_id, status, total_tokens, total_price, elapsed_time, created_at, conversation_id, inputs, outputs, error)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    status = excluded.status, total_tokens = excluded.total_tokens, total_price = excluded.total_price,
    elapsed_time = excluded.elapsed_time, inputs = excluded.inputs, outputs = excluded.outputs, error = excluded.error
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
      );
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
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
    SELECT id, status, total_tokens, elapsed_time, created_at, inputs, error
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
