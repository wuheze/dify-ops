<script setup>
// 飞书卡片预览弹窗（左侧格式设置 + 右侧卡片效果，实时联动）
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { esc } from '../utils.js';

const emit = defineEmits(['close']);

const card = ref(null);
const sample = ref(false);
const settings = ref(null);
const saveMsg = ref('');

async function load() {
  try {
    const b = await api.alertsPreview();
    card.value = b.card;
    sample.value = b.sample;
    if (!settings.value) {
      settings.value = b.settings || {};
      fillForm();
    }
  } catch { card.value = null; }
}

onMounted(load);

function fillForm() {
  const st = settings.value;
  const cols = st.cardColumns || { total: true, failed: true, last: true, lastId: true, lastErrorType: true, lastError: true };
  pvTitle.value = st.cardTitle || 'Dify 失败预警';
  pvPageSize.value = st.cardPageSize ?? 20;
  pvLevel.value = st.minLevel || 'mid';
  pvInterval.value = st.checkIntervalMin ?? 10;
  pvCooldown.value = st.cooldownMin ?? 60;
  Object.entries(cols).forEach(([k, v]) => { colChecks.value[k] = v !== false; });
}

const pvTitle = ref('Dify 失败预警');
const pvPageSize = ref(20);
const pvLevel = ref('mid');
const pvInterval = ref(10);
const pvCooldown = ref(60);
const colChecks = ref({ total: true, failed: true, last: true, lastId: true, lastErrorType: true, lastError: true });

const colDefs = [
  { key: 'total', label: '当日总次数' },
  { key: 'failed', label: '失败次数' },
  { key: 'last', label: '最近一次' },
  { key: 'lastId', label: 'ID' },
  { key: 'lastErrorType', label: '错误类型' },
  { key: 'lastError', label: '报错信息' },
];

async function save() {
  saveMsg.value = '保存中…';
  const payload = {
    cardTitle: pvTitle.value,
    cardPageSize: Number(pvPageSize.value) || 20,
    minLevel: pvLevel.value,
    checkIntervalMin: Number(pvInterval.value) || 0,
    cooldownMin: Number(pvCooldown.value) || 60,
    cardColumns: { ...colChecks.value },
  };
  const { ok, data: b } = await api.alertsSettings(payload);
  saveMsg.value = ok ? '已保存' : b.error || '保存失败';
  if (ok) { setTimeout(() => saveMsg.value = '', 2000); load(); }
}

const tableEl = computed(() => (card.value?.body?.elements || []).find((x) => x.tag === 'table'));
const tableRows = computed(() => {
  const rows = tableEl.value?.rows || [];
  return rows.slice(0, Math.min(tableEl.value?.page_size || 20, 10));
});
const moreCount = computed(() => (tableEl.value?.rows || []).length - tableRows.value.length);

watch(colChecks, () => save(), { deep: true });
watch([pvTitle, pvPageSize, pvLevel, pvInterval, pvCooldown], () => save());
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal card-preview-modal">
      <div class="modal-head">
        <div class="modal-title">飞书卡片效果</div>
        <button class="icon-btn" @click="emit('close')">✕</button>
      </div>
      <div class="pv-layout">
        <div class="pv-side">
          <div class="pv-side-head">推送格式</div>
          <div class="pv-form">
            <label>卡片标题<input v-model="pvTitle" type="text" maxlength="60" /></label>
            <label>每页行数<input v-model="pvPageSize" type="number" min="1" max="100" /></label>
            <label>推送级别
              <select v-model="pvLevel">
                <option value="high">仅高风险</option>
                <option value="mid">中风险及以上</option>
                <option value="low">全部</option>
              </select>
            </label>
            <label>检测间隔（分钟）<input v-model="pvInterval" type="number" min="0" max="1440" /></label>
            <label>冷却（分钟）<input v-model="pvCooldown" type="number" min="0" max="1440" /></label>
            <div class="pv-cols">
              <span class="muted small">卡片列（勾选要展示的）</span>
              <label v-for="c in colDefs" :key="c.key" class="chk">
                <input v-model="colChecks[c.key]" type="checkbox" /> {{ c.label }}
              </label>
            </div>
          </div>
          <div class="pv-actions">
            <button class="ghost mini primary" @click="save">保存格式</button>
            <span class="muted small">{{ saveMsg }}</span>
          </div>
        </div>
        <div class="pv-main">
          <div class="card-preview-meta muted small">
            {{ sample ? '暂无未处理预警，以下为示例数据' : '与实际推送到机器人的卡片一致' }}
          </div>
          <div class="card-preview-center">
            <div v-if="tableEl" class="feishu-card">
              <div class="fs-head" :style="{ '--fs-color': card?.header?.template === 'red' ? '#f54a45' : '#3370ff' }">
                {{ card?.header?.title?.content || 'Dify 失败预警' }}
              </div>
              <table class="fs-table">
                <thead>
                  <tr><th v-for="col in tableEl.columns" :key="col.name">{{ col.display_name }}</th></tr>
                </thead>
                <tbody>
                  <tr v-for="(row, i) in tableRows" :key="i">
                    <td v-for="col in tableEl.columns" :key="col.name">{{ row[col.name] ?? '-' }}</td>
                  </tr>
                </tbody>
              </table>
              <div v-if="moreCount > 0" class="fs-more">还有 {{ moreCount }} 行（每页 {{ tableEl.page_size }} 行）</div>
            </div>
            <div v-else class="muted small">生成中…</div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
