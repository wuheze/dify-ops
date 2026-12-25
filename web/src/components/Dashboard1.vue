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
    { label: '成功率', value: total ? `${((k.ok / total) * 100).toFixed(1)}%` : '—', sub: `${fmt(k.failed)} 次失败`, cls: !total ? '' : (k.ok / total) >= 0.9 ? 'ok' : (k.ok / total) >= 0.8 ? 'warn' : 'bad' },
  ];
});

// ---- 图表（ECharts） ----
import * as echarts from 'echarts';
const chartDiv = ref(null);
let echartsInstance = null;
const daily = computed(() => state.summary?.daily || []);

function renderChart() {
  if (!chartDiv.value || !daily.value.length) return;
  if (!echartsInstance) {
    echartsInstance = echarts.init(chartDiv.value, state.theme === 'light' ? undefined : 'dark');
  }
  const data = daily.value;
  echartsInstance.setOption({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross', crossStyle: { color: '#555' } },
      backgroundColor: 'rgba(13,17,23,.95)',
      borderColor: 'rgba(55,214,192,.3)',
      textStyle: { color: '#e6edf3', fontSize: 12 },
      formatter: (params) => {
        const d = data[params[0]?.dataIndex];
        if (!d) return '';
        return `<b>${d.date}</b><br/>` +
          `<span style="color:#37d6c0">●</span> 运行 <b>${fmt(d.runs)}</b> 次` +
          (d.failed ? ` <span style="color:#f85149">（失败 ${fmt(d.failed)}）</span>` : '') + `<br/>` +
          `<span style="color:#6ea8fe">●</span> Token <b>${fmtTokens(d.tokens)}</b>`;
      },
    },
    grid: { left: 70, right: 80, top: 50, bottom: 40, containLabel: true },
    xAxis: {
      type: 'category',
      data: data.map((d) => d.date.slice(5)),
      axisLine: { lineStyle: { color: 'rgba(139,152,168,.3)' } },
      axisLabel: { color: '#8b98a8', fontSize: 11 },
      axisTick: { show: false },
    },
    yAxis: [
      {
        type: 'value',
        name: '运行次数',
        nameTextStyle: { color: '#37d6c0', fontSize: 11 },
        axisLabel: { color: '#8b98a8', fontSize: 10, formatter: (v) => v >= 1000 ? `${(v / 1000).toFixed(0)}K` : v },
        splitLine: { lineStyle: { color: 'rgba(139,152,168,.08)' } },
      },
      {
        type: 'value',
        name: 'Token',
        nameTextStyle: { color: '#6ea8fe', fontSize: 11 },
        axisLabel: { color: '#8b98a8', fontSize: 10, formatter: (v) => v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(0)}K` : v },
        splitLine: { show: false },
      },
    ],
    series: [
      {
        name: '运行次数',
        type: 'bar',
        barMaxWidth: 28,
        itemStyle: {
          borderRadius: [4, 4, 0, 0],
          color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
            { offset: 0, color: 'rgba(55,214,192,.7)' },
            { offset: 1, color: 'rgba(55,214,192,.1)' },
          ]),
        },
        emphasis: {
          itemStyle: { color: 'rgba(55,214,192,.9)' },
        },
        data: data.map((d) => d.runs),
      },
      {
        name: 'Token',
        type: 'line',
        yAxisIndex: 1,
        smooth: true,
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { color: '#6ea8fe', width: 2 },
        itemStyle: { color: '#6ea8fe', borderColor: 'rgba(110,168,254,.3)', borderWidth: 3 },
        emphasis: { itemStyle: { color: '#6ea8fe', borderColor: 'rgba(110,168,254,.6)', borderWidth: 5 } },
        data: data.map((d) => d.tokens),
      },
    ],
  }, { notMerge: true });
  // 确保画布渲染（ECharts 有时需要 resize 触发重绘）
  echartsInstance.resize();
}

watch(daily, () => requestAnimationFrame(renderChart));
watch(() => state.theme, () => {
  echartsInstance?.dispose();
  echartsInstance = null;
  renderChart();
});
onMounted(() => {
  renderChart();
  const ro = new ResizeObserver(() => echartsInstance?.resize());
  ro.observe(chartDiv.value);
});
onUnmounted(() => {
  echartsInstance?.dispose();
  echartsInstance = null;
});

// 监听 state.runs 变化（App.vue 的 loadAppData / Dashboard1 的 loadRuns 都会更新），有缺失 IO 就回填
// 不监听 appId（appId 变化时 runs 还没加载完，触发太早）
const enrichAttempted = new Set();
watch(() => state.runs, () => {
  if (enriching.value) return;
  const missing = state.runs.filter((r) => r.inputs == null && r.outputs == null && !enrichAttempted.has(r.id));
  if (missing.length > 0) {
    missing.forEach((r) => enrichAttempted.add(r.id));
    backfillIo();
  }
}, { immediate: true });

// ---- 运行表格 ----
let searchTimer = null;
function onRunSearch(e) {
  state.runQuery = e.target.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadRuns(1), 600);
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
  // 回填缺失的输入输出（app-logs 不带 IO，需调 enrich 拉节点数据）
  backfillIo();
}

/** 找到当前页没有输入输出的运行，批量调 enrich 补全（逐条更新） */
const enriching = ref(false);
async function backfillIo() {
  const missing = state.runs.filter((r) => r.inputs == null && r.outputs == null).map((r) => r.id);
  if (!missing.length) return;
  enriching.value = true;
  try {
    const { ok, data: b } = await api.enrichRuns(state.appId, missing.slice(0, 50));
    if (ok && b?.results) {
      const ioMap = new Map(b.results.map((x) => [x.id, x]));
      state.runs = state.runs.map((r) => {
        const e = ioMap.get(r.id);
        if (!e || !e.ok) return r;
        return { ...r, inputs: e.inputs, outputs: e.outputs };
      });
    }
  } catch { /* 网络失败不阻塞展示 */ }
  enriching.value = false;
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
      <div class="chart" ref="chartDiv" style="height:340px;width:100%" />
    </section>

    <section class="card runs-card">
      <div class="card-head">
        <div class="runs-head-left">
          <h3>最近运行</h3>
          <span class="muted small">近 {{ state.days }} 天 · {{ fmt(state.total) }} 条</span>
        </div>
        <div class="runs-head-right">
          <input :value="state.runQuery" class="runs-search" type="search" placeholder="搜索输入 / 输出 / 节点内容…" @input="onRunSearch" />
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
