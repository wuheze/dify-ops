<script setup>
import { computed, watch, ref, onMounted, onUnmounted } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtMs, fmtTokens, fmtPrice, esc, shortJson, RANGE_LABEL, MODE_LABEL, fmtTime, trunc } from '../utils.js';

// ---- KPI ----
const kpi = computed(() => {
  const k = state.summary?.kpi || {};
  const total = k.runs || 0;
  return [
    { label: '运行次数', value: fmt(k.runs), sub: `成功 ${fmt(k.ok)} · 失败 ${fmt(k.failed)}`, cls: k.failed ? 'warn' : '' },
    { label: 'Token 消耗', value: fmtTokens(k.tokens), sub: `约 ${fmtPrice(k.price)}` },
    { label: '平均耗时', value: fmtMs(k.avg_ms), sub: `P95 ${fmtMs(state.summary?.p95)}` },
    { label: '成功率', value: total ? `${((k.ok / total) * 100).toFixed(1)}%` : '—', sub: `${fmt(k.failed)} 次失败`, cls: k.failed ? 'bad' : 'ok' },
  ];
});

// ---- 图表（带悬浮交互） ----
const chartRef = ref(null);
const daily = computed(() => state.summary?.daily || []);
const hoverIdx = ref(-1);
const tooltip = ref(null); // { x, y, date, runs, tokens, failed }
let chartMetrics = null; // 缓存布局参数供 hover 计算

function drawChart() {
  const cv = chartRef.value;
  if (!cv || !daily.value.length) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.parentElement.clientWidth;
  const H = 240;
  cv.width = W * dpr; cv.height = H * dpr;
  cv.style.width = `${W}px`; cv.style.height = `${H}px`;
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);

  const days = daily.value.map((d) => d.date.slice(5));
  const runs = daily.value.map((d) => d.runs);
  const tokens = daily.value.map((d) => d.tokens);
  const failed = daily.value.map((d) => d.failed || 0);
  const maxR = Math.max(...runs, 1);
  const maxT = Math.max(...tokens, 1);
  const pad = { l: 50, r: 56, t: 24, b: 30 };
  const cw = W - pad.l - pad.r;
  const ch = H - pad.t - pad.b;
  const n = days.length;
  const x = (i) => pad.l + (i / Math.max(n - 1, 1)) * cw;
  const bw = Math.min(cw / n * 0.6, 32);

  chartMetrics = { pad, cw, ch, n, x, bw, W, H };

  // 网格（更细腻）
  ctx.strokeStyle = 'rgba(139,152,168,.06)';
  ctx.lineWidth = 1;
  for (let i = 0; i <= 5; i++) {
    const y = pad.t + (i / 5) * ch;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
  }

  // 悬浮高亮背景
  if (hoverIdx.value >= 0 && hoverIdx.value < n) {
    const hx = x(hoverIdx.value);
    ctx.fillStyle = 'rgba(55,214,192,.06)';
    ctx.fillRect(hx - bw / 2 - 4, pad.t, bw + 8, ch);
    // 十字线
    ctx.strokeStyle = 'rgba(55,214,192,.3)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(hx, pad.t); ctx.lineTo(hx, pad.t + ch); ctx.stroke();
    ctx.setLineDash([]);
  }

  // 柱状图（圆角 + 渐变 + 悬浮高亮）
  for (let i = 0; i < n; i++) {
    const h = (runs[i] / maxR) * ch;
    if (h < 1) continue;
    const bx = x(i) - bw / 2;
    const by = pad.t + ch - h;
    const isHover = i === hoverIdx.value;

    // 渐变
    const grad = ctx.createLinearGradient(0, by, 0, pad.t + ch);
    if (isHover) {
      grad.addColorStop(0, 'rgba(55,214,192,.85)');
      grad.addColorStop(1, 'rgba(55,214,192,.15)');
    } else {
      grad.addColorStop(0, 'rgba(55,214,192,.5)');
      grad.addColorStop(1, 'rgba(55,214,192,.05)');
    }
    ctx.fillStyle = grad;

    // 圆角柱（顶部圆角，底部直角）
    const r = Math.min(4, bw / 2, h);
    ctx.beginPath();
    ctx.moveTo(bx, pad.t + ch);
    ctx.lineTo(bx, by + r);
    ctx.quadraticCurveTo(bx, by, bx + r, by);
    ctx.lineTo(bx + bw - r, by);
    ctx.quadraticCurveTo(bx + bw, by, bx + bw, by + r);
    ctx.lineTo(bx + bw, pad.t + ch);
    ctx.closePath();
    ctx.fill();

    // 悬浮时顶部发光
    if (isHover) {
      ctx.fillStyle = 'rgba(55,214,192,.9)';
      ctx.fillRect(bx, by, bw, 2);
    }
  }

  // 失败次数标记（红色小方块在柱顶）
  for (let i = 0; i < n; i++) {
    if (!failed[i]) continue;
    const h = (runs[i] / maxR) * ch;
    if (h < 4) continue;
    ctx.fillStyle = 'rgba(248,81,73,.6)';
    ctx.fillRect(x(i) - bw / 2 + bw * 0.3, pad.t + ch - h - 3, bw * 0.4, 3);
  }

  // 折线（Token）+ 数据点
  ctx.strokeStyle = '#6ea8fe';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  const linePts = [];
  for (let i = 0; i < n; i++) {
    const y = pad.t + ch - (tokens[i] / maxT) * ch * 0.9;
    linePts.push({ x: x(i), y });
    i === 0 ? ctx.moveTo(x(i), y) : ctx.lineTo(x(i), y);
  }
  ctx.stroke();

  // 折线数据点（悬浮时放大）
  for (let i = 0; i < n; i++) {
    const p = linePts[i];
    const isHover = i === hoverIdx.value;
    ctx.beginPath();
    ctx.arc(p.x, p.y, isHover ? 4 : 2, 0, Math.PI * 2);
    ctx.fillStyle = isHover ? '#6ea8fe' : 'rgba(110,168,254,.5)';
    ctx.fill();
    if (isHover) {
      ctx.strokeStyle = 'rgba(110,168,254,.3)';
      ctx.lineWidth = 4;
      ctx.beginPath();
      ctx.arc(p.x, p.y, 6, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Y 轴标签
  ctx.fillStyle = 'rgba(139,152,168,.8)';
  ctx.font = '10px system-ui';
  ctx.textAlign = 'right';
  ctx.fillText(fmtTokens(maxR), pad.l - 8, pad.t + 8);
  ctx.fillText('0', pad.l - 8, pad.t + ch + 4);
  // Y 轴右（Token）
  ctx.textAlign = 'left';
  ctx.fillStyle = 'rgba(110,168,254,.7)';
  ctx.fillText(fmtTokens(maxT), W - pad.r + 6, pad.t + 8);
  ctx.fillStyle = 'rgba(110,168,254,.4)';
  ctx.fillText('Token', W - pad.r + 6, pad.t + 22);

  // X 轴标签
  ctx.fillStyle = 'rgba(139,152,168,.8)';
  ctx.textAlign = 'center';
  const step = Math.ceil(n / 12);
  for (let i = 0; i < n; i += step) {
    const isHover = i === hoverIdx.value;
    if (isHover) { ctx.fillStyle = 'rgba(55,214,192,.9)'; ctx.font = 'bold 10px system-ui'; }
    ctx.fillText(days[i], x(i), H - 10);
    if (isHover) { ctx.fillStyle = 'rgba(139,152,168,.8)'; ctx.font = '10px system-ui'; }
  }

  // 悬浮提示
  if (hoverIdx.value >= 0 && hoverIdx.value < n && tooltip.value) {
    const d = daily.value[hoverIdx.value];
    const lines = [
      `${d.date}`,
      `运行 ${fmt(d.runs)} 次${d.failed ? ` · 失败 ${fmt(d.failed)}` : ''}`,
      `Token ${fmtTokens(d.tokens)}`,
    ];
    ctx.font = '11px system-ui';
    const tw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 16;
    const th = lines.length * 16 + 10;
    let tx = x(hoverIdx.value) - tw / 2;
    tx = Math.max(pad.l, Math.min(W - pad.r - tw, tx));
    const ty = pad.t + 4;

    // 背景
    ctx.fillStyle = 'rgba(13,17,23,.95)';
    ctx.strokeStyle = 'rgba(55,214,192,.3)';
    roundRect(ctx, tx, ty, tw, th, 6);
    ctx.fill();
    ctx.stroke();

    // 文字
    ctx.textAlign = 'left';
    lines.forEach((l, i) => {
      ctx.fillStyle = i === 0 ? '#e6edf3' : i === 1 && d.failed ? '#f85149' : '#8b98a8';
      ctx.fillText(l, tx + 8, ty + 18 + i * 16);
    });
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

function onChartMove(e) {
  if (!chartMetrics || !daily.value.length) return;
  const cv = chartRef.value;
  const rect = cv.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const { pad, cw, n } = chartMetrics;
  if (mx < pad.l - 10 || mx > pad.l + cw + 10) {
    if (hoverIdx.value !== -1) { hoverIdx.value = -1; drawChart(); }
    return;
  }
  const idx = Math.round(((mx - pad.l) / cw) * (n - 1));
  const clamped = Math.max(0, Math.min(n - 1, idx));
  if (clamped !== hoverIdx.value) {
    hoverIdx.value = clamped;
    drawChart();
  }
}

function onChartLeave() {
  if (hoverIdx.value !== -1) {
    hoverIdx.value = -1;
    drawChart();
  }
}

watch(daily, () => requestAnimationFrame(() => { hoverIdx.value = -1; drawChart(); }));
watch(() => state.appId, () => { hoverIdx.value = -1; });
onMounted(() => {
  drawChart();
  window.addEventListener('resize', drawChart);
});
onUnmounted(() => {
  window.removeEventListener('resize', drawChart);
});

// ---- 运行表格 ----
const runSearchInput = ref(state.runQuery);
let searchTimer = null;
function onRunSearch(e) {
  state.runQuery = e.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadRuns(1), 350);
}

async function loadRuns(page = 1) {
  if (!state.appId) return;
  state.page = page;
  const r = await api.runs(state.appId, {
    page, limit: state.pageSize, days: state.days,
    status: state.runFilter !== 'all' ? state.runFilter : null,
    q: state.runQuery,
  });
  state.runs = r.runs.map((row) => ({
    ...row,
    inputs: typeof row.inputs === 'string' ? JSON.parse(row.inputs) : row.inputs,
    outputs: typeof row.outputs === 'string' ? JSON.parse(row.outputs) : row.outputs,
  }));
  state.total = r.total;
}

watch(() => state.runFilter, () => loadRuns(1));
watch(() => state.days, () => loadRuns(1));

const totalPages = computed(() => Math.max(Math.ceil(state.total / state.pageSize), 1));

function setRunFilter(f) { state.runFilter = f; }
function prevPage() { if (state.page > 1) loadRuns(state.page - 1); }
function nextPage() { if (state.page < totalPages.value) loadRuns(state.page + 1); }

function openRun(run) {
  state.runModal = { appId: state.appId, runId: run.id, run, nodes: [], chatTrace: null };
}
</script>

<template>
  <div>
    <section class="kpis">
      <div v-for="k in kpi" :key="k.label" class="kpi">
        <div class="label">{{ k.label }}</div>
        <div class="value" :class="k.cls || ''">{{ k.value }}</div>
        <div class="sub">{{ k.sub }}</div>
      </div>
    </section>

    <section class="card chart-card">
      <div class="card-head">
        <h3>用量与成本</h3>
        <div class="legend">
          <span><i class="dot bar" />运行次数</span>
          <span><i class="dot line" />Token</span>
        </div>
      </div>
      <div class="chart"><canvas ref="chartRef" @mousemove="onChartMove" @mouseleave="onChartLeave" /></div>
    </section>

    <section class="card runs-card">
      <div class="card-head">
        <div class="runs-head-left">
          <h3>最近运行</h3>
          <span class="muted small">近 {{ state.days }} 天 · {{ fmt(state.total) }} 条</span>
        </div>
        <div class="runs-head-right">
          <input class="runs-search" type="search" placeholder="搜索输入 / 输出 / 节点内容…" :value="runSearchInput" @input="onRunSearch" />
          <div class="seg small">
            <button v-for="f in ['all', 'succeeded', 'failed']" :key="f" :class="{ on: state.runFilter === f }" @click="setRunFilter(f)">
              {{ f === 'all' ? '全部' : f === 'succeeded' ? '成功' : '失败' }}
            </button>
          </div>
          <span class="muted small">点任意一行，查看节点执行详情</span>
        </div>
      </div>
      <div class="table-wrap">
        <table class="runs-table">
          <thead>
            <tr><th>时间</th><th>状态</th><th>输入</th><th>输出 / 错误</th><th>Token · 步骤</th><th>耗时</th><th></th></tr>
          </thead>
          <tbody>
            <tr v-if="!state.runs.length">
              <td colspan="7" class="muted" style="text-align:center;padding:24px">
                {{ state.runQuery ? `没有匹配「${state.runQuery}」的运行` : '近 ' + state.days + ' 天没有运行记录' }}
              </td>
            </tr>
            <tr v-for="r in state.runs" :key="r.id" class="run-row" @click="openRun(r)">
              <td class="muted small">{{ fmtTime(r.created_at) }}</td>
              <td>
                <span :class="['pill', r.status === 'succeeded' ? 'ok' : r.status === 'failed' ? 'bad' : 'warn']">
                  {{ RANGE_LABEL[r.status] || r.status }}
                </span>
              </td>
              <td class="mono small" style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ shortJson(r.inputs) }}</td>
              <td class="mono small" style="max-width:260px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">
                <span v-if="r.status === 'failed'" class="bad-ink">{{ shortJson(r.error) }}</span>
                <span v-else>{{ shortJson(r.outputs) }}</span>
              </td>
              <td class="muted small">{{ fmtTokens(r.total_tokens) }} · {{ r.total_steps ?? '—' }}</td>
              <td class="muted small">{{ fmtMs(r.elapsed_time) }}</td>
              <td><button class="ghost mini" @click.stop="openRun(r)">详情</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div v-if="totalPages > 1" class="pager">
        <button class="ghost mini" :disabled="state.page <= 1" @click="prevPage">←</button>
        <span class="pager-info">{{ state.page }} / {{ totalPages }}</span>
        <button class="ghost mini" :disabled="state.page >= totalPages" @click="nextPage">→</button>
      </div>
    </section>
  </div>
</template>
