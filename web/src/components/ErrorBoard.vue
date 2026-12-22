<script setup>
// 错误看板：失败趋势图 + 按应用统计 + 错误分组 + 同步记录
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtTime, fmtDate, fmtMs, fmtTokens } from '../utils.js';
import * as echarts from 'echarts';

const data = ref(null);
const loading = ref(false);
const trendRef = ref(null);
let trendChart = null;

async function load() {
  loading.value = true;
  try {
    data.value = await api.errors(state.days, { status: state.errStatus, app: state.errApp, date: state.errDate });
  } catch { data.value = null; }
  loading.value = false;
  requestAnimationFrame(renderTrend2);
}

function renderTrend2() {
  if (!trendRef.value || !data.value?.daily?.length) return;
  if (!trendChart) trendChart = echarts.init(trendRef.value, 'dark');
  const daily = data.value.daily;
  trendChart.setOption({
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis' },
    grid: { left: 50, right: 30, top: 20, bottom: 30, containLabel: true },
    xAxis: {
      type: 'category',
      data: daily.map((d) => d.date.slice(5)),
      axisLabel: { color: '#8b98a8', fontSize: 11 },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: '#8b98a8', fontSize: 10 },
      splitLine: { lineStyle: { color: 'rgba(139,152,168,.08)' } },
    },
    series: [
      {
        name: '总运行',
        type: 'bar',
        barMaxWidth: 20,
        itemStyle: { borderRadius: [3, 3, 0, 0], color: 'rgba(55,214,192,.4)' },
        data: daily.map((d) => d.total),
      },
      {
        name: '失败',
        type: 'line',
        smooth: true,
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { color: '#f85149', width: 2 },
        itemStyle: { color: '#f85149' },
        data: daily.map((d) => d.failed),
      },
    ],
  }, { notMerge: true });
}

watch(() => [state.days, state.errStatus, state.errApp, state.errDate], load);
onMounted(() => {
  load();
  const ro = new ResizeObserver(() => trendChart?.resize());
  if (trendRef.value) ro.observe(trendRef.value);
});
onUnmounted(() => { trendChart?.dispose(); trendChart = null; });

const kpi = computed(() => {
  const k = data.value?.kpi || {};
  return [
    { label: '总运行', value: fmt(k.runs), sub: `失败 ${fmt(k.failed)}` },
    { label: '失败率', value: k.failRate != null ? `${(k.failRate * 100).toFixed(1)}%` : '—', sub: `涉及 ${fmt(k.apps)} 个应用`, cls: k.failed ? 'bad' : 'ok' },
    { label: '错误分组', value: fmt(k.groups), sub: `未处理 ${fmt(k.open)}` },
    { label: '近 24h', value: fmt(k.recent24h), sub: '新增失败' },
  ];
});

const topApps = computed(() => {
  const apps = (data.value?.byApp || []).filter((a) => a.failed > 0).slice(0, 15);
  return apps;
});

function setStatus(s) { state.errStatus = s; }
async function resolveGroup(g) {
  await api.setErrorState(g.appId, g.sig, 'resolved');
  load();
}

/** 打开单条失败运行的详情弹窗（含节点轨迹） */
function openRunDetail(g, s) {
  state.runModal = {
    appId: g.appId,
    runId: s.id,
    run: {
      id: s.id,
      created_at: s.created_at,
      status: 'failed',
      total_tokens: s.total_tokens,
      elapsed_time: s.elapsed_time,
      error: s.error,
      conversation_id: null,
      triggered_from: null,
    },
    nodes: [],
    chatTrace: null,
  };
}

// ---- 筛选 ----
function filterByApp(a) {
  state.errApp = state.errApp === a.app_id ? '' : a.app_id;
}
const filterAppName = computed(() => {
  if (!state.errApp) return '';
  const a = (data.value?.byApp || []).find((x) => x.app_id === state.errApp);
  return a?.app_name || state.errApp;
});

// 趋势图点击日期筛选
function renderTrend() {
  if (!trendRef.value || !data.value?.daily?.length) return;
  if (!trendChart) trendChart = echarts.init(trendRef.value, 'dark');
  const daily = data.value.daily;
  trendChart.setOption({
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis' },
    grid: { left: 50, right: 30, top: 20, bottom: 30, containLabel: true },
    xAxis: {
      type: 'category',
      data: daily.map((d) => d.date.slice(5)),
      axisLabel: { color: '#8b98a8', fontSize: 11 },
      axisTick: { show: false },
    },
    yAxis: {
      type: 'value',
      axisLabel: { color: '#8b98a8', fontSize: 10 },
      splitLine: { lineStyle: { color: 'rgba(139,152,168,.08)' } },
    },
    series: [
      {
        name: '总运行',
        type: 'bar',
        barMaxWidth: 20,
        itemStyle: { borderRadius: [3, 3, 0, 0], color: 'rgba(55,214,192,.4)' },
        data: daily.map((d) => d.total),
      },
      {
        name: '失败',
        type: 'line',
        smooth: true,
        symbol: 'circle',
        symbolSize: 5,
        lineStyle: { color: '#f85149', width: 2 },
        itemStyle: { color: '#f85149' },
        data: daily.map((d) => d.failed),
      },
    ],
  }, { notMerge: true });
  trendChart.resize();

  trendChart.off('click');
  trendChart.on('click', (params) => {
    const d = daily[params.dataIndex];
    if (d) {
      state.errDate = state.errDate === d.date ? '' : d.date;
    }
  });
}
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:40px;text-align:center">加载中…</div>
    <template v-else-if="data">
      <section class="kpis">
        <div v-for="k in kpi" :key="k.label" class="kpi">
          <div class="label">{{ k.label }}</div>
          <div class="value" :class="k.cls || ''">{{ k.value }}</div>
          <div class="sub">{{ k.sub }}</div>
        </div>
      </section>

      <!-- 趋势图 + 按应用统计（同一行，都可点击筛选错误） -->
      <div class="two-col">
        <section class="card">
          <div class="card-head">
            <h3>运行与失败趋势</h3>
            <div class="legend">
              <span v-if="state.errDate" class="filter-tag">
                {{ state.errDate }} <button class="ghost mini" @click="state.errDate = ''">✕</button>
              </span>
              <span><i class="dot bar" />总</span>
              <span><i class="dot line-red" />失败</span>
            </div>
          </div>
          <div ref="trendRef" style="height:220px;width:100%" />
          <div class="muted small" style="text-align:center;margin-top:2px">点击柱子按日期筛选</div>
        </section>

        <section v-if="topApps.length" class="card">
          <div class="card-head">
            <h3>按应用统计</h3>
            <span v-if="state.errApp" class="filter-tag">
              {{ filterAppName }} <button class="ghost mini" @click="state.errApp = ''">✕</button>
            </span>
          </div>
          <div class="table-wrap" style="max-height:242px;overflow-y:auto">
            <table class="err-table">
              <thead><tr><th>应用</th><th>总</th><th>失败</th><th>率</th><th></th></tr></thead>
              <tbody>
                <tr
                  v-for="a in topApps"
                  :key="a.app_id"
                  :class="['app-filter-row', { active: state.errApp === a.app_id }]"
                  @click="filterByApp(a)"
                >
                  <td style="max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><b>{{ a.app_name }}</b></td>
                  <td>{{ fmt(a.total) }}</td>
                  <td class="bad-ink"><b>{{ fmt(a.failed) }}</b></td>
                  <td>{{ (a.rate * 100).toFixed(1) }}%</td>
                  <td>
                    <div class="rate-bar">
                      <div :class="['rate-fill', a.rate > 0.3 ? 'high' : a.rate > 0.1 ? 'mid' : '']" :style="{ width: `${Math.min(a.rate * 100, 100)}%` }" />
                    </div>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="muted small" style="text-align:center;margin-top:2px">点击行按应用筛选</div>
        </section>
      </div>

      <!-- 错误分组 -->
      <section class="card">
        <div class="card-head">
          <div class="runs-head-left">
            <h3>错误分组</h3>
            <span class="muted small">
              {{ fmt((data?.groups || []).length) }} 组
              <template v-if="state.errApp">· 按「{{ filterAppName }}」筛选</template>
              <template v-if="state.errDate">· 按 {{ state.errDate }} 筛选</template>
            </span>
          </div>
          <div class="runs-head-right">
            <span v-if="state.errApp || state.errDate" class="filter-tag">
              <button class="ghost mini" @click="state.errApp = ''; state.errDate = ''">清除筛选</button>
            </span>
            <div class="seg small">
              <button v-for="s in ['open', 'resolved', 'all']" :key="s" :class="{ on: state.errStatus === s }" @click="setStatus(s)">
                {{ s === 'open' ? '未处理' : s === 'resolved' ? '已处理' : '全部' }}
              </button>
            </div>
          </div>
        </div>
        <div class="table-wrap" style="max-height:480px;overflow-y:auto">
          <table class="err-table">
            <thead><tr><th>工作流</th><th>节点</th><th>错误</th><th>次数</th><th>最近</th><th>状态</th><th></th></tr></thead>
            <tbody>
              <tr v-if="!(data?.groups || []).length">
                <td colspan="7" class="muted" style="text-align:center;padding:24px">当前没有{{ state.errStatus === 'open' ? '未处理' : '' }}错误</td>
              </tr>
              <template v-for="(g, i) in (data?.groups || []).slice(0, 100)" :key="i">
                <tr class="err-row" :class="{ on: state.errOpen === i }" @click="state.errOpen = state.errOpen === i ? null : i">
                  <td><b>{{ g.appName }}</b></td>
                  <td>
                    <template v-if="g.nodeTitle || g.nodeType">
                      <span class="cat-pill">{{ g.nodeType || '—' }}</span>
                      <span class="small">{{ g.nodeTitle || '—' }}</span>
                    </template>
                    <span v-else class="muted small">运行级</span>
                  </td>
                  <td>
                    <div class="err-msg">
                      <span class="cat-pill">{{ g.category || 'other' }}</span>
                      <div class="muted small" style="margin-top:2px">{{ (g.message || '').slice(0, 80) }}{{ (g.message || '').length > 80 ? '…' : '' }}</div>
                    </div>
                  </td>
                  <td>{{ fmt(g.count) }}</td>
                  <td class="muted small">{{ fmtTime(g.lastSeen) }}</td>
                  <td><span :class="['pill', g.status === 'resolved' ? 'ok' : g.status === 'reopened' ? 'warn' : 'bad']">{{ g.status === 'resolved' ? '已处理' : g.status === 'reopened' ? '复发' : '未处理' }}</span></td>
                  <td><button v-if="g.status !== 'resolved'" class="ghost mini" @click.stop="resolveGroup(g)">已处理</button></td>
                </tr>
                <tr v-if="state.errOpen === i" class="err-detail">
                  <td colspan="7">
                    <div class="detail-box">
                      <div class="detail-row"><span class="muted small">错误原文：</span><pre class="mono small" style="white-space:pre-wrap;margin:4px 0">{{ g.message }}</pre></div>
                      <div v-if="g.advice" class="detail-row"><span class="muted small">建议：</span><span class="small">{{ g.advice }}</span></div>
                      <div class="detail-row"><span class="muted small">首次出现：</span><span class="small">{{ fmtTime(g.firstSeen) }}</span> <span class="muted small">· 近 24h {{ fmt(g.last24h) }} 次</span></div>
                    </div>
                    <!-- 失败日志列表（可下钻查看节点） -->
                    <div class="samples-list">
                      <div class="samples-head muted small">失败日志（{{ g.count }} 条，展示前 {{ (g.samples || []).length }} 条，点击查看节点详情）</div>
                      <div v-for="(s, si) in (g.samples || [])" :key="si" class="sample-row" @click="openRunDetail(g, s)">
                        <span class="muted small" style="flex-shrink:0">{{ fmtTime(s.created_at) }}</span>
                        <span class="mono small bad-ink" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ (s.error || '').slice(0, 80) }}{{ (s.error || '').length > 80 ? '…' : '' }}</span>
                        <span class="muted small" style="flex-shrink:0">{{ fmtTokens(s.total_tokens) }}</span>
                        <span class="muted small" style="flex-shrink:0">{{ fmtMs(s.elapsed_time) }}</span>
                        <button class="ghost mini" style="flex-shrink:0" @click.stop="openRunDetail(g, s)">详情</button>
                      </div>
                      <div v-if="g.count > (g.samples || []).length" class="muted small" style="padding:6px 0;text-align:center">
                        还有 {{ fmt(g.count - (g.samples || []).length) }} 条未展示
                      </div>
                    </div>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 同步记录 -->
      <section class="card">
        <div class="card-head">
          <h3>同步记录</h3>
          <span class="muted small">最近 {{ (data?.syncLogs || []).length }} 次</span>
        </div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>时间</th><th>触发</th><th>状态</th><th>应用</th><th>运行</th><th>新增失败</th><th>错误</th></tr></thead>
            <tbody>
              <tr v-for="log in (data?.syncLogs || [])" :key="log.id" style="cursor:default">
                <td class="muted small">{{ fmtTime(log.started_at) }}</td>
                <td><span class="cat-pill">{{ log.trigger }}</span></td>
                <td><span :class="['pill', log.status === 'ok' ? 'ok' : log.status === 'running' ? 'warn' : 'bad']">{{ log.status }}</span></td>
                <td>{{ fmt(log.apps) }}</td>
                <td>{{ fmt(log.runs) }}</td>
                <td>{{ fmt(log.new_failed) }}</td>
                <td class="muted small">{{ log.error || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </template>
    <div v-else class="muted" style="padding:40px;text-align:center">加载失败，请稍后重试</div>
  </div>
</template>

<style scoped>
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 16px; }
@media (max-width: 1000px) { .two-col { grid-template-columns: 1fr; } }
.rate-bar { width: 60px; height: 5px; background: var(--panel-2); border-radius: 3px; overflow: hidden; display: inline-block; vertical-align: middle; }
.rate-fill { height: 100%; background: var(--ok); border-radius: 3px; }
.rate-fill.mid { background: var(--warn); }
.rate-fill.high { background: var(--bad); }
.detail-box { padding: 8px 12px; background: var(--panel-2); border-radius: 8px; margin: 4px 0; }
.detail-row { margin: 4px 0; }
.dot.line-red { background: #f85149; border-radius: 50%; }
.filter-tag {
  display: inline-flex; align-items: center; gap: 4px;
  background: var(--accent-dim); border: 1px solid var(--accent-dim); color: var(--accent);
  padding: 1px 8px; border-radius: 999px; font-size: 10px;
}
.app-filter-row { cursor: pointer; }
.app-filter-row:hover { background: var(--bg-row-hover); }
.app-filter-row.active { background: var(--accent-dim); }
.samples-list { margin-top: 8px; border-top: 1px dashed var(--line); padding-top: 6px; }
.samples-head { margin-bottom: 6px; }
.sample-row {
  display: flex; align-items: center; gap: 10px;
  padding: 4px 8px; margin: 2px 0; border-radius: 6px;
  cursor: pointer; font-size: 11.5px;
}
.sample-row:hover { background: var(--bg-row-hover); }
</style>
