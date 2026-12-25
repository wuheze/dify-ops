<script setup>
// 运行详情弹窗：节点执行轨迹 + 输入输出 + 对话消息
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtMs, fmtTokens, esc, RANGE_LABEL, MODE_LABEL, fmtTime, fmtFull, parseJson } from '../utils.js';

const data = ref(null);
const tab = ref('trace'); // trace | io | raw
const loading = ref(true);

async function load() {
  const m = state.runModal;
  if (!m) return;
  loading.value = true;
  try {
    const r = await api.runNodes(m.appId, m.runId);
    data.value = r;
  } catch { data.value = null; }
  loading.value = false;
}

onMounted(load);

const run = computed(() => data.value?.run || state.runModal?.run);
const nodes = computed(() => data.value?.nodes || []);
const messages = computed(() => data.value?.messages || []);
const isChat = computed(() => run.value?.conversation_id != null || run.value?.triggered_from === 'advanced-chat');

const firstFail = computed(() => nodes.value.find((n) => n.status === 'failed' || n.status === 'exception'));

/** 从各种形态（字符串 / 对象 / 数组 / LangChain 消息）中抽取可读文本 */
function extractText(v, depth = 0) {
  if (v == null || depth > 6) return '';
  if (typeof v === 'string') {
    const s = v.trim();
    if ((s.startsWith('{') && s.endsWith('}')) || (s.startsWith('[') && s.endsWith(']'))) {
      try { return extractText(JSON.parse(s), depth + 1); } catch { return v; }
    }
    return v;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    return v.map((x) => extractText(x, depth + 1)).filter((s) => s && s.trim()).join('\n\n');
  }
  if (typeof v === 'object') {
    // content 可能是字符串，或 [{type:'text', text:'...'}]
    if (v.content != null) {
      const c = extractText(v.content, depth + 1);
      if (c && c.trim()) return c;
    }
    for (const key of ['answer', 'query', 'text', 'output', 'result', 'response', 'message']) {
      if (typeof v[key] === 'string' && v[key].trim()) return v[key];
    }
    if (Array.isArray(v.messages)) {
      const parts = v.messages.map((m) => {
        const c = extractText(m.content ?? m, depth + 1);
        return c ? `${m.role ? m.role + '：' : ''}${c}` : '';
      }).filter(Boolean);
      if (parts.length) return parts.join('\n\n');
    }
    // 纯工具调用（content 为空）：给个摘要，避免直接甩出大段 JSON
    const tc = v.additional_kwargs?.tool_calls || v.tool_calls;
    if (Array.isArray(tc) && tc.length) {
      const names = [...new Set(tc.map((t) => t.function?.name || t.name).filter(Boolean))];
      if (names.length) return `（模型调用工具：${names.join('、')}）`;
    }
    return '';
  }
  return String(v);
}

/** 聊天的助手回复：抽取可读文本，抽不出时给占位而非原始 JSON */
function chatAnswer(v) {
  if (v == null) return '(无回复)';
  const t = extractText(v);
  return t && t.trim() ? t : '(无文本内容)';
}

const io = computed(() => {
  const start = nodes.value.find((n) => n.node_type === 'start');
  const end = nodes.value.find((n) => n.node_type === 'end' && n.status === 'succeeded') || [...nodes.value].reverse().find((n) => n.status === 'succeeded');
  // 聊天/对话流优先展示可读文本；工作流保留结构化 JSON
  const val = (x, fallback) => {
    if (x == null) return fallback;
    if (isChat.value) { const t = extractText(x); if (t && t.trim()) return t; }
    return fmtNodeIo(x);
  };
  return [
    { label: '输入', value: start ? val(start.inputs, '—') : '—' },
    { label: '输出', value: end ? val(end.outputs, '—') : run.value?.error ? fmtNodeIo(run.value.error) : '—' },
  ];
});

// 对话流：按轮次展示用户提问 + 助手回复（可读文本）
const chatTurns = computed(() => messages.value.map((m) => ({
  q: m.query || '(空)',
  a: m.answer != null ? chatAnswer(m.answer) : (m.error ? chatAnswer(m.error) : '(无回复)'),
})));

function close() { state.runModal = null; }

/** 格式化节点输入/输出：完整 JSON，美观缩进 */
function fmtNodeIo(v) {
  if (v == null) return '—';
  let parsed = v;
  if (typeof v === 'string') {
    try { parsed = JSON.parse(v); } catch { parsed = v; }
  }
  if (typeof parsed === 'object') {
    try { return JSON.stringify(parsed, null, 2); } catch { return String(parsed); }
  }
  return String(parsed);
}

/** 摘要行的输入输出预览（截取前 30 字符） */
function ioPreview(n) {
  const inp = n.inputs != null ? String(typeof n.inputs === 'object' ? JSON.stringify(n.inputs) : n.inputs) : '';
  const outp = n.outputs != null ? String(typeof n.outputs === 'object' ? JSON.stringify(n.outputs) : n.outputs) : '';
  const parts = [];
  if (inp) parts.push(`输入: ${inp.slice(0, 30)}${inp.length > 30 ? '…' : ''}`);
  if (outp) parts.push(`输出: ${outp.slice(0, 30)}${outp.length > 30 ? '…' : ''}`);
  return parts.join(' · ') || '';
}
</script>

<template>
  <div class="modal-mask" @click.self="close">
    <div class="modal run-modal">
      <div class="modal-head">
        <div class="modal-title">
          日志详情 ·
          <span :class="['pill', run?.status === 'succeeded' ? 'ok' : run?.status === 'failed' ? 'bad' : 'warn']">
            {{ RANGE_LABEL[run?.status] || run?.status }}
          </span>
        </div>
        <button class="icon-btn" @click="close">✕</button>
      </div>
      <div class="modal-body">
        <div v-if="loading" class="muted" style="padding:40px;text-align:center">加载节点轨迹中…</div>
        <template v-else>
          <div class="run-meta">
            <span>时间 <b>{{ fmtFull(run?.created_at) }}</b></span>
            <span>耗时 <b>{{ fmtMs(run?.elapsed_time) }}</b></span>
            <span>Token <b>{{ fmtTokens(run?.total_tokens) }}</b></span>
            <span v-if="run?.total_steps">步骤 <b>{{ run.total_steps }}</b></span>
            <span v-if="firstFail" class="bad-ink">失败节点：<b>{{ firstFail.title || firstFail.node_id }}</b></span>
          </div>

          <div class="seg" style="margin: 10px 0">
            <button :class="{ on: tab === 'trace' }" @click="tab = 'trace'">节点轨迹</button>
            <button :class="{ on: tab === 'io' }" @click="tab = 'io'">输入 / 输出</button>
          </div>

          <!-- 节点轨迹 -->
          <div v-if="tab === 'trace'" class="node-list">
            <div v-if="!nodes.length && !isChat" class="muted" style="padding:20px;text-align:center">该运行没有节点执行数据</div>
            <div v-for="(n, i) in nodes" :key="i" :class="['node-item', n.status === 'failed' || n.status === 'exception' ? 'fail' : '']">
              <div class="node-head">
                <span class="cat-pill">{{ MODE_LABEL[n.node_type] || n.node_type }}</span>
                <b>{{ n.title || n.node_id }}</b>
                <span :class="['pill', n.status === 'succeeded' ? 'ok' : 'failed' ? 'bad' : '']">{{ n.status }}</span>
                <span class="muted small">{{ fmtMs(n.elapsed_time) }} · {{ fmtTokens(n.tokens) }}</span>
              </div>
              <div v-if="n.error" class="node-error bad-ink mono small" style="white-space:pre-wrap">{{ n.error }}</div>
              <!-- 节点输入输出（默认收起，点击展开） -->
              <details v-if="n.inputs != null || n.outputs != null" class="node-io">
                <summary class="muted small" style="cursor:pointer;user-select:none">
                  输入 / 输出
                  <span class="mono" style="margin-left:6px;opacity:.6">{{ ioPreview(n) }}</span>
                </summary>
                <div v-if="n.inputs != null" class="io-row">
                  <span class="io-label">输入</span>
                  <pre class="io-val mono">{{ fmtNodeIo(n.inputs) }}</pre>
                </div>
                <div v-if="n.outputs != null" class="io-row">
                  <span class="io-label">输出</span>
                  <pre class="io-val mono">{{ fmtNodeIo(n.outputs) }}</pre>
                </div>
              </details>
            </div>
            <template v-if="isChat && messages.length">
              <div class="chat-trace">
                <div v-for="(m, i) in messages" :key="i" class="chat-msg">
                  <div class="chat-q"><b>用户：</b>{{ m.query }}</div>
                  <div class="chat-a"><b>助手：</b>{{ m.answer != null ? chatAnswer(m.answer) : (m.error || '(无回复)') }}</div>
                </div>
              </div>
            </template>
          </div>

          <!-- 输入输出 -->
          <div v-if="tab === 'io'">
            <!-- 对话/聊天流：按轮次展示（可读文本），与工作流格式区分 -->
            <div v-if="isChat && chatTurns.length" class="io-chat">
              <div v-for="(t, i) in chatTurns" :key="i" class="io-turn">
                <div class="io-q"><b>用户：</b>{{ t.q }}</div>
                <div class="io-a">
                  <span class="io-a-label">助手：</span>
                  <pre class="io-val mono">{{ t.a }}</pre>
                </div>
              </div>
            </div>
            <!-- 工作流（或对话无消息时）：开始节点输入 / 结束节点输出 -->
            <div v-else class="io-panel">
              <div v-for="(row, i) in io" :key="i" class="io-row">
                <span class="io-label">{{ row.label }}</span>
                <pre class="io-val mono">{{ row.value }}</pre>
              </div>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.run-modal { max-width: 860px; }
.node-list { max-height: 56vh; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; }
.node-item { border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; }
.node-item.fail { border-color: var(--tint-bad-line); background: rgba(248,81,73,.05); }
.node-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.node-error { margin-top: 4px; padding: 6px 10px; background: rgba(248,81,73,.08); border-radius: 4px; }
.node-io summary { cursor: pointer; margin-top: 4px; }
.io-row { display: flex; gap: 10px; margin: 6px 0; align-items: flex-start; }
.io-label { flex: 0 0 36px; font-size: 11px; color: var(--muted); padding-top: 2px; }
.io-val { flex: 1; background: var(--panel-2); border-radius: 6px; padding: 8px 10px; font-size: 11.5px; white-space: pre-wrap; word-break: break-all; max-height: 200px; overflow-y: auto; }
.chat-trace { display: flex; flex-direction: column; gap: 8px; }
.chat-msg { border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; }
.chat-q { margin-bottom: 4px; }
.chat-a { color: var(--muted); white-space: pre-wrap; word-break: break-word; }
.io-chat { display: flex; flex-direction: column; gap: 10px; }
.io-turn { border: 1px solid var(--line); border-radius: 8px; padding: 10px 12px; }
.io-q { margin-bottom: 6px; font-size: 12.5px; word-break: break-word; }
.io-a { display: flex; gap: 8px; align-items: flex-start; }
.io-a-label { flex: 0 0 auto; font-size: 11px; color: var(--muted); padding-top: 8px; }
</style>
