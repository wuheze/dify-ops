<script setup>
// 看板2：输入话题词云 + 输入字段分析 + 优化建议
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtTokens, trunc } from '../utils.js';
import * as echarts from 'echarts';

const data = ref(null);
const loading = ref(false);
const error = ref('');
const cloudRef = ref(null);
let cloudChart = null;
const selTerm = ref(null); // 选中的话题词
const selRuns = ref([]);

async function load() {
  if (!state.appId) return;
  loading.value = true;
  error.value = '';
  try {
    data.value = await api.insights(state.appId, state.days);
  } catch (e) {
    data.value = null;
    error.value = e.message;
  }
  loading.value = false;
  requestAnimationFrame(renderCloud);
}

function renderCloud() {
  if (!cloudRef.value || !data.value?.inputTopics?.length) return;
  if (!cloudChart) cloudChart = echarts.init(cloudRef.value, 'dark');
  const topics = data.value.inputTopics.slice(0, 50);
  const max = Math.max(...topics.map((t) => t.count), 1);
  cloudChart.setOption({
    backgroundColor: 'transparent',
    tooltip: {
      show: true,
      formatter: (p) => `<b>${p.name}</b><br/>出现 ${p.data.count} 次`,
    },
    series: [{
      type: 'graph',
      layout: 'force',
      force: { repulsion: 80, gravity: 0.1, edgeLength: 40 },
      data: topics.map((t) => ({
        name: t.term,
        value: t.count,
        count: t.count,
        symbolSize: Math.max(12, Math.min(48, 12 + (t.count / max) * 36)),
        itemStyle: {
          color: `hsl(${170 + (t.count / max) * 40}, 60%, ${45 + (t.count / max) * 20}%)`,
        },
        label: { show: true, color: '#e6edf3', fontSize: Math.max(10, Math.min(16, 10 + (t.count / max) * 6)) },
      })),
      roam: true,
      draggable: true,
      emphasis: { focus: 'adjacency' },
    }],
  }, { notMerge: true });

  cloudChart.off('click');
  cloudChart.on('click', (params) => {
    if (params.dataType === 'node') {
      selTerm.value = params.name;
      const runs = (data.value?.inputTopics || []).find((t) => t.term === params.name)?.runs || [];
      selRuns.value = runs.slice(0, 10);
    }
  });
}

watch(() => [state.appId, state.days], () => { selTerm.value = null; selRuns.value = []; load(); });
onMounted(() => {
  load();
  const ro = new ResizeObserver(() => cloudChart?.resize());
  if (cloudRef.value) ro.observe(cloudRef.value);
});
onUnmounted(() => { cloudChart?.dispose(); cloudChart = null; });

const kpi = computed(() => {
  const topics = data.value?.inputTopics || [];
  const suggestions = data.value?.suggestions || [];
  const fields = data.value?.inputFields || [];
  return [
    { label: '输入话题', value: fmt(topics.length), sub: '从用户输入中提取' },
    { label: '输入字段', value: fmt(fields.length), sub: '不同输入参数' },
    { label: '优化建议', value: fmt(suggestions.length), sub: '基于 DSL 与日志' },
  ];
});

const inputFields = computed(() => data.value?.inputFields || []);
const suggestions = computed(() => data.value?.suggestions || []);
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:60px;text-align:center">
      正在分析运行数据（可能需要数十秒）…<br>
      <span class="small">从 Dify 拉取节点输入输出并聚类话题</span>
    </div>
    <div v-else-if="error" class="muted" style="padding:40px;text-align:center">
      加载失败：{{ error }}<br>
      <button class="ghost mini" style="margin-top:10px" @click="load">重试</button>
    </div>
    <div v-else-if="!data" class="muted" style="padding:40px;text-align:center">暂无洞察数据</div>
    <template v-else>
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
            <span class="muted small">点击话题词查看原始提问</span>
          </div>
        </div>
        <div ref="cloudRef" style="height:320px;width:100%" />
        <div v-if="selTerm" class="term-detail" style="margin-top:12px;border-top:1px solid var(--line);padding-top:10px">
          <b>{{ selTerm }}</b>
          <span class="muted small">相关提问（前 {{ selRuns.length }} 条）</span>
          <div v-for="(r, i) in selRuns" :key="i" class="run-q" style="padding:6px 0;border-bottom:1px solid rgba(38,49,64,.3)">
            <span class="muted small">{{ fmtTime(r.created_at) }}</span>
            <span class="small" style="margin-left:8px">{{ trunc(r.input, 120) }}</span>
          </div>
        </div>
      </section>

      <!-- 输入字段分析 -->
      <section v-if="inputFields.length" class="card">
        <div class="card-head"><h3>输入字段</h3><span class="muted small">按使用频次排序</span></div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>字段</th><th>类型</th><th>非空次数</th><th>空值率</th><th>示例值</th></tr></thead>
            <tbody>
              <tr v-for="f in inputFields.slice(0, 20)" :key="f.name" style="cursor:default">
                <td class="mono"><b>{{ f.name }}</b></td>
                <td><span class="cat-pill">{{ f.type || 'string' }}</span></td>
                <td>{{ fmt(f.filled) }}</td>
                <td>
                  <div class="rate-bar">
                    <div :class="['rate-fill', f.emptyRate > 0.5 ? 'high' : f.emptyRate > 0.2 ? 'mid' : '']" :style="{ width: `${Math.min(f.emptyRate * 100, 100)}%` }" />
                  </div>
                  <span class="muted small">{{ (f.emptyRate * 100).toFixed(0) }}%</span>
                </td>
                <td class="muted small" style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ trunc(f.sample, 40) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- 优化建议 -->
      <section v-if="suggestions.length" class="card">
        <div class="card-head"><h3>优化建议</h3><span class="muted small">基于 DSL 结构与运行日志分析</span></div>
        <div class="sug-list">
          <div v-for="(s, i) in suggestions" :key="i" class="sug-item">
            <span class="cat-pill">{{ s.category }}</span>
            <b>{{ s.title }}</b>
            <div class="muted small" style="margin-top:2px">{{ s.detail }}</div>
          </div>
        </div>
      </section>

      <div v-if="!data.inputTopics?.length && !suggestions.length && !inputFields.length" class="muted" style="padding:40px;text-align:center">
        近 {{ state.days }} 天没有足够的运行数据做洞察分析<br>
        <span class="small">先同步日志（右上角「同步」按钮），再来查看</span>
      </div>
    </template>
  </div>
</template>

<style scoped>
.rate-bar { width: 80px; height: 5px; background: var(--panel-2); border-radius: 3px; overflow: hidden; display: inline-block; vertical-align: middle; margin-right: 6px; }
.rate-fill { height: 100%; background: var(--ok); border-radius: 3px; }
.rate-fill.mid { background: var(--warn); }
.rate-fill.high { background: var(--bad); }
.sug-list { display: flex; flex-direction: column; gap: 8px; }
.sug-item { display: flex; flex-direction: column; gap: 3px; padding: 8px 12px; background: var(--panel-2); border-radius: 8px; }
</style>
