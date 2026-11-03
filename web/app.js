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
  ioStatsCache: null,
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

/* ---------- 看板2：输入/输出统计 ---------- */
const trunc = (v, n = 120) => {
  if (v == null) return '';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n)}…` : s;
};

async function renderIoStats() {
  const appId = state.appId;
  if (!appId) {
    $('#ioKpis').innerHTML = '<div class="empty-json">请先在左侧选择一个应用</div>';
    $('#ioInputs').innerHTML = '';
    $('#ioOutputs').innerHTML = '';
    $('#ioNote').textContent = '';
    return;
  }
  const key = `${appId}:${state.days}`;
  if (state.ioStatsCache?.key === key) { paintIoStats(state.ioStatsCache.stats, state.ioStatsCache.partial); return; }
  $('#ioKpis').innerHTML = '<div class="kpi"><div class="label">统计中…</div><div class="value small">首次统计需回填运行输入/输出，请稍候</div></div>';
  $('#ioInputs').innerHTML = '<div class="empty-json">统计中…</div>';
  $('#ioOutputs').innerHTML = '<div class="empty-json">统计中…</div>';
  $('#ioNote').textContent = '';
  try {
    const r = await get(`/api/apps/${appId}/io-stats?days=${state.days}`);
    if (state.appId !== appId || state.view !== 2) return; // 等待期间已切换，丢弃结果
    state.ioStatsCache = { key, stats: r.stats, partial: r.partial };
    paintIoStats(r.stats, r.partial);
  } catch {
    $('#ioKpis').innerHTML = '<div class="empty-json">统计失败，请稍后重试</div>';
    $('#ioInputs').innerHTML = '';
    $('#ioOutputs').innerHTML = '';
  }
}

function paintIoStats(s, partial) {
  if (!s) return;
  const n = s.total || 0;
  const inRate = n ? Math.round(((s.withInput || 0) / n) * 100) : 0;
  const outRate = n ? Math.round(((s.withOutput || 0) / n) * 100) : 0;
  const inKeys = Object.keys(s.inputs || {}).length;
  const outKeys = Object.keys(s.outputs || {}).length;
  const cards = [
    { label: '运行总数', value: fmt(n), sub: `近 ${state.days} 天` },
    { label: '有输入数据', value: `${inRate}%`, sub: `${fmt(s.withInput || 0)} / ${fmt(n)} 条运行`, cls: inRate >= 90 ? 'ok' : inRate < 50 ? 'bad' : '' },
    { label: '有输出数据', value: `${outRate}%`, sub: `${fmt(s.withOutput || 0)} / ${fmt(n)} 条运行`, cls: outRate >= 90 ? 'ok' : outRate < 50 ? 'bad' : '' },
    { label: '统计字段', value: `${inKeys} 入 · ${outKeys} 出`, sub: '输入键 · 输出键' },
  ];
  $('#ioKpis').innerHTML = '';
  for (const c of cards) {
    $('#ioKpis').appendChild(el('div', 'kpi', `
      <div class="label">${c.label}</div>
      <div class="value ${c.cls || ''}">${c.value}</div>
      <div class="sub">${c.sub}</div>`));
  }
  $('#ioInputMeta').textContent = inKeys ? `${fmt(s.withInput)} 条运行 · ${inKeys} 个字段` : '';
  $('#ioOutputMeta').textContent = outKeys ? `${fmt(s.withOutput)} 条运行 · ${outKeys} 个字段` : '';
  $('#ioInputs').innerHTML = renderIoKeys(s.inputs, true);
  $('#ioOutputs').innerHTML = renderIoKeys(s.outputs, false);
  const note = [];
  if (partial) note.push('运行较多，本次仅回填了最近 300 条；同步或切换时间范围后可继续回填更多。');
  if (s.analyzed != null && s.analyzed < Math.max(s.withInput || 0, s.withOutput || 0)) note.push(`字段统计基于最近 ${fmt(s.analyzed)} 条已回填的运行。`);
  $('#ioNote').textContent = note.join(' ');
}

/** 输入：展示高频值条形排行；输出：展示最近样本 */
function renderIoKeys(keys, isInput) {
  const entries = Object.entries(keys || {});
  if (!entries.length) {
    return '<div class="empty-json">暂无数据：该时间范围内还没有回填过输入/输出，打开本看板会自动回填。</div>';
  }
  return entries.map(([k, st]) => {
    const rows = isInput
      ? (() => {
          const maxC = Math.max(...(st.top || []).map((x) => x.n), 1);
          return (st.top || []).map(({ v, n: c }) => `
            <div class="io-row" title="${esc(trunc(v))}">
              <span class="io-bar-label">${esc(trunc(v, 60)) || '（空值）'}</span>
              <span class="io-bar"><i style="width:${Math.round((c / maxC) * 100)}%"></i></span>
              <span class="io-cnt">×${fmt(c)}</span>
            </div>`).join('') || '<div class="empty-json">没有可统计的值</div>';
        })()
      : (st.samples || []).map(({ v }) => `
          <div class="io-sample" title="${esc(trunc(v))}">${esc(trunc(v, 140)) || '（空值）'}</div>`).join('')
        || '<div class="empty-json">没有可统计的值</div>';
    return `
      <div class="io-key">
        <div class="io-key-head">
          <span class="io-key-name mono">${esc(k)}</span>
          <span class="io-key-meta">${fmt(st.count)} 次 · 去重 ${fmt(st.unique)} · 平均 ${fmt(st.avgLen)} 字</span>
        </div>
        <div class="io-top">${rows}</div>
      </div>`;
  }).join('');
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
  state.summary = await get(`/api/apps/${id}/summary?days=${state.days}`);
  renderKpis();
  renderChart();
  resetPaging();
  await loadPage(0);
  // 看板2 统计依赖刚回填的数据：换应用/换时间范围/同步完成后作废旧缓存
  state.ioStatsCache = null;
  if (state.view === 2) renderIoStats();
}

/* ---------- log detail modal ---------- */
async function openRunModal(runId) {
  $('#detailModal').classList.remove('hidden');
  await loadModalRun(runId);
}

async function loadModalRun(runId) {
  const data = await get(`/api/runs/${runId}/nodes?appId=${state.appId}`);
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

  $('#modalRunPicker').innerHTML = state.runs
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
  state.view = Number(btn.dataset.view);
  $('#viewSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
  $('#view1').classList.toggle('hidden', state.view !== 1);
  $('#view2').classList.toggle('hidden', state.view !== 2);
  if (state.view === 2) renderIoStats();
});

$('#rangeSeg').addEventListener('click', async (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  state.days = Number(btn.dataset.days);
  $('#rangeSeg').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === btn));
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
