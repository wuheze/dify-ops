const $ = (sel) => document.querySelector(sel);
const el = (tag, cls, html) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
};
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
const fmtMs = (ms) => (ms == null ? '—' : ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`);
const fmtTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const shortJson = (v, n = 70) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v ?? {});
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

const state = {
  apps: [],
  appId: null,
  days: 7,
  summary: null,
  runs: [],
  runFilter: 'all',
  pageIndex: 0,
  cursorStack: [null],
  nextCursor: null,
  pageSize: 50,
  graph: null,
  run: null,
  nodes: [],
  selectedNodeId: null,
};

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

/* ---------- sidebar ---------- */
function renderApps() {
  const box = $('#appList');
  box.innerHTML = '';
  for (const a of state.apps) {
    const b = el('button', `app-item${a.id === state.appId ? ' on' : ''}`);
    b.innerHTML = `<span class="n">${esc(a.name)}</span><span class="m"><span>${esc(a.mode || '')}</span><span>·</span><span>${fmt(a.run_count)} runs</span></span>`;
    b.onclick = () => selectApp(a.id);
    box.appendChild(b);
  }
}

/* ---------- kpis ---------- */
function renderKpis() {
  const s = state.summary;
  const box = $('#kpis');
  if (!s) return;
  const { kpi, p95 } = s;
  const total = kpi.runs || 0;
  const ok = kpi.ok || 0;
  const rate = total ? (ok / total) * 100 : 0;
  const tokens = kpi.tokens || 0;
  const avgTokens = total ? Math.round(tokens / total) : 0;
  const cards = [
    { label: `运行次数（${state.days} 天）`, value: fmt(total), sub: `日均 ${fmt(Math.round(total / state.days))}` },
    { label: '成功率', value: `${rate.toFixed(1)}%`, sub: `失败 ${fmt(kpi.failed || 0)} 次`, cls: rate >= 97 ? 'ok' : rate < 90 ? 'bad' : '' },
    { label: 'P95 耗时', value: fmtMs(p95), sub: `平均 ${fmtMs(kpi.avg_ms)}` },
    { label: 'Token 总量', value: fmt(tokens), sub: `每次平均 ${fmt(avgTokens)}` },
  ];
  box.innerHTML = '';
  for (const c of cards) {
    box.appendChild(el('div', 'kpi', `
      <div class="label">${c.label}</div>
      <div class="value ${c.cls || ''}">${c.value}</div>
      <div class="sub">${c.sub}</div>`));
  }
}

/* ---------- chart ---------- */
function renderChart() {
  const daily = state.summary?.daily || [];
  const box = $('#chart');
  if (!daily.length) { box.innerHTML = '<div class="empty-json">暂无数据</div>'; return; }

  const W = 1000, H = 190, padL = 44, padR = 12, padT = 12, padB = 26;
  const iw = W - padL - padR, ih = H - padT - padB;
  const maxRuns = Math.max(...daily.map((d) => d.runs), 1);
  const maxTok = Math.max(...daily.map((d) => d.tokens || 0), 1);
  const bw = Math.max(2, (iw / daily.length) * 0.62);
  const x = (i) => padL + (iw / daily.length) * (i + 0.5);
  const y = (v, max) => padT + ih - (v / max) * ih;

  let bars = '';
  let line = '';
  let dots = '';
  daily.forEach((d, i) => {
    const h = ih - (y(d.runs, maxRuns) - padT);
    bars += `<rect x="${(x(i) - bw / 2).toFixed(1)}" y="${y(d.runs, maxRuns).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" rx="2" fill="rgba(55,214,192,${d.failed ? 0.55 : 0.85})"><title>${d.date} 运行 ${d.runs}${d.failed ? `，失败 ${d.failed}` : ''}</title></rect>`;
  });
  daily.forEach((d, i) => {
    const px = x(i), py = y(d.tokens || 0, maxTok);
    line += `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)} `;
    dots += `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.2" fill="#6ea8fe"><title>${d.date} token ${fmt(d.tokens)}</title></circle>`;
  });

  let grid = '';
  for (let g = 0; g <= 3; g++) {
    const gy = padT + (ih / 3) * g;
    grid += `<line x1="${padL}" x2="${W - padR}" y1="${gy}" y2="${gy}" stroke="#1e2734" stroke-width="1"/>`;
    const val = Math.round(maxRuns - (maxRuns / 3) * g);
    grid += `<text x="${padL - 8}" y="${gy + 3}" fill="#8b98a8" font-size="10" text-anchor="end">${val}</text>`;
  }
  let labels = '';
  const step = Math.max(1, Math.round(daily.length / 7));
  daily.forEach((d, i) => {
    if (i % step === 0 || i === daily.length - 1) {
      labels += `<text x="${x(i).toFixed(1)}" y="${H - 8}" fill="#8b98a8" font-size="10" text-anchor="middle">${d.date.slice(5)}</text>`;
    }
  });

  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    ${grid}
    ${bars}
    <path d="${line.trim()}" fill="none" stroke="#6ea8fe" stroke-width="1.6" opacity="0.9"/>
    ${dots}
    ${labels}
  </svg>`;
}

/* ---------- run filters + table ---------- */
function renderRunFilter() {
  const k = state.summary?.kpi || {};
  const defs = [
    ['all', '全部', k.runs ?? 0],
    ['succeeded', '成功', k.ok ?? 0],
    ['failed', '失败', k.failed ?? 0],
  ];
  $('#runFilter').innerHTML = defs
    .map(([f, label, c]) => `<button data-f="${f}" class="${state.runFilter === f ? 'on' : ''}">${label}<span class="cnt">${fmt(c)}</span></button>`)
    .join('');
  $('#runsRange').textContent = `近 ${state.days} 天`;
}

function resetPaging() {
  state.pageIndex = 0;
  state.cursorStack = [null];
  state.nextCursor = null;
}

async function loadPage(index = 0) {
  if (!state.appId) return;
  const cursor = state.cursorStack[index] ?? null;
  const status = state.runFilter === 'all' ? '' : `&status=${state.runFilter}`;
  const cursorParam = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
  const r = await get(`/api/apps/${state.appId}/runs?days=${state.days}&limit=${state.pageSize}${status}${cursorParam}`);

  state.pageIndex = index;
  state.runs = r.runs;
  state.nextCursor = r.nextCursor;
  if (r.nextCursor) state.cursorStack[index + 1] = r.nextCursor;

  renderRunFilter();
  renderRuns();
}

function goNext() {
  if (!state.nextCursor) return;
  loadPage(state.pageIndex + 1);
}
function goPrev() {
  if (state.pageIndex === 0) return;
  loadPage(state.pageIndex - 1);
}

function filteredTotal() {
  const k = state.summary?.kpi || {};
  if (state.runFilter === 'succeeded') return k.ok ?? 0;
  if (state.runFilter === 'failed') return k.failed ?? 0;
  return k.runs ?? 0;
}

function renderRuns() {
  const tb = $('#runsTable tbody');
  tb.innerHTML = '';
  if (!state.runs.length) {
    const msg = state.runFilter === 'failed' ? '该时间段内没有失败运行'
      : state.runFilter === 'succeeded' ? '该时间段内没有成功运行' : '暂无运行记录';
    tb.appendChild(el('tr', '', `<td colspan="6" class="muted">${msg}</td>`));
    return;
  }
  for (const r of state.runs) {
    const tr = el('tr');
    const failed = r.status === 'failed';
    const cell = failed && r.error ? `⚠ ${r.error}` : (r.inputs ? shortJson(r.inputs, 46) : '—');
    tr.innerHTML = `
      <td>${fmtTime(r.created_at)}</td>
      <td><span class="pill ${failed ? 'bad' : 'ok'}">${failed ? '失败' : '成功'}</span></td>
      <td class="mini">${esc(cell)}</td>
      <td>${fmt(r.total_tokens)}</td>
      <td>${fmtMs(r.elapsed_time)}</td>
      <td class="mini">查看 ›</td>`;
    tr.onclick = () => openRun(r.id);
    tb.appendChild(tr);
  }

  if (state.pageIndex > 0 || state.nextCursor) {
    const total = filteredTotal();
    const from = state.pageIndex * state.pageSize + 1;
    const to = from + state.runs.length - 1;
    const tr = el('tr', 'pager-row');
    const td = el('td');
    td.colSpan = 6;
    td.innerHTML = `
      <div class="pager">
        <button class="ghost" data-act="prev" ${state.pageIndex === 0 ? 'disabled' : ''}>← 上一页</button>
        <span class="pager-info">第 ${state.pageIndex + 1} 页 · 显示 ${from}–${to} 条 · 共 ${fmt(total)} 条</span>
        <button class="ghost" data-act="next" ${state.nextCursor ? '' : 'disabled'}>下一页 →</button>
      </div>`;
    td.querySelector('[data-act="prev"]').onclick = goPrev;
    td.querySelector('[data-act="next"]').onclick = goNext;
    tr.appendChild(td);
    tb.appendChild(tr);
  }
}

/* ---------- data load ---------- */
async function selectApp(id) {
  state.appId = id;
  const app = state.apps.find((a) => a.id === id);
  $('#appName').textContent = app?.name || '—';
  $('#appMode').textContent = app?.mode || '—';
  $('#appDesc').textContent = app?.description || '';
  renderApps();
  await loadApp();
}

async function loadApp() {
  const id = state.appId;
  if (!id) return;
  const [summary, graph] = await Promise.all([
    get(`/api/apps/${id}/summary?days=${state.days}`),
    get(`/api/apps/${id}/graph`).catch(() => null),
  ]);
  state.summary = summary;
  state.graph = graph;
  renderKpis();
  renderChart();
  resetPaging();
  await loadPage(0);
}

/* ---------- viewer ---------- */
async function openRun(runId) {
  $('#viewer').classList.remove('hidden');
  $('#runPicker').innerHTML = state.runs
    .map((r) => `<option value="${r.id}"${r.id === runId ? ' selected' : ''}>${fmtTime(r.created_at)} · ${r.status === 'succeeded' ? '成功' : '失败'} · ${fmt(r.total_tokens)} tok</option>`)
    .join('');
  await loadRunNodes(runId);
}

async function loadRunNodes(runId) {
  const data = await get(`/api/runs/${runId}/nodes?appId=${state.appId}`);
  state.run = data.run;
  state.nodes = data.nodes;
  state.selectedNodeId = null;

  $('#runTitle').textContent = `运行 ${data.run.id}`;
  $('#runStatus').textContent = data.run.status === 'succeeded' ? '成功' : '失败';
  $('#runStatus').className = `badge ${data.run.status === 'succeeded' ? 'ok' : 'bad'}`;
  $('#runMeta').textContent = `${fmtTime(data.run.created_at)} · ${fmtMs(data.run.elapsed_time)} · ${fmt(data.run.total_tokens)} tokens`;
  $('#runPicker').value = runId;

  renderCanvas();
  resetDrawer();
}

function renderCanvas() {
  const svg = $('#canvas');
  const graph = state.graph;
  if (!graph?.nodes?.length) {
    svg.innerHTML = '<text x="20" y="40" fill="#8b98a8">该应用没有可用的工作流 DSL</text>';
    return;
  }
  const NW = 176, NH = 62;
  const maxX = Math.max(...graph.nodes.map((n) => n.position?.x ?? 0)) + NW + 60;
  const maxY = Math.max(...graph.nodes.map((n) => n.position?.y ?? 0)) + NH + 60;
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const exec = new Map(state.nodes.map((n) => [n.node_id, n]));
  const center = (n) => ({ x: (n.position?.x ?? 0) + NW / 2, y: (n.position?.y ?? 0) + NH / 2 });

  let edges = '';
  for (const e of graph.edges || []) {
    const a = byId.get(e.source), b = byId.get(e.target);
    if (!a || !b) continue;
    const ca = center(a), cb = center(b);
    const x1 = ca.x + NW / 2, y1 = ca.y;
    const x2 = cb.x - NW / 2, y2 = cb.y;
    const dx = Math.max(40, (x2 - x1) / 2);
    const st = exec.get(e.target)?.status;
    const cls = st === 'succeeded' ? 'edge done' : 'edge';
    edges += `<path class="${cls}" d="M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}"/>`;
  }

  let nodes = '';
  for (const n of graph.nodes) {
    const e = exec.get(n.id);
    const status = e?.status || 'skipped';
    const sel = state.selectedNodeId === n.id ? ' sel' : '';
    const x = n.position?.x ?? 0, y = n.position?.y ?? 0;
    const title = e?.title || n.data?.title || n.id;
    const type = e?.node_type || n.data?.type || n.type || '';
    const dur = e ? (status === 'skipped' ? '跳过' : `${fmtMs(e.elapsed_time)}${e.tokens ? ` · ${e.tokens}tok` : ''}`) : '';
    nodes += `<g class="node ${status}${sel}" data-id="${n.id}" transform="translate(${x},${y})">
      <rect class="box" width="${NW}" height="${NH}"/>
      <text class="t" x="12" y="24">${esc(title.length > 14 ? title.slice(0, 13) + '…' : title)}</text>
      <text class="s" x="12" y="40">${esc(type)}</text>
      <text class="dur" x="12" y="54">${dur}</text>
    </g>`;
  }

  svg.setAttribute('viewBox', `0 0 ${maxX} ${maxY}`);
  svg.innerHTML = `${edges}${nodes}`;
  svg.querySelectorAll('.node').forEach((g) => {
    g.addEventListener('click', () => {
      state.selectedNodeId = g.dataset.id;
      renderCanvas();
      renderDrawer();
    });
  });
}

/* ---------- drawer ---------- */
function resetDrawer() {
  $('#drawer').innerHTML = `<div class="drawer-empty">
    <p>点击画布上的任意节点</p>
    <span class="muted small">查看它这一步收到了什么、输出了什么、花了多少 token，以及它在流程里的作用</span>
  </div>`;
}

const TYPE_LABEL = {
  start: '开始节点',
  end: '结束节点',
  answer: '回复节点',
  llm: '大模型节点',
  'knowledge-retrieval': '知识检索节点',
  'if-else': '条件分支节点',
  code: '代码节点',
  'http-request': 'HTTP 请求节点',
  'template-transform': '模板转换节点',
  'variable-aggregator': '变量聚合节点',
  'document-extractor': '文档解析节点',
  'question-classifier': '问题分类节点',
  iteration: '迭代节点',
  loop: '循环节点',
  tool: '工具节点',
};

function explainNode(exec, graphNode) {
  const type = exec?.node_type || graphNode?.data?.type || '';
  const cfg = graphNode?.data || {};
  const inKeys = exec?.inputs && typeof exec.inputs === 'object' ? Object.keys(exec.inputs) : [];
  const outKeys = exec?.outputs && typeof exec.outputs === 'object' ? Object.keys(exec.outputs) : [];
  const facts = [];

  facts.push(`类型：${TYPE_LABEL[type] || type}`);
  if (inKeys.length) facts.push(`接收字段：${inKeys.join('、')}`);
  if (outKeys.length) facts.push(`产出字段：${outKeys.join('、')}`);
  if (exec?.elapsed_time != null) facts.push(`本次耗时 ${fmtMs(exec.elapsed_time)}`);
  if (exec?.tokens) facts.push(`消耗 ${fmt(exec.tokens)} tokens`);
  if (exec?.status === 'skipped') facts.push('本次运行未走到该节点（上游分支未命中或已失败）');

  let role = '';
  let observed = '';

  switch (type) {
    case 'start':
      role = '流程入口。声明本次运行需要的外部输入变量，后续节点通过变量引用它们。';
      observed = inKeys.length ? `这次带进来的参数是 ${inKeys.map((k) => `“${k}”`).join('、')}。` : '';
      break;
    case 'knowledge-retrieval': {
      const hits = Array.isArray(exec?.outputs?.result) ? exec.outputs.result : [];
      const best = hits.length ? Math.max(...hits.map((h) => h.score ?? 0)) : null;
      role = `从知识库「${cfg.dataset || '未命名'}」按语义检索相关片段（topK = ${cfg.top_k ?? '默认'}），把片段作为上下文交给下游。`;
      observed = hits.length
        ? `本次命中 ${hits.length} 条，最高相关度 ${best?.toFixed?.(2) ?? best}${best != null && best < 0.6 ? '，偏低，可能是答非所问的根因' : ''}。`
        : '本次没有命中任何片段，下游很可能只能凭空作答。';
      break;
    }
    case 'llm': {
      const text = exec?.outputs?.text ?? '';
      role = `调用模型「${cfg.model || '未记录'}」（temperature ${cfg.temperature ?? '默认'}），把上游上下文转成结构化结果或自然语言。`;
      observed = `本次输出 ${String(text).length} 字符${exec?.tokens ? `，占本次总 token 的 ${Math.round((exec.tokens / Math.max(1, state.run?.total_tokens || 1)) * 100)}%` : ''}。`;
      break;
    }
    case 'if-else':
      role = '按条件把流程分流，不同分支走向不同下游节点。';
      observed = exec?.outputs?.result != null ? `本次判定结果：${exec.outputs.result}。` : '';
      break;
    case 'code':
      role = '执行一段自定义代码，用于清洗、切分或计算上游拿不到的结构化结果。';
      observed = outKeys.length ? `本次产出 ${outKeys.join('、')}。` : '';
      break;
    case 'http-request':
      role = `向外部服务发起 ${cfg.method || 'GET'} 请求（${cfg.url || '地址未记录'}），把返回结果并入流程。`;
      observed = exec?.outputs?.status_code ? `本次返回 HTTP ${exec.outputs.status_code}。` : '';
      break;
    case 'template-transform':
      role = '用模板把多个变量拼装成一段文本，通常用于最终输出的格式化。';
      break;
    case 'variable-aggregator':
      role = '把不同分支产出的变量合并成统一结构，保证下游拿到的字段一致。';
      break;
    case 'document-extractor':
      role = '解析上传的文档（PDF/Word 等），抽取纯文本供后续节点使用。';
      observed = exec?.outputs?.pages ? `本次解析 ${exec.outputs.pages} 页。` : '';
      break;
    case 'answer':
      role = '把结果以流式回复返回给用户，是对话型应用的出口。';
      break;
    case 'end':
      role = '流程出口，声明本次运行最终对外返回的字段。';
      observed = outKeys.length ? `本次返回 ${outKeys.join('、')}。` : '';
      break;
    default:
      role = '该类型节点的作用尚未内置说明。';
  }

  return { role, observed, facts };
}

function renderDrawer() {
  const exec = state.nodes.find((n) => n.node_id === state.selectedNodeId);
  const graphNode = state.graph?.nodes?.find((n) => n.id === state.selectedNodeId);
  if (!exec && !graphNode) return;

  const { role, observed, facts } = explainNode(exec, graphNode);
  const status = exec?.status || 'skipped';
  const statusText = status === 'succeeded' ? '成功' : status === 'failed' ? '失败' : '未执行';

  const jsonPane = (v, empty = '该节点没有这一项数据') =>
    v == null ? `<div class="empty-json">${empty}</div>` : `<pre class="json">${esc(JSON.stringify(v, null, 2))}</pre>`;

  const drawer = $('#drawer');
  drawer.innerHTML = `
    <div class="d-head">
      <div>
        <div class="d-title">${esc(exec?.title || graphNode?.data?.title || state.selectedNodeId)}</div>
        <div class="d-sub">
          <span class="badge ${status === 'succeeded' ? 'ok' : status === 'failed' ? 'bad' : ''}">${statusText}</span>
          <span>${esc(TYPE_LABEL[exec?.node_type || graphNode?.data?.type] || exec?.node_type || '')}</span>
          <span>·</span>
          <span>第 ${exec?.idx ?? '—'} 步</span>
        </div>
      </div>
    </div>

    <div class="d-stats">
      <div class="d-stat"><div class="k">耗时</div><div class="v">${fmtMs(exec?.elapsed_time)}</div></div>
      <div class="d-stat"><div class="k">Token</div><div class="v">${fmt(exec?.tokens || 0)}</div></div>
      <div class="d-stat"><div class="k">状态</div><div class="v">${statusText}</div></div>
    </div>

    ${exec?.error ? `<div class="err">${esc(exec.error)}</div>` : ''}

    <div class="tabs">
      <button data-p="explain" class="on">作用</button>
      <button data-p="in">输入</button>
      <button data-p="out">输出</button>
      <button data-p="proc">过程数据</button>
    </div>

    <div class="pane on" data-p="explain">
      <div class="explain">
        <p>${esc(role)}</p>
        ${observed ? `<p class="muted">${esc(observed)}</p>` : ''}
        <p class="tag">依据（本次运行的实际数据）</p>
        <ul class="facts">${facts.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
      </div>
    </div>
    <div class="pane" data-p="in">${jsonPane(exec?.inputs)}</div>
    <div class="pane" data-p="out">${jsonPane(exec?.outputs)}</div>
    <div class="pane" data-p="proc">${jsonPane(exec?.process_data)}</div>
  `;

  drawer.querySelectorAll('.tabs button').forEach((b) => {
    b.onclick = () => {
      drawer.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
      drawer.querySelectorAll('.pane').forEach((p) => p.classList.toggle('on', p.dataset.p === b.dataset.p));
    };
  });
}

/* ---------- wiring ---------- */
$('#runFilter').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-f]');
  if (!btn || btn.dataset.f === state.runFilter) return;
  state.runFilter = btn.dataset.f;
  resetPaging();
  await loadPage(0);
});

$('#rangeSeg').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  state.days = Number(btn.dataset.days);
  $('#rangeSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
  await loadApp();
});

$('#syncBtn').addEventListener('click', async () => {
  const btn = $('#syncBtn');
  btn.disabled = true;
  btn.textContent = '同步中…';
  try {
    await fetch(`/api/sync?days=${state.days}`, { method: 'POST' });
    const b = await get('/api/bootstrap');
    state.apps = b.apps;
    $('#lastSync').textContent = b.lastSync ? fmtTime(b.lastSync) : '—';
    renderApps();
    await loadApp();
  } finally {
    btn.disabled = false;
    btn.textContent = '同步';
  }
});

$('#closeViewer').onclick = () => $('#viewer').classList.add('hidden');
$('#runPicker').onchange = (e) => loadRunNodes(e.target.value);

async function boot() {
  const b = await get('/api/bootstrap');
  state.apps = b.apps;
  $('#sourceName').textContent = b.source.replace(/^https?:\/\//, '');
  $('#lastSync').textContent = b.lastSync ? fmtTime(b.lastSync) : '—';
  renderApps();

  const q = new URLSearchParams(location.search);
  const wantLimit = Number(q.get('limit'));
  if (Number.isFinite(wantLimit) && wantLimit >= 1 && wantLimit <= 200) state.pageSize = Math.floor(wantLimit);
  const wantFilter = q.get('filter');
  if (wantFilter === 'failed' || wantFilter === 'succeeded') state.runFilter = wantFilter;

  const wantApp = q.get('app') || state.apps[0]?.id;
  if (wantApp) await selectApp(wantApp);

  // 深链：?app=<id>&run=<runId>&node=<nodeId> 直接打开某次运行的某个节点
  const runId = q.get('run');
  if (runId) {
    await openRun(runId);
    const nodeId = q.get('node');
    if (nodeId) {
      state.selectedNodeId = nodeId;
      renderCanvas();
      renderDrawer();
    }
  }
}

boot().catch((e) => {
  document.body.innerHTML = `<pre style="padding:24px;color:#f85149">加载失败：${esc(e.message)}</pre>`;
});
