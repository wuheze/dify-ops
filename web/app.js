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
const shortJson = (v, n = 46) => {
  if (v == null) return ''; // 无数据 → 返回空串，由调用方兜底显示占位符
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
const fmtTime = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};
const TRIGGER_LABEL = { 'app-run': '应用调用', 'service-api': '服务调用', debugging: '调试', 'advanced-chat': '对话调用', workflow: '工作流调用' };
const statusInfo = (s) => {
  if (s === 'failed') return { text: '失败', cls: 'bad' };
  if (s === 'partial-succeeded') return { text: '部分成功', cls: 'warn' };
  if (s === 'succeeded') return { text: '成功', cls: 'ok' };
  if (s === 'stopped') return { text: '已停止', cls: '' };
  return { text: s || '—', cls: '' };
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
  run: null,
  nodes: [],
  chatTrace: null,
  lastSeenSync: null,
  appSearch: '',
  hideZero: false,
  managing: false,
  watched: [],
  view: 1,
  insCache: null,
  errStatus: 'open',
  errApp: '',
  errOpen: null,
  modalAppId: null,
  modalRuns: null,
  cloudView: 'cloud',
  dslMetric: 'latShare',
};

async function get(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return r.json();
}

/* ---------- sidebar ---------- */
const APPSEL_KEY = 'dify-ops:appsel';
const loadAppSel = () => {
  try {
    const v = JSON.parse(localStorage.getItem(APPSEL_KEY) || '{}');
    return { watched: Array.isArray(v.watched) ? v.watched : [], hideZero: !!v.hideZero };
  } catch { return { watched: [], hideZero: false }; }
};
const saveAppSel = () => localStorage.setItem(APPSEL_KEY, JSON.stringify({ watched: state.watched, hideZero: state.hideZero }));

/** 管理模式下展示的应用：搜索 + 可选“仅显示有运行”过滤 */
function visibleApps() {
  const kw = state.appSearch.toLowerCase();
  return state.apps.filter((a) => {
    if (state.hideZero && !a.run_count) return false;
    return !kw || String(a.name).toLowerCase().includes(kw);
  });
}

function toggleWatch(id) {
  const s = new Set(state.watched);
  if (s.has(id)) s.delete(id); else s.add(id);
  state.watched = [...s];
  saveAppSel();
  renderApps();
}

function renderApps() {
  const box = $('#appList');
  const manageBtn = $('#appManageBtn');
  const tools = $('#appTools');
  manageBtn.textContent = state.managing ? '完成' : '管理';
  tools.classList.toggle('hidden', !state.managing);
  tools.innerHTML = state.managing
    ? `<button class="ghost mini" data-act="all">全选</button><button class="ghost mini" data-act="none">清空</button><span class="muted small">已选 ${state.watched.length}/${state.apps.length}</span>`
    : '';
  tools.querySelector('[data-act="all"]')?.addEventListener('click', () => {
    state.watched = state.apps.map((a) => a.id);
    saveAppSel();
    renderApps();
  });
  tools.querySelector('[data-act="none"]')?.addEventListener('click', () => {
    state.watched = [];
    saveAppSel();
    renderApps();
  });

  box.innerHTML = '';
  const kw = state.appSearch.toLowerCase();
  // 管理模式：全部应用可勾选；查看模式：只看已选中的应用（支持搜索过滤）
  const list = state.managing
    ? visibleApps()
    : state.apps.filter((a) => state.watched.includes(a.id) && (!kw || String(a.name).toLowerCase().includes(kw)));
  if (!list.length) {
    box.appendChild(el('div', 'rail-empty', state.managing ? '没有匹配的应用' : '还没有选择要看的应用，点上方「管理」勾选（同步也只会拉这些应用的日志）'));
    return;
  }
  for (const a of list) {
    if (state.managing) {
      const b = el('button', `app-item manage${state.watched.includes(a.id) ? ' on' : ''}`);
      const count = a.run_count || 0;
      b.title = count === 0 ? '近 30 天没有运行记录' : `近 30 天 ${count} 条运行`;
      b.innerHTML = `<span class="ck"><input type="checkbox" ${state.watched.includes(a.id) ? 'checked' : ''} /></span><span class="n">${esc(a.name)}</span><span class="m"><span>${fmt(a.run_count)} runs</span></span>`;
      const ck = b.querySelector('input');
      ck.addEventListener('click', (e) => e.stopPropagation());
      ck.addEventListener('change', () => toggleWatch(a.id));
      b.onclick = () => toggleWatch(a.id);
      box.appendChild(b);
    } else {
      const b = el('button', `app-item${a.id === state.appId ? ' on' : ''}`);
      const count = a.run_count || 0;
      const hint = count === 0
        ? '近 30 天没有运行记录'
        : a.mode === 'advanced-chat' ? `近 30 天 ${count} 条消息` : `近 30 天 ${count} 条运行`;
      b.title = hint;
      b.innerHTML = `<span class="n">${esc(a.name)}</span><span class="m"><span>${esc(a.mode || '')}</span><span>·</span><span>${fmt(a.run_count)} runs</span></span>`;
      b.onclick = () => selectApp(a.id);
      box.appendChild(b);
    }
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
    { label: '成功率', value: `${rate.toFixed(1)}%`, sub: `失败 ${fmt(kpi.failed || 0)}${kpi.partial ? ` · 部分成功 ${fmt(kpi.partial)}` : ''} 次`, cls: rate >= 97 ? 'ok' : rate < 90 ? 'bad' : '' },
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
    bars += `<rect class="bar" data-i="${i}" x="${(x(i) - bw / 2).toFixed(1)}" y="${y(d.runs, maxRuns).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" rx="2" fill="rgba(55,214,192,${d.failed ? 0.55 : 0.85})"><title>${d.date} 运行 ${d.runs}${d.failed ? `，失败 ${d.failed}` : ''}</title></rect>`;
  });
  daily.forEach((d, i) => {
    const px = x(i), py = y(d.tokens || 0, maxTok);
    line += `${i === 0 ? 'M' : 'L'}${px.toFixed(1)},${py.toFixed(1)} `;
    dots += `<circle class="dot" data-i="${i}" cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.2" fill="#6ea8fe"><title>${d.date} token ${fmt(d.tokens)}</title></circle>`;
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

  // 自定义悬浮提示（比原生 SVG title 更醒目）
  box.querySelectorAll('.ctip').forEach((n) => n.remove());
  const tip = el('div', 'ctip');
  tip.style.display = 'none';
  box.appendChild(tip);
  const showTip = (e, i, kind) => {
    const d = daily[i];
    if (!d) return;
    const line2 = kind === 'bar'
      ? `运行 ${fmt(d.runs)} 次${d.failed ? `（失败 ${fmt(d.failed)}）` : ''}`
      : `Token ${fmt(d.tokens || 0)}`;
    tip.innerHTML = `<b>${esc(d.date)}</b><span>${line2}</span><span>平均耗时 ${fmtMs(d.avg_ms)}</span>`;
    tip.style.display = 'block';
    const r = box.getBoundingClientRect();
    tip.style.left = `${Math.min(e.clientX - r.left + 14, r.width - 160)}px`;
    tip.style.top = `${e.clientY - r.top + 10}px`;
  };
  box.querySelectorAll('.bar, .dot').forEach((g) => {
    const kind = g.classList.contains('bar') ? 'bar' : 'dot';
    g.addEventListener('mouseenter', (e) => showTip(e, Number(g.dataset.i), kind));
    g.addEventListener('mousemove', (e) => showTip(e, Number(g.dataset.i), kind));
    g.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
  });
}

/* ---------- run filters + table ---------- */
function renderRunFilter() {
  const k = state.summary?.kpi || {};
  const defs = [
    ['all', '全部', k.runs ?? 0],
    ['succeeded', '成功', k.ok ?? 0],
    ['partial-succeeded', '部分成功', k.partial ?? 0],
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
  // app-logs 接口不带 inputs/outputs（恒为 null），后台批量回填本页缺失的输入/输出
  backfillIo(index);
}

/** 本会话已尝试过回填但远端确实无 I/O 的运行（旧运行可能没有节点痕迹），不再重复拉取 */
const ioAttempted = new Set();

/**
 * 批量回填当前页缺失的输入/输出（逐条拉 node-executions 的 start/end 节点）。
 * 完成后原地更新 state.runs 并重渲染，不重新请求列表接口，避免触发再次回填。
 */
async function backfillIo(index) {
  const appId = state.appId;
  if (!appId) return;
  const ids = state.runs
    .filter((r) => (r.inputs == null || r.outputs == null) && !ioAttempted.has(r.id))
    .map((r) => r.id);
  if (!ids.length) return;
  try {
    const res = await fetch(`/api/apps/${appId}/runs/enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    });
    if (!res.ok) return;
    const r = await res.json();
    // 回填期间用户可能已翻页/切换应用，只更新仍在本页的行
    if (state.appId !== appId || state.pageIndex !== index) return;
    let changed = false;
    for (const it of r.results || []) {
      const row = state.runs.find((x) => x.id === it.id);
      if (!row) continue;
      if (it.inputs != null || it.outputs != null) {
        if (it.inputs != null) row.inputs = it.inputs;
        if (it.outputs != null) row.outputs = it.outputs;
        changed = true;
      } else {
        ioAttempted.add(it.id);
      }
    }
    if (changed) renderRuns();
  } catch { /* 回填失败不影响列表展示 */ }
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
  if (state.runFilter === 'partial-succeeded') return k.partial ?? 0;
  return k.runs ?? 0;
}

function renderRuns() {
  const tb = $('#runsTable tbody');
  tb.innerHTML = '';
  if (!state.runs.length) {
    const msg = state.runFilter === 'failed' ? '该时间段内没有失败运行'
      : state.runFilter === 'succeeded' ? '该时间段内没有成功运行'
      : state.runFilter === 'partial-succeeded' ? '该时间段内没有部分成功的运行'
      : '暂无运行记录';
    tb.appendChild(el('tr', '', `<td colspan="7" class="muted">${msg}</td>`));
    return;
  }
  for (const r of state.runs) {
    const tr = el('tr');
    const si = statusInfo(r.status);
    // 输入/输出：已回填的显示真实摘要，否则占位符（点击该行弹窗时会拉取真实数据）
    const inCell = shortJson(r.inputs) || '—';
    let outCell;
    if (si.cls === 'bad' && r.error) outCell = `⚠ ${r.error}`;
    else if (r.status === 'partial-succeeded') outCell = `⚠ ${r.exceptions_count || 1} 个节点异常`;
    else outCell = shortJson(r.outputs) || '—';
    const tokSteps = r.total_steps != null ? `${fmt(r.total_tokens)} · ${r.total_steps} 步` : fmt(r.total_tokens);
    const hint = [
      r.created_by ? `调用方 ${r.created_by}` : null,
      r.triggered_from ? `触发 ${TRIGGER_LABEL[r.triggered_from] || r.triggered_from}` : null,
      r.version ? `版本 ${r.version}` : null,
    ].filter(Boolean).join(' · ');
    tr.innerHTML = `
      <td>${fmtTime(r.created_at)}</td>
      <td><span class="pill ${si.cls}">${si.text}</span></td>
      <td class="mini" title="${esc(hint)}">${esc(inCell)}</td>
      <td class="mini">${esc(outCell)}</td>
      <td>${tokSteps}</td>
      <td>${fmtMs(r.elapsed_time)}</td>
      <td class="mini">查看 ›</td>`;
    tr.onclick = () => openRunModal(r.id);
    tb.appendChild(tr);
  }

  if (state.pageIndex > 0 || state.nextCursor) {
    const total = filteredTotal();
    const from = state.pageIndex * state.pageSize + 1;
    const to = from + state.runs.length - 1;
    const tr = el('tr', 'pager-row');
    const td = el('td');
    td.colSpan = 7;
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

/* ---------- 看板2：输入 / 输出洞察 + DSL 优化建议 ---------- */
const trunc = (v, n = 120) => {
  if (v == null) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};
const fmtPct = (x, d = 0) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`);
const TOPIC_COLORS = ['#37d6c0', '#6ea8fe', '#f0a35e', '#c792ea', '#e5c07b', '#ff7b9c', '#7ee787', '#56d4dd', '#d2a8ff', '#ffa657'];
const topicColor = (i) => (i == null ? '#6e7681' : TOPIC_COLORS[i % TOPIC_COLORS.length]);
const LEVEL = { high: { t: '高', cls: 'bad' }, mid: { t: '中', cls: 'warn' }, low: { t: '低', cls: '' } };

function trendBadge(tr) {
  if (!tr) return '';
  if (tr.isNew) return '<span class="trend up">新出现</span>';
  if (tr.ratio == null) return '<span class="muted">—</span>';
  const d = Math.round((tr.ratio - 1) * 100);
  if (d >= 30) return `<span class="trend up">↑ ${d}%</span>`;
  if (d <= -30) return `<span class="trend down">↓ ${-d}%</span>`;
  return `<span class="muted">${d >= 0 ? '+' : ''}${d}%</span>`;
}

function insEmpty(msg) {
  $('#insKpis').innerHTML = `<div class="empty-json">${msg}</div>`;
  for (const id of ['#sugList', '#cloudBox', '#inFields', '#outFields', '#topicTable', '#dslBox']) $(id).innerHTML = '';
  $('#insNote').textContent = '';
}

async function renderInsights() {
  const appId = state.appId;
  if (!appId) { insEmpty('请先在左侧选择一个应用'); return; }
  const key = `${appId}:${state.days}`;
  if (state.insCache?.key === key) { paintInsights(state.insCache.data); return; }
  insEmpty('统计中… 首次需要抽样拉取节点轨迹，请稍候');
  // 服务端每次补拉一批抽样轨迹；pending > 0 时继续请求，边拉边刷新
  for (let round = 0; round < 8; round++) {
    let d;
    try {
      d = await get(`/api/apps/${appId}/insights?days=${state.days}`);
    } catch {
      if (state.appId === appId) insEmpty('统计失败，请稍后重试');
      return;
    }
    if (state.appId !== appId || state.days !== Number(key.split(':')[1])) return;
    state.insCache = { key, data: d };
    if (state.view === 2) paintInsights(d);
    if (!d.sample?.pending) return;
  }
}

function paintInsights(d) {
  const o = d.overall;
  const s = d.sample || {};
  const high = d.suggestions.filter((x) => x.level === 'high').length;
  const cards = [
    { label: `运行（${d.days} 天）`, value: fmt(o.runs), sub: `失败率 ${fmtPct(o.failRate, 1)} · P95 ${fmtMs(o.p95)}` },
    { label: '分析的用户输入', value: fmt(o.docs), sub: d.inputs.textFields.length ? `字段 ${d.inputs.textFields.map((f) => f.label).join('、')}` : '该工作流没有文本输入' },
    { label: '识别出的话题', value: fmt(d.topics.length), sub: o.unresolvedRate != null ? `未解决回复 ${fmtPct(o.unresolvedRate)}` : `高频词 ${fmt(d.terms.length)} 个` },
    { label: '优化建议', value: fmt(d.suggestions.length), sub: `高优先级 ${high} 条`, cls: high ? 'bad' : 'ok' },
  ];
  $('#insKpis').innerHTML = cards.map((c) => `<div class="kpi"><div class="label">${c.label}</div><div class="value ${c.cls || ''}">${c.value}</div><div class="sub">${esc(c.sub)}</div></div>`).join('');
  const note = [`节点指标基于按时间均匀抽样的 ${fmt(o.sampled)} 次运行${s.pending ? `（抽样补齐中，还差 ${fmt(s.pending)} 条…）` : ''}。`];
  if (d.mode === 'workflow' && o.docs < o.runs) note.push(`workflow 的输入需逐条回填，文本分析基于已回填的 ${fmt(o.docs)} 条。`);
  if (s.failed) note.push(`${s.failed} 条轨迹拉取失败，可稍后切换时间范围重试。`);
  $('#insNote').textContent = note.join(' ');
  paintSuggestions(d);
  paintCloud(d);
  paintFields(d);
  paintTopics(d);
  paintDsl(d);
}

function paintSuggestions(d) {
  $('#sugMeta').textContent = '基于统计规则自动生成，点击定位到对应话题 / 节点';
  if (!d.suggestions.length) { $('#sugList').innerHTML = '<div class="empty-json">暂未发现明显问题</div>'; return; }
  $('#sugList').innerHTML = d.suggestions.map((x, i) => `
    <div class="sug ${x.target ? 'link' : ''}" data-i="${i}">
      <span class="pill ${LEVEL[x.level].cls}">${LEVEL[x.level].t}</span>
      <div class="sug-body">
        <div class="sug-title">${esc(x.title)}${x.tag ? `<span class="sug-tag">${esc(x.tag)}</span>` : ''}</div>
        <div class="sug-detail">${esc(x.detail)}</div>
      </div>
    </div>`).join('');
  $('#sugList').querySelectorAll('.sug.link').forEach((n) => {
    n.onclick = () => {
      const t = d.suggestions[Number(n.dataset.i)].target;
      if (t.type === 'topic') focusTopic(t.idx);
      if (t.type === 'node') focusNode(t.id);
    };
  });
}

/* 词云 / 关系图 */
const textWidth = (s, size) => [...s].reduce((w, c) => w + (/[\u0000-\u00ff]/.test(c) ? size * 0.6 : size), 0);

function paintCloud(d) {
  const box = $('#cloudBox');
  const noText = !d.inputs.textFields.length;
  box.closest('.card').classList.toggle('hidden', noText);
  box.closest('.io-grid').classList.toggle('single', noText);
  $('#topicCard').classList.toggle('hidden', noText);
  if (!d.terms.length) {
    box.innerHTML = `<div class="empty-json">${d.inputs.textFields.length ? '输入太少，暂无高频词' : `该工作流没有文本类输入${d.inputs.fileFields.length ? `（输入为文件：${esc(d.inputs.fileFields.join('、'))}）` : ''}，看右侧字段分布和下方节点分析`}</div>`;
    $('#termDetail').textContent = '';
    return;
  }
  if (state.cloudView === 'graph') paintTermGraph(d, box); else paintWordCloud(d, box);
  box.querySelectorAll('[data-term]').forEach((n) => { n.onclick = () => showTerm(d, n.dataset.term); });
}

function paintWordCloud(d, box) {
  const W = 640, H = 300;
  const max = d.terms[0].df, min = d.terms[d.terms.length - 1].df;
  const placed = [];
  let html = '';
  for (const t of d.terms) {
    const size = Math.round(12 + 30 * Math.sqrt((t.df - min) / Math.max(1, max - min)));
    const w = textWidth(t.term, size) + 6, h = size * 1.1;
    let ok = null;
    for (let i = 0; i < 1600 && !ok; i++) {
      const a = i * 0.25, r = 2.2 * a;
      const cx = W / 2 + r * Math.cos(a) * 1.6, cy = H / 2 + r * Math.sin(a);
      const rect = { x: cx - w / 2, y: cy - h / 2, w, h };
      if (rect.x < 2 || rect.y < 2 || rect.x + w > W - 2 || rect.y + h > H - 2) continue;
      if (!placed.some((p) => rect.x < p.x + p.w && p.x < rect.x + w && rect.y < p.y + p.h && p.y < rect.y + h)) ok = rect;
    }
    if (!ok) continue;
    placed.push(ok);
    const hot = t.trend?.isNew || ((t.trend?.ratio ?? 0) >= 2 && t.trend.late >= 10);
    html += `<text data-term="${esc(t.term)}" x="${(ok.x + w / 2).toFixed(1)}" y="${(ok.y + h * 0.8).toFixed(1)}" font-size="${size}" fill="${topicColor(t.topic)}" text-anchor="middle" class="cloud-word${hot ? ' hot' : ''}"><title>${esc(t.term)}：${t.df} 次提问（${fmtPct(t.share, 1)}）</title>${esc(t.term)}</text>`;
  }
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="cloud-svg">${html}</svg><div class="cloud-legend muted small">字号 = 提问次数，颜色 = 所属话题，<span class="hot-mark">下划线</span> = 近期上升</div>`;
}

function paintTermGraph(d, box) {
  const W = 640, H = 320;
  const g = d.termGraph;
  const n = g.nodes.length;
  const maxDf = Math.max(...g.nodes.map((x) => x.df), 1);
  const P = g.nodes.map((x, i) => {
    const a = ((x.topic ?? 10) / 11) * Math.PI * 2 + (i % 5) * 0.2;
    return { x: W / 2 + Math.cos(a) * 120 + (i % 7) * 3, y: H / 2 + Math.sin(a) * 90 + (i % 3) * 3, r: 4 + 14 * Math.sqrt(x.df / maxDf) };
  });
  const maxCo = Math.max(...g.edges.map((e) => e.co), 1);
  for (let it = 0; it < 320; it++) {
    const f = P.map(() => ({ x: 0, y: 0 }));
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      const dx = P[i].x - P[j].x, dy = P[i].y - P[j].y;
      const dist = Math.max(8, Math.hypot(dx, dy));
      const rep = 1800 / (dist * dist);
      f[i].x += (dx / dist) * rep; f[i].y += (dy / dist) * rep;
      f[j].x -= (dx / dist) * rep; f[j].y -= (dy / dist) * rep;
    }
    for (const e of g.edges) {
      const a = P[e.a], b = P[e.b];
      const dx = b.x - a.x, dy = b.y - a.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const k = 0.02 * (0.4 + e.co / maxCo) * (dist - 60) / dist;
      f[e.a].x += dx * k; f[e.a].y += dy * k; f[e.b].x -= dx * k; f[e.b].y -= dy * k;
    }
    const cool = 1 - it / 320;
    P.forEach((p, i) => {
      f[i].x += (W / 2 - p.x) * 0.01; f[i].y += (H / 2 - p.y) * 0.012;
      p.x = Math.min(W - 30, Math.max(30, p.x + Math.max(-8, Math.min(8, f[i].x)) * cool));
      p.y = Math.min(H - 12, Math.max(26, p.y + Math.max(-8, Math.min(8, f[i].y)) * cool));
    });
  }
  const lines = g.edges.map((e) => `<line x1="${P[e.a].x.toFixed(1)}" y1="${P[e.a].y.toFixed(1)}" x2="${P[e.b].x.toFixed(1)}" y2="${P[e.b].y.toFixed(1)}" stroke="var(--edge)" stroke-width="${(0.6 + 3 * e.co / maxCo).toFixed(1)}" opacity="0.8"><title>${esc(g.nodes[e.a].term)} + ${esc(g.nodes[e.b].term)}：${e.co} 次同时出现</title></line>`).join('');
  const dots = g.nodes.map((x, i) => `<g data-term="${esc(x.term)}" class="gnode"><circle cx="${P[i].x.toFixed(1)}" cy="${P[i].y.toFixed(1)}" r="${P[i].r.toFixed(1)}" fill="${topicColor(x.topic)}" opacity="0.85"/><text x="${P[i].x.toFixed(1)}" y="${(P[i].y - P[i].r - 3).toFixed(1)}" text-anchor="middle" font-size="11" fill="var(--text)">${esc(x.term)}</text><title>${esc(x.term)}：${x.df} 次</title></g>`).join('');
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="cloud-svg">${lines}${dots}</svg><div class="cloud-legend muted small">圆大小 = 提问次数，连线 = 常在同一句里出现，颜色 = 话题</div>`;
}

function showTerm(d, term) {
  const t = d.terms.find((x) => x.term === term);
  const topic = t?.topic != null ? d.topics[t.topic] : null;
  if (!t) { $('#termDetail').textContent = term; return; }
  $('#termDetail').innerHTML = `
    <div class="term-head"><b style="color:${topicColor(t.topic)}">${esc(t.term)}</b>
      <span>${fmt(t.df)} 次提问 · ${fmtPct(t.share, 1)}</span>${trendBadge(t.trend)}
      ${topic ? `<button class="rail-link" data-topic="${topic.idx}">话题「${esc(topic.name)}」›</button>` : ''}</div>
    ${t.samples.map((x) => `<div class="io-sample">${esc(x)}</div>`).join('')}`;
  $('#termDetail').querySelector('[data-topic]')?.addEventListener('click', (e) => focusTopic(Number(e.target.dataset.topic)));
}

/* 字段 */
const barRows = (top, total) => {
  const max = Math.max(...top.map((x) => x.n), 1);
  return top.map(({ v, n: c }) => `
    <div class="io-row" title="${esc(trunc(v, 300))}">
      <span class="io-bar-label">${esc(trunc(v, 40)) || '（空值）'}</span>
      <span class="io-bar"><i style="width:${Math.round((c / max) * 100)}%"></i></span>
      <span class="io-cnt">${total ? fmtPct(c / total) : `×${fmt(c)}`}</span>
    </div>`).join('');
};

function paintFields(d) {
  const inp = d.inputs;
  $('#inMeta').textContent = `${fmt(d.overall.docs)} 条文本输入`;
  const parts = [];
  for (const f of inp.textFields) parts.push(`<div class="io-key"><div class="io-key-head"><span class="io-key-name mono">${esc(f.label)}</span><span class="io-key-meta">文本 · 平均 ${fmt(f.avgLen)} 字 · 已做话题分析</span></div></div>`);
  for (const f of inp.fileFields) parts.push(`<div class="io-key"><div class="io-key-head"><span class="io-key-name mono">${esc(f)}</span><span class="io-key-meta">文件</span></div></div>`);
  for (const f of inp.catFields) {
    const total = f.top.reduce((n, x) => n + x.n, 0);
    parts.push(`<div class="io-key"><div class="io-key-head"><span class="io-key-name mono">${esc(f.label)}</span><span class="io-key-meta">选项分布</span></div><div class="io-top">${barRows(f.top, total)}</div></div>`);
  }
  $('#inFields').innerHTML = parts.join('') || '<div class="empty-json">暂无输入数据</div>';

  const out = d.outputs;
  $('#outMeta').textContent = `${fmt(out.total)} 次成功运行`;
  $('#outFields').innerHTML = out.fields.map((f) => {
    const miss = f.missingRate ? `<span class="${f.missingRate >= 0.1 ? 'bad-ink' : ''}">缺失 ${fmtPct(f.missingRate)}</span>` : '无缺失';
    let body = '';
    let meta = '';
    if (f.kind === 'text') {
      meta = `文本 · 平均 ${fmt(f.avgLen)} 字 · ${miss}${f.unresolvedRate != null ? ` · <span class="${f.unresolvedRate >= 0.15 ? 'bad-ink' : ''}">未解决 ${fmtPct(f.unresolvedRate)}</span>` : ''}`;
      body = f.unresolvedSamples?.length
        ? `<div class="pane-label">"抱歉 / 未找到" 类回复示例</div>${f.unresolvedSamples.map((x) => `<div class="io-sample">${esc(trunc(x.v, 140))}</div>`).join('')}`
        : (f.samples || []).map((x) => `<div class="io-sample">${esc(trunc(x.v, 140))}</div>`).join('');
    } else if (f.kind === 'date') {
      meta = `日期 · ${miss}`;
      body = `<div class="muted small">${esc(f.min)} ~ ${esc(f.max)} · ${fmt(f.uniq)} 个不同值</div>`;
    } else if (f.kind === 'num') {
      meta = `数值 · ${miss}`;
      body = `<div class="muted small">最小 ${fmt(f.min)} · 平均 ${fmt(f.avg)} · 最大 ${fmt(f.max)}</div>`;
    } else {
      meta = `类别 · ${miss}`;
      body = barRows(f.top || [], f.filled);
    }
    return `<div class="io-key"><div class="io-key-head"><span class="io-key-name mono">${esc(f.key)}</span><span class="io-key-meta">${meta}</span></div><div class="io-top">${body}</div></div>`;
  }).join('') || '<div class="empty-json">暂无输出数据</div>';
}

/* 话题表 */
function paintTopics(d) {
  const tb = $('#topicTable');
  if (!d.topics.length) { tb.innerHTML = '<tbody><tr><td class="muted">没有可聚类的文本输入</td></tr></tbody>'; return; }
  const has = (k) => d.topics.some((t) => t[k] != null);
  const cols = [
    ['话题', (t) => `<span class="tdot" style="background:${topicColor(t.idx)}"></span><b>${esc(t.name)}</b><div class="muted small">${esc(t.terms.join('、'))}</div>`],
    ['提问量', (t) => `<div class="share"><span class="io-bar"><i style="width:${Math.round((t.share / d.topics[0].share) * 100)}%;background:${topicColor(t.idx)}"></i></span><span>${fmt(t.count)} · ${fmtPct(t.share)}</span></div>`],
    ['趋势', (t) => trendBadge(t.trend)],
    ['失败率', (t) => `<span class="${t.failRate >= Math.max(0.05, (d.overall.failRate || 0) * 2) ? 'bad-ink' : ''}">${fmtPct(t.failRate, 1)}</span>`],
  ];
  if (has('unresolvedRate')) cols.push(['未解决', (t) => `<span class="${t.unresolvedRate >= 0.3 ? 'bad-ink' : ''}">${fmtPct(t.unresolvedRate)}</span>`]);
  if (has('fallbackRate')) cols.push(['走兜底', (t) => `<span class="${t.fallbackRate >= 0.35 ? 'bad-ink' : ''}">${fmtPct(t.fallbackRate)}</span>`]);
  if (has('retrievalAvg')) cols.push(['检索相关度', (t) => `<span class="${t.retrievalAvg != null && t.retrievalAvg < 0.55 ? 'bad-ink' : ''}">${t.retrievalAvg ?? '—'}</span>`]);
  cols.push(['平均 Token', (t) => fmt(t.avgTokens)], ['P95 耗时', (t) => fmtMs(t.p95)]);
  tb.innerHTML = `<thead><tr>${cols.map((c) => `<th>${c[0]}</th>`).join('')}</tr></thead><tbody>${d.topics.map((t) => `
    <tr class="topic-row" data-idx="${t.idx}">${cols.map((c) => `<td>${c[1](t)}</td>`).join('')}</tr>
    <tr class="topic-samples hidden" data-for="${t.idx}"><td colspan="${cols.length}">
      ${Object.entries(t.outCats || {}).map(([k, c]) => `<span class="muted small">输出 ${esc(k)}：${c.dist.map((x) => `${esc(trunc(x.v, 20))} ${Math.round((x.n / c.n) * 100)}%`).join(' / ')}</span>`).join('<br>')}
      ${t.samples.map((x) => `<div class="tsample" data-run="${esc(x.id)}"><span class="pill ${statusInfo(x.status).cls}">${statusInfo(x.status).text}</span><span class="tq">${esc(x.text)}</span><span class="muted small">${esc(trunc(x.out, 70))}</span><span class="muted small">${fmtTime(x.created_at)}</span></div>`).join('')}
    </td></tr>`).join('')}</tbody>`;
  tb.querySelectorAll('.topic-row').forEach((r) => { r.onclick = () => toggleTopic(Number(r.dataset.idx)); });
  tb.querySelectorAll('.tsample').forEach((r) => { r.onclick = (e) => { e.stopPropagation(); openRunModal(r.dataset.run); }; });
}

function toggleTopic(idx, force) {
  const row = $(`#topicTable tr[data-for="${idx}"]`);
  if (!row) return;
  row.classList.toggle('hidden', force === undefined ? !row.classList.contains('hidden') : !force);
  $(`#topicTable tr[data-idx="${idx}"]`)?.classList.toggle('on', !row.classList.contains('hidden'));
}

function focusTopic(idx) {
  toggleTopic(idx, true);
  const r = $(`#topicTable tr[data-idx="${idx}"]`);
  r?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  r?.classList.add('flash');
  setTimeout(() => r?.classList.remove('flash'), 1600);
}

/* DSL 节点图 */
const DSL_METRIC_LABEL = { latShare: '耗时占比', tokShare: 'Token 占比', failRate: '失败率', execRate: '执行率' };

function paintDsl(d) {
  const box = $('#dslBox');
  const g = d.dsl;
  if (!g?.nodes.length) { box.innerHTML = '<div class="empty-json">没有拿到该应用的 DSL（workflows/draft），无法做节点分析</div>'; $('#dslMeta').textContent = ''; return; }
  $('#dslMeta').textContent = `抽样 ${fmt(d.overall.sampled)} 次运行 · 颜色越深 ${DSL_METRIC_LABEL[state.dslMetric]}越高，虚线 = 从未执行`;
  const NW = 150, NH = 52;
  const xs = g.nodes.map((n) => n.x), ys = g.nodes.map((n) => n.y);
  const minX = Math.min(...xs) - 20, minY = Math.min(...ys) - 30;
  const W = Math.max(...xs) - minX + NW + 20, H = Math.max(...ys) - minY + NH + 30;
  const pos = new Map(g.nodes.map((n) => [n.id, { x: n.x - minX, y: n.y - minY }]));
  const m = state.dslMetric;
  const vals = g.nodes.map((n) => n.stats[m] || 0);
  const vmax = Math.max(...vals, 0.0001);
  const edges = g.edges.map((e) => {
    const a = pos.get(e.source), b = pos.get(e.target);
    const x1 = a.x + NW, y1 = a.y + NH / 2, x2 = b.x, y2 = b.y + NH / 2;
    const mx = (x1 + x2) / 2;
    const show = e.hit != null && (e.handle !== 'source' || e.hit < 0.98);
    const w = e.hit == null ? 1.2 : 1 + 3 * e.hit;
    return `<path d="M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}" fill="none" stroke="${e.hit === 0 ? 'var(--edge-skip)' : 'var(--edge-done)'}" stroke-width="${w.toFixed(1)}" ${e.hit === 0 ? 'stroke-dasharray="4 4"' : ''}/>
      ${show ? `<text x="${mx}" y="${(y1 + y2) / 2 - 4}" font-size="10" fill="var(--muted)" text-anchor="middle">${fmtPct(e.hit)}</text>` : ''}`;
  }).join('');
  const nodes = g.nodes.map((n) => {
    const p = pos.get(n.id);
    const v = n.stats[m] || 0;
    const k = v / vmax;
    const fill = m === 'failRate' && v > 0 ? `rgba(248,81,73,${0.15 + 0.6 * k})` : `rgba(55,214,192,${0.06 + 0.5 * k})`;
    const dead = n.stats.exec === 0 && n.type !== 'start' && d.overall.sampled > 0;
    return `<g class="dnode" data-id="${esc(n.id)}" transform="translate(${p.x},${p.y})">
      <rect width="${NW}" height="${NH}" rx="8" fill="${fill}" stroke="${n.stats.fail ? 'var(--bad)' : 'var(--line)'}" ${dead ? 'stroke-dasharray="4 3"' : ''}/>
      <text x="10" y="20" font-size="12" font-weight="600" fill="var(--text)">${esc(trunc(n.title, 11))}</text>
      <text x="10" y="38" font-size="10.5" fill="var(--muted)">${esc(TYPE_LABEL[n.type]?.replace('节点', '') || n.type)} · ${DSL_METRIC_LABEL[m]} ${fmtPct(v)}</text>
    </g>`;
  }).join('');
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" style="min-width:${Math.min(W, 1200)}px">${edges}${nodes}</svg><div id="dslTip" class="ctip dsl-tip" style="display:none"></div>`;
  const tip = $('#dslTip');
  box.querySelectorAll('.dnode').forEach((el2) => {
    const n = g.nodes.find((x) => x.id === el2.dataset.id);
    el2.addEventListener('mousemove', (e) => {
      const s = n.stats, c = n.cfg;
      const cfg = [c.model && `模型 ${c.model}`, c.temperature != null && `温度 ${c.temperature}`, c.topK != null && `top_k ${c.topK}`, c.dataset && `知识库 ${c.dataset}`, c.timeoutRead != null && `超时 ${c.timeoutRead}s`, (n.type === 'http-request' || n.type === 'llm') && `重试 ${c.retry ? '开' : '关'}`].filter(Boolean).join(' · ');
      tip.innerHTML = `<b>${esc(n.title)}</b><span>执行 ${fmt(s.exec)} 次（${fmtPct(s.execRate)}） · 失败 ${fmtPct(s.failRate, 1)}</span><span>平均 ${fmtMs(s.avgMs)} · P95 ${fmtMs(s.p95Ms)} · 耗时占比 ${fmtPct(s.latShare)}</span><span>平均 ${fmt(s.avgTokens)} tok · Token 占比 ${fmtPct(s.tokShare)}</span>${cfg ? `<span>${esc(cfg)}</span>` : ''}${s.errors.map((x) => `<span class="bad-ink">✕ ${esc(trunc(x.e, 60))} ×${x.n}</span>`).join('')}`;
      tip.style.display = 'block';
      const r = box.getBoundingClientRect();
      tip.style.left = `${Math.min(e.clientX - r.left + box.scrollLeft + 14, box.scrollWidth - 280)}px`;
      tip.style.top = `${e.clientY - r.top + 12}px`;
    });
    el2.addEventListener('mouseleave', () => { tip.style.display = 'none'; });
  });
}

function focusNode(id) {
  $('#dslCard').scrollIntoView({ behavior: 'smooth', block: 'center' });
  const n = $(`#dslBox .dnode[data-id="${CSS.escape(id)}"]`);
  n?.classList.add('flash');
  setTimeout(() => n?.classList.remove('flash'), 2000);
}

/* ---------- 错误看板（全部工作流） ---------- */
const ERR_CAT = { timeout: '超时', ratelimit: '限流', code: '代码异常', empty: '检索为空', other: '其他' };
const ERR_STATUS = { open: { t: '未处理', cls: 'bad' }, reopened: { t: '复发', cls: 'bad' }, resolved: { t: '已处理', cls: 'ok' } };
const SYNC_TRIGGER = { schedule: '定时', manual: '手动', boot: '启动' };

function paintHeader() {
  if (state.view === 3) {
    $('#appName').textContent = '错误看板';
    $('#appMode').textContent = '全部工作流';
    $('#appDesc').textContent = '定时同步全部工作流日志，失败运行按节点和错误信息归类';
    return;
  }
  const app = state.apps.find((a) => a.id === state.appId);
  $('#appName').textContent = app?.name || '—';
  $('#appMode').textContent = app?.mode || '—';
  $('#appDesc').textContent = app?.description || '';
}

async function renderErrors() {
  const q = new URLSearchParams({ days: state.days, status: state.errStatus, app: state.errApp || '' });
  let d;
  try { d = await get(`/api/errors?${q}`); } catch { $('#errKpis').innerHTML = '<div class="empty-json">加载失败，请稍后重试</div>'; return; }
  if (state.view !== 3) return;
  state.errData = d;
  paintErrors(d);
}

function paintErrors(d) {
  const k = d.kpi;
  const sch = d.schedule;
  const nextTxt = sch.enabled && sch.next ? new Date(sch.next).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }) : '已关闭';
  const cards = [
    { label: `失败运行（${d.days} 天）`, value: fmt(k.failed), sub: `失败率 ${fmtPct(k.failRate, 1)} · 涉及 ${k.apps} 个工作流`, cls: k.failed ? 'bad' : 'ok' },
    { label: '错误类型', value: fmt(k.groups), sub: `未处理 ${k.open} 类`, cls: k.open ? 'bad' : 'ok' },
    { label: '近 24 小时失败', value: fmt(k.recent24h), sub: '按失败运行计' },
    { label: '下次定时同步', value: nextTxt, sub: sch.enabled ? `每天 ${sch.times.join(' / ')}` : '设置 SYNC_SCHEDULE 开启', small: true },
  ];
  $('#errKpis').innerHTML = cards.map((c) => `<div class="kpi"><div class="label">${c.label}</div><div class="value ${c.cls || ''}${c.small ? ' small-val' : ''}">${esc(c.value)}</div><div class="sub">${esc(c.sub)}</div></div>`).join('');
  paintErrDaily(d);
  paintErrApps(d);
  paintErrGroups(d);
  paintSyncLog(d);
}

function paintErrDaily(d) {
  const rows = d.daily;
  $('#errDailyMeta').textContent = `共 ${fmt(d.kpi.failed)} 次失败`;
  if (!rows.length) { $('#errDaily').innerHTML = '<div class="empty-json">暂无数据</div>'; return; }
  const W = 600, H = 170, P = { l: 30, r: 8, t: 10, b: 22 };
  const max = Math.max(...rows.map((r) => r.failed), 1);
  const bw = (W - P.l - P.r) / rows.length;
  const y = (v) => H - P.b - (v / max) * (H - P.t - P.b);
  const step = Math.ceil(rows.length / 8);
  const bars = rows.map((r, i) => {
    const x = P.l + i * bw;
    const rate = r.total ? r.failed / r.total : 0;
    return `<rect x="${(x + bw * 0.15).toFixed(1)}" y="${y(r.failed).toFixed(1)}" width="${(bw * 0.7).toFixed(1)}" height="${(H - P.b - y(r.failed)).toFixed(1)}" rx="2" fill="var(--bad)" opacity="${(0.45 + 0.5 * Math.min(1, rate * 8)).toFixed(2)}"><title>${r.date}：失败 ${r.failed} / ${r.total}（${fmtPct(rate, 1)}）</title></rect>
      ${i % step === 0 ? `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 6}" font-size="10" fill="var(--muted)" text-anchor="middle">${r.date.slice(5)}</text>` : ''}`;
  }).join('');
  const grid = [0, 0.5, 1].map((f) => `<line x1="${P.l}" x2="${W - P.r}" y1="${y(max * f).toFixed(1)}" y2="${y(max * f).toFixed(1)}" stroke="var(--line)"/><text x="${P.l - 4}" y="${(y(max * f) + 3).toFixed(1)}" font-size="10" fill="var(--muted)" text-anchor="end">${Math.round(max * f)}</text>`).join('');
  $('#errDaily').innerHTML = `<svg viewBox="0 0 ${W} ${H}" class="err-svg">${grid}${bars}</svg><div class="muted small">颜色越深失败率越高，悬停看当日明细</div>`;
}

function paintErrApps(d) {
  $('#errApps').innerHTML = `<thead><tr><th>工作流</th><th>运行</th><th>失败</th><th>失败率</th></tr></thead><tbody>${d.byApp.map((a) => `
    <tr class="err-apps-row${state.errApp === a.app_id ? ' on' : ''}" data-app="${esc(a.app_id)}">
      <td><b>${esc(a.app_name)}</b> <span class="muted small">${esc(a.mode || '')}</span></td>
      <td>${fmt(a.total)}</td><td class="${a.failed ? 'bad-ink' : ''}">${fmt(a.failed)}</td>
      <td><div class="share"><span class="io-bar"><i style="width:${Math.min(100, Math.round(a.rate * 1000))}%;background:var(--bad)"></i></span><span>${fmtPct(a.rate, 1)}</span></div></td>
    </tr>`).join('')}</tbody>`;
  $('#errApps').querySelectorAll('.err-apps-row').forEach((r) => {
    r.onclick = () => { state.errApp = state.errApp === r.dataset.app ? '' : r.dataset.app; renderErrors(); };
  });
}

function paintErrGroups(d) {
  const c = d.counts;
  const seg = $('#errStatusSeg');
  seg.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('on', b.dataset.s === state.errStatus);
    b.querySelector('.cnt').textContent = c[b.dataset.s] ?? '';
  });
  const appName = d.byApp.find((a) => a.app_id === state.errApp)?.app_name;
  $('#errGroupMeta').innerHTML = appName
    ? `只看 <b>${esc(appName)}</b> <button class="rail-link" id="errClearApp">看全部</button>`
    : '按「工作流 + 失败节点 + 错误信息」归类，点一行看样本和处理建议';
  $('#errClearApp')?.addEventListener('click', () => { state.errApp = ''; renderErrors(); });
  const tb = $('#errGroups');
  if (!d.groups.length) { tb.innerHTML = `<tbody><tr><td class="muted">${state.errStatus === 'open' ? '没有未处理的错误' : '暂无记录'}</td></tr></tbody>`; return; }
  tb.innerHTML = `<thead><tr><th>状态</th><th>工作流</th><th>失败节点</th><th>错误信息</th><th>类型</th><th>次数</th><th>近 24h</th><th>最近一次</th></tr></thead><tbody>${d.groups.map((g, i) => `
    <tr class="err-row${state.errOpen === g.key ? ' on' : ''}" data-i="${i}">
      <td><span class="pill ${ERR_STATUS[g.status].cls}">${ERR_STATUS[g.status].t}</span></td>
      <td>${esc(g.appName)}</td>
      <td>${g.nodeTitle ? `${esc(g.nodeTitle)}<div class="muted small">${esc(TYPE_LABEL[g.nodeType] || g.nodeType || '')}</div>` : '<span class="muted">运行级</span>'}</td>
      <td><div class="err-msg">${esc(trunc(g.message, 160))}</div></td>
      <td><span class="cat-pill">${ERR_CAT[g.category]}</span></td>
      <td>${fmt(g.count)}</td>
      <td class="${g.last24h ? 'bad-ink' : 'muted'}">${fmt(g.last24h)}</td>
      <td class="muted small">${fmtTime(g.lastSeen)}<div>首次 ${fmtTime(g.firstSeen)}</div></td>
    </tr>
    <tr class="err-detail${state.errOpen === g.key ? '' : ' hidden'}" data-for="${i}"><td colspan="8">
      <div class="err-advice">处理建议：${esc(g.advice)}</div>
      ${g.samples.map((x) => `<div class="tsample" data-run="${esc(x.id)}" data-i="${i}"><span class="pill bad">失败</span><span class="tq">${esc(trunc(x.error, 120))}</span><span class="muted small">${fmtMs(x.elapsed_time)}</span><span class="muted small">${fmtTime(x.created_at)}</span></div>`).join('')}
      <div class="err-actions">
        <input type="text" placeholder="处理备注（可选），如：已开启重试 / 已补知识库" value="${esc(g.note)}" maxlength="500">
        ${g.status === 'resolved' ? '<button data-act="open">重新打开</button>' : '<button data-act="resolved" class="primary">标记已处理</button>'}
        ${g.updatedAt ? `<span class="muted small">更新于 ${fmtTime(g.updatedAt)}</span>` : ''}
      </div>
    </td></tr>`).join('')}</tbody>`;
  tb.querySelectorAll('.err-row').forEach((r) => {
    r.onclick = () => {
      const g = d.groups[Number(r.dataset.i)];
      state.errOpen = state.errOpen === g.key ? null : g.key;
      tb.querySelectorAll('.err-detail').forEach((x) => x.classList.toggle('hidden', x.dataset.for !== r.dataset.i || !state.errOpen));
      tb.querySelectorAll('.err-row').forEach((x) => x.classList.toggle('on', x === r && !!state.errOpen));
    };
  });
  tb.querySelectorAll('.tsample').forEach((r) => {
    r.onclick = () => {
      const g = d.groups[Number(r.dataset.i)];
      openRunModal(r.dataset.run, { appId: g.appId, runs: g.samples });
    };
  });
  tb.querySelectorAll('.err-actions button').forEach((b) => {
    b.onclick = async () => {
      const row = b.closest('.err-detail');
      const g = d.groups[Number(row.dataset.for)];
      b.disabled = true;
      await fetch('/api/errors/state', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: g.appId, sig: g.sig, status: b.dataset.act, note: row.querySelector('input').value.trim() }),
      });
      await renderErrors();
    };
  });
}

function paintSyncLog(d) {
  const s = d.schedule;
  $('#errSchedMeta').textContent = s.enabled ? `定时：每天 ${s.times.join(' / ')} 同步全部工作流（SYNC_SCHEDULE 可改）` : '定时同步已关闭';
  if (!d.syncLogs.length) { $('#errSyncLog').innerHTML = '<tbody><tr><td class="muted">还没有同步记录</td></tr></tbody>'; return; }
  const st = { ok: { t: '成功', cls: 'ok' }, failed: { t: '失败', cls: 'bad' }, running: { t: '进行中', cls: 'warn' } };
  $('#errSyncLog').innerHTML = `<thead><tr><th>开始时间</th><th>触发方式</th><th>状态</th><th>应用</th><th>同步运行</th><th>新增失败</th><th>耗时</th><th>错误</th></tr></thead><tbody>${d.syncLogs.map((l) => `
    <tr><td>${fmtTime(l.started_at)}</td><td>${SYNC_TRIGGER[l.trigger] || esc(l.trigger)}</td>
      <td><span class="pill ${st[l.status]?.cls || ''}">${st[l.status]?.t || esc(l.status)}</span></td>
      <td>${l.apps ?? '—'}</td><td>${fmt(l.runs)}</td><td class="${l.new_failed ? 'bad-ink' : ''}">${fmt(l.new_failed)}</td>
      <td>${l.finished_at ? fmtMs(Date.parse(l.finished_at) - Date.parse(l.started_at)) : '—'}</td>
      <td class="muted small">${esc(trunc(l.error || '', 80))}</td></tr>`).join('')}</tbody>`;
}

$('#errStatusSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-s]');
  if (!btn || btn.dataset.s === state.errStatus) return;
  state.errStatus = btn.dataset.s;
  renderErrors();
});

/* ---------- data load ---------- */
async function selectApp(id) {
  state.appId = id;
  if (state.view === 3) setView(1);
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
  state.summary = await get(`/api/apps/${id}/summary?days=${state.days}`);
  renderKpis();
  renderChart();
  resetPaging();
  await loadPage(0);
  // 看板2 统计依赖刚回填的数据：换应用/换时间范围/同步完成后作废旧缓存
  state.insCache = null;
  if (state.view === 2) renderInsights();
}

/* ---------- log detail modal ---------- */
async function openRunModal(runId, { appId = state.appId, runs = null } = {}) {
  state.modalAppId = appId;
  state.modalRuns = runs;
  $('#detailModal').classList.remove('hidden');
  await loadModalRun(runId);
}

async function loadModalRun(runId) {
  const data = await get(`/api/runs/${runId}/nodes?appId=${state.modalAppId || state.appId}`);
  state.run = data.run;
  state.nodes = data.nodes;
  state.chatTrace = data.messages || null;
  renderModalRun();
}

const jsonPane = (v, empty = '无数据') =>
  v == null ? `<div class="empty-json">${empty}</div>` : `<pre class="json">${esc(JSON.stringify(v, null, 2))}</pre>`;

function renderModalRun() {
  const run = state.run;
  const si = statusInfo(run.status);
  $('#mStatus').textContent = si.text;
  $('#mStatus').className = `badge ${si.cls}`;
  $('#mMeta').textContent = [
    fmtTime(run.created_at),
    fmtMs(run.elapsed_time),
    `${fmt(run.total_tokens)} tok`,
    run.total_steps != null ? `${run.total_steps} 步` : null,
    run.triggered_from ? TRIGGER_LABEL[run.triggered_from] || run.triggered_from : null,
  ].filter(Boolean).join(' · ');

  $('#modalRunPicker').innerHTML = (state.modalRuns || state.runs)
    .map((r) => `<option value="${r.id}"${r.id === run.id ? ' selected' : ''}>${fmtTime(r.created_at)} · ${statusInfo(r.status).text} · ${fmt(r.total_tokens)} tok</option>`)
    .join('');

  renderPaneResult();
  renderPaneDetail();
  renderPaneTrace();
  setModalTab('trace');
}

function renderPaneResult() {
  const run = state.run;
  const nodes = state.nodes || [];
  // DB 里该行的 inputs/outputs 可能还没回填，先用节点数据兜底（start 输入 / end 输出）
  const start = nodes.find((n) => n.node_type === 'start');
  const end = nodes.find((n) => n.node_type === 'end' && n.status === 'succeeded')
    || [...nodes].reverse().find((n) => n.status === 'succeeded');
  const inputs = run.inputs ?? start?.inputs ?? null;
  const outputs = run.outputs ?? end?.outputs ?? null;
  $('#paneResult').innerHTML = `
    <div class="pane-label">输入</div>
    ${jsonPane(inputs, '该运行没有输入数据')}
    <div class="pane-label">输出</div>
    ${jsonPane(outputs, '该运行没有输出数据')}
    ${run.error ? `<div class="err">${esc(run.error)}</div>` : ''}`;
}

function renderPaneDetail() {
  const run = state.run;
  const rows = [
    ['状态', statusInfo(run.status).text],
    ['运行 ID', run.id],
    ['触发方式', run.triggered_from ? TRIGGER_LABEL[run.triggered_from] || run.triggered_from : '—'],
    ['调用方', run.created_by || '—'],
    ['版本', run.version || '—'],
    ['创建时间', fmtTime(run.created_at)],
    ['耗时', fmtMs(run.elapsed_time)],
    ['Token', fmt(run.total_tokens)],
    ['步数', run.total_steps != null ? `${run.total_steps}` : '—'],
    ['异常节点', run.exceptions_count != null ? `${run.exceptions_count}` : '—'],
    ['错误', run.error || '—'],
  ];
  if (run.conversation_id) rows.splice(2, 0, ['会话', run.conversation_id]);
  $('#paneDetail').innerHTML = `<div class="meta-table">${rows
    .map(([k, v]) => `<div class="meta-row"><span class="meta-k">${k}</span><span class="meta-v mono">${esc(v)}</span></div>`)
    .join('')}</div>`;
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

function renderPaneTrace() {
  const box = $('#paneTrace');
  if (state.chatTrace?.length) { renderChatTrace(box); return; }
  const nodes = state.nodes || [];
  if (!nodes.length) {
    box.innerHTML = '<div class="empty-json">该运行没有节点执行数据</div>';
    return;
  }
  box.innerHTML = nodes.map((n) => {
    const st = n.status || 'skipped';
    const ico = st === 'succeeded' ? { c: '✓', cls: 'ok' }
      : st === 'failed' ? { c: '✕', cls: 'bad' }
      : { c: '−', cls: 'skip' };
    const dur = st === 'skipped' ? '跳过' : fmtMs(n.elapsed_time);
    return `<div class="trace-node ${st}" data-id="${esc(n.node_id)}">
      <span class="trace-ico ${ico.cls}">${ico.c}</span>
      <div class="trace-info">
        <div class="trace-title">${esc(n.title || n.node_id)}</div>
        <div class="trace-sub">${esc(TYPE_LABEL[n.node_type] || n.node_type || '')}${n.idx ? ` · 第 ${n.idx} 步` : ''}</div>
      </div>
      <div class="trace-metrics">
        <span class="dur">${dur}</span>
        <span class="tok">${fmt(n.tokens || 0)} tok</span>
      </div>
    </div>`;
  }).join('');

  // 点击节点行展开/收起该节点的真实输入输出
  box.querySelectorAll('.trace-node').forEach((row) => {
    row.onclick = () => {
      const n = state.nodes.find((x) => x.node_id === row.dataset.id);
      if (!n) return;
      let io = row.querySelector('.trace-io');
      const show = !io || io.classList.contains('hidden');
      if (!io) {
        io = el('div', 'trace-io');
        io.innerHTML = `
          <div class="pane-label">输入</div>
          ${jsonPane(n.inputs, '该节点没有输入数据')}
          <div class="pane-label">输出</div>
          ${jsonPane(n.outputs, '该节点没有输出数据')}
          ${n.error ? `<div class="err">${esc(n.error)}</div>` : ''}`;
        row.appendChild(io);
      }
      io.classList.toggle('hidden', !show);
    };
  });
}

/** 对话运行追踪：该会话的消息时间线（每条 = 一轮用户提问 → 助手回复） */
function renderChatTrace(box) {
  const msgs = state.chatTrace || [];
  const curId = state.run?.id;
  box.innerHTML = msgs.map((m) => {
    const st = m.status === 'failed' ? 'bad' : 'ok';
    const ico = m.status === 'failed' ? '✕' : '✓';
    const sub = m.answer != null ? `助手回复：${esc(trunc(m.answer, 80)) || '（空回复）'}` : '（无回复）';
    return `<div class="trace-node${m.id === curId ? ' on' : ''}" data-id="${esc(m.id)}">
      <span class="trace-ico ${st}">${ico}</span>
      <div class="trace-info">
        <div class="trace-title">用户：${esc(m.query) || '（空提问）'}</div>
        <div class="trace-sub">${sub}${m.error ? ` · ⚠ ${esc(trunc(m.error, 80))}` : ''}</div>
      </div>
      <div class="trace-metrics">
        <span class="dur">${fmtMs(m.elapsed_time)}</span>
        <span class="tok">${fmt(m.total_tokens)} tok</span>
      </div>
    </div>`;
  }).join('') || '<div class="empty-json">该会话没有消息</div>';
  // 点击消息展开完整提问/回复
  box.querySelectorAll('.trace-node').forEach((row) => {
    row.onclick = () => {
      const m = state.chatTrace.find((x) => x.id === row.dataset.id);
      if (!m) return;
      let io = row.querySelector('.trace-io');
      const show = !io || io.classList.contains('hidden');
      if (!io) {
        io = el('div', 'trace-io');
        io.innerHTML = `
          <div class="pane-label">用户输入</div>
          ${jsonPane(m.query, '无')}
          <div class="pane-label">助手输出</div>
          ${jsonPane(m.answer, '无')}
          ${m.error ? `<div class="err">${esc(m.error)}</div>` : ''}`;
        row.appendChild(io);
      }
      io.classList.toggle('hidden', !show);
    };
  });
}

function setModalTab(name) {
  $('#modalTabs').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll('#detailModal .pane').forEach((p) => p.classList.toggle('on', p.dataset.tab === name));
}

function closeModal() {
  $('#detailModal').classList.add('hidden');
}

$('#modalTabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (b) setModalTab(b.dataset.tab);
});
$('#modalClose').onclick = closeModal;
$('#modalRunPicker').onchange = (e) => loadModalRun(e.target.value);
$('#detailModal').addEventListener('click', (e) => {
  if (e.target === $('#detailModal')) closeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});

/* ---------- wiring ---------- */
$('#runFilter').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-f]');
  if (!btn || btn.dataset.f === state.runFilter) return;
  state.runFilter = btn.dataset.f;
  resetPaging();
  await loadPage(0);
});

$('#viewSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-view]');
  if (!btn) return;
  setView(Number(btn.dataset.view));
});

function setView(v) {
  state.view = v;
  $('#viewSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.view) === v));
  $('#view1').classList.toggle('hidden', v !== 1);
  $('#view2').classList.toggle('hidden', v !== 2);
  $('#view3').classList.toggle('hidden', v !== 3);
  paintHeader();
  if (v === 2) renderInsights();
  if (v === 3) renderErrors();
}

$('#cloudSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-v]');
  if (!btn) return;
  state.cloudView = btn.dataset.v;
  $('#cloudSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
  if (state.insCache) paintCloud(state.insCache.data);
});

$('#dslMetric').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-m]');
  if (!btn) return;
  state.dslMetric = btn.dataset.m;
  $('#dslMetric').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
  if (state.insCache) paintDsl(state.insCache.data);
});

$('#rangeSeg').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  state.days = Number(btn.dataset.days);
  $('#rangeSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
  if (state.view === 3) renderErrors();
  await loadApp();
});

$('#appSearch').addEventListener('input', (e) => {
  state.appSearch = e.target.value.trim();
  renderApps();
});
$('#appHideZero').addEventListener('change', (e) => {
  state.hideZero = e.target.checked;
  saveAppSel();
  renderApps();
});
$('#appManageBtn').addEventListener('click', () => {
  state.managing = !state.managing;
  renderApps();
});

$('#syncBtn').addEventListener('click', async () => {
  const btn = $('#syncBtn');
  if (btn.disabled) return;
  if (!state.watched.length) {
    alert('请先点侧边栏「管理」勾选要看的工作流，再同步（同步只拉选中的应用日志，更快）');
    return;
  }
  try {
    const r = await fetch(`/api/sync?days=${state.days}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appIds: state.watched }),
    });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (body.error) alert(body.error); // 同步已在运行中 → 轮询会自动接管
      else alert(`同步失败 HTTP ${r.status}`);
      return;
    }
    startSyncPolling(3000); // 加速轮询，完成后自动刷新并恢复
  } catch {
    alert('同步请求失败，请检查服务是否运行');
  }
});

/** 全局轮询：同步中 → 按钮置灰；同步完成且 lastSync 变化 → 刷新应用列表和当前视图 */
let syncTimer = null;
async function refreshIfSynced() {
  const b = await get('/api/bootstrap').catch(() => null);
  if (!b) return;
  const btn = $('#syncBtn');
  if (b.syncing) {
    btn.disabled = true;
    btn.textContent = '同步中…';
    return;
  }
  if (b.lastSync !== state.lastSeenSync) {
    state.lastSeenSync = b.lastSync;
    state.apps = b.apps;
    $('#lastSync').textContent = b.lastSync ? fmtTime(b.lastSync) : '—';
    renderApps();
    await loadApp();
    if (state.view === 3) renderErrors();
  }
  btn.disabled = false;
  btn.textContent = '同步';
  startSyncPolling(10000); // 空闲恢复慢轮询
}
function startSyncPolling(interval) {
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = setInterval(refreshIfSynced, interval);
}

async function boot() {
  const b = await get('/api/bootstrap');
  state.apps = b.apps;
  state.lastSeenSync = b.lastSync || null;
  const sel = loadAppSel();
  state.watched = sel.watched;
  state.hideZero = sel.hideZero;
  $('#appHideZero').checked = state.hideZero;
  $('#sourceName').textContent = b.source.replace(/^https?:\/\//, '');
  $('#lastSync').textContent = b.lastSync ? fmtTime(b.lastSync) : '—';
  renderApps();
  startSyncPolling(10000);

  const q = new URLSearchParams(location.search);
  const wantLimit = Number(q.get('limit'));
  if (Number.isFinite(wantLimit) && wantLimit >= 1 && wantLimit <= 200) state.pageSize = Math.floor(wantLimit);
  const wantFilter = q.get('filter');
  if (wantFilter === 'failed' || wantFilter === 'succeeded') state.runFilter = wantFilter;

  const wantApp = q.get('app') || state.watched[0] || state.apps[0]?.id;
  if (wantApp) await selectApp(wantApp);

  // 深链：?app=<id>&run=<runId> 直接打开某次运行的日志详情
  const runId = q.get('run');
  if (runId) await openRunModal(runId);
}

boot().catch((e) => {
  document.body.innerHTML = `<pre style="padding:24px;color:#f85149">加载失败：${esc(e.message)}</pre>`;
});
