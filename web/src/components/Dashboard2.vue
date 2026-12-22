<script setup>
// 看板2：洞察（词云 + 输入字段分析 + 输出质量 + 优化建议）
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';

const data = ref(null);
const loading = ref(false);

async function load() {
  if (!state.appId) return;
  loading.value = true;
  try {
    data.value = await api.insights(state.appId, state.days);
  } catch { data.value = null; }
  loading.value = false;
}

watch(() => [state.appId, state.days], load);
onMounted(load);
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:40px;text-align:center">加载洞察数据中…</div>
    <div v-else-if="!data" class="muted" style="padding:40px;text-align:center">暂无洞察数据</div>
    <template v-else>
      <section class="kpis">
        <div class="kpi">
          <div class="label">输入话题</div>
          <div class="value">{{ data.inputTopics?.length || 0 }}</div>
          <div class="sub">从用户输入中提取的话题</div>
        </div>
        <div class="kpi">
          <div class="label">输出质量</div>
          <div class="value">{{ data.outputQuality?.avgScore ?? '—' }}</div>
          <div class="sub">基于输出内容的评分</div>
        </div>
        <div class="kpi">
          <div class="label">优化建议</div>
          <div class="value">{{ data.suggestions?.length || 0 }}</div>
          <div class="sub">基于 DSL 和日志的改进建议</div>
        </div>
      </section>
      <section class="card">
        <div class="card-head"><h3>优化建议</h3></div>
        <div class="sug-list">
          <div v-for="(s, i) in (data.suggestions || [])" :key="i" class="sug-item">
            <span class="cat-pill">{{ s.category }}</span>
            <b>{{ s.title }}</b>
            <span class="muted small">{{ s.detail }}</span>
          </div>
          <div v-if="!(data.suggestions || []).length" class="muted">暂无建议</div>
        </div>
      </section>
    </template>
  </div>
</template>
