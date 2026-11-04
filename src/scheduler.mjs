/**
 * 定时同步：按 SYNC_SCHEDULE（本地时间 HH:MM，逗号分隔）每天触发，默认 07:00,12:00,17:00；设为 off 关闭。
 * 时区跟随进程（可用 TZ=Asia/Shanghai 指定）。
 */
const RAW = (process.env.SYNC_SCHEDULE ?? '07:00,12:00,17:00').trim();

export const SCHEDULE = /^(off|none|0|false)$/i.test(RAW) ? [] : RAW.split(',')
  .map((s) => s.trim().match(/^(\d{1,2}):(\d{2})$/))
  .filter((m) => m && Number(m[1]) < 24 && Number(m[2]) < 60)
  .map((m) => ({ h: Number(m[1]), m: Number(m[2]), label: `${m[1].padStart(2, '0')}:${m[2]}` }))
  .sort((a, b) => a.h * 60 + a.m - (b.h * 60 + b.m));

const at = (base, t, dayOffset = 0) => {
  const d = new Date(base);
  d.setDate(d.getDate() + dayOffset);
  d.setHours(t.h, t.m, 0, 0);
  return d;
};

export function nextFire(now = new Date()) {
  if (!SCHEDULE.length) return null;
  for (const t of SCHEDULE) { const d = at(now, t); if (d > now) return d; }
  return at(now, SCHEDULE[0], 1);
}

/** 最近一次已经过去的触发时间点（用于启动时补跑错过的定时任务） */
export function prevFire(now = new Date()) {
  if (!SCHEDULE.length) return null;
  for (let i = SCHEDULE.length - 1; i >= 0; i--) { const d = at(now, SCHEDULE[i]); if (d <= now) return d; }
  return at(now, SCHEDULE[SCHEDULE.length - 1], -1);
}

let timer = null;
let next = null;

export function startScheduler(job, log = console.log) {
  if (!SCHEDULE.length) { log('[schedule] 已关闭（SYNC_SCHEDULE=off）'); return; }
  const arm = () => {
    next = nextFire();
    // setTimeout 上限约 24.8 天，这里最长不到一天，无需分段
    timer = setTimeout(async () => {
      try { await job(); } catch (e) { log(`[schedule] 任务失败: ${e.message}`); }
      arm();
    }, Math.max(1000, next.getTime() - Date.now()));
  };
  arm();
  log(`[schedule] 每天 ${SCHEDULE.map((t) => t.label).join(' / ')} 同步全部工作流，下次 ${next.toLocaleString()}`);
}

export function scheduleInfo() {
  return { enabled: SCHEDULE.length > 0, times: SCHEDULE.map((t) => t.label), next: next ? next.toISOString() : null };
}

export function stopScheduler() { if (timer) clearTimeout(timer); timer = null; }
