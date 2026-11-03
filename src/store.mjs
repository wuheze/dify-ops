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

const upsertAppStmt = db.prepare(`
  INSERT INTO apps (id, name, mode, description, graph, synced_at)
  VALUES (?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    name = excluded.name, mode = excluded.mode, description = excluded.description,
    graph = COALESCE(excluded.graph, apps.graph), synced_at = excluded.synced_at
`);

const upsertRunStmt = db.prepare(`
  INSERT INTO runs (id, app_id, status, total_tokens, total_price, elapsed_time, created_at, conversation_id, inputs, outputs, error, triggered_from, total_steps, exceptions_count, created_by, created_from, version)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
    status = excluded.status, total_tokens = excluded.total_tokens, total_price = excluded.total_price,
    elapsed_time = excluded.elapsed_time,
    -- app-logs 不带 inputs/outputs（恒为 null），COALESCE 保留 enrich 写入的真实输入输出
    inputs = COALESCE(excluded.inputs, runs.inputs), outputs = COALESCE(excluded.outputs, runs.outputs),
    error = excluded.error,
    triggered_from = excluded.triggered_from, total_steps = excluded.total_steps, exceptions_count = excluded.exceptions_count,
    created_by = excluded.created_by, created_from = excluded.created_from, version = excluded.version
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
        r.created_by ?? null, r.created_from ?? null, r.version ?? null,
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

/** 时间范围内尚未回填输入/输出的运行 id（最近优先），供 io-stats 批量回填 */
export function runsMissingIo(appId, days, limit) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  return db.prepare(
    'SELECT id FROM runs WHERE app_id = ? AND created_at >= ? AND inputs IS NULL AND outputs IS NULL ORDER BY created_at DESC LIMIT ?'
  ).all(appId, since, limit).map((r) => r.id);
}

/** 汇总时间范围内已回填运行的输入/输出字段统计（仅分析最近 cap 条，控制内存） */
export function ioStats(appId, days, cap = 500) {
  const since = new Date(Date.now() - days * 86400000).toISOString();
  const count = (cond) => db.prepare(`SELECT COUNT(*) AS c FROM runs WHERE app_id = ? AND created_at >= ? ${cond}`).get(appId, since).c;
  const total = count('');
  const withInput = count('AND inputs IS NOT NULL');
  const withOutput = count('AND outputs IS NOT NULL');
  const rows = db.prepare(`
    SELECT inputs, outputs, created_at FROM runs
    WHERE app_id = ? AND created_at >= ? AND (inputs IS NOT NULL OR outputs IS NOT NULL)
    ORDER BY created_at DESC LIMIT ?
  `).all(appId, since, cap);

  const inputRows = [];
  const outputRows = [];
  for (const r of rows) {
    let inp = null, outp = null;
    try { inp = r.inputs ? JSON.parse(r.inputs) : null; } catch { /* 跳过坏 JSON */ }
    try { outp = r.outputs ? JSON.parse(r.outputs) : null; } catch { /* 跳过坏 JSON */ }
    if (inp && typeof inp === 'object' && !Array.isArray(inp)) inputRows.push({ v: inp, t: r.created_at });
    if (outp && typeof outp === 'object' && !Array.isArray(outp)) outputRows.push({ v: outp, t: r.created_at });
  }
  return { total, withInput, withOutput, analyzed: rows.length, inputs: analyzeIo(inputRows), outputs: analyzeIo(outputRows) };
}

/** 按字段聚合：出现次数 / 去重数 / 平均长度 / 高频值 / 最近样本 */
function analyzeIo(rows) {
  const byKey = new Map();
  for (const { v, t } of rows) {
    for (const [k, val] of Object.entries(v)) {
      if (val == null) continue;
      let rec = byKey.get(k);
      if (!rec) { rec = { count: 0, lenSum: 0, values: [] }; byKey.set(k, rec); }
      rec.count++;
      const str = typeof val === 'string' ? val : JSON.stringify(val);
      rec.lenSum += str.length;
      rec.values.push({ val, t });
    }
  }
  const out = {};
  for (const [k, rec] of byKey) {
    const freq = new Map();
    for (const { val } of rec.values) {
      const fk = typeof val === 'string' ? val : JSON.stringify(val);
      freq.set(fk, (freq.get(fk) || 0) + 1);
    }
    out[k] = {
      count: rec.count,
      unique: freq.size,
      avgLen: Math.round(rec.lenSum / rec.count),
      top: [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([v, n]) => ({ v, n })),
      samples: rec.values.slice(-5).reverse().map(({ val, t }) => ({ v: val, t })),
    };
  }
  return out;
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
