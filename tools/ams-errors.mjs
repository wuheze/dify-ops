#!/usr/bin/env node
/**
 * AMS 失败任务批量查错
 *
 * 把任务列表接口的返回（或 id 列表）传进来，批量请求
 * POST {base}/aiApi/busi/taskStage/list  {"id": "<taskId>"}
 * 解析每个阶段的 responseData（Java 异常栈），按根因归类汇总。
 *
 * 用法：
 *   node tools/ams-errors.mjs failures.json
 *   node tools/ams-errors.mjs --ids 2132449971602972672,2132436203405828096
 *
 * 可选参数：
 *   --token <jwt>       访问令牌；不传则读环境变量 AMS_TOKEN / X_ACCESS_TOKEN / .env
 *   --base <url>        默认 https://ams.crb.cn/ag
 *   --tenant <id>       默认 0
 *   --concurrency <n>   默认 4
 *   --out <file>        把完整明细（含异常栈、应用栈帧）写成 JSON
 *   --json              直接把完整明细 JSON 打到 stdout
 *
 * 输入文件支持四种结构：任务列表接口原始返回(result.records)、records 数组、
 * 含 id 的任务对象数组、id 字符串/数字数组。
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import '../src/env.mjs';

// ---------- 参数 ----------
const argv = process.argv.slice(2);
const opts = {};
const positional = [];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === '--json') { opts.json = true; continue; }
  if (arg.startsWith('--')) {
    const key = arg.slice(2);
    const next = argv[i + 1];
    opts[key] = next && !next.startsWith('--') ? argv[++i] : 'true';
  } else positional.push(arg);
}

const BASE = String(opts.base || process.env.AMS_BASE || 'https://ams.crb.cn/ag').replace(/\/+$/, '');
const TOKEN = String(opts.token || process.env.AMS_TOKEN || process.env.X_ACCESS_TOKEN || '').trim();
const TENANT = String(opts.tenant || process.env.AMS_TENANT_ID || '0');
const CONCURRENCY = Math.max(1, Number(opts.concurrency || 4) || 4);
const TIMEOUT_MS = Number(opts.timeout || 30_000) || 30_000;

if (!TOKEN) {
  console.error('缺少访问令牌：请用 --token <jwt>，或在 .env 里配置 AMS_TOKEN=<jwt>。');
  process.exit(1);
}

// ---------- 输入解析 ----------
function readInput() {
  if (opts.ids) return String(opts.ids).split(/[\s,]+/).filter(Boolean).map((id) => ({ id }));
  if (!positional[0]) {
    console.error('用法：node tools/ams-errors.mjs <列表.json | id...> [--ids a,b] [--token jwt] [--out report.json]');
    process.exit(1);
  }
  const raw = JSON.parse(readFileSync(resolve(positional[0]), 'utf8'));
  const list = Array.isArray(raw)
    ? raw
    : (Array.isArray(raw?.result?.records) ? raw.result.records
      : Array.isArray(raw?.records) ? raw.records
        : Array.isArray(raw?.result) ? raw.result
          : null);
  if (!list) throw new Error('无法识别的输入结构：需要数组、records 或 result.records');
  return list;
}

function normalize(list) {
  const seen = new Set();
  const tasks = [];
  for (const item of list) {
    const task = typeof item === 'object' && item !== null ? item : { id: item };
    const id = String(task.id ?? task.taskId ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    tasks.push({
      id,
      apiId: task.apiId ?? '',
      apiName: task.apiName ?? '',
      busiId: task.busiId ?? '',
      busiParentId: task.busiParentId ?? '',
      userName: task.createByName ?? task.updateByName ?? '',
      createTime: task.createTime ?? '',
      status: task.status ?? '',
    });
  }
  return tasks;
}

// ---------- 请求 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function headers() {
  const guid = String(Date.now()) + String(Math.floor(Math.random() * 1000));
  return {
    accept: 'application/json, text/plain, */*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'content-type': 'application/json',
    language: 'zh',
    guid,
    accesstoken: TOKEN,
    'x-access-token': TOKEN,
    'tenant-id': TENANT,
  };
}

async function fetchStages(task) {
  const url = `${BASE}/aiApi/busi/taskStage/list`;
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: headers(),
        body: JSON.stringify({ id: task.id }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const text = await res.text();
      let data;
      try { data = JSON.parse(text); } catch {
        throw new Error(`非 JSON 响应 (HTTP ${res.status})：${text.slice(0, 200)}`);
      }
      if (!res.ok || data.success === false || Number(data.code) >= 400) {
        const reason = data.message || data.msg || text.slice(0, 200);
        if (/SaToken/i.test(reason)) {
          throw new Error(`token 失效：${reason}（重新登录或超时会顶掉旧 token，请从浏览器 DevTools 现取 x-access-token）`);
        }
        throw new Error(`接口错误 (HTTP ${res.status} / code ${data.code})：${reason}`);
      }
      return Array.isArray(data.result) ? data.result : [];
    } catch (err) {
      lastError = err;
      if (attempt === 0) await sleep(600);
    }
  }
  throw lastError;
}

// ---------- 异常栈解析 ----------
const INTERNAL_FRAME = /^(java\.|javax\.|jdk\.|sun\.|com\.sun\.|org\.springframework|org\.apache|org\.aspectj|org\.jboss|io\.undertow|reactor\.)/;

function splitException(text) {
  const m = String(text).match(/^([\w$.]*(?:Exception|Error|Throwable))(?::\s*([\s\S]*))?$/);
  if (!m) return { cls: '', msg: String(text).trim() };
  return { cls: m[1], msg: (m[2] || '').trim() };
}

function parseStack(text) {
  if (!text) return null;
  const raw = String(text).trim();
  if (raw.startsWith('{') || raw.startsWith('[')) {
    const structured = parseStructuredError(raw);
    if (structured) {
      const label = structured.codes.length ? ` (${structured.codes.join('/')})` : '';
      const message = structured.messages.join(': ');
      return {
        headline: message + label,
        exception: '',
        message,
        rootCause: { cls: '', msg: message },
        causeChain: [],
        frames: [],
        codes: structured.codes,
        structured: true,
      };
    }
  }
  const lines = raw.split(/\r?\n/);
  const first = splitException(lines[0]);
  const causes = [];
  const frames = [];
  for (const line of lines.slice(1)) {
    const t = line.trim();
    if (t.startsWith('Caused by:')) {
      causes.push(splitException(t.slice('Caused by:'.length).trim()));
    } else if (t.startsWith('at ') && frames.length < 6) {
      const frame = t.slice(3).trim();
      if (!INTERNAL_FRAME.test(frame)) frames.push(frame);
    }
  }
  const root = causes.length ? causes[causes.length - 1] : first;
  return {
    headline: lines[0].trim(),
    exception: first.cls,
    message: first.msg,
    rootCause: root,
    causeChain: causes,
    frames,
  };
}

/** 解析 Dify/网关返回的 JSON 错误体（含被塞进字符串里的嵌套 JSON），抽取 message/code。 */
function parseStructuredError(text) {
  const messages = [];
  const codes = [];
  const pushMessage = (s) => { if (s && !messages.includes(s)) messages.push(s); };

  const walk = (value, depth) => {
    if (value == null || depth > 8) return;
    if (typeof value === 'string') {
      const s = value.trim();
      if (!s) return;
      const jsonAt = s.search(/[[{]/);
      if (jsonAt === 0) {
        try { walk(JSON.parse(s), depth + 1); return; } catch { /* 普通文本 */ }
      } else if (jsonAt > 0) {
        try {
          const parsed = JSON.parse(s.slice(jsonAt));
          pushMessage(s.slice(0, jsonAt).replace(/[:：]\s*$/, '').trim());
          walk(parsed, depth + 1);
          return;
        } catch { /* 普通文本 */ }
      }
      pushMessage(s);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      if (/^(message|msg|error|detail|reason)$/i.test(key)) walk(item, depth + 1);
      else if (/^(code|status|statusCode)$/i.test(key)) codes.push(String(item));
      else if (/^(result|data|body|errors|records)$/i.test(key)) walk(item, depth + 1);
    }
  };

  walk(text, 0);
  if (!messages.length) return null;
  return { messages, codes: [...new Set(codes)] };
}

function signature(error) {
  if (!error) return '未知错误（responseData 为空）';
  const r = error.rootCause;
  const base = [r.cls, r.msg].filter(Boolean).join(': ') || error.headline;
  return base.replace(/\b[0-9a-f]{16,}\b/gi, '<id>').slice(0, 160);
}

const HINTS = [
  [/Filename contains invalid characters|invalid_param/i, '文件名含非法字符：上传 Dify 前把中文/空格/括号等替换掉，建议统一用 UUID 命名'],
  [/输入为空/, '上游节点没产出数据：检查文档解析结果是否为空、文件是否真正读到内容'],
  [/\b413\b|Payload Too Large/i, '请求体被网关/服务拒绝：多为上传文档过大，检查网关 client_max_body_size 与文档体积'],
  [/\b401\b|Unauthorized/i, '鉴权失败：token 过期或无权限，重新登录取 token'],
  [/\b403\b|Forbidden/i, '无访问权限：检查账号角色与目标资源授权'],
  [/\b429\b/, '被限流：降低并发、稍后重试'],
  [/\b50[234]\b/, '上游网关/服务不可用：查看 AMS 服务与网关日志'],
  [/timeout|timed out|SocketTimeout/i, '下游超时：检查模型/解析服务耗时与超时配置'],
  [/UnknownHost|Connection refused|connect timed out|NoRouteToHost/i, '网络不可达：检查 DNS/网关/服务地址与白名单'],
  [/OutOfMemory|heap space|GC overhead/i, '内存不足：多为大文件处理，检查 JVM 参数与拆批'],
];

function hintOf(error) {
  const text = [error?.headline, ...(error?.causeChain || []).map((c) => `${c.cls}: ${c.msg}`)].join('\n');
  for (const [re, hint] of HINTS) if (re.test(text)) return hint;
  return '';
}

// ---------- 时间/耗时 ----------
function parseTime(value) {
  if (!value) return null;
  const normalized = String(value).replace(' ', 'T').replace(/(\.\d{3})\d+/, '$1');
  const ts = Date.parse(normalized);
  return Number.isNaN(ts) ? null : ts;
}

function formatDuration(start, end) {
  const a = parseTime(start);
  const b = parseTime(end);
  if (a == null || b == null || b < a) return '';
  const sec = Math.round((b - a) / 1000);
  return sec >= 60 ? `${Math.floor(sec / 60)}m${sec % 60}s` : `${sec}s`;
}

function formatListTime(value) {
  const s = String(value || '');
  if (/^\d{14}$/.test(s)) return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}:${s.slice(12, 14)}`;
  return s;
}

// ---------- 主流程 ----------
async function run() {
  const tasks = normalize(readInput());
  if (!tasks.length) {
    console.error('输入里没有可用的任务 id。');
    process.exit(1);
  }

  const results = [];
  let cursor = 0;
  async function worker() {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      try {
        const stages = await fetchStages(task);
        const failedStages = stages.filter((s) => String(s.status || '').toUpperCase() === 'FAILURE');
        const target = failedStages.length ? failedStages : stages;
        const errors = target.map((s) => ({
          stageName: s.stageName ?? '',
          status: s.status ?? '',
          startTime: s.startTime ?? '',
          endTime: s.endTime ?? '',
          duration: formatDuration(s.startTime, s.endTime),
          requestParam: s.requestParam ?? null,
          error: parseStack(s.responseData),
          rawResponseData: String(s.responseData ?? ''),
        }));
        results.push({
          ...task,
          apiName: task.apiName || stages[0]?.apiName || '',
          ok: true,
          stageCount: stages.length,
          failedStageCount: failedStages.length,
          stageNames: stages.map((s) => s.stageName ?? ''),
          errors,
        });
      } catch (err) {
        results.push({ ...task, ok: false, error: err.message });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, worker));

  const order = new Map(tasks.map((t, i) => [t.id, i]));
  results.sort((a, b) => order.get(a.id) - order.get(b.id));

  const report = {
    generatedAt: new Date().toISOString(),
    base: BASE,
    total: results.length,
    requestFailed: results.filter((r) => !r.ok).length,
    withFailureStage: results.filter((r) => r.errors?.some((e) => e.error)).length,
    results,
  };

  if (opts.out) {
    const outPath = resolve(String(opts.out));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2));
    console.error(`明细已写入 ${outPath}`);
  }
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  printSummary(report);
}

// ---------- 汇总输出 ----------
function printSummary(report) {
  const groups = new Map();
  for (const r of report.results) {
    if (!r.ok) {
      push(groups, `请求失败：${r.error.slice(0, 80)}`, { task: r, error: null });
      continue;
    }
    if (!r.errors.length) {
      push(groups, '无阶段记录', { task: r, error: null });
      continue;
    }
    for (const e of r.errors) {
      push(groups, signature(e.error), { task: r, error: e });
    }
  }
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length);

  console.log(`\n失败任务报错汇总：${report.total} 个任务，${sorted.length} 类错误，请求失败 ${report.requestFailed} 个\n`);
  sorted.forEach(([sig, items], i) => {
    console.log(`${i + 1}. [${items.length}] ${sig}`);
    const hint = hintOf(items.find((it) => it.error?.error)?.error.error);
    if (hint) console.log(`   提示：${hint}`);
    const max = 100;
    for (const { task, error } of items.slice(0, max)) {
      const meta = [task.busiParentId, task.apiName, task.userName, formatListTime(task.createTime), task.id].filter(Boolean).join(' · ');
      console.log(`   - ${meta}`);
      if (error) {
        const stage = [error.stageName, error.duration].filter(Boolean).join(' / ');
        if (stage) console.log(`     阶段：${stage}`);
        if (error.error?.frames[0]) console.log(`     位置：${error.error.frames[0]}`);
      }
    }
    if (items.length > max) console.log(`   ... 另有 ${items.length - max} 个同类`);
    console.log('');
  });

  const failures = report.results.filter((r) => r.ok && r.errors.some((e) => e.error));
  if (failures.length) {
    console.log('逐任务速查：');
    for (const r of failures) {
      const e = r.errors.find((x) => x.error);
      const meta = [formatListTime(r.createTime), r.apiName, r.userName].filter(Boolean).join(' · ');
      console.log(`  ${r.id}  ${meta}`);
      console.log(`    ${e.error.headline}`);
    }
  }
}

function push(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

run().catch((err) => {
  console.error(`执行失败：${err.message}`);
  process.exit(1);
});
