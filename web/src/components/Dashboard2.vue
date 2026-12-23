<script setup>
// 看板2：输入话题词云 + 输入字段分析 + 优化建议
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtTokens, trunc } from '../utils.js';
import EChart from './EChart.vue';

const data = ref(null);
const loading = ref(false);
const error = ref('');
const selTerm = ref(null);
const selSamples = ref([]);

async function load() {
  if (!state.appId) return;
  loading.value = true;
  error.value = '';
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000); // 90 秒超时，避免大应用卡死
  try {
    const r = await fetch(`/api/apps/${state.appId}/insights?days=${state.days}`, { signal: ctrl.signal });
    if (r.status === 401) { location.replace('/login.html'); return; }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    data.value = await r.json();
  } catch (e) {
    data.value = null;
    error.value = e.name === 'AbortError' ? '分析超时（该应用运行量大，请缩小时间范围或稍后重试）' : e.message;
  } finally {
    clearTimeout(timer);
  }
  loading.value = false;
}

watch(() => [state.appId, state.days], () => { selTerm.value = null; selSamples.value = []; load(); });
onMounted(load);

// ---- KPI ----
const inputCount = computed(() => {
  const i = data.value?.inputs || {};
  return (i.textFields?.length || 0) + (i.catFields?.length || 0) + (i.fileFields?.length || 0);
});
const kpi = computed(() => {
  const topics = data.value?.topics || [];
  const suggestions = data.value?.suggestions || [];
  return [
    { label: '话题数', value: fmt(topics.length), sub: `覆盖 ${fmt(data.value?.overall?.docs || 0)} 次运行` },
    { label: '输入字段', value: fmt(inputCount.value), sub: '文本 / 分类 / 文件' },
    { label: '优化建议', value: fmt(suggestions.length), sub: '基于 DSL 与日志' },
  ];
});

// ---- 词云（termGraph 力导向图） ----
const termGraph = computed(() => {
  const g = data.value?.termGraph;
  if (!g || !g.nodes?.length) return null;
  return g;
});

const cloudOption = computed(() => {
  const g = termGraph.value;
  if (!g) return null;
  const maxDf = Math.max(...g.nodes.map((n) => n.df), 1);
  return {
    backgroundColor: 'transparent',
    tooltip: {
      formatter: (p) => p.data?.term ? `<b>${p.data.term}</b><br/>出现 ${p.data.df} 次` : '',
    },
    series: [{
      type: 'graph',
      layout: 'force',
      force: { repulsion: 90, gravity: 0.12, edgeLength: 46 },
      roam: true,
      draggable: true,
      data: g.nodes.map((n) => ({
        name: n.term,
        term: n.term,
        df: n.df,
        symbolSize: Math.max(14, Math.min(46, 14 + (n.df / maxDf) * 32)),
        itemStyle: { color: `hsl(${168 + (n.df / maxDf) * 30}, 55%, ${48 + (n.df / maxDf) * 18}%)` },
        label: { show: true, color: '#e6edf3', fontSize: Math.max(10, Math.min(15, 10 + (n.df / maxDf) * 5)) },
      })),
      edges: g.edges.map((e) => ({ source: g.nodes[e.a]?.term, target: g.nodes[e.b]?.term, co: e.co })),
      lineStyle: { color: 'rgba(55,214,192,.18)', width: 1, curveness: 0.1 },
      emphasis: { focus: 'adjacency', lineStyle: { width: 2 } },
      label: { show: true, position: 'inside' },
    }],
  };
});

function onCloudClick(params) {
  if (params.dataType === 'node' && params.data?.term) {
    selTerm.value = params.data.term;
    const t = (data.value?.terms || []).find((x) => x.term === params.data.term);
    selSamples.value = t?.samples || [];
  }
}

// ---- 输入字段 ----
const fieldRows = computed(() => {
  const i = data.value?.inputs || {};
  const rows = [];
  for (const f of i.textFields || []) rows.push({ key: f.key, label: f.label, kind: '文本', avgLen: f.avgLen });
  for (const f of i.catFields || []) {
    const top = (f.top || []).map((x) => `${x.v}(${x.n})`).slice(0, 3).join('、');
    rows.push({ key: f.key, label: f.label, kind: '分类', top });
  }
  for (const f of i.fileFields || []) rows.push({ key: f, label: f, kind: '文件' });
  return rows;
});

// ---- 输出字段 ----
const outputRows = computed(() => data.value?.outputs?.fields || []);

const suggestions = computed(() => data.value?.suggestions || []);
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:60px;text-align:center">
      <span class="spin-inline"></span> 正在分析运行数据（可能需要数十秒）…<br>
      <span class="small">从 Dify 拉取节点输入输出并聚类话题</span>
    </div>
    <div v-else-if="error" class="muted" style="padding:40px;text-align:center">
      加载失败：{{ error }}<br>
      <button class="ghost mini" style="margin-top:10px" @click="load">重试</button>
    </div>
    <div v-else-if="!data" class="muted" style="padding:40px;text-align:center">暂无洞察数据</div>
    <div v-else class="ins-content">
      <section class="kpis">
        <div v-for="k in kpi" :key="k.label" class="kpi">
          <div class="label">{{ k.label }}</div>
          <div class="value">{{ k.value }}</div>
          <div class="sub">{{ k.sub }}</div>
        </div>
      </section>

      <!-- 话题词云 -->
      <section class="card">
        <div class="card-head">
          <div class="runs-head-left">
            <h3>用户在问什么</h3>
            <span class="muted small">节点大小=出现次数 · 连线=共现 · 缩放/拖拽/点击查看原始提问</span>
          </div>
        </div>
        <div v-if="cloudOption" class="cloud-wrap">
          <EChart :option="cloudOption" height="360px" @chart-click="onCloudClick" />
        </div>
        <div v-else class="muted" style="padding:40px;text-align:center">
          该应用近 {{ state.days }} 天没有可提取的文本话题<br>
          <span class="small">（输入可能只有文件，或运行数据尚未回填完整）</span>
        </div>
        <div v-if="selTerm" class="term-detail">
          <b>{{ selTerm }}</b>
          <span class="muted small">相关提问（前 {{ selSamples.length }} 条）</span>
          <div v-for="(s, i) in selSamples" :key="i" class="sample-line">
            <span class="small" style="flex:1;min-width:0">{{ trunc(s, 140) }}</span>
          </div>
        </div>
      </section>

      <!-- 输入字段 -->
      <section v-if="fieldRows.length" class="card">
        <div class="card-head"><h3>输入字段</h3><span class="muted small">共 {{ fieldRows.length }} 个</span></div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>字段</th><th>类型</th><th>说明 / 取值</th></tr></thead>
            <tbody>
              <tr v-for="f in fieldRows" :key="f.key" style="cursor:default">
                <td class="mono"><b>{{ f.label || f.key }}</b><div class="muted small">{{ f.key }}</div></td>
                <td><span class="cat-pill">{{ f.kind }}</span></td>
                <td class="muted small">
                  <template v-if="f.kind === '文本'">平均长度 {{ f.avgLen }} 字</template>
                  <template v-else-if="f.kind === '分类'">{{ f.top || '—' }}</template>
                  <template v-else>文件上传</template>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 输出字段 -->
      <section v-if="outputRows.length" class="card">
        <div class="card-head"><h3>输出字段</h3><span class="muted small">共 {{ outputRows.length }} 个</span></div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>字段</th><th>类型</th><th>填充</th><th>缺失率</th><th>说明</th></tr></thead>
            <tbody>
              <tr v-for="f in outputRows" :key="f.key" style="cursor:default">
                <td class="mono"><b>{{ f.key }}</b></td>
                <td><span class="cat-pill">{{ f.kind }}</span></td>
                <td>{{ fmt(f.filled) }}</td>
                <td>{{ f.missingRate != null ? (f.missingRate * 100).toFixed(0) + '%' : '—' }}</td>
                <td class="muted small">
                  <template v-if="f.kind === 'text'">平均长度 {{ f.avgLen }} 字{{ f.unresolvedRate ? ` · 未解决 ${(f.unresolvedRate * 100).toFixed(0)}%` : '' }}</template>
                  <template v-else-if="f.kind === 'num'">{{ f.min }} ~ {{ f.max }}（均值 {{ f.avg }}）</template>
                  <template v-else-if="f.kind === 'cat'">{{ (f.top || []).map(x => `${x.v}(${x.n})`).slice(0, 3).join('、') }}</template>
                  <template v-else-if="f.kind === 'date'">{{ f.min }} ~ {{ f.max }}</template>
                  <template v-else>—</template>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 优化建议 -->
      <section v-if="suggestions.length" class="card">
        <div class="card-head"><h3>优化建议</h3><span class="muted small">基于 DSL 结构与运行日志分析</span></div>
        <div class="sug-list">
          <div v-for="(s, i) in suggestions" :key="i" :class="['sug-item', s.level]">
            <div class="sug-head">
              <span :class="['pill', s.level === 'high' ? 'bad' : s.level === 'mid' ? 'warn' : '']">{{ s.level }}</span>
              <span v-if="s.tag" class="cat-pill">{{ s.tag }}</span>
              <b>{{ s.title }}</b>
            </div>
            <div class="muted small" style="margin-top:3px">{{ s.detail }}</div>
          </div>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.cloud-wrap { width: 100%; }
.term-detail { margin-top: 12px; border-top: 1px solid var(--line); padding-top: 10px; }
.sample-line { display: flex; padding: 6px 0; border-bottom: 1px solid rgba(38,49,64,.3); }
.sug-list { display: flex; flex-direction: column; gap: 8px; }
.sug-item { padding: 8px 12px; background: var(--panel-2); border-radius: 8px; border-left: 2px solid var(--line); }
.sug-item.high { border-left-color: var(--bad); }
.sug-item.mid { border-left-color: var(--warn); }
.sug-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.spin-inline { display: inline-block; width: 12px; height: 12px; border: 2px solid var(--accent); border-top-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; margin-right: 6px; vertical-align: middle; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
