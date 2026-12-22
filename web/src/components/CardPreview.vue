<script setup>
// 飞书卡片预览弹窗：自定义列编辑 + 实时预览
// 用户可以添加/删除/编辑列，选择数据字段，设置列名和宽度
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { esc } from '../utils.js';

const emit = defineEmits(['close']);

// ---- 数据 ----
const events = ref([]);
const sample = ref(false);
const title = ref('Dify 失败预警');
const pageSize = ref(20);
const saveMsg = ref('');
const loading = ref(true);

// ---- 可用字段 ----
const FIELDS = [
  { key: 'app', label: '工作流', desc: '应用名称' },
  { key: 'total', label: '当日总次数', desc: '当日总运行量' },
  { key: 'failed', label: '失败次数', desc: '当日失败量' },
  { key: 'last', label: '最近一次', desc: '最近发生时间' },
  { key: 'lastId', label: 'ID', desc: '最近运行ID' },
  { key: 'lastErrorType', label: '错误类型', desc: '错误分类' },
  { key: 'lastError', label: '报错信息', desc: '错误原文' },
  { key: 'level', label: '级别', desc: 'high/mid/low' },
  { key: 'kind', label: '风险类型', desc: '新错误/突增' },
  { key: 'nodeTitle', label: '节点', desc: '失败节点名' },
  { key: 'recent', label: '近期次数', desc: '检测窗口内次数' },
  { key: 'baseline', label: '基线次数', desc: '历史基线次数' },
];

// ---- 自定义列 ----
const columns = ref([
  { field: 'app', name: '工作流', width: 'auto' },
  { field: 'total', name: '当日总次数', width: '90px' },
  { field: 'failed', name: '失败次数', width: '80px' },
  { field: 'last', name: '最近一次', width: '110px' },
  { field: 'lastId', name: 'ID', width: 'auto' },
  { field: 'lastErrorType', name: '错误类型', width: '120px' },
  { field: 'lastError', name: '报错信息', width: 'auto' },
]);

function addColumn() {
  columns.value.push({ field: 'app', name: '新列', width: 'auto' });
  save();
}
function removeColumn(i) {
  columns.value.splice(i, 1);
  save();
}
function moveColumn(i, dir) {
  const j = i + dir;
  if (j < 0 || j >= columns.value.length) return;
  const tmp = columns.value[i];
  columns.value[i] = columns.value[j];
  columns.value[j] = tmp;
  save();
}

// ---- 预览数据（取前10条，实际卡片每 pageSize 条） ----
const previewRows = computed(() => {
  return events.value.slice(0, 10).map((e) => {
    const row = {};
    for (const col of columns.value) {
      row[col.field] = e[col.field] ?? '-';
    }
    return row;
  });
});

// ---- 加载 ----
async function load() {
  loading.value = true;
  try {
    const r = await fetch('/api/alerts/preview', { method: 'POST' });
    if (r.status === 401) { location.replace('/login.html'); return; }
    const b = await r.json().catch(() => ({}));
    events.value = b.events || [];
    sample.value = !!b.sample;
    title.value = b.title || 'Dify 失败预警';
    pageSize.value = b.pageSize || 20;
    if (b.settings?.customColumns?.length) {
      columns.value = b.settings.customColumns;
    }
  } catch (e) {
    console.error('preview load failed:', e);
  }
  loading.value = false;
}

// ---- 保存 ----
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    saveMsg.value = '保存中…';
    const payload = {
      cardTitle: title.value,
      cardPageSize: Number(pageSize.value) || 20,
      customColumns: columns.value.map((c) => ({
        field: c.field,
        name: c.name,
        width: c.width || 'auto',
      })),
    };
    try {
      const r = await fetch('/api/alerts/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const b = await r.json().catch(() => ({}));
      saveMsg.value = r.ok ? '已保存' : b.error || '失败';
      if (r.ok) setTimeout(() => { if (saveMsg.value === '已保存') saveMsg.value = ''; }, 2000);
    } catch { saveMsg.value = '保存失败'; }
  }, 600);
}

watch([title, pageSize], () => save());

onMounted(load);
</script>

<template>
  <div class="modal-mask" @click.self="emit('close')">
    <div class="modal card-preview-modal">
      <div class="modal-head">
        <div class="modal-title">飞书卡片配置</div>
        <button class="icon-btn" @click="emit('close')">✕</button>
      </div>

      <!-- 加载中 -->
      <div v-if="loading" class="muted" style="padding:60px;text-align:center">加载中…</div>

      <div v-else class="pv-layout">
        <!-- 左侧：数据结构 + 列编辑 -->
        <div class="pv-side">
          <div class="pv-section">
            <div class="pv-section-head" @click="showData = !showData" style="cursor:pointer">
              📋 测试数据结构 {{ sample ? '（示例）' : `（${events.length} 条真实事件）` }}
              <span class="muted small">{{ showData ? '▼' : '▶' }}</span>
            </div>
            <div v-if="showData" class="pv-data-view">
              <div v-for="(e, i) in events.slice(0, 2)" :key="i" class="pv-data-item">
                <div class="muted small mono">事件 {{ i + 1 }}：</div>
                <pre class="mono small" style="background:var(--panel-2);border-radius:6px;padding:6px 8px;overflow-x:auto">{{ JSON.stringify(e, null, 2) }}</pre>
              </div>
              <div v-if="events.length > 2" class="muted small" style="text-align:center">还有 {{ events.length - 2 }} 条…</div>
            </div>
          </div>

          <div class="pv-section">
            <div class="pv-section-head">
              📊 卡片列定义
              <button class="ghost mini primary" @click="addColumn" style="margin-left:auto">+ 添加列</button>
            </div>
            <div class="pv-cols-editor">
              <div v-for="(col, i) in columns" :key="i" class="pv-col-row">
                <div class="pv-col-controls">
                  <select v-model="col.field" class="pv-input pv-field-select" @change="save()">
                    <option v-for="f in FIELDS" :key="f.key" :value="f.key">{{ f.label }}</option>
                  </select>
                  <input v-model="col.name" class="pv-input pv-name-input" placeholder="列名" @change="save()" />
                  <select v-model="col.width" class="pv-input pv-width-select" @change="save()">
                    <option value="auto">自适应</option>
                    <option value="80px">80px</option>
                    <option value="100px">100px</option>
                    <option value="120px">120px</option>
                    <option value="200px">200px</option>
                  </select>
                  <div class="pv-col-actions">
                    <button class="ghost mini" :disabled="i === 0" @click="moveColumn(i, -1)" title="上移">↑</button>
                    <button class="ghost mini" :disabled="i === columns.length - 1" @click="moveColumn(i, 1)" title="下移">↓</button>
                    <button class="ghost mini" style="color:var(--bad)" @click="removeColumn(i)" title="删除">✕</button>
                  </div>
                </div>
                <div class="muted small" style="margin-top:2px;padding-left:2px">
                  {{ FIELDS.find(f => f.key === col.field)?.desc || '' }}
                </div>
              </div>
            </div>
          </div>

          <div class="pv-section">
            <div class="pv-section-head">⚙️ 其他设置</div>
            <div class="pv-form">
              <label>卡片标题<input v-model="title" type="text" maxlength="60" @change="save()" /></label>
              <label>每页行数<input v-model="pageSize" type="number" min="1" max="100" @change="save()" /></label>
            </div>
          </div>

          <div class="pv-actions">
            <span class="muted small">{{ saveMsg }}</span>
          </div>
        </div>

        <!-- 右侧：卡片实时预览 -->
        <div class="pv-main">
          <div class="muted small" style="text-align:center;margin-bottom:10px">
            {{ sample ? '暂无未处理预警，以下为示例数据' : `与实际推送一致（共 ${events.length} 条）` }}
          </div>
          <div class="card-preview-center">
            <div class="feishu-card">
              <div class="fs-head">
                {{ title }}
              </div>
              <table class="fs-table">
                <thead>
                  <tr>
                    <th v-for="(col, i) in columns" :key="i" :style="col.width !== 'auto' ? { minWidth: col.width, whiteSpace: 'nowrap' } : {}">
                      {{ col.name }}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="(row, ri) in previewRows" :key="ri">
                    <td v-for="(col, ci) in columns" :key="ci" :style="col.field === 'lastError' ? { maxWidth: '280px', wordBreak: 'break-all' } : {}">
                      {{ row[col.field] }}
                    </td>
                  </tr>
                </tbody>
              </table>
              <div v-if="events.length > previewRows.length" class="fs-more">
                还有 {{ events.length - previewRows.length }} 行（卡片内可翻页，每页 {{ pageSize }} 行）
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script>
export default { data: () => ({ showData: false }) };
</script>

<style scoped>
.card-preview-modal { max-width: min(1100px, 94vw); }
.pv-layout { display: grid; grid-template-columns: 320px 1fr; min-height: 400px; }
.pv-side { padding: 14px; border-right: 1px solid var(--line); display: flex; flex-direction: column; gap: 12px; overflow-y: auto; max-height: 78vh; }
.pv-section-head { font-size: 12.5px; font-weight: 600; display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
.pv-data-view { border: 1px solid var(--line); border-radius: 8px; padding: 8px; margin-bottom: 4px; }
.pv-data-item { margin-bottom: 6px; }
.pv-cols-editor { display: flex; flex-direction: column; gap: 8px; }
.pv-col-row { background: var(--panel-2); border-radius: 8px; padding: 6px 8px; }
.pv-col-controls { display: flex; gap: 4px; align-items: center; }
.pv-input { background: var(--panel); color: var(--text); border: 1px solid var(--line); border-radius: 5px; padding: 4px 6px; font-size: 11px; }
.pv-field-select { flex: 0 0 90px; }
.pv-name-input { flex: 1; min-width: 0; }
.pv-width-select { flex: 0 0 70px; }
.pv-col-actions { display: flex; gap: 2px; }
.pv-col-actions .ghost { padding: 2px 5px; font-size: 10px; }
.pv-form { display: flex; flex-direction: column; gap: 8px; }
.pv-form label { display: flex; flex-direction: column; gap: 3px; font-size: 11px; color: var(--muted); }
.pv-form input { background: var(--panel-2); color: var(--text); border: 1px solid var(--line); border-radius: 5px; padding: 5px 8px; font-size: 11.5px; }
.pv-actions { margin-top: auto; padding-top: 10px; border-top: 1px solid var(--line); }
.pv-main { padding: 14px; overflow-y: auto; max-height: 78vh; }
.card-preview-center { display: flex; justify-content: center; overflow-x: auto; }
.feishu-card { width: 100%; min-width: 500px; background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 8px 32px rgba(0,0,0,.4); font: 13px/1.6 system-ui, "Microsoft YaHei", sans-serif; color: #1f2329; }
.feishu-card .fs-head { background: linear-gradient(90deg, #f54a45, #e0605e); color: #fff; padding: 12px 16px; font-weight: 700; font-size: 14px; }
.fs-table { width: 100%; border-collapse: collapse; }
.fs-table th { text-align: left; background: #eef0f3; color: #3d4455; font-weight: 600; padding: 8px 12px; font-size: 12px; white-space: nowrap; border-bottom: 2px solid #dfe2e8; }
.fs-table td { border-top: 1px solid #eceef1; padding: 8px 12px; font-size: 12.5px; vertical-align: top; word-break: break-all; }
.fs-table tbody tr:hover { background: #f7f8fa; }
.fs-more { padding: 10px 16px; color: #8f959e; font-size: 12px; border-top: 1px dashed #e5e6eb; text-align: center; }
@media (max-width: 800px) { .pv-layout { grid-template-columns: 1fr; } .pv-side { border-right: none; border-bottom: 1px solid var(--line); } }
</style>
