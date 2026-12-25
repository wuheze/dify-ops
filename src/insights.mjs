/**
 * 看板2：输入 / 输出洞察 + 结合 DSL 的优化建议（纯规则与统计，不依赖大模型）。
 *
 *   输入：中文分词（Intl.Segmenter + 相邻词合并）→ 高频词 / 共现关系图 / 话题聚类 / 前后半段趋势
 *   输出：按字段统计（类别分布、文本长度、"未解决"类回复占比、缺失率）
 *   节点：抽样运行的节点轨迹 → 每个 DSL 节点的执行率、失败率、耗时 / Token 占比、分支命中率
 *   建议：基于以上指标的规则集
 */
export const SAMPLE_TARGET = 300;
export const SAMPLE_BATCH = 80;

const FALLBACK_RE = /兜底|fallback|默认回复|转人工|无法回答/i;
const UNRESOLVED_RE = /抱歉|无法回答|无法找到|没有找到|未找到|暂未|不清楚|不知道|无相关|没有相关|请联系(管理员|客服|人工)|sorry|i don't know|cannot find/i;
const STRICT_LLM_RE = /分类|判定|判断|抽取|提取|校验|识别|classif|extract/i;
const REWRITE_RE = /改写|重写|rewrite/i;

const STOP = new Set(`的 了 是 在 我 你 他 她 它 们 我们 你们 这 那 这个 那个 这些 那些 就 都 也 还 又 和 与 及 或 而 吗 呢 吧 啊 呀 嘛 哦 么 怎么 怎样 怎么样 如何 什么 为什么 为何 哪 哪里 哪些 哪个 在哪 在哪里 多少 几 能 能否 可以 可否 是否 会 要 想 需要 请 请问 帮 帮忙 一下 一个 有 没有 没 不 很 太 被 把 给 让 对 到 从 上 下 中 后 前 里 时 时候 现在 已经 一直 但是 但 所以 因为 如果 然后 还是 并 以及 等 等等 啥 咋 你好 您好 谢谢 麻烦 尽快 处理 看下 支持 怎么办 是什么 吗 次 第二 急 the a an of to is are and or in on for how what why can i you it`.split(/\s+/));
const SEG = new Intl.Segmenter('zh', { granularity: 'word' });
const CJK = /[\u4e00-\u9fff]/;
const isCjk = (s) => CJK.test(s);

const parse = (v) => {
  if (v == null || typeof v !== 'string') return v ?? null;
  try { return JSON.parse(v); } catch { return null; }
};
const pct = (a, b) => (b ? a / b : 0);
const round = (x, n = 3) => (x == null || Number.isNaN(x) ? null : Number(x.toFixed(n)));
const p95 = (arr) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
};
const avg = (arr) => (arr.length ? arr.reduce((n, x) => n + x, 0) / arr.length : null);
const P = (x) => `${Math.round(x * 100)}%`;
const isChatRow = (r) => r.triggered_from === 'advanced-chat' || r.conversation_id != null;

/* ---------------- 抽样 ---------------- */

/** 按时间均匀抽 target 条运行，返回其中尚未拉过节点轨迹的 id */
export function sampleMissing(rows, target = SAMPLE_TARGET) {
  const eligible = rows.filter((r) => r.node_fetch !== 'none' && (!isChatRow(r) || r.workflow_run_id));
  const n = eligible.length;
  const want = Math.min(n, target);
  const missing = [];
  for (let i = 0; i < want; i++) {
    const r = eligible[Math.floor((i * n) / want)];
    if (!r.has_nodes) missing.push(r.id);
  }
  return { want, missing };
}

/* ---------------- DSL ---------------- */

function nodeConfig(d) {
  const prompts = Array.isArray(d.prompt_template) ? d.prompt_template : d.prompt_template ? [d.prompt_template] : [];
  const promptLen = prompts.reduce((n, p) => n + String(p?.text ?? '').length, 0);
  return {
    model: d.model?.name ?? (typeof d.model === 'string' ? d.model : null),
    temperature: d.model?.completion_params?.temperature ?? d.temperature ?? null,
    promptLen: promptLen || null,
    topK: d.multiple_retrieval_config?.top_k ?? d.single_retrieval_config?.top_k ?? d.retrieval_config?.top_k ?? d.top_k ?? null,
    dataset: d.dataset_names?.join('、') ?? (typeof d.dataset === 'string' ? d.dataset : d.dataset_ids?.length ? `${d.dataset_ids.length} 个知识库` : null),
    timeoutRead: d.timeout?.read ?? d.timeout?.max_read_timeout ?? null,
    retry: Boolean(d.retry_config?.retry_enabled),
    errorStrategy: d.error_strategy ?? null,
  };
}

export function parseDsl(graph) {
  if (!graph?.nodes?.length) return null;
  const pos = new Map(graph.nodes.map((n) => [n.id, n.position || { x: 0, y: 0 }]));
  const nodes = graph.nodes
    .filter((n) => n.type !== 'custom-note' && (n.data?.type || n.type))
    .map((n) => {
      const d = n.data || {};
      const parent = n.parentId ? pos.get(n.parentId) : null;
      return {
        id: n.id,
        type: d.type || n.type,
        title: d.title || n.id,
        x: (n.position?.x ?? 0) + (parent?.x ?? 0),
        y: (n.position?.y ?? 0) + (parent?.y ?? 0),
        cfg: nodeConfig(d),
        variables: Array.isArray(d.variables) ? d.variables : null,
        cases: Array.isArray(d.cases) ? d.cases : null,
      };
    });
  const ids = new Set(nodes.map((n) => n.id));
  const edges = (graph.edges || [])
    .filter((e) => ids.has(e.source) && ids.has(e.target))
    .map((e) => ({ source: e.source, target: e.target, handle: e.sourceHandle || 'source' }));
  return { nodes, edges };
}

/* ---------------- 分词 ---------------- */

/** 分词：停用词 / 标点作为断点(null)，便于后续只合并真正相邻的词 */
function segment(text) {
  const out = [];
  for (const s of SEG.segment(text)) {
    if (!s.isWordLike) { out.push(null); continue; }
    const w = s.segment.trim().toLowerCase();
    out.push(!w || STOP.has(w) ? null : w);
  }
  return out;
}

/** 相邻词合并（类 BPE）：把总是一起出现的碎片拼回短语，如 单|点|登录 → 单点登录 */
function mergePhrases(docs) {
  const minDf = Math.max(3, Math.ceil(docs.length * 0.002));
  for (let pass = 0; pass < 3; pass++) {
    const df = new Map();
    const pairDf = new Map();
    for (const d of docs) {
      const seen = new Set();
      const seenP = new Set();
      for (let i = 0; i < d.length; i++) {
        const a = d[i];
        if (!a) continue;
        if (!seen.has(a)) { seen.add(a); df.set(a, (df.get(a) || 0) + 1); }
        const b = d[i + 1];
        if (b && isCjk(a) && isCjk(b) && a.length + b.length <= 6) {
          const k = `${a}\u0001${b}`;
          if (!seenP.has(k)) { seenP.add(k); pairDf.set(k, (pairDf.get(k) || 0) + 1); }
        }
      }
    }
    const merges = new Set();
    for (const [k, c] of pairDf) {
      if (c < minDf) continue;
      const [a, b] = k.split('\u0001');
      const lo = Math.min(df.get(a), df.get(b));
      const hi = Math.max(df.get(a), df.get(b));
      const single = a.length === 1 || b.length === 1;
      if (c / hi >= 0.5 && (single ? c / lo >= 0.6 : c / lo >= 0.8)) merges.add(k);
    }
    if (!merges.size) break;
    for (let j = 0; j < docs.length; j++) {
      const d = docs[j];
      const nd = [];
      for (let i = 0; i < d.length; i++) {
        if (d[i] && d[i + 1] && merges.has(`${d[i]}\u0001${d[i + 1]}`)) { nd.push(d[i] + d[i + 1]); i++; } else nd.push(d[i]);
      }
      docs[j] = nd;
    }
  }
  return docs;
}

const keepTerm = (w) => w && !STOP.has(w) && w.length <= 12 && !(isCjk(w) && w.length === 1) && !/^\d{1,2}$/.test(w) && !/^[a-z]$/.test(w);

/* ---------------- 字段识别 ---------------- */

function classifyFields(objs, dslVars) {
  const byKey = new Map();
  for (const o of objs) {
    for (const [k, v] of Object.entries(o)) {
      if (k.startsWith('sys.') && k !== 'sys.query') continue;
      if (v == null || v === '') continue;
      let rec = byKey.get(k);
      if (!rec) { rec = { values: [], nonStr: 0 }; byKey.set(k, rec); }
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') rec.values.push(v); else rec.nonStr++;
    }
  }
  const fields = [];
  for (const [key, rec] of byKey) {
    const dv = dslVars?.get(key);
    const label = dv?.label || key;
    if (rec.nonStr > rec.values.length || dv?.type === 'file' || dv?.type === 'file-list') { fields.push({ key, label, kind: 'file', count: rec.nonStr + rec.values.length }); continue; }
    const vals = rec.values;
    if (!vals.length) continue;
    const allNum = vals.every((v) => typeof v === 'number');
    const allBool = vals.every((v) => typeof v === 'boolean');
    const uniq = new Set(vals.map(String)).size;
    const avgLen = avg(vals.map((v) => String(v).length));
    let kind;
    if (dv?.type === 'paragraph' || dv?.type === 'text-input' || key === 'query' || key === 'sys.query') kind = 'text';
    else if (dv?.type === 'select' || allBool) kind = 'cat';
    else if (!allNum && avgLen >= 20) kind = 'text';
    else if (vals.every((v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v))) kind = 'date';
    else if (allNum || dv?.type === 'number') kind = 'num';
    else if (uniq <= 30 || (uniq / vals.length < 0.05 && avgLen < 20)) kind = 'cat';
    else kind = 'text';
    fields.push({ key, label, kind, count: vals.length, uniq, avgLen: Math.round(avgLen) });
  }
  return fields;
}

function distribution(values, top = 8) {
  const m = new Map();
  for (const v of values) m.set(String(v), (m.get(String(v)) || 0) + 1);
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, top).map(([v, n]) => ({ v, n }));
}

/* ---------------- 主流程 ---------------- */

export function buildInsights({ rows, nodeRows, graph, days, mode }) {
  const now = Date.now();
  const since = now - days * 86400000;
  const mid = since + (now - since) / 2;
  const dsl = parseDsl(graph);
  const startNode = dsl?.nodes.find((n) => n.type === 'start');
  const dslVars = new Map((startNode?.variables || []).filter((v) => v && typeof v === 'object').map((v) => [v.variable, v]));

  // 运行级派生数据
  const runs = rows.map((r) => ({ ...r, inputs: parse(r.inputs), outputs: parse(r.outputs), t: Date.parse(r.created_at) }));
  const runById = new Map(runs.map((r) => [r.id, r]));
  const nodesByRun = new Map();
  for (const n of nodeRows) {
    if (!runById.has(n.run_id)) continue;
    let arr = nodesByRun.get(n.run_id);
    if (!arr) { arr = []; nodesByRun.set(n.run_id, arr); }
    arr.push({ ...n, outputs: parse(n.outputs) });
  }
  const fallbackIds = new Set((dsl?.nodes || []).filter((n) => FALLBACK_RE.test(n.title)).map((n) => n.id));
  for (const r of runs) {
    const ns = nodesByRun.get(r.id);
    if (!ns) continue;
    r.sampled = true;
    let best = null; let ran = false; let empty = false;
    for (const n of ns) {
      if (n.node_type === 'knowledge-retrieval') {
        ran = true;
        const list = Array.isArray(n.outputs?.result) ? n.outputs.result : [];
        if (!list.length) empty = true;
        for (const it of list) {
          const s = Number(it?.metadata?.score ?? it?.score);
          if (Number.isFinite(s)) best = best == null ? s : Math.max(best, s);
        }
      }
    }
    if (ran) { r.retrievalScore = best ?? 0; r.retrievalEmpty = empty; }
    r.fallback = fallbackIds.size ? ns.some((n) => fallbackIds.has(n.node_id)) : null;
  }

  // ---------- 输入 ----------
  const inputObjs = runs.filter((r) => r.inputs && typeof r.inputs === 'object' && !Array.isArray(r.inputs)).map((r) => r.inputs);
  const inFields = classifyFields(inputObjs, dslVars);
  const textKeys = inFields.filter((f) => f.kind === 'text').map((f) => f.key);
  const catInputs = inFields.filter((f) => f.kind === 'cat').map((f) => ({
    key: f.key, label: f.label,
    top: distribution(inputObjs.map((o) => o[f.key]).filter((v) => v != null && v !== '')),
  }));

  const docs = [];
  for (const r of runs) {
    if (!r.inputs || typeof r.inputs !== 'object') continue;
    const text = textKeys.map((k) => r.inputs[k]).filter((v) => typeof v === 'string' && v.trim()).join(' ').trim();
    if (text) docs.push({ run: r, text });
  }
  const segs = mergePhrases(docs.map((d) => segment(d.text)));
  const display = new Map();
  docs.forEach((d, i) => {
    d.terms = new Set(segs[i].filter(keepTerm));
    for (const s of SEG.segment(d.text)) {
      const w = s.segment.trim();
      if (/[A-Za-z]/.test(w) && d.terms.has(w.toLowerCase())) display.set(w.toLowerCase(), w);
    }
  });
  const show = (w) => display.get(w) || w;

  const N = docs.length;
  const df = new Map();
  for (const d of docs) for (const w of d.terms) df.set(w, (df.get(w) || 0) + 1);
  const earlyN = docs.filter((d) => d.run.t < mid).length;
  const lateN = N - earlyN;
  const trendOf = (subset) => {
    const early = subset.filter((d) => d.run.t < mid).length;
    const late = subset.length - early;
    const eShare = pct(early, earlyN);
    const lShare = pct(late, lateN);
    return { early, late, ratio: eShare ? round(lShare / eShare, 2) : null, isNew: early === 0 && late >= 3 };
  };

  const minDf = Math.max(2, Math.ceil(N * 0.003));
  const ranked = [...df.entries()].filter(([, c]) => c >= minDf).sort((a, b) => b[1] - a[1]);
  const graphTerms = ranked.slice(0, 40).map(([w]) => w);
  const gIdx = new Map(graphTerms.map((w, i) => [w, i]));

  // 共现
  const co = new Map();
  for (const d of docs) {
    const ts = [...d.terms].filter((w) => gIdx.has(w)).map((w) => gIdx.get(w)).sort((a, b) => a - b);
    for (let i = 0; i < ts.length; i++) for (let j = i + 1; j < ts.length; j++) {
      const k = `${ts[i]},${ts[j]}`;
      co.set(k, (co.get(k) || 0) + 1);
    }
  }
  const minCo = Math.max(2, Math.ceil(N * 0.002));
  const edges = [];
  for (const [k, c] of co) {
    if (c < minCo) continue;
    const [i, j] = k.split(',').map(Number);
    const overlap = c / Math.min(df.get(graphTerms[i]), df.get(graphTerms[j]));
    if (overlap >= 0.15) edges.push({ a: i, b: j, co: c, w: c * overlap });
  }

  // 标签传播聚类
  const label = graphTerms.map((_, i) => i);
  const adj = graphTerms.map(() => []);
  for (const e of edges) { adj[e.a].push([e.b, e.w]); adj[e.b].push([e.a, e.w]); }
  for (let it = 0; it < 15; it++) {
    let changed = false;
    for (let i = 0; i < graphTerms.length; i++) {
      if (!adj[i].length) continue;
      const score = new Map();
      for (const [j, w] of adj[i]) score.set(label[j], (score.get(label[j]) || 0) + w);
      let bestL = label[i]; let bestS = score.get(label[i]) || 0;
      for (const [l, s] of score) if (s > bestS || (s === bestS && l < bestL)) { bestL = l; bestS = s; }
      if (bestL !== label[i]) { label[i] = bestL; changed = true; }
    }
    if (!changed) break;
  }
  const clusters = new Map();
  graphTerms.forEach((w, i) => {
    if (!clusters.has(label[i])) clusters.set(label[i], []);
    clusters.get(label[i]).push(w);
  });
  let clusterList = [...clusters.values()].map((terms) => ({ terms, weight: terms.reduce((n, w) => n + df.get(w), 0) }));
  const termCluster = new Map();
  clusterList.forEach((c, ci) => c.terms.forEach((w) => termCluster.set(w, ci)));

  // 文档归属话题
  const assigned = clusterList.map(() => []);
  const other = [];
  for (const d of docs) {
    const score = new Map();
    for (const w of d.terms) if (termCluster.has(w)) score.set(termCluster.get(w), (score.get(termCluster.get(w)) || 0) + 1);
    let best = -1; let bs = 0;
    for (const [ci, s] of score) if (s > bs || (s === bs && clusterList[ci].weight > clusterList[best]?.weight)) { best = ci; bs = s; }
    if (best < 0) other.push(d); else assigned[best].push(d);
  }
  let topicDefs = clusterList.map((c, ci) => ({ terms: [...c.terms].sort((a, b) => df.get(b) - df.get(a)), docs: assigned[ci] }))
    .filter((t) => t.docs.length)
    .sort((a, b) => b.docs.length - a.docs.length);
  const minTopic = Math.max(3, Math.ceil(N * 0.01));
  const keep = topicDefs.filter((t, i) => i < 10 && t.docs.length >= minTopic);
  for (const t of topicDefs) if (!keep.includes(t)) other.push(...t.docs);
  topicDefs = keep;

  // ---------- 输出 ----------
  const okRuns = runs.filter((r) => r.status === 'succeeded');
  const outObjs = okRuns.filter((r) => r.outputs && typeof r.outputs === 'object' && !Array.isArray(r.outputs));
  const outFieldDefs = classifyFields(outObjs.map((r) => r.outputs), null);
  const textOut = outFieldDefs.filter((f) => f.kind === 'text' && f.avgLen >= 8).map((f) => f.key);
  for (const r of outObjs) {
    r.unresolved = textOut.length ? textOut.some((k) => typeof r.outputs[k] === 'string' && UNRESOLVED_RE.test(r.outputs[k])) : null;
  }
  const outFields = outFieldDefs.filter((f) => f.kind !== 'file').map((f) => {
    const vals = outObjs.map((r) => r.outputs[f.key]);
    const present = vals.filter((v) => v != null && v !== '');
    const base = { key: f.key, kind: textOut.includes(f.key) ? 'text' : f.kind, filled: present.length, total: outObjs.length, missingRate: round(1 - pct(present.length, outObjs.length)) };
    if (base.kind === 'text') {
      const unresolved = outObjs.filter((r) => typeof r.outputs[f.key] === 'string' && UNRESOLVED_RE.test(r.outputs[f.key]));
      return { ...base, avgLen: f.avgLen, unresolvedRate: round(pct(unresolved.length, present.length)),
        unresolvedSamples: distribution(unresolved.map((r) => r.outputs[f.key]), 4),
        samples: distribution(present, 4) };
    }
    if (f.kind === 'num') {
      const nums = present.map(Number).filter(Number.isFinite);
      return { ...base, min: Math.min(...nums), max: Math.max(...nums), avg: Math.round(avg(nums)) };
    }
    if (f.kind === 'date') {
      const sorted = present.map(String).sort();
      return { ...base, min: sorted[0], max: sorted.at(-1), uniq: new Set(sorted).size };
    }
    return { ...base, top: distribution(present) };
  });
  const catOutKeys = outFields.filter((f) => f.kind === 'cat').map((f) => f.key);

  // ---------- 话题指标 ----------
  const metricsOf = (rs) => {
    const sampled = rs.filter((r) => r.sampled);
    const withRet = sampled.filter((r) => r.retrievalScore != null);
    const withOut = rs.filter((r) => r.unresolved != null);
    return {
      count: rs.length,
      failRate: round(pct(rs.filter((r) => r.status === 'failed').length, rs.length)),
      avgTokens: Math.round(avg(rs.map((r) => r.total_tokens || 0)) || 0),
      p95: p95(rs.map((r) => r.elapsed_time || 0)),
      sampled: sampled.length,
      retrievalAvg: withRet.length ? round(avg(withRet.map((r) => r.retrievalScore)), 2) : null,
      retrievalEmpty: withRet.length ? round(pct(withRet.filter((r) => r.retrievalEmpty).length, withRet.length)) : null,
      fallbackRate: fallbackIds.size && sampled.length ? round(pct(sampled.filter((r) => r.fallback).length, sampled.length)) : null,
      unresolvedRate: withOut.length ? round(pct(withOut.filter((r) => r.unresolved).length, withOut.length)) : null,
    };
  };
  const overall = metricsOf(runs);
  const sampleOf = (ds, n = 6) => [...ds].sort((a, b) => b.run.t - a.run.t).slice(0, n).map((d) => ({
    id: d.run.id, text: d.text, status: d.run.status, created_at: d.run.created_at,
    out: d.run.error || (d.run.outputs ? JSON.stringify(d.run.outputs).slice(0, 160) : null),
  }));
  const topics = topicDefs.map((t, idx) => {
    const rs = t.docs.map((d) => d.run);
    const outCats = {};
    for (const k of catOutKeys) {
      const vals = rs.map((r) => r.outputs?.[k]).filter((v) => v != null && v !== '');
      if (vals.length >= 10) {
        const dist = distribution(vals, 4);
        outCats[k] = { dist, share: round(dist[0].n / vals.length, 2), n: vals.length };
      }
    }
    return {
      idx, name: t.terms.slice(0, 2).map(show).join(' · '), terms: t.terms.slice(0, 6).map(show),
      share: round(pct(t.docs.length, N)), trend: trendOf(t.docs), ...metricsOf(rs), outCats, samples: sampleOf(t.docs),
    };
  });
  const termTopic = new Map();
  topicDefs.forEach((t, i) => t.terms.forEach((w) => termTopic.set(w, i)));
  const terms = ranked.slice(0, 70).map(([w, c]) => {
    const ds = docs.filter((d) => d.terms.has(w));
    // 每条的原始提问带上 run id / 状态 / 时间，供前端下钻
    const seen = new Set();
    const samples = [];
    for (const d of ds.sort((a, b) => b.run.t - a.run.t)) {
      if (seen.has(d.text)) continue;
      seen.add(d.text);
      samples.push({ id: d.run.id, text: d.text, status: d.run.status, created_at: d.run.created_at });
      if (samples.length >= 8) break;
    }
    return { term: show(w), df: c, share: round(pct(c, N)), topic: termTopic.has(w) ? termTopic.get(w) : null, trend: trendOf(ds), samples };
  });
  const termGraph = {
    nodes: graphTerms.map((w) => ({ term: show(w), df: df.get(w), topic: termTopic.has(w) ? termTopic.get(w) : null })),
    edges: edges.sort((a, b) => b.w - a.w).slice(0, 90).map(({ a, b, co: c }) => ({ a, b, co: c })),
  };

  // ---------- 节点 ----------
  const sampledRuns = runs.filter((r) => r.sampled);
  const S = sampledRuns.length;
  const nodeAgg = new Map();
  let latTotal = 0; let tokTotal = 0;
  const execSet = new Map(); // nodeId → Set(runId)
  for (const r of sampledRuns) {
    for (const n of nodesByRun.get(r.id)) {
      let a = nodeAgg.get(n.node_id);
      if (!a) { a = { id: n.node_id, type: n.node_type, title: n.title, exec: 0, fail: 0, lat: [], tok: 0, errors: new Map() }; nodeAgg.set(n.node_id, a); }
      a.exec++;
      if (n.status === 'failed' || n.status === 'exception') {
        a.fail++;
        const e = String(n.error || '未知错误').slice(0, 120);
        a.errors.set(e, (a.errors.get(e) || 0) + 1);
      }
      a.lat.push(n.elapsed_time || 0);
      a.tok += n.tokens || 0;
      if (!['start', 'end', 'answer'].includes(n.node_type)) latTotal += n.elapsed_time || 0;
      tokTotal += n.tokens || 0;
      if (!execSet.has(n.node_id)) execSet.set(n.node_id, new Set());
      execSet.get(n.node_id).add(r.id);
    }
  }
  const statOf = (a) => (a ? {
    exec: a.exec, execRate: round(pct(a.exec, S)), fail: a.fail, failRate: round(pct(a.fail, a.exec)),
    avgMs: Math.round(avg(a.lat)), p95Ms: p95(a.lat),
    latShare: ['start', 'end', 'answer'].includes(a.type) ? 0 : round(pct(a.lat.reduce((n, x) => n + x, 0), latTotal)),
    avgTokens: Math.round(a.tok / a.exec), tokShare: round(pct(a.tok, tokTotal)),
    errors: [...a.errors.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3).map(([e, n]) => ({ e, n })),
  } : { exec: 0, execRate: 0, fail: 0, failRate: 0, avgMs: null, p95Ms: null, latShare: 0, avgTokens: 0, tokShare: 0, errors: [] });
  const dslOut = dsl ? {
    nodes: dsl.nodes.map((n) => ({ id: n.id, type: n.type, title: n.title, x: n.x, y: n.y, cfg: n.cfg, stats: statOf(nodeAgg.get(n.id)) })),
    edges: dsl.edges.map((e) => {
      const src = execSet.get(e.source);
      const tgt = execSet.get(e.target);
      const both = src && tgt ? [...src].filter((id) => tgt.has(id)).length : 0;
      return { ...e, count: both, hit: src?.size ? round(both / src.size) : null };
    }),
    extra: [...nodeAgg.values()].filter((a) => !dsl.nodes.some((n) => n.id === a.id)).map((a) => ({ id: a.id, title: a.title, type: a.type, stats: statOf(a) })),
  } : null;

  const result = {
    days, mode,
    overall: { ...overall, runs: runs.length, docs: N, sampled: S },
    inputs: { textFields: inFields.filter((f) => f.kind === 'text').map(({ key, label, avgLen }) => ({ key, label, avgLen })), fileFields: inFields.filter((f) => f.kind === 'file').map((f) => f.label), catFields: catInputs, otherDocs: other.length },
    terms, termGraph, topics,
    outputs: { fields: outFields, total: outObjs.length },
    dsl: dslOut,
  };
  result.suggestions = buildSuggestions(result, { dsl, catInputs, docs, mode });
  return result;
}

/* ---------------- 规则 ---------------- */

export function classifyError(e) {
  if (/timeout|timed out|超时/i.test(e)) return 'timeout';
  if (/rate limit|429|quota|too many requests/i.test(e)) return 'ratelimit';
  if (/KeyError|TypeError|NoneType|IndexError|undefined|AttributeError|ValueError/.test(e)) return 'code';
  if (/0 chunks|no result|empty/i.test(e)) return 'empty';
  return 'other';
}

function buildSuggestions(res, { dsl, catInputs, docs, mode }) {
  const out = [];
  const add = (level, title, detail, target = null, tag = '') => out.push({ level, title, detail, target, tag });
  const o = res.overall;
  const nodes = res.dsl?.nodes || [];
  const retrievalNode = nodes.find((n) => n.type === 'knowledge-retrieval');
  const enough = (n) => n >= 5;

  // 1) 话题级：知识库覆盖不足 / 失败率偏高 / 上升 / 分类不稳定
  for (const t of res.topics) {
    if (t.count < Math.max(10, o.docs * 0.03)) continue;
    const reasons = [];
    if (t.retrievalAvg != null && enough(t.sampled) && t.retrievalAvg < 0.55 && (o.retrievalAvg == null || t.retrievalAvg < o.retrievalAvg - 0.05)) reasons.push(`检索平均相关度 ${t.retrievalAvg}（整体 ${o.retrievalAvg}）`);
    if (t.retrievalEmpty != null && enough(t.sampled) && t.retrievalEmpty >= 0.2) reasons.push(`${P(t.retrievalEmpty)} 检索结果为空`);
    if (t.fallbackRate != null && enough(t.sampled) && t.fallbackRate >= 0.35) reasons.push(`${P(t.fallbackRate)} 走了兜底分支`);
    if (t.unresolvedRate != null && t.unresolvedRate >= 0.3) reasons.push(`${P(t.unresolvedRate)} 的回复是"抱歉 / 未找到"类`);
    const rising = t.trend.isNew || (t.trend.ratio != null && t.trend.ratio >= 1.8 && t.trend.late >= 10);
    const risingText = t.trend.isNew ? '这是近期新出现的话题' : rising ? `近期提问量上升 ${Math.round((t.trend.ratio - 1) * 100)}%` : '';
    if (reasons.length) {
      const ds = retrievalNode?.cfg.dataset ? `知识库「${retrievalNode.cfg.dataset}」` : '知识库';
      add(t.share >= 0.08 || rising ? 'high' : 'mid', `「${t.name}」类问题答不上来`,
        `占提问 ${P(t.share)}，${reasons.join('，')}${risingText ? `；${risingText}` : ''}。建议给${ds}补充这类文档（或检查分段与关键词）；高频固定问题可在 Dify 配置「标注回复」直接命中。`,
        { type: 'topic', idx: t.idx }, '知识覆盖');
    } else if (rising) {
      add('mid', `「${t.name}」提问在增长`, `${risingText}（后半段 ${t.trend.late} 次 / 前半段 ${t.trend.early} 次）。确认流程与知识库已覆盖该需求，必要时单独加分支处理。`, { type: 'topic', idx: t.idx }, '趋势');
    }
    if (t.count >= 20 && t.failRate >= Math.max(0.05, (o.failRate || 0) * 2)) {
      add('mid', `「${t.name}」失败率偏高`, `该话题失败率 ${P(t.failRate)}，整体 ${P(o.failRate || 0)}。查看下方话题明细中的失败样本定位原因。`, { type: 'topic', idx: t.idx }, '稳定性');
    }
    for (const [k, c] of Object.entries(t.outCats || {})) {
      if (c.n >= 20 && c.share < 0.6 && c.dist.length > 1) {
        add('mid', `「${t.name}」的输出 ${k} 不稳定`, `同类输入被分成了 ${c.dist.map((d) => `${d.v} ${Math.round((d.n / c.n) * 100)}%`).join(' / ')}。建议在 prompt 中补充类别定义与示例、调低温度，或改用「问题分类器」节点。`, { type: 'topic', idx: t.idx }, '输出一致性');
      }
    }
  }

  // 2) 节点级
  const S = o.sampled;
  for (const n of nodes) {
    const s = n.stats;
    if (s.exec >= 20 && s.fail >= 3 && s.failRate >= 0.02) {
      const top = s.errors[0]?.e || '';
      const kind = classifyError(top);
      let advice;
      if (kind === 'timeout') advice = `${n.cfg.retry ? '' : '开启节点「失败重试」；'}适当调大超时${n.cfg.timeoutRead ? `（当前 read ${n.cfg.timeoutRead}s）` : ''}；异常处理设为「失败分支」，避免整条流程失败。`;
      else if (kind === 'ratelimit') advice = '模型被限流：开启「失败重试」，在模型供应商处配置负载均衡 / 备用模型，或错峰调用。';
      else if (kind === 'code') advice = '代码节点处理到了缺失 / 异常字段：对上游输出做判空和默认值；上游 LLM 建议用结构化输出约束字段。';
      else if (kind === 'empty') advice = '检索为空：降低 score_threshold、适当增大 top_k，或补充知识库内容。';
      else advice = '查看该节点失败样本的错误信息，增加异常分支或重试。';
      add(s.failRate >= 0.05 ? 'high' : 'mid', `「${n.title}」节点失败 ${P(s.failRate)}`, `抽样中执行 ${s.exec} 次失败 ${s.fail} 次，主要错误：${top}。${advice}`, { type: 'node', id: n.id }, '稳定性');
    }
    if (n.type === 'llm' && s.exec >= 10 && s.latShare >= 0.45) {
      const reasoner = /reason|r1|o1|o3|think/i.test(n.cfg.model || '');
      add('mid', `「${n.title}」是耗时瓶颈`, `占整条流程 ${P(s.latShare)} 的耗时（平均 ${(s.avgMs / 1000).toFixed(1)}s，P95 ${(s.p95Ms / 1000).toFixed(1)}s）。${reasoner ? `当前用的是推理模型 ${n.cfg.model}，若任务不需要深度推理可换普通模型；` : ''}可限制 max_tokens、精简输出格式，或把可并行的步骤拆成并行分支。`, { type: 'node', id: n.id }, '性能');
    }
    if (n.type === 'llm' && s.exec >= 10 && s.tokShare >= 0.5) {
      add('mid', `「${n.title}」消耗了 ${P(s.tokShare)} 的 Token`, `平均每次 ${s.avgTokens} tokens${n.cfg.promptLen ? `，系统提示词约 ${n.cfg.promptLen} 字` : ''}。可精简提示词、减少注入的检索片段${retrievalNode?.cfg.topK ? `（检索 top_k=${retrievalNode.cfg.topK}）` : ''}、限制会话记忆窗口，或对简单问题改用更小的模型。`, { type: 'node', id: n.id }, '成本');
    }
    if (n.type === 'llm' && STRICT_LLM_RE.test(n.title) && n.cfg.temperature != null && n.cfg.temperature > 0.3) {
      add('low', `「${n.title}」温度偏高（${n.cfg.temperature}）`, '分类 / 抽取类任务需要稳定输出，建议温度降到 0–0.2。', { type: 'node', id: n.id }, '输出一致性');
    }
    if (S >= 50 && s.exec === 0 && n.type !== 'start') {
      add('high', `「${n.title}」从未被执行`, `在 ${S} 次抽样运行中一次都没走到。检查上游条件分支是否写错，或删除无用分支。`, { type: 'node', id: n.id }, '流程');
    }
  }
  // 条件值与真实输入不匹配（如条件写 'VIP'，实际输入是 'vip'）
  const startId = dsl?.nodes.find((n) => n.type === 'start')?.id;
  const catMap = new Map(catInputs.map((c) => [c.key, c]));
  for (const n of dsl?.nodes || []) {
    for (const c of n.cases || []) {
      for (const cond of c.conditions || []) {
        const [src, key] = cond.variable_selector || [];
        const field = src === startId ? catMap.get(key) : null;
        if (!field || typeof cond.value !== 'string' || !['is', '=', 'contains', 'start with', 'end with'].includes(cond.comparison_operator)) continue;
        const seen = field.top.map((x) => x.v);
        if (seen.some((v) => (cond.comparison_operator === 'is' || cond.comparison_operator === '=' ? v === cond.value : v.includes(cond.value)))) continue;
        const ci = seen.find((v) => v.toLowerCase() === cond.value.toLowerCase());
        add('high', `「${n.title}」的条件值与实际输入对不上`, `条件判断 ${field.label} ${cond.comparison_operator} "${cond.value}"，但实际输入只出现过 ${seen.map((v) => `"${v}"`).join(' / ')}${ci ? `，疑似大小写不一致（应为 "${ci}"）` : ''}，该分支永远不会命中。`, { type: 'node', id: n.id }, '流程');
      }
    }
  }
  // 很少命中的分支
  for (const e of res.dsl?.edges || []) {
    if (e.hit != null && e.hit > 0 && e.hit < 0.02 && S >= 100 && e.handle !== 'source') {
      const t = nodes.find((x) => x.id === e.target);
      add('low', `分支「${t?.title || e.target}」很少触发`, `只有 ${P(e.hit)} 的运行走到这里，确认条件是否过严。`, { type: 'node', id: e.target }, '流程');
    }
  }

  // 3) 输出级
  for (const f of res.outputs.fields) {
    if (f.total >= 20 && f.missingRate >= 0.1) {
      add('mid', `输出字段 ${f.key} 缺失 ${P(f.missingRate)}`, `成功运行中有 ${P(f.missingRate)} 没有输出 ${f.key}。检查上游抽取的 prompt / 结构化输出约束，或在下游做默认值。`, null, '输出质量');
    }
  }
  if (o.unresolvedRate != null && o.unresolvedRate >= 0.15 && !out.some((x) => x.tag === '知识覆盖')) {
    add('mid', `${P(o.unresolvedRate)} 的回复是"抱歉 / 未找到"类`, '整体未解决率偏高，按话题查看哪些问题答不上来。', null, '知识覆盖');
  }

  // 4) 输入级
  if (docs.length >= 50) {
    const freq = new Map();
    for (const d of docs) freq.set(d.text, (freq.get(d.text) || 0) + 1);
    const top = [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).filter(([, c]) => c / docs.length >= 0.03);
    if (top.length && (mode === 'advanced-chat' || mode === 'chat')) {
      add('low', '高频重复提问可走标注回复', `${top.map(([q, c]) => `「${q}」${P(c / docs.length)}`).join('，')}。在 Dify 开启「标注回复」可直接命中预设答案，省 Token 与耗时。`, null, '成本');
    }
    const avgLen = avg(docs.map((d) => d.text.length));
    if (avgLen < 8 && !nodes.some((n) => n.type === 'llm' && REWRITE_RE.test(n.title))) {
      add('low', '用户提问普遍很短', `平均 ${avgLen.toFixed(1)} 字，信息不足会拉低检索命中。建议在检索前加「问题改写」节点结合上下文补全。`, null, '输入质量');
    }
  }

  const rank = { high: 0, mid: 1, low: 2 };
  return out.sort((a, b) => rank[a.level] - rank[b.level]);
}
