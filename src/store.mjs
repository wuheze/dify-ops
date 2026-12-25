/**
 * 产品线业务库（node:sqlite）。每个产品线独立一个 SQLite 文件，互不影响。
 * openStore(dbPath) 打开并初始化库结构，返回该产品线的全部读写方法。
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openStore(DB_PATH) {
  mkdirSync(dirname(DB_PATH), { recursive: true });
  const db = new DatabaseSync(DB_PATH);

  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS apps (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      mode TEXT,
      description TEXT,
      graph TEXT,
      tags TEXT,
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
    CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at DESC);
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
  const appCols = db.prepare('PRAGMA table_info(apps)').all().map((c) => c.name);
  if (!appCols.includes('tags')) db.exec('ALTER TABLE apps ADD COLUMN tags TEXT');

  const upsertAppStmt = db.prepare(`
    INSERT INTO apps (id, name, mode, description, graph, tags, synced_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name = excluded.name, mode = excluded.mode, description = excluded.description,
      graph = COALESCE(excluded.graph, apps.graph), tags = excluded.tags, synced_at = excluded.synced_at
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
    CREATE TABLE IF NOT EXISTS risk_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      app_id TEXT NOT NULL,
      sig TEXT NOT NULL,
      kind TEXT NOT NULL,
      level TEXT NOT NULL,
      title TEXT,
      detail TEXT,
      metric TEXT,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      note TEXT,
      updated_at TEXT NOT NULL,
      last_alerted_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_risk_app_sig ON risk_events(app_id, sig);
    CREATE INDEX IF NOT EXISTS idx_risk_status ON risk_events(status, last_seen DESC);
  `);
  // 上次进程异常退出时残留的 running 记录
  db.prepare("UPDATE sync_log SET status = 'failed', error = '进程中断' WHERE status = 'running'").run();

  function saveApp(a) {
    const tags = Array.isArray(a.tags) ? JSON.stringify(a.tags.map((t) => ({ id: t.id, name: t.name, type: t.type || 'app' }))) : '[]';
    upsertAppStmt.run(a.id, a.name, a.mode ?? null, a.description ?? null, a.graph ? JSON.stringify(a.graph) : null, tags, new Date().toISOString());
  }

  /** 删除不属于当前工作空间的应用及其数据 */
  function pruneApp(appId) {
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM node_execs WHERE app_id = ?').run(appId);
      db.prepare('DELETE FROM runs WHERE app_id = ?').run(appId);
      db.prepare('DELETE FROM apps WHERE id = ?').run(appId);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }

  function saveRuns(appId, runs) {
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
  function saveRunIo(appId, runId, inputs, outputs) {
    db.prepare('UPDATE runs SET inputs = ?, outputs = ? WHERE id = ? AND app_id = ?')
      .run(inputs ? JSON.stringify(inputs) : null, outputs ? JSON.stringify(outputs) : null, runId, appId);
  }

  function saveNodeExecs(appId, runId, nodes) {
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

  function listApps() {
    return db.prepare(`
      SELECT a.id, a.name, a.mode, a.description, a.tags,
             (SELECT COUNT(*) FROM runs r WHERE r.app_id = a.id) AS run_count
      FROM apps a ORDER BY run_count DESC
    `).all().map((a) => {
      let tags = [];
      try { tags = a.tags ? JSON.parse(a.tags) : []; } catch { tags = []; }
      return { ...a, tags: Array.isArray(tags) ? tags : [] };
    });
  }

  function appGraph(appId) {
    const row = db.prepare('SELECT graph FROM apps WHERE id = ?').get(appId);
    return row?.graph ? JSON.parse(row.graph) : null;
  }

  function summary(appId, days) {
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
  function insightRuns(appId, days) {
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
  function insightNodes(appId, days) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT n.run_id, n.node_id, n.node_type, n.title, n.status, n.elapsed_time, n.tokens, n.error,
             CASE WHEN n.node_type IN ('knowledge-retrieval', 'if-else', 'question-classifier') THEN n.outputs END AS outputs
      FROM node_execs n JOIN runs r ON r.id = n.run_id
      WHERE r.app_id = ? AND r.created_at >= ?
    `).all(appId, since);
  }

  function runMeta(runId) {
    return db.prepare('SELECT id, conversation_id, triggered_from, workflow_run_id FROM runs WHERE id = ?').get(runId) || null;
  }

  function setNodeFetch(runId, value) {
    db.prepare('UPDATE runs SET node_fetch = ? WHERE id = ?').run(value, runId);
  }

  /**
   * 运行列表：按 (created_at DESC, id DESC) 的 offset 分页，支持全量关键词搜索。
   * 关键词在运行级 inputs / outputs / error 以及节点级 title / inputs / outputs / error 中做子串匹配
   * （大小写不敏感）；多个关键词用空格分隔，需全部命中（AND）。
   */
  function listRuns(appId, { limit = 50, days = 7, status = null, offset = 0, q = '' } = {}) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const where = ['r.app_id = ?', 'r.created_at >= ?'];
    const params = [appId, since];
    if (status) { where.push('r.status = ?'); params.push(status); }
    const terms = [...new Set(String(q || '').trim().split(/\s+/).filter(Boolean))].slice(0, 8);
    for (const kw of terms) {
      // 转义 LIKE 通配符，按字面量匹配
      const like = `%${kw.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(`(COALESCE(r.inputs, '') LIKE ? ESCAPE '\\'
        OR COALESCE(r.outputs, '') LIKE ? ESCAPE '\\'
        OR COALESCE(r.error, '') LIKE ? ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM node_execs n WHERE n.run_id = r.id AND (
            COALESCE(n.title, '') LIKE ? ESCAPE '\\'
            OR COALESCE(n.inputs, '') LIKE ? ESCAPE '\\'
            OR COALESCE(n.outputs, '') LIKE ? ESCAPE '\\'
            OR COALESCE(n.error, '') LIKE ? ESCAPE '\\'
          )
        ))`);
      params.push(like, like, like, like, like, like, like);
    }
    const whereSql = where.join(' AND ');
    const total = db.prepare(`SELECT COUNT(*) AS c FROM runs r WHERE ${whereSql}`).get(...params).c;
    const rows = db.prepare(`
      SELECT r.id, r.status, r.total_tokens, r.elapsed_time, r.created_at, r.conversation_id, r.inputs, r.outputs, r.error,
             r.triggered_from, r.total_steps, r.exceptions_count, r.created_by, r.created_from, r.version
      FROM runs r WHERE ${whereSql}
      ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?
    `).all(...params, limit, offset);

    return { runs: rows, total };
  }

  function runWithNodes(appId, runId) {
    const run = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
    if (!run) return null;
    const nodes = db.prepare('SELECT * FROM node_execs WHERE run_id = ? ORDER BY idx ASC').all(runId);
    return { run, nodes };
  }

  function hasNodeExecs(runId) {
    return Boolean(db.prepare('SELECT 1 FROM node_execs WHERE run_id = ? LIMIT 1').get(runId));
  }

  function setMeta(key, value) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }
  function getMeta(key) {
    return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  }
  function counts() {
    const apps = db.prepare('SELECT COUNT(*) AS c FROM apps').get().c;
    const runs = db.prepare('SELECT COUNT(*) AS c FROM runs').get().c;
    return { apps, runs };
  }

  function syncLogStart(trigger) {
    return Number(db.prepare('INSERT INTO sync_log (trigger, started_at) VALUES (?, ?)').run(trigger, new Date().toISOString()).lastInsertRowid);
  }
  function syncLogEnd(id, { status, apps = null, runs = null, newFailed = null, error = null }) {
    db.prepare('UPDATE sync_log SET finished_at = ?, status = ?, apps = ?, runs = ?, new_failed = ?, error = ? WHERE id = ?')
      .run(new Date().toISOString(), status, apps, runs, newFailed, error, id);
  }
  function recentSyncLogs(limit = 12) {
    return db.prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT ?').all(limit);
  }
  function lastSyncOf(trigger) {
    return db.prepare("SELECT * FROM sync_log WHERE trigger = ? AND status = 'ok' ORDER BY id DESC LIMIT 1").get(trigger) || null;
  }
  function failedRunCount() {
    return db.prepare("SELECT COUNT(*) AS c FROM runs WHERE status = 'failed'").get().c;
  }
  /** 近 N 天还没拉过节点轨迹的失败运行（用于定位失败节点） */
  function failedRunsWithoutNodes(days, limit = 500) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT r.id, r.app_id FROM runs r
      WHERE r.status = 'failed' AND r.created_at >= ? AND r.node_fetch IS NULL
        AND NOT EXISTS (SELECT 1 FROM node_execs n WHERE n.run_id = r.id)
      ORDER BY r.created_at DESC LIMIT ?
    `).all(since, limit);
  }
  /** 失败运行 + 第一个失败节点；date（YYYY-MM-DD，本地日期字符串）非空时只取当日 */
  function errorRuns(days, date = null) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT r.id, r.app_id, a.name AS app_name, a.mode, r.created_at, r.error, r.elapsed_time, r.total_tokens,
             n.node_id, n.title AS node_title, n.node_type, n.error AS node_error
      FROM runs r
      JOIN apps a ON a.id = r.app_id
      LEFT JOIN node_execs n ON n.rowid = (
        SELECT n2.rowid FROM node_execs n2 WHERE n2.run_id = r.id AND n2.status IN ('failed', 'exception') ORDER BY n2.idx LIMIT 1
      )
      WHERE r.status = 'failed' AND r.created_at >= ?${date ? ' AND substr(r.created_at, 1, 10) = ?' : ''}
      ORDER BY r.created_at DESC
    `).all(...(date ? [since, date] : [since]));
  }
  function errorDaily(days) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT substr(created_at, 1, 10) AS date, COUNT(*) AS total, SUM(status = 'failed') AS failed
      FROM runs WHERE created_at >= ? GROUP BY date ORDER BY date
    `).all(since);
  }
  function errorByApp(days, date = null) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT a.id AS app_id, a.name AS app_name, a.mode, COUNT(r.id) AS total, COALESCE(SUM(r.status = 'failed'), 0) AS failed
      FROM apps a LEFT JOIN runs r ON r.app_id = a.id AND r.created_at >= ?${date ? ' AND substr(r.created_at, 1, 10) = ?' : ''}
      GROUP BY a.id ORDER BY failed DESC, total DESC
    `).all(...(date ? [since, date] : [since]));
  }
  function errorStates() {
    return db.prepare('SELECT * FROM error_state').all();
  }
  function setErrorState(appId, sig, status, note) {
    db.prepare(`
      INSERT INTO error_state (app_id, sig, status, note, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(app_id, sig) DO UPDATE SET status = excluded.status, note = excluded.note, updated_at = excluded.updated_at
    `).run(appId, sig, status, note ?? null, new Date().toISOString());
  }

  /* ---------- 失败预警 ---------- */
  const RISK_RANK = { high: 2, mid: 1, low: 0 };
  const upsertRiskStmt = db.prepare(`
    INSERT INTO risk_events (app_id, sig, kind, level, title, detail, metric, first_seen, last_seen, status, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
    ON CONFLICT(app_id, sig) DO UPDATE SET
      kind = excluded.kind, level = excluded.level, title = excluded.title, detail = excluded.detail,
      metric = excluded.metric,
      first_seen = CASE WHEN excluded.first_seen < risk_events.first_seen THEN excluded.first_seen ELSE risk_events.first_seen END,
      last_seen = CASE WHEN excluded.last_seen > risk_events.last_seen THEN excluded.last_seen ELSE risk_events.last_seen END,
      -- 已处理的预警，只有出现更新时间的失败才重新打开
      status = CASE WHEN risk_events.status = 'resolved' AND excluded.last_seen > risk_events.updated_at THEN 'open' ELSE risk_events.status END,
      updated_at = CASE WHEN risk_events.status = 'resolved' AND excluded.last_seen > risk_events.updated_at THEN excluded.last_seen ELSE risk_events.updated_at END
  `);

  /** 写入/更新一条风险事件，返回本次是否新增、复发、升级，用于决定是否告警 */
  function upsertRiskEvent(e) {
    const now = new Date().toISOString();
    const prev = db.prepare('SELECT * FROM risk_events WHERE app_id = ? AND sig = ?').get(e.appId, e.sig) || null;
    upsertRiskStmt.run(
      e.appId, e.sig, e.kind, e.level, e.title ?? null, e.detail ?? null,
      e.metric ? JSON.stringify(e.metric) : null,
      e.firstSeen || now, e.lastSeen || now, now,
    );
    const row = db.prepare('SELECT * FROM risk_events WHERE app_id = ? AND sig = ?').get(e.appId, e.sig);
    return {
      id: row.id,
      status: row.status,
      inserted: !prev,
      reopened: !!prev && prev.status === 'resolved' && e.lastSeen > prev.updated_at,
      escalated: !!prev && (RISK_RANK[e.level] || 0) > (RISK_RANK[prev.level] || 0),
      lastAlertedAt: prev?.last_alerted_at || null,
    };
  }

  function markRiskAlerted(id) {
    db.prepare('UPDATE risk_events SET last_alerted_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  function setRiskState(appId, sig, status, note) {
    const r = db.prepare('UPDATE risk_events SET status = ?, note = ?, updated_at = ? WHERE app_id = ? AND sig = ?')
      .run(status, note ?? null, new Date().toISOString(), appId, sig);
    return r.changes > 0;
  }

  function listRiskEvents(days = 7) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT e.*, COALESCE(a.name, e.app_id) AS app_name, a.mode
      FROM risk_events e LEFT JOIN apps a ON a.id = e.app_id
      WHERE e.last_seen >= ?
      ORDER BY CASE e.level WHEN 'high' THEN 0 WHEN 'mid' THEN 1 ELSE 2 END, e.last_seen DESC
    `).all(since).map((r) => ({ ...r, appName: r.app_name, metric: safeJson(r.metric) }));
  }

  function riskKpi(days = 7) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const day = new Date(Date.now() - 86400000).toISOString();
    const row = db.prepare(`
      SELECT COUNT(*) AS total,
             COALESCE(SUM(status = 'open'), 0) AS open,
             COALESCE(SUM(status = 'open' AND level = 'high'), 0) AS highOpen,
             COALESCE(SUM(status = 'resolved'), 0) AS resolved,
             COALESCE(SUM(last_seen >= ?), 0) AS recent24
      FROM risk_events WHERE last_seen >= ?
    `).get(day, since) || {};
    return { total: row.total || 0, open: row.open || 0, highOpen: row.highOpen || 0, resolved: row.resolved || 0, recent24: row.recent24 || 0 };
  }

  function safeJson(v) {
    if (typeof v !== 'string') return v ?? null;
    try { return JSON.parse(v); } catch { return null; }
  }

  /** 指定时间窗内的失败运行 + 第一个失败节点（与 errorRuns 同口径） */
  function riskFailures(fromIso, toIso) {
    return db.prepare(`
      SELECT r.id, r.app_id, a.name AS app_name, a.mode, r.created_at, r.error, r.elapsed_time,
             n.node_id, n.title AS node_title, n.node_type, n.error AS node_error
      FROM runs r
      JOIN apps a ON a.id = r.app_id
      LEFT JOIN node_execs n ON n.rowid = (
        SELECT n2.rowid FROM node_execs n2 WHERE n2.run_id = r.id AND n2.status IN ('failed', 'exception') ORDER BY n2.idx LIMIT 1
      )
      WHERE r.status = 'failed' AND r.created_at >= ? AND r.created_at < ?
      ORDER BY r.created_at DESC
    `).all(fromIso, toIso);
  }

  /** 指定时间窗内每个应用的运行总量与失败量（用 (app_id, created_at) 索引逐应用聚合） */
  function riskRunStats(fromIso, toIso) {
    return db.prepare(`
      SELECT a.id AS app_id, a.name AS app_name, COUNT(r.id) AS total, COALESCE(SUM(r.status = 'failed'), 0) AS failed
      FROM apps a
      LEFT JOIN runs r ON r.app_id = a.id AND r.created_at >= ? AND r.created_at < ?
      GROUP BY a.id
    `).all(fromIso, toIso);
  }

  /* ---------- 运营总览聚合 ---------- */
  function overviewByApp(days) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT r.app_id AS appId, COALESCE(a.name, r.app_id) AS appName, a.mode AS mode,
             COUNT(*) AS runs,
             SUM(CASE WHEN r.status = 'succeeded' THEN 0 ELSE 1 END) AS failed,
             MAX(r.created_at) AS lastSeen
      FROM runs r LEFT JOIN apps a ON a.id = r.app_id
      WHERE r.created_at >= ?
      GROUP BY r.app_id
    `).all(since);
  }

  function overviewHourly(days) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT CAST(strftime('%H', r.created_at, '+8 hours') AS INTEGER) AS hour,
             COUNT(*) AS runs,
             SUM(CASE WHEN r.status = 'succeeded' THEN 0 ELSE 1 END) AS failed
      FROM runs r WHERE r.created_at >= ?
      GROUP BY hour
    `).all(since);
  }

  function nodeFailStats(days, limit = 20) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT n.node_type AS type, COALESCE(n.title, '') AS title,
             COUNT(*) AS exec,
             SUM(CASE WHEN n.status IN ('failed','exception') THEN 1 ELSE 0 END) AS failed,
             AVG(n.elapsed_time) AS avgMs
      FROM node_execs n JOIN runs r ON r.id = n.run_id
      WHERE r.created_at >= ?
      GROUP BY n.node_type, n.title
      HAVING failed > 0
      ORDER BY failed DESC
      LIMIT ?
    `).all(since, limit);
  }

  function appsActivity(days) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT a.id AS appId, a.name AS appName, a.mode AS mode,
             (SELECT COUNT(*) FROM runs r WHERE r.app_id = a.id AND r.created_at >= ?) AS runs,
             (SELECT MAX(created_at) FROM runs r WHERE r.app_id = a.id) AS lastSeen
      FROM apps a
    `).all(since);
  }

  function failedRunErrors(days, limit = 5000) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT r.app_id AS appId, COALESCE(a.name, r.app_id) AS appName, r.error AS error
      FROM runs r LEFT JOIN apps a ON a.id = r.app_id
      WHERE r.created_at >= ? AND r.status != 'succeeded' AND r.error IS NOT NULL AND r.error <> ''
      ORDER BY r.created_at DESC LIMIT ?
    `).all(since, limit);
  }

  /* ---------- Token / 模型用量 ---------- */
  function tokenByApp(days) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT r.app_id AS appId, COALESCE(a.name, r.app_id) AS appName, a.mode AS mode,
             COUNT(*) AS runs,
             SUM(COALESCE(r.total_tokens, 0)) AS tokens,
             SUM(COALESCE(r.total_price, 0)) AS price,
             MAX(r.created_at) AS lastSeen
      FROM runs r LEFT JOIN apps a ON a.id = r.app_id
      WHERE r.created_at >= ?
      GROUP BY r.app_id
      ORDER BY tokens DESC
    `).all(since);
  }

  function tokenDaily(days) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT substr(r.created_at, 1, 10) AS date,
             SUM(COALESCE(r.total_tokens, 0)) AS tokens,
             COUNT(*) AS runs
      FROM runs r WHERE r.created_at >= ?
      GROUP BY date ORDER BY date
    `).all(since);
  }

  function nodeTokensByNode(days, limit = 5000) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return db.prepare(`
      SELECT r.app_id AS appId, n.node_id AS nodeId,
             SUM(COALESCE(n.tokens, 0)) AS tokens, COUNT(*) AS exec
      FROM node_execs n JOIN runs r ON r.id = n.run_id
      WHERE r.created_at >= ? AND n.tokens > 0
      GROUP BY r.app_id, n.node_id
      ORDER BY tokens DESC
      LIMIT ?
    `).all(since, limit);
  }

  return {
    db,
    saveApp, pruneApp, saveRuns, saveRunIo, saveNodeExecs,
    listApps, appGraph, summary, insightRuns, insightNodes,
    runMeta, setNodeFetch, listRuns, runWithNodes, hasNodeExecs,
    setMeta, getMeta, counts,
    syncLogStart, syncLogEnd, recentSyncLogs, lastSyncOf,
    failedRunCount, failedRunsWithoutNodes, errorRuns, errorDaily, errorByApp, errorStates, setErrorState,
    upsertRiskEvent, markRiskAlerted, setRiskState, listRiskEvents, riskKpi,
    riskFailures, riskRunStats,
    overviewByApp, overviewHourly, nodeFailStats, appsActivity, failedRunErrors,
    tokenByApp, tokenDaily, nodeTokensByNode,
    close: () => { try { db.close(); } catch { /* ignore */ } },
  };
}
