<script setup>
// Token / 模型用量：按工作流统计 Token 与所使用模型（模型分解基于已缓存的节点日志样本）
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtTokens, fmtPrice } from '../utils.js';
import EChart from './EChart.vue';

const emit = defineEmits(['open-app']);
const data = ref(null);
const loading = ref(false);
const error = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try { data.value = await api.tokens(state.days); }
  catch (e) { data.value = null; error.value = e.message; }
  loading.value = false;
}
watch(() => [state.days, state.activeWorkspaceId], load);
onMounted(load);

const kpi = computed(() => {
  const k = data.value?.kpi || {};
  return [
    { label: '总 Token', value: fmtTokens(k.tokens || 0), sub: `运行 ${fmt(k.runs || 0)} 次` },
    { label: '约费用', value: fmtPrice ? fmtPrice(k.price || 0) : fmt(k.price || 0), sub: '按运行记录估算' },
    { label: '涉及工作流', value: fmt(k.apps || 0), sub: `近 ${state.days} 天有调用` },
    { label: '涉及模型', value: fmt(k.models || 0), sub: '来自节点日志样本' },
  ];
});

const trendOption = computed(() => {
  const arr = data.value?.daily || [];
  if (!arr.length) return null;
  return {
    backgroundColor: 'transparent',
    tooltip: { trigger: 'axis', formatter: (ps) => { const a = arr[ps[0]?.dataIndex]; return a ? `<b>${a.date}</b><br/>Token ${fmtTokens(a.tokens)}<br/>运行 ${fmt(a.runs)} 次` : ''; } },
    grid: { left: 60, right: 20, top: 24, bottom: 30, containLabel: true },
    xAxis: { type: 'category', data: arr.map((a) => a.date.slice(5)), axisLabel: { color: '#8b98a8', fontSize: 10 }, axisLine: { lineStyle: { color: 'rgba(139,152,168,.3)' } } },
    yAxis: { type: 'value', axisLabel: { color: '#8b98a8', fontSize: 10, formatter: (v) => v >= 1e6 ? `${(v / 1e6).toFixed(1)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(0)}K` : v }, splitLine: { lineStyle: { color: 'rgba(139,152,168,.08)' } } },
    series: [{ type: 'line', data: arr.map((a) => a.tokens), smooth: true, symbol: 'circle', symbolSize: 5, lineStyle: { color: '#6ea8fe', width: 2 }, itemStyle: { color: '#6ea8fe' }, areaStyle: { color: 'rgba(110,168,254,.12)' } }],
  };
});

const byApp = computed(() => data.value?.byApp || []);
const byModel = computed(() => data.value?.byModel || []);
const modelSum = computed(() => byModel.value.reduce((s, m) => s + m.tokens, 0));
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:50px;text-align:center"><span class="spin-inline"></span> 正在统计 Token 用量…</div>
    <div v-else-if="error" class="muted" style="padding:40px;text-align:center">加载失败：{{ error }}<br><button class="ghost mini" style="margin-top:10px" @click="load">重试</button></div>
    <div v-else-if="!data" class="muted" style="padding:40px;text-align:center">暂无数据</div>
    <div v-else>
      <section class="kpis">
        <div v-for="k in kpi" :key="k.label" class="kpi">
          <div class="label">{{ k.label }}</div>
          <div class="value">{{ k.value }}</div>
          <div class="sub">{{ k.sub }}</div>
        </div>
      </section>

      <section class="card">
        <div class="card-head"><h3>Token 用量趋势</h3><span class="muted small">近 {{ state.days }} 天</span></div>
        <div v-if="trendOption"><EChart :option="trendOption" height="240px" /></div>
        <div v-else class="muted" style="padding:30px;text-align:center">暂无数据</div>
      </section>

      <section class="card">
        <div class="card-head">
          <div class="runs-head-left"><h3>各工作流 Token 用量</h3><span class="muted small">点击进入该应用 · 按 Token 降序</span></div>
        </div>
        <div class="table-wrap token-app-wrap">
          <table class="err-table">
            <thead><tr><th>工作流</th><th>运行</th><th>Token</th><th>均次 Token</th><th>费用</th><th>主要模型</th></tr></thead>
            <tbody>
              <tr v-for="a in byApp" :key="a.appId" class="err-row" @click="emit('open-app', a.appId)">
                <td><b>{{ a.appName }}</b><div class="muted small">{{ a.mode }}</div></td>
                <td>{{ fmt(a.runs) }}</td>
                <td>{{ fmtTokens(a.tokens) }}</td>
                <td>{{ fmtTokens(a.avgTokens) }}</td>
                <td>{{ fmtPrice ? fmtPrice(a.price) : a.price }}</td>
                <td class="muted small">{{ a.topModel || '—' }}</td>
              </tr>
              <tr v-if="!byApp.length"><td colspan="6" class="muted" style="text-align:center;padding:20px">暂无数据</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <div class="card-head"><h3>模型用量占比</h3><span class="muted small">基于已缓存的节点执行日志样本</span></div>
        <div class="md-list">
          <div v-for="m in byModel" :key="m.model" class="md-item">
            <div class="md-bar" :style="{ width: Math.max(4, (m.tokens / modelSum) * 100) + '%' }"></div>
            <div class="md-row">
              <b>{{ m.model }}</b>
              <span class="muted small">{{ fmtTokens(m.tokens) }} · {{ modelSum ? ((m.tokens / modelSum) * 100).toFixed(1) : 0 }}%</span>
              <span class="md-apps">{{ m.apps }} 个应用</span>
            </div>
          </div>
          <div v-if="!byModel.length" class="muted" style="padding:20px;text-align:center">暂无节点日志，先同步或回填失败运行样本</div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.token-app-wrap { max-height: 470px; overflow-y: auto; }
.token-app-wrap thead th { position: sticky; top: 0; z-index: 1; background: var(--panel); }
.md-list { display: flex; flex-direction: column; gap: 8px; }
.md-item { position: relative; background: var(--panel-2); border-radius: 8px; padding: 8px 10px; overflow: hidden; }
.md-bar { position: absolute; left: 0; top: 0; bottom: 0; background: var(--accent-dim); }
.md-row { position: relative; display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.md-apps { margin-left: auto; font-size: 11px; color: var(--muted); }
.spin-inline { display: inline-block; width: 12px; height: 12px; border: 2px solid var(--accent); border-top-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; margin-right: 6px; vertical-align: middle; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
