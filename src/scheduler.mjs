/**
 * 定时同步：按 SYNC_SCHEDULE 触发。
 *   - 每天固定时间点：本地时间 HH:MM，逗号分隔，例如 07:00,12:00,17:00
 *   - 固定间隔：hourly / @hourly（每小时整点）、every:60m（每 N 分钟，从 00:00 起对齐）
 *   - off / none / 0 / false 关闭
 * 时区跟随进程（可用 TZ=Asia/Shanghai 指定）。
 */
const RAW = (process.env.SYNC_SCHEDULE ?? '07:00,12:00,17:00').trim();

function parseInterval(raw) {
  if (/^@?hourly$/i.test(raw)) return 60;
  const m = raw.match(/^every:(\d+)\s*(m|min|分钟)?$/i);
  if (!m) return 0;
  const n = Number(m[1]);
  return n > 0 && n <= 1440 ? n : 0;
}

const OFF = /^(off|none|0|false)$/i.test(RAW);
export const INTERVAL_MIN = OFF ? 0 : parseInterval(RAW);
export const SCHEDULE = OFF || INTERVAL_MIN ? [] : RAW.split(',')
  .map((s) => s.trim().match(/^(\d{1,2}):(\d{2})$/))
  .filter((m) => m && Number(m[1]) < 24 && Number(m[2]) < 60)
  .map((m) => ({ h: Number(m[1]), m: Number(m[2]), label: `${m[1].padStart(2, '0')}:${m[2]}` }))
  .sort((a, b) => a.h * 60 + a.m - (b.h * 60 + b.m));

export const ENABLED = INTERVAL_MIN > 0 || SCHEDULE.length > 0;

const at = (base, t, dayOffset = 0) => {
  const d = new Date(base);
  d.setDate(d.getDate() + dayOffset);
  d.setHours(t.h, t.m, 0, 0);
  return d;
};

/** 固定间隔：从当天 00:00 起按 N 分钟对齐 */
function nextInterval(now) {
  const ms = INTERVAL_MIN * 60_000;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const idx = Math.floor((now - start) / ms) + 1;
  return new Date(start.getTime() + idx * ms);
}

function prevInterval(now) {
  const ms = INTERVAL_MIN * 60_000;
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const idx = Math.floor((now - start) / ms);
  return new Date(start.getTime() + idx * ms);
}

export function nextFire(now = new Date()) {
  if (INTERVAL_MIN) return nextInterval(now);
  if (!SCHEDULE.length) return null;
  for (const t of SCHEDULE) { const d = at(now, t); if (d > now) return d; }
  return at(now, SCHEDULE[0], 1);
}

/** 最近一次已经过去的触发时间点（用于启动时补跑错过的定时任务） */
export function prevFire(now = new Date()) {
  if (INTERVAL_MIN) return prevInterval(now);
  if (!SCHEDULE.length) return null;
  for (let i = SCHEDULE.length - 1; i >= 0; i--) { const d = at(now, SCHEDULE[i]); if (d <= now) return d; }
  return at(now, SCHEDULE[SCHEDULE.length - 1], -1);
}

let timer = null;
let next = null;

function label() {
  return INTERVAL_MIN ? `每 ${INTERVAL_MIN} 分钟` : `每天 ${SCHEDULE.map((t) => t.label).join(' / ')}`;
}

export function startScheduler(job, log = console.log) {
  if (!ENABLED) { log('[schedule] 已关闭（SYNC_SCHEDULE=off）'); return; }
  const arm = () => {
    next = nextFire();
    // setTimeout 上限约 24.8 天，这里最长不到一天，无需分段
    timer = setTimeout(async () => {
      try { await job(); } catch (e) { log(`[schedule] 任务失败: ${e.message}`); }
      arm();
    }, Math.max(1000, next.getTime() - Date.now()));
  };
  arm();
  log(`[schedule] ${label()} 同步全部工作流，下次 ${next.toLocaleString()}`);
}

export function scheduleInfo() {
  const times = INTERVAL_MIN ? [`每隔 ${INTERVAL_MIN} 分钟`] : SCHEDULE.map((t) => t.label);
  return { enabled: ENABLED, times, next: next ? next.toISOString() : null };
}

export function stopScheduler() { if (timer) clearTimeout(timer); timer = null; }
