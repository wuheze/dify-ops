<script setup>
// 错误看板：失败运行按节点与错误归类、处理状态、同步记录
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtMs, esc, fmtTime, fmtDate } from '../utils.js';

const data = ref(null);
const loading = ref(false);

async function load() {
  loading.value = true;
  try {
    data.value = await api.errors(state.days, { status: state.errStatus, app: state.errApp, date: state.errDate });
  } catch { data.value = null; }
  loading.value = false;
}

watch(() => [state.days, state.errStatus, state.errApp, state.errDate], load);
onMounted(load);

const kpi = computed(() => {
  const k = data.value?.kpi || {};
  return [
    { label: '总运行', value: fmt(k.runs), sub: `失败 ${fmt(k.failed)}` },
    { label: '失败率', value: k.failRate != null ? `${(k.failRate * 100).toFixed(1)}%` : '—', sub: `涉及 ${fmt(k.apps)} 个应用`, cls: k.failed ? 'bad' : 'ok' },
    { label: '错误分组', value: fmt(k.groups), sub: `未处理 ${fmt(k.open)}` },
    { label: '近 24h', value: fmt(k.recent24h), sub: '新增失败' },
  ];
});

function setStatus(s) { state.errStatus = s; }
async function resolveGroup(g) {
  await api.setErrorState(g.appId, g.sig, 'resolved');
  load();
}
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:40px;text-align:center">加载中…</div>
    <template v-else>
      <section class="kpis">
        <div v-for="k in kpi" :key="k.label" class="kpi">
          <div class="label">{{ k.label }}</div>
          <div class="value" :class="k.cls || ''">{{ k.value }}</div>
          <div class="sub">{{ k.sub }}</div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div class="runs-head-left"><h3>错误分组</h3></div>
          <div class="seg small">
            <button v-for="s in ['open', 'resolved', 'all']" :key="s" :class="{ on: state.errStatus === s }" @click="setStatus(s)">
              {{ s === 'open' ? '未处理' : s === 'resolved' ? '已处理' : '全部' }}
            </button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>工作流</th><th>节点</th><th>错误</th><th>次数</th><th>最近</th><th>状态</th><th></th></tr></thead>
            <tbody>
              <tr v-if="!(data?.groups || []).length">
                <td colspan="7" class="muted" style="text-align:center;padding:24px">当前没有{{ state.errStatus === 'open' ? '未处理' : '' }}错误</td>
              </tr>
              <template v-for="(g, i) in (data?.groups || [])" :key="i">
                <tr class="err-row" :class="{ on: state.errOpen === i }" @click="state.errOpen = state.errOpen === i ? null : i">
                  <td><b>{{ g.appName }}</b></td>
                  <td><span class="cat-pill">{{ g.nodeType || '—' }}</span> {{ g.nodeTitle || '—' }}</td>
                  <td><div class="err-msg"><b>{{ g.errorType }}</b><div class="muted small">{{ g.errorSample?.slice(0, 100) }}</div></div></td>
                  <td>{{ fmt(g.count) }}</td>
                  <td class="muted small">{{ fmtTime(g.lastSeen) }}</td>
                  <td><span :class="['pill', g.status === 'resolved' ? 'ok' : 'bad']">{{ g.status === 'resolved' ? '已处理' : '未处理' }}</span></td>
                  <td><button v-if="g.status !== 'resolved'" class="ghost mini" @click.stop="resolveGroup(g)">标记已处理</button></td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </section>
    </template>
  </div>
</template>
