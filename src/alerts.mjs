/**
 * 失败预警：用历史基线判断“失败是否异常”，并通过 IM webhook 主动推送。
 *
 * 每个产品线独立实例：makeAlerts({ store, webhookUrl, webhookType, webhookSecret })
 * 领先信号（都基于已同步的运行日志，不需要等人工翻看）：
 *   - new_error   某个应用/节点/具体错误第一次出现
 *   - error_spike 某类错误在近期窗口内相对基线突增
 *   - fail_rate   单个应用近期失败率显著高于基线
 *
 * 检测是幂等的：同一 (应用, 节点, 归一化错误) 只保留一条事件，按 last_seen 更新；
 * 已处理的预警只有出现更晚的失败才会重新打开。
 */
import { createHmac } from 'node:crypto';
import { classifyError } from './insights.mjs';
import { normalizeError, ERROR_ADVICE, classifyErrorType } from './errors.mjs';

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

/** 环境变量提供的默认值；页面保存的设置（meta.alert_settings）优先 */
const ENV_DEFAULTS = {
  windowHours: num(process.env.RISK_WINDOW_HOURS, 2),
  baselineDays: num(process.env.RISK_BASELINE_DAYS, 7),
  cooldownMin: num(process.env.ALERT_COOLDOWN_MIN, 60),
  minLevel: ['high', 'mid', 'low'].includes(String(process.env.ALERT_MIN_LEVEL || 'mid').toLowerCase())
    ? String(process.env.ALERT_MIN_LEVEL || 'mid').toLowerCase() : 'mid',
  checkIntervalMin: /^(off|none|0|false)$/i.test(String(process.env.RISK_CHECK_MIN ?? '10'))
    ? 0 : num(process.env.RISK_CHECK_MIN || 10, 10),
  cardTitle: 'Dify 失败预警',
  cardLayout: 'table', // table | list（列表：每个工作流一段，非表格）
  cardColumns: { total: true, failed: true, last: true, lastId: true, lastErrorType: true, lastError: true },
  cardPageSize: 20,
};

const SETTINGS_KEY = 'alert_settings';
const clampNum = (v, min, max, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};

const RISK_RANK = { high: 2, mid: 1, low: 0 };
const KIND_LABEL = { new_error: '新错误', error_spike: '错误突增', fail_rate: '失败率升高' };
const MAX_ERROR_CHARS = 500;
const MIN_EVENTS = num(process.env.RISK_MIN_EVENTS, 3);
const SPIKE_FACTOR = num(process.env.RISK_SPIKE_FACTOR, 3);

const round = (v, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
/** 错误文本里常带 JSON 转义（\u003c、\r\n、\"），还原成可读文本 */
const unescape = (s) => String(s || '')
  .replace(/\\u003c/gi, '<').replace(/\\u003e/gi, '>')
  .replace(/\\r\\n|\\n|\\r/g, ' ')
  .replace(/\\t/g, ' ')
  .replace(/\\"/g, '"')
  .replace(/\\\\/g, '\\');
const clean = (v) => unescape(v).replace(/\s+/g, ' ').trim();
/** 报错原文：保留可读内容，过长时截断并标注 */
const fullError = (v) => {
  const s = clean(v);
  return s.length > MAX_ERROR_CHARS ? `${s.slice(0, MAX_ERROR_CHARS)}…` : s;
};
const fmtCST = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const timeCST = (iso) => {
  if (!iso) return '-';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : fmtCST.format(d).slice(11);
};

function detectType(explicit, url) {
  const t = String(explicit || '').toLowerCase();
  if (t === 'wecom' || t === 'weixin' || t === 'wechat') return 'wecom';
  if (t === 'dingtalk' || t === 'dingding') return 'dingtalk';
  if (t === 'feishu' || t === 'lark') return 'feishu';
  if (/qyapi\.weixin\.qq\.com|\/cgi-bin\/webhook\/send/.test(url)) return 'wecom';
  if (/oapi\.dingtalk\.com|\/robot\/send/.test(url)) return 'dingtalk';
  // 飞书自定义机器人（含企业内网私有化域名的 /open-apis/bot/v2/hook/ 路径）
  if (/open\.feishu\.cn|larksuite\.com|\/open-apis\/bot\/v2\/hook\//.test(url)) return 'feishu';
  return 'generic';
}

function safeHost(url) {
  try { return new URL(url).host; } catch { return 'webhook'; }
}

/** 按工作流合并事件：同一应用的多条错误放进同一个卡片块，组内按当日次数降序 */
function groupByApp(events) {
  const rank = { high: 2, mid: 1, low: 0 };
  const map = new Map();
  for (const e of events) {
    const key = e.appId || e.appName || '-';
    let g = map.get(key);
    if (!g) { g = { appId: e.appId, appName: e.appName || e.appId || '-', events: [], today: 0, topRank: 0 }; map.set(key, g); }
    g.events.push(e);
    g.today += (e.metric?.today ?? e.metric?.recent ?? 0);
    g.topRank = Math.max(g.topRank, rank[e.level] || 0);
  }
  const groups = [...map.values()];
  for (const g of groups) {
    g.events.sort((a, b) => {
      const ca = a.metric?.today ?? a.metric?.recent ?? 0;
      const cb = b.metric?.today ?? b.metric?.recent ?? 0;
      return (cb - ca) || ((rank[b.level] || 0) - (rank[a.level] || 0));
    });
  }
  groups.sort((a, b) => (b.today - a.today) || (b.topRank - a.topRank));
  return groups;
}

const plain = (s) => s
  .replace(/^#{1,6}\s*/gm, '')
  .replace(/\*\*([^*]+)\*\*/g, '$1')
  .replace(/^>\s?/gm, '');
const safeMd = (s) => String(s || '').replace(/</g, '＜').replace(/>/g, '＞').trim();

// 卡片可选字段（自定义列与默认列共用）
const FIELD_COLUMNS = {
  app: { name: 'app', display_name: '工作流', width: 'auto' },
  total: { name: 'total', display_name: '当日总次数', width: '90px' },
  failed: { name: 'failed', display_name: '失败次数', width: '80px' },
  last: { name: 'last', display_name: '最近一次', width: '110px' },
  lastId: { name: 'lastId', display_name: 'ID', width: 'auto' },
  lastErrorType: { name: 'lastErrorType', display_name: '错误类型', width: '120px' },
  lastError: { name: 'lastError', display_name: '报错信息', width: 'auto' },
  level: { name: 'level', display_name: '级别', width: '70px' },
  kind: { name: 'kind', display_name: '风险类型', width: '110px' },
  nodeTitle: { name: 'nodeTitle', display_name: '节点', width: 'auto' },
  recent: { name: 'recent', display_name: '近期次数', width: '90px' },
  baseline: { name: 'baseline', display_name: '基线次数', width: '90px' },
};

/** 按工作流聚合出卡片行数据（表格与列表布局共用） */
function cardRows(events) {
  const rows = groupByApp(events).map((g) => {
    const lastEvt = [...g.events]
      .sort((a, b) => String(b.metric?.runAt || b.lastSeen || '').localeCompare(String(a.metric?.runAt || a.lastSeen || '')))[0] || {};
    const lastAt = lastEvt.metric?.runAt || lastEvt.lastSeen || null;
    const lastSample = lastEvt.metric?.sample || '';
    const todayFailed = g.events.reduce((n, e) => Math.max(n, e.metric?.todayFailed ?? 0), 0) || g.today;
    const todayTotal = g.events.reduce((n, e) => Math.max(n, e.metric?.todayTotal ?? 0), 0);
    return {
      app: safeMd(g.appName),
      total: String(todayTotal),
      failed: String(todayFailed),
      last: timeCST(lastAt),
      lastId: lastEvt.metric?.runId || '-',
      lastErrorType: classifyErrorType(lastSample).label,
      lastError: fullError(lastSample) || '-',
      level: lastEvt.level || '',
      kind: lastEvt.kindLabel || KIND_LABEL[lastEvt.kind] || lastEvt.kind || '',
      nodeTitle: lastEvt.metric?.nodeTitle || g.events[0]?.metric?.nodeTitle || '-',
      recent: String(lastEvt.metric?.recent ?? g.events.length),
      baseline: String(lastEvt.metric?.baseline ?? 0),
      _lastAt: lastAt || '',
    };
  }).sort((a, b) => String(b._lastAt).localeCompare(String(a._lastAt)));
  for (const r of rows) delete r._lastAt;
  return rows;
}

/** 解析卡片列：优先用户自定义列，否则用默认开关 */
function cardColumns(st) {
  const custom = st.customColumns;
  if (Array.isArray(custom) && custom.length) {
    const cols = custom.map((c) => {
      const meta = FIELD_COLUMNS[c.field];
      if (!meta) return null;
      return { name: meta.name, display_name: String(c.name || meta.display_name).slice(0, 30), data_type: 'text', width: c.width || meta.width };
    }).filter(Boolean);
    if (cols.length) return cols;
  }
  const cols = [FIELD_COLUMNS.app];
  const f = st.cardColumns;
  if (f.total) cols.push(FIELD_COLUMNS.total);
  if (f.failed) cols.push(FIELD_COLUMNS.failed);
  if (f.last) cols.push(FIELD_COLUMNS.last);
  if (f.lastId) cols.push(FIELD_COLUMNS.lastId);
  if (f.lastErrorType) cols.push(FIELD_COLUMNS.lastErrorType);
  if (f.lastError) cols.push(FIELD_COLUMNS.lastError);
  return cols;
}


/** 某个产品线的预警实例；webhook 配置来自该产品线（或回落到环境变量） */
export function makeAlerts({ store, webhookUrl = '', webhookType = '', webhookSecret = '' }) {
  const WEBHOOK_URL = String(webhookUrl || '').trim();
  const WEBHOOK_TYPE = detectType(webhookType, WEBHOOK_URL);
  const WEBHOOK_SECRET = String(webhookSecret || '').trim();

  /** 当前生效的预警配置：检测窗口/基线/冷却/级别/检测间隔 + 卡片格式 */
  function getAlertSettings() {
    let saved = {};
    try { saved = JSON.parse(store.getMeta(SETTINGS_KEY) || '{}') || {}; } catch { saved = {}; }
    const cols = { ...ENV_DEFAULTS.cardColumns, ...(saved.cardColumns || {}) };
    return {
      windowHours: clampNum(saved.windowHours, 0.25, 24, ENV_DEFAULTS.windowHours),
      baselineDays: clampNum(saved.baselineDays, 1, 60, ENV_DEFAULTS.baselineDays),
      cooldownMin: clampNum(saved.cooldownMin, 0, 1440, ENV_DEFAULTS.cooldownMin),
      minLevel: ['high', 'mid', 'low'].includes(saved.minLevel) ? saved.minLevel : ENV_DEFAULTS.minLevel,
      checkIntervalMin: clampNum(saved.checkIntervalMin, 0, 1440, ENV_DEFAULTS.checkIntervalMin),
      cardTitle: typeof saved.cardTitle === 'string' && saved.cardTitle.trim() ? saved.cardTitle.trim().slice(0, 60) : ENV_DEFAULTS.cardTitle,
      cardLayout: ['table', 'list'].includes(saved.cardLayout) ? saved.cardLayout : ENV_DEFAULTS.cardLayout,
      cardColumns: {
        total: cols.total !== false,
        failed: cols.failed !== false,
        last: cols.last !== false,
        lastId: cols.lastId !== false,
        lastErrorType: cols.lastErrorType !== false,
        lastError: cols.lastError !== false,
      },
      cardPageSize: clampNum(saved.cardPageSize, 1, 100, ENV_DEFAULTS.cardPageSize),
      customColumns: Array.isArray(saved.customColumns) && saved.customColumns.length
        ? saved.customColumns.filter((c) => c && c.field && c.name).map((c) => ({
          field: String(c.field), name: String(c.name).slice(0, 30), width: String(c.width || 'auto'),
        }))
        : null,
    };
  }

  function saveAlertSettings(patch = {}) {
    const cur = getAlertSettings();
    const next = {
      ...cur,
      ...patch,
      cardColumns: { ...cur.cardColumns, ...(patch.cardColumns || {}) },
    };
    if (patch.customColumns) {
      next.customColumns = Array.isArray(patch.customColumns) ? patch.customColumns.filter((c) => c.field && c.name) : null;
    }
    store.setMeta(SETTINGS_KEY, JSON.stringify(next));
    return getAlertSettings();
  }

  function alertConfig() {
    const st = getAlertSettings();
    return {
      configured: Boolean(WEBHOOK_URL),
      type: WEBHOOK_TYPE,
      url: WEBHOOK_URL,
      host: WEBHOOK_URL ? safeHost(WEBHOOK_URL) : null,
      hasSecret: Boolean(WEBHOOK_SECRET),
      minLevel: st.minLevel,
      cooldownMin: st.cooldownMin,
      // 飞书机器人开启“签名校验”时必须配置 secret
      signed: WEBHOOK_TYPE === 'feishu' ? Boolean(WEBHOOK_SECRET) : undefined,
      settings: st,
    };
  }

  /** 计算当前窗口相对基线的风险候选（纯函数，不落库） */
  function collectRiskCandidates(opts = {}) {
    const st = getAlertSettings();
    const windowHours = opts.windowHours ?? st.windowHours;
    const baselineDays = opts.baselineDays ?? st.baselineDays;
    // 只检测勾选的应用（null 表示全部；空数组表示不检测任何应用）
    const only = Array.isArray(opts.appIds) ? new Set(opts.appIds) : null;
    const now = Date.now();
    const recentFrom = new Date(now - windowHours * 3600_000).toISOString();
    const baseFrom = new Date(now - (windowHours + baselineDays * 24) * 3600_000).toISOString();
    const nowIso = new Date(now).toISOString();
    const recent = store.riskFailures(recentFrom, nowIso);
    const base = store.riskFailures(baseFrom, recentFrom);
    // 当日（北京时间 00:00 起）失败运行：用于卡片上的「今日出现次数」
    const todayKey = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
    const todayFrom = new Date(`${todayKey}T00:00:00+08:00`).toISOString();
    const today = store.riskFailures(todayFrom, nowIso);
    const todayCounts = new Map();
    const todayAppCounts = new Map();
    for (const r of today) {
      const message = r.node_error || r.error || '';
      const key = `${r.app_id}\u0000${r.node_id || '-'}\u0000${normalizeError(message)}`;
      todayCounts.set(key, (todayCounts.get(key) || 0) + 1);
      todayAppCounts.set(r.app_id, (todayAppCounts.get(r.app_id) || 0) + 1);
    }
    // 当日每个应用的运行总量 / 失败量（用于卡片「当日总次数」「失败次数」列）
    const todayRunStats = new Map(store.riskRunStats(todayFrom, nowIso).map((s) => [s.app_id, s]));
    const baselineHours = Math.max(1, baselineDays * 24);

    const groups = new Map();
    const bump = (rows, isRecent) => {
      for (const r of rows) {
        const message = r.node_error || r.error || '';
        const category = classifyError(message);
        const norm = normalizeError(message);
        // 按「应用 + 失败节点 + 归一化后的具体错误」聚合，避免不同根因混在一起
        const key = `${r.app_id}\u0000${r.node_id || '-'}\u0000${norm}`;
        let g = groups.get(key);
        if (!g) {
          g = {
            appId: r.app_id, appName: r.app_name, mode: r.mode,
            nodeId: r.node_id || null, nodeTitle: r.node_title || null, nodeType: r.node_type || null,
            category, norm, recent: 0, base: 0, firstSeen: r.created_at, lastSeen: r.created_at,
            sample: message, sampleRunId: r.id, sampleAt: r.created_at, sampleElapsed: r.elapsed_time,
          };
          groups.set(key, g);
        }
        if (isRecent) {
          g.recent++;
          if (r.created_at < g.firstSeen) g.firstSeen = r.created_at;
          if (r.created_at > g.lastSeen) {
            g.lastSeen = r.created_at;
            g.sample = message || g.sample;
            g.sampleRunId = r.id;
            g.sampleAt = r.created_at;
            g.sampleElapsed = r.elapsed_time;
          }
        } else {
          g.base++;
        }
      }
    };
    bump(recent, true);
    bump(base, false);

    // 每个应用最近一次失败时间（用于 fail_rate 事件的 last_seen，避免“没有新失败也反复复发”）
    const appTimes = new Map();
    const appSamples = new Map();
    for (const r of recent) {
      const t = appTimes.get(r.app_id) || { first: r.created_at, last: r.created_at };
      if (r.created_at < t.first) t.first = r.created_at;
      if (r.created_at > t.last) t.last = r.created_at;
      appTimes.set(r.app_id, t);
      const prev = appSamples.get(r.app_id);
      if (!prev || r.created_at > prev.created_at) {
        appSamples.set(r.app_id, {
          id: r.id, created_at: r.created_at, elapsed_time: r.elapsed_time,
          node_title: r.node_title || null, message: r.node_error || r.error || '',
        });
      }
    }

    const out = [];
    for (const g of groups.values()) {
      if (!g.recent) continue;
      if (only && !only.has(g.appId)) continue;
      const recentRate = g.recent / windowHours;
      const baseRate = g.base / baselineHours;
      let kind = null;
      let level = null;
      if (g.base === 0) {
        kind = 'new_error';
        level = g.recent >= 2 ? 'high' : 'mid';
      } else if (g.recent >= MIN_EVENTS && recentRate >= baseRate * SPIKE_FACTOR) {
        kind = 'error_spike';
        const ratio = baseRate > 0 ? recentRate / baseRate : Infinity;
        level = ratio >= 5 || g.recent >= 10 ? 'high' : 'mid';
      }
      if (!kind) continue;

      const where = g.nodeTitle ? `节点「${g.nodeTitle}」` : '运行级';
      const sample = fullError(g.sample);
      const ratio = baseRate > 0 ? recentRate / baseRate : null;
      const key = `${g.appId}\u0000${g.nodeId || '-'}\u0000${g.norm}`;
      const todayCount = todayCounts.get(key) || g.recent;
      const appToday = todayRunStats.get(g.appId) || { total: 0, failed: todayCount };
      out.push({
        appId: g.appId, appName: g.appName,
        sig: `${g.nodeId || '-'}|${g.norm}`,
        kind, level,
        title: kind === 'new_error'
          ? `${KIND_LABEL.new_error}：${where}`
          : `${KIND_LABEL.error_spike}：${where}`,
        detail: kind === 'new_error'
          ? `今日出现 ${todayCount} 次（基线 ${baselineDays} 天 0 次）${sample ? `；示例：${sample}` : ''}`
          : `今日出现 ${todayCount} 次，约为基线的 ${(ratio ?? 0).toFixed(1)} 倍（基线 ${baseRate.toFixed(2)} 次/小时）${sample ? `；示例：${sample}` : ''}`,
        metric: {
          recent: g.recent, today: todayCount, todayTotal: appToday.total ?? 0, todayFailed: appToday.failed ?? 0,
          baseline: g.base, recentRate: round(recentRate), baselineRate: round(baseRate),
          windowHours, baselineDays, nodeTitle: g.nodeTitle, nodeType: g.nodeType, category: g.category,
          sample, runId: g.sampleRunId, runAt: g.sampleAt, elapsedTime: g.sampleElapsed,
          ratio: ratio == null ? null : round(ratio, 1), advice: ERROR_ADVICE[g.category] || '',
        },
        firstSeen: g.firstSeen, lastSeen: g.lastSeen,
      });
    }

    // 应用级失败率升高（至少 10 次运行，避免小样本误报）
    const baseStats = new Map(store.riskRunStats(baseFrom, recentFrom).map((s) => [s.app_id, s]));
    for (const s of store.riskRunStats(recentFrom, nowIso)) {
      if (s.total < 10) continue;
      if (only && !only.has(s.app_id)) continue;
      const b = baseStats.get(s.app_id) || { total: 0, failed: 0 };
      const recentRate = s.failed / s.total;
      const baseRate = b.total ? b.failed / b.total : 0;
      if (recentRate < 0.1 || recentRate < baseRate * 2 || recentRate - baseRate < 0.05) continue;
      const level = recentRate >= 0.3 || recentRate >= baseRate * 3 ? 'high' : 'mid';
      const t = appTimes.get(s.app_id);
      const smp = appSamples.get(s.app_id);
      const sample = smp ? fullError(smp.message) : '';
      const todayCount = todayAppCounts.get(s.app_id) ?? s.failed;
      const appToday = todayRunStats.get(s.app_id) || { total: s.total, failed: todayCount };
      out.push({
        appId: s.app_id, appName: s.app_name,
        sig: 'fail_rate', kind: 'fail_rate', level,
        title: `失败率升高：${(recentRate * 100).toFixed(1)}%（基线 ${(baseRate * 100).toFixed(1)}%）`,
        detail: `今日失败 ${todayCount} 次（近 ${windowHours} 小时 ${s.failed}/${s.total}，基线 ${baselineDays} 天 ${b.failed}/${b.total}）${sample ? `；示例：${sample}` : ''}`,
        metric: {
          recent: s.failed, today: todayCount, todayTotal: appToday.total ?? 0, todayFailed: appToday.failed ?? 0,
          total: s.total, baseline: b.failed, baselineTotal: b.total,
          recentRate: round(recentRate), baselineRate: round(baseRate), windowHours, baselineDays,
          nodeTitle: smp?.node_title || null, category: smp ? classifyError(smp.message) : 'other',
          sample, runId: smp?.id || null, runAt: smp?.created_at || null, elapsedTime: smp?.elapsed_time ?? null,
          advice: ERROR_ADVICE.other,
        },
        firstSeen: t?.first || nowIso, lastSeen: t?.last || nowIso,
      });
    }

    return out;
  }

  /** 检测 → 落库 → 返回需要推送的事件（已按级别、冷却和“是否有新失败”过滤） */
  function detectAndStoreRisks(opts = {}) {
    const st = getAlertSettings();
    const candidates = collectRiskCandidates(opts);
    const minRank = RISK_RANK[st.minLevel] ?? 1;
    const cooldownMs = st.cooldownMin * 60_000;
    const alerting = [];
    for (const c of candidates) {
      const res = store.upsertRiskEvent(c);
      if (RISK_RANK[c.level] < minRank) continue;
      // 已处理且没有更晚的失败：不重复提醒
      if (res.status !== 'open') continue;
      const hasNewSinceAlert = !res.lastAlertedAt || c.lastSeen > res.lastAlertedAt;
      const cooldownOk = !res.lastAlertedAt || Date.now() - Date.parse(res.lastAlertedAt) >= cooldownMs;
      if (res.inserted || res.reopened || res.escalated || (hasNewSinceAlert && cooldownOk)) {
        alerting.push({ ...c, id: res.id, kindLabel: KIND_LABEL[c.kind] || c.kind });
      }
    }
    return { candidates, alerting, windowHours: st.windowHours, baselineDays: st.baselineDays };
  }

  /** 纯文本版预警（企业微信 / 钉钉 / 通用 webhook 用）：按工作流合并 */
  function buildAlertText(events, opts = {}) {
    const st = getAlertSettings();
    const windowHours = opts.windowHours ?? st.windowHours;
    const baselineDays = opts.baselineDays ?? st.baselineDays;
    const lines = [
      `## Dify 失败预警`,
      `> 检测窗口 ${windowHours} 小时 · 基线 ${baselineDays} 天`,
    ];
    for (const g of groupByApp(events)) {
      lines.push('');
      lines.push(`**${g.appName}**`);
      const lastAt = g.events.map((e) => e.metric?.runAt || e.lastSeen).filter(Boolean).sort().pop();
      lines.push(`　当日 ${g.today} 次，最近一次：${timeCST(lastAt)}`);
      const runIds = [...new Set(g.events.map((e) => e.metric?.runId).filter(Boolean))];
      if (runIds.length) {
        lines.push('　运行 ID：');
        for (const id of runIds) lines.push(`　- ${id}`);
      }
    }
    lines.push('', '> 打开 Dify 工作流运营台 →「预警」查看并标记处理');
    return lines.join('\n');
  }

  /** 飞书 / 润工作交互卡片：表格或列表两种样式 */
  function buildAlertCard(events, opts = {}) {
    const st = getAlertSettings();
    const title = opts.title || st.cardTitle;
    const rows = cardRows(events);
    const columns = cardColumns(st);
    const card = {
      schema: '2.0',
      config: { wide_screen_mode: true },
      header: { template: 'red', title: { tag: 'plain_text', content: title } },
    };

    // 列表布局：每个工作流一段 markdown，不使用表格
    if (st.cardLayout === 'list') {
      const elements = [];
      rows.forEach((row, i) => {
        const lines = columns
          .filter((c) => c.name !== 'app')
          .map((c) => `**${c.display_name}**：${safeMd(row[c.name] ?? '-')}`)
          .join('\n');
        elements.push({ tag: 'markdown', content: `**${row.app || '未命名工作流'}**\n${lines || ' '}` });
        if (i < rows.length - 1) elements.push({ tag: 'hr' });
      });
      card.body = { elements: elements.length ? elements : [{ tag: 'markdown', content: '暂无预警' }] };
      return card;
    }

    // 表格布局：只保留列定义中出现的字段，避免多余键
    const tableRows = rows.map((r) => Object.fromEntries(columns.map((c) => [c.name, r[c.name] ?? '-'])));
    card.body = {
      elements: [{
        tag: 'table',
        page_size: st.cardPageSize,
        row_height: 'low',
        header_style: { text_align: 'left', bold: true, background_style: 'grey' },
        columns,
        rows: tableRows,
      }],
    };
    return card;
  }

  function makePayload(text, title, events = null) {
    let payload;
    if (WEBHOOK_TYPE === 'feishu') {
      // 飞书 / 润工作：交互卡片（有事件列表时），否则降级为纯文本
      payload = events?.length
        ? { msg_type: 'interactive', card: buildAlertCard(events, { title }) }
        : { msg_type: 'text', content: { text: plain(text) } };
    } else if (WEBHOOK_TYPE === 'wecom') payload = { msgtype: 'markdown', markdown: { content: text } };
    else if (WEBHOOK_TYPE === 'dingtalk') payload = { msgtype: 'markdown', markdown: { title, text } };
    else payload = { msgtype: 'text', text: { content: text } };
    // 飞书自定义机器人开启“签名校验”时，需在请求体带上 timestamp + sign
    if (WEBHOOK_TYPE === 'feishu' && WEBHOOK_SECRET) {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const sign = createHmac('sha256', `${timestamp}\n${WEBHOOK_SECRET}`).update('').digest('base64');
      payload = { timestamp, sign, ...payload };
    }
    return payload;
  }

  async function postAlert(text, title, events = null) {
    const payload = makePayload(text, title, events);
    try {
      const res = await fetch(WEBHOOK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      const body = await res.text();
      if (!res.ok) return { ok: false, status: res.status, error: `webhook HTTP ${res.status}` };
      let code = 0;
      let msg = '';
      try {
        const j = JSON.parse(body);
        code = Number(j.errcode ?? j.code ?? j.StatusCode ?? 0);
        msg = j.errmsg || j.msg || j.StatusMessage || '';
      } catch { /* 非 JSON 响应按成功处理 */ }
      if (code && code !== 0) return { ok: false, status: res.status, error: `webhook: ${msg || code}` };
      return { ok: true, status: res.status, type: WEBHOOK_TYPE };
    } catch (e) {
      return { ok: false, error: e.message };
    }
  }

  async function sendRiskAlerts(events) {
    if (!events.length) return { ok: true, skipped: true };
    if (!WEBHOOK_URL) return { ok: false, skipped: true, error: '未配置 ALERT_WEBHOOK_URL' };
    const st = getAlertSettings();
    return postAlert(buildAlertText(events), st.cardTitle, events);
  }

  async function sendTestAlert() {
    if (!WEBHOOK_URL) return { ok: false, error: '未配置告警通道（请管理员在产品线配置中填写 webhook 地址）', config: alertConfig() };
    const st = getAlertSettings();
    const now = new Date().toISOString();
    const events = [{
      level: 'high', appName: '测试应用', kind: 'new_error', kindLabel: '新错误',
      title: '告警通道连通性测试：节点「示例节点」· 代码异常',
      detail: '这是一条测试消息，收到即表示 webhook 配置成功。',
      lastSeen: now,
      metric: {
        recent: 1, today: 1, baseline: 0, windowHours: st.windowHours, baselineDays: st.baselineDays,
        nodeTitle: '示例节点', nodeType: 'code', category: 'code',
        sample: "KeyError: 'file_url'：这是一条测试报错原文，用于验证卡片样式与报错展示。",
        runId: 'test-run-id', runAt: now, elapsedTime: 1234,
        advice: ERROR_ADVICE.code,
      },
    }];
    return { ...(await postAlert(buildAlertText(events), st.cardTitle, events)), config: alertConfig() };
  }

  return {
    getAlertSettings, saveAlertSettings, alertConfig,
    collectRiskCandidates, detectAndStoreRisks,
    buildAlertText, buildAlertCard, sendRiskAlerts, sendTestAlert,
  };
}

/** 兼容：单产品线默认实例（旧调用方/工具脚本） */
export function createDefaultAlerts(store) {
  return makeAlerts({
    store,
    webhookUrl: process.env.ALERT_WEBHOOK_URL || '',
    webhookType: process.env.ALERT_WEBHOOK_TYPE || '',
    webhookSecret: process.env.ALERT_WEBHOOK_SECRET || '',
  });
}
