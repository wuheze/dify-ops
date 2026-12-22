<script setup>
// 知识库：工作空间信息 + 知识库列表 + 文档列表
import { ref, computed, onMounted, watch } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtDate, esc, trunc } from '../utils.js';

const wsData = ref(null);
const kbData = ref(null);
const kbSel = ref(null);
const docData = ref(null);
const docPage = ref(1);
const docKeyword = ref('');
const loading = ref(false);

async function load() {
  loading.value = true;
  try {
    const [ws, kb] = await Promise.all([api.workspace(), api.datasets()]);
    wsData.value = ws;
    kbData.value = kb;
  } catch { wsData.value = null; kbData.value = null; }
  loading.value = false;
}

onMounted(load);

async function openDataset(ds) {
  kbSel.value = ds;
  docPage.value = 1;
  docKeyword.value = '';
  await loadDocs();
}

async function loadDocs() {
  if (!kbSel.value) return;
  try {
    docData.value = await api.documents(kbSel.value.id, { page: docPage.value, limit: 50, keyword: docKeyword.value });
  } catch { docData.value = null; }
}

function closeDocs() { kbSel.value = null; docData.value = null; }

let kwTimer = null;
function onDocSearch(e) {
  docKeyword.value = e.target.value.trim();
  clearTimeout(kwTimer);
  kwTimer = setTimeout(() => { docPage.value = 1; loadDocs(); }, 350);
}

const docPages = computed(() => docData.value ? Math.max(Math.ceil((docData.value.total || 0) / 50), 1) : 1);

const KB_STATUS = { completed: '已索引', indexing: '索引中', waiting: '等待中', error: '失败', paused: '已暂停' };
</script>

<template>
  <div>
    <div v-if="loading" class="muted" style="padding:40px;text-align:center">加载中…</div>
    <template v-else>
      <section class="card">
        <div class="card-head">
          <div class="runs-head-left"><h3>工作空间</h3></div>
          <button class="ghost mini" @click="load">刷新</button>
        </div>
        <div v-if="wsData" class="ws-info">
          <span v-if="wsData.profile">账号 <b>{{ wsData.profile.name }}</b></span>
          <span v-if="wsData.current">当前工作空间 <b>{{ wsData.current.name }}</b> · {{ wsData.current.plan }}</span>
          <span>可见工作空间 {{ fmt((wsData.workspaces || []).length) }} 个</span>
        </div>
        <div v-if="(wsData?.members || []).length" class="table-wrap ws-members-wrap">
          <table class="err-table">
            <thead><tr><th>成员</th><th>邮箱</th><th>角色</th><th>状态</th><th>最近活跃</th></tr></thead>
            <tbody>
              <tr v-for="m in wsData.members" :key="m.id">
                <td><b>{{ m.name }}</b></td>
                <td class="mono">{{ m.email }}</td>
                <td><span class="cat-pill">{{ m.role }}</span></td>
                <td><span :class="['pill', m.status === 'active' ? 'ok' : '']">{{ m.status }}</span></td>
                <td class="muted small">{{ fmtDate(m.lastActiveAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div class="runs-head-left"><h3>知识库</h3><span class="muted small">共 {{ fmt(kbData?.total ?? 0) }} 个</span></div>
          <button class="ghost mini" @click="load">刷新</button>
        </div>
        <div class="table-wrap">
          <table class="err-table" id="kbTable">
            <thead><tr><th>名称</th><th>描述</th><th>文档</th><th>字数</th><th>关联应用</th><th>创建人</th><th>更新时间</th></tr></thead>
            <tbody>
              <tr v-if="!(kbData?.data || []).length">
                <td colspan="7" class="muted" style="text-align:center;padding:24px">当前工作空间没有知识库</td>
              </tr>
              <tr v-for="d in (kbData?.data || [])" :key="d.id" style="cursor:pointer" @click="openDataset(d)">
                <td><b>{{ d.name }}</b></td>
                <td class="kb-desc">{{ trunc(d.description, 80) || '—' }}</td>
                <td>{{ fmt(d.documentCount) }}</td>
                <td>{{ fmt(d.wordCount) }}</td>
                <td>{{ fmt(d.appCount) }}</td>
                <td>{{ d.authorName || '—' }}</td>
                <td class="muted small">{{ fmtDate(d.updatedAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="kbSel" class="card">
        <div class="card-head">
          <div class="runs-head-left">
            <h3>知识库：{{ kbSel.name }}</h3>
            <span class="muted small">共 {{ fmt(docData?.total ?? 0) }} 个文档</span>
          </div>
          <div class="runs-head-right">
            <input class="runs-search" type="search" placeholder="按文档名搜索…" :value="docKeyword" @input="onDocSearch" />
            <button class="ghost mini" @click="closeDocs">关闭</button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="err-table">
            <thead><tr><th>文档名</th><th>字数</th><th>Token</th><th>分段</th><th>索引状态</th><th>启用</th><th>更新时间</th></tr></thead>
            <tbody>
              <tr v-for="d in (docData?.data || [])" :key="d.id">
                <td><b>{{ d.name }}</b><div v-if="d.error" class="muted small bad-ink">{{ trunc(d.error, 80) }}</div></td>
                <td>{{ fmt(d.wordCount) }}</td>
                <td>{{ fmt(d.tokens) }}</td>
                <td>{{ fmt(d.segmentCount) }}</td>
                <td><span :class="['pill', d.indexingStatus === 'completed' ? 'ok' : d.indexingStatus === 'error' ? 'bad' : 'warn']">{{ KB_STATUS[d.indexingStatus] || d.indexingStatus }}</span></td>
                <td>{{ d.enabled ? '是' : '否' }}</td>
                <td class="muted small">{{ fmtDate(d.updatedAt) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-if="docPages > 1" class="pager">
          <button class="ghost mini" :disabled="docPage <= 1" @click="docPage--; loadDocs()">←</button>
          <span class="pager-info">{{ docPage }} / {{ docPages }}</span>
          <button class="ghost mini" :disabled="docPage >= docPages" @click="docPage++; loadDocs()">→</button>
        </div>
      </section>
    </template>
  </div>
</template>
