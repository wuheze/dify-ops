<script setup>
// 运营总览：影响面 Top / 峰值时段 / 组件不稳定 / 不活跃应用 / 异常类型 —— 每块都指向下一步动作
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtTime } from '../utils.js';
import EChart from './EChart.vue';

const emit = defineEmits(['open-app']);

const data = ref(null);
const loading = ref(false);
const error = ref('');

async function load() {
  loading.value = true;
  error.value = '';
  try {
    data.value = await api.overview(state.days);
  } catch (e) {
    data.value = null;
    error.value = e.message;
  }
  loading.value = false;
}
watch(() => [state.days, state.activeWorkspaceId], load);
onMounted(load);

const kpi = computed(() => {
  const k = data.value?.kpi || {};
  const total = k.runs || 0;
  return [
    { label: '运行总数', value: fmt(total), sub: `失败 ${fmt(k.failed || 0)} 次` },
    { label: '失败率', value: total ? `${((k.failed || 0) / total * 100).toFixed(1)}%` : '—', sub: '整体失败占比', cls: total && (k.failed || 0) / total >= 0.1 ? 'bad' : (k.failed || 0) / total >= 0.05 ? 'warn' : 'ok' },
    { label: '有调用应用', value: `${fmt(k.activeApps || 0)}/${fmt(k.apps || 0)}`, sub: `近 ${state.days} 天` },
    { label: '不活跃应用', value: fmt(k.inactiveApps || 0), sub: '近周期无调用', cls: k.inactiveApps ? 'warn' : '' },
  ];
});

// 峰值时段：柱=运行量，线=失败率
const hourOption = computed(() => {
  const arr = data.value?.hourly || [];
  if (!arr.length) return null;
  return {
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      formatter: (ps) => {
        const a = arr[ps[0]?.dataIndex];
        if (!a) return '';
        return `<b>${String(a.hour).padStart(2, '0')}:00</b><br/>运行 ${fmt(a.runs)} 次<br/>失败 ${fmt(a.failed)} 次（${(a.failRate * 100).toFixed(1)}%）`;
      },
    },
    legend: { data: ['运行量', '失败率'], textStyle: { color: state.theme === 'light' ? '#5b6572' : '#8b98a8' }, right: 10, top: 0 },
    grid: { left: 60, right: 60, top: 36, bottom: 30, containLabel: true },
    xAxis: {
      type: 'category',
      data: arr.map((a) => `${String(a.hour).padStart(2, '0')}`),
      axisLabel: { color: '#8b98a8', fontSize: 10 },
      axisLine: { lineStyle: { color: 'rgba(139,152,168,.3)' } },
    },
    yAxis: [
      { type: 'value', name: '运行量', nameTextStyle: { color: '#37d6c0', fontSize: 10 }, axisLabel: { color: '#8b98a8', fontSize: 10 }, splitLine: { lineStyle: { color: 'rgba(139,152,168,.08)' } } },
      { type: 'value', name: '失败率%', nameTextStyle: { color: '#f85149', fontSize: 10 }, axisLabel: { color: '#8b98a8', fontSize: 10, formatter: (v) => `${Math.round(v * 100)}%` }, splitLine: { show: false } },
    ],
    series: [
      { name: '运行量', type: 'bar', data: arr.map((a) => a.runs), itemStyle: { color: 'rgba(55,214,192,.55)', borderRadius: [3, 3, 0, 0] }, barMaxWidth: 22 },
      { name: '失败率', type: 'line', yAxisIndex: 1, data: arr.map((a) => a.failRate), smooth: true, symbol: 'circle', symbolSize: 5, lineStyle: { color: '#f85149', width: 2 }, itemStyle: { color: '#f85149' } },
    ],
  };
});

const topImpact = computed(() => data.value?.topImpact || []);
const unstable = computed(() => data.value?.unstable || []);
const inactive = computed(() => data.value?.inactive || []);
const errorTypes = computed(() => data.value?.errorTypes || []);
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:50px;text-align:center"><span class="spin-inline"></span> 正在汇总运营数据…</div>
    <div v-else-if="error" class="muted" style="padding:40px;text-align:center">加载失败：{{ error }}<br><button class="ghost mini" style="margin-top:10px" @click="load">重试</button></div>
    <div v-else-if="!data" class="muted" style="padding:40px;text-align:center">暂无数据</div>
    <div v-else>
      <section class="kpis">
        <div v-for="k in kpi" :key="k.label" class="kpi">
          <div class="label">{{ k.label }}</div>
          <div :class="['value', k.cls]">{{ k.value }}</div>
          <div class="sub">{{ k.sub }}</div>
        </div>
      </section>

      <!-- 影响面 Top：先修谁 -->
      <section class="card">
        <div class="card-head">
          <div class="runs-head-left"><h3>待处理 Top（按影响面）</h3><span class="muted small">失败量 × 失败率排序 · 点击进入该应用看板</span></div>
        </div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>应用</th><th>运行</th><th>失败</th><th>失败率</th><th>影响面</th><th>建议动作</th></tr></thead>
            <tbody>
              <tr v-for="a in topImpact" :key="a.appId" class="err-row" @click="emit('open-app', a.appId)">
                <td><b>{{ a.appName }}</b><div class="muted small">{{ a.mode }}</div></td>
                <td>{{ fmt(a.runs) }}</td>
                <td class="bad-ink">{{ fmt(a.failed) }}</td>
                <td><span :class="['pill', a.failRate >= 0.3 ? 'bad' : a.failRate >= 0.1 ? 'warn' : 'ok']">{{ (a.failRate * 100).toFixed(1) }}%</span></td>
                <td>{{ fmt(a.impact) }}</td>
                <td class="muted small">{{ a.advice }}</td>
              </tr>
              <tr v-if="!topImpact.length"><td colspan="6" class="muted" style="text-align:center;padding:20px">暂无失败数据</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <div class="two-col">
        <!-- 峰值时段 -->
        <section class="card">
          <div class="card-head"><h3>访问峰值时段</h3><span class="muted small">按小时 · 决定扩容/限流/错峰</span></div>
          <div v-if="hourOption"><EChart :option="hourOption" height="260px" /></div>
          <div v-else class="muted" style="padding:30px;text-align:center">暂无数据</div>
        </section>

        <!-- 异常类型 -->
        <section class="card">
          <div class="card-head"><h3>异常类型分布</h3><span class="muted small">决定是加资源、限流还是修组件</span></div>
          <div class="et-list">
            <div v-for="t in errorTypes" :key="t.category" class="et-item">
              <div class="et-bar" :style="{ width: Math.max(6, t.share * 100) + '%' }"></div>
              <div class="et-row">
                <b>{{ t.label }}</b><span class="muted small">{{ fmt(t.count) }} 次 · {{ (t.share * 100).toFixed(0) }}%</span>
                <span class="et-advice">{{ t.advice }}</span>
              </div>
              <div v-if="t.topApps && t.topApps.length" class="et-apps">
                <span v-for="a in t.topApps" :key="a.appName" class="et-app">{{ a.appName }} · {{ a.count }}</span>
              </div>
            </div>
            <div v-if="!errorTypes.length" class="muted" style="padding:20px;text-align:center">近期无失败</div>
          </div>
        </section>
      </div>

      <!-- 组件不稳定 -->
      <section class="card">
        <div class="card-head"><h3>组件/节点不稳定排行</h3><span class="muted small">失败次数靠前的节点 · 定位是哪个组件不稳</span></div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>节点</th><th>类型</th><th>执行</th><th>失败</th><th>失败率</th><th>平均耗时</th><th>建议</th></tr></thead>
            <tbody>
              <tr v-for="(n, i) in unstable" :key="i" style="cursor:default">
                <td><b>{{ n.title }}</b></td>
                <td><span class="cat-pill">{{ n.type }}</span></td>
                <td>{{ fmt(n.exec) }}</td>
                <td class="bad-ink">{{ fmt(n.failed) }}</td>
                <td>{{ (n.failRate * 100).toFixed(1) }}%</td>
                <td>{{ n.avgMs }} ms</td>
                <td class="muted small">{{ n.advice }}</td>
              </tr>
              <tr v-if="!unstable.length"><td colspan="7" class="muted" style="text-align:center;padding:20px">暂无已缓存的节点失败数据</td></tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 不活跃应用 -->
      <section class="card">
        <div class="card-head"><h3>不活跃应用（近 {{ state.days }} 天无调用）</h3><span class="muted small">考虑下线 / 合并 / 推广</span></div>
        <div class="inactive-list">
          <span v-for="a in inactive" :key="a.appId" class="inactive-chip" :title="a.lastSeen ? '最后调用 ' + fmtTime(a.lastSeen) : '从未调用'">
            {{ a.appName }}<em>{{ a.lastSeen ? fmtTime(a.lastSeen) : '无调用' }}</em>
          </span>
          <span v-if="!inactive.length" class="muted small">所有应用近期都有调用</span>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.two-col { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
@media (max-width: 1000px) { .two-col { grid-template-columns: 1fr; } }
.et-list { display: flex; flex-direction: column; gap: 8px; }
.et-item { position: relative; background: var(--panel-2); border-radius: 8px; padding: 8px 10px; overflow: hidden; }
.et-bar { position: absolute; left: 0; top: 0; bottom: 0; background: var(--tint-bad, rgba(248,81,73,.12)); }
.et-row { position: relative; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.et-advice { margin-left: auto; font-size: 11px; color: var(--accent); }
.et-apps { position: relative; display: flex; flex-wrap: wrap; gap: 6px; margin-top: 5px; }
.et-app { font-size: 10.5px; color: var(--muted); background: var(--panel); border: 1px solid var(--line); border-radius: 999px; padding: 0 7px; }
.inactive-list { display: flex; flex-wrap: wrap; gap: 8px; }
.inactive-chip { display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px; border: 1px solid var(--line); border-radius: 999px; background: var(--panel-2); font-size: 12px; }
.inactive-chip em { font-style: normal; color: var(--muted); font-size: 11px; }
.spin-inline { display: inline-block; width: 12px; height: 12px; border: 2px solid var(--accent); border-top-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; margin-right: 6px; vertical-align: middle; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
