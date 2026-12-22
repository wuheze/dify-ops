<script setup>
import { onMounted, ref, computed, watch } from 'vue';
import { state, syncUrl } from './state.js';
import { api } from './api.js';
import Sidebar from './components/Sidebar.vue';
import Dashboard1 from './components/Dashboard1.vue';
import Dashboard2 from './components/Dashboard2.vue';
import ErrorBoard from './components/ErrorBoard.vue';
import AlertsView from './components/AlertsView.vue';
import KnowledgeView from './components/KnowledgeView.vue';
import RunModal from './components/RunModal.vue';
import CardPreview from './components/CardPreview.vue';

const booted = ref(false);
const bootError = ref('');

const viewTabs = [
  { v: 1, label: '看板1' },
  { v: 2, label: '看板2' },
  { v: 3, label: '错误看板' },
  { v: 4, label: '预警' },
  { v: 5, label: '知识库' },
];

const currentApp = computed(() => state.apps.find((a) => a.id === state.appId));

const viewTitle = computed(() => {
  if (state.view === 3) return { name: '错误看板', mode: '全部工作流', desc: '定时同步全部工作流日志，失败运行按节点和错误信息归类' };
  if (state.view === 4) return { name: '失败预警', mode: '事前感知', desc: '高频检测全部工作流的失败异常，按基线判断突增并推送到 IM' };
  if (state.view === 5) return { name: '工作空间与知识库', mode: 'Dify', desc: '当前登录 Dify 账号所在工作空间、成员与知识库列表' };
  return { name: currentApp.value?.name || '—', mode: currentApp.value?.mode || '—', desc: currentApp.value?.description || '' };
});

function setView(v) { state.view = v; }

async function selectApp(id) {
  if (state.view > 1) state.view = 1;
  state.appId = id;
  syncUrl();
  await loadAppData();
}

async function loadAppData() {
  if (!state.appId) return;
  const [summary, runs] = await Promise.all([
    api.summary(state.appId, state.days),
    api.runs(state.appId, { page: 1, days: state.days, status: state.runFilter !== 'all' ? state.runFilter : null, q: state.runQuery }),
  ]);
  state.summary = summary;
  state.runs = runs.runs.map((r) => ({ ...r, inputs: typeof r.inputs === 'string' ? JSON.parse(r.inputs) : r.inputs, outputs: typeof r.outputs === 'string' ? JSON.parse(r.outputs) : r.outputs }));
  state.total = runs.total;
  state.page = 1;
}

watch(() => state.days, () => { if (state.appId) loadAppData(); });

// ---- 启动 ----
const APPSEL_KEY = 'dify-ops:appsel';
const syncTimer = ref(null);

async function boot() {
  const b = await api.bootstrap();
  state.user = b.user;
  state.isAdmin = !!b.isAdmin;
  state.apps = b.apps;
  state.lastSync = b.lastSync;
  state.syncing = b.syncing;
  state.appId = b.apps[0]?.id;

  // 恢复本地选中应用
  try {
    const sel = JSON.parse(localStorage.getItem(APPSEL_KEY) || '{}');
    if (Array.isArray(sel.watched) && sel.watched.length) state.watched = sel.watched;
    else state.watched = b.apps.map((a) => a.id);
    state.hideZero = !!sel.hideZero;
  } catch {
    state.watched = b.apps.map((a) => a.id);
  }

  // URL 深链
  const q = new URLSearchParams(location.search);
  const wantApp = q.get('app');
  if (wantApp && b.apps.find((a) => a.id === wantApp)) state.appId = wantApp;

  // 先显示界面，工作空间列表异步加载（不阻塞启动）
  booted.value = true;
  loadWorkspaces();

  if (state.appId) await selectApp(state.appId);
  startSyncPolling();
}

async function loadWorkspaces() {
  state.wsLoading = true;
  try {
    const wsr = await api.workspaces();
    state.workspaces = wsr.workspaces || [];
    state.activeWorkspaceId = wsr.activeId || '';
  } catch { state.workspaces = []; }
  state.wsLoading = false;
}

function startSyncPolling(ms = 10_000) {
  clearInterval(syncTimer.value);
  syncTimer.value = setInterval(async () => {
    try {
      const b = await api.bootstrap();
      if (b.lastSync !== state.lastSync) {
        state.lastSync = b.lastSync;
        state.apps = b.apps;
        state.syncing = b.syncing;
        if (state.appId) await loadAppData();
      } else {
        state.syncing = b.syncing;
      }
    } catch { /* 网络波动不中断轮询 */ }
  }, ms);
}

async function handleSync() {
  const { ok, data } = await api.sync(state.days);
  if (ok) state.syncing = true;
}

function saveAppSel() {
  localStorage.setItem(APPSEL_KEY, JSON.stringify({ watched: state.watched, hideZero: state.hideZero }));
}

onMounted(async () => {
  try { await boot(); }
  catch (e) { bootError.value = e.message; }
});

defineExpose({ selectApp, loadAppData });
</script>

<template>
  <div v-if="bootError" class="boot-error">
    <pre style="padding:24px;color:#f85149">{{ bootError }}</pre>
  </div>
  <div v-else-if="!booted" class="boot-loading" style="display:grid;place-items:center;height:100vh;color:#8b98a8">
    加载中…
  </div>
  <div v-else class="shell">
    <Sidebar
      :apps="state.apps"
      :app-id="state.appId"
      :managing="state.managing"
      :watched="state.watched"
      :hide-zero="state.hideZero"
      :app-search="state.appSearch"
      :tag-filter="state.tagFilter"
      :user="state.user"
      :is-admin="state.isAdmin"
      :workspaces="state.workspaces"
      :active-workspace-id="state.activeWorkspaceId"
      :ws-loading="state.wsLoading"
      :source-name="state.summary ? '' : ''"
      :last-sync="state.lastSync"
      @select="selectApp"
      @toggle-manage="state.managing = !state.managing"
      @toggle-watch="(id) => { const s = new Set(state.watched); s.has(id) ? s.delete(id) : s.add(id); state.watched = [...s]; saveAppSel(); }"
      @watch-all="state.watched = state.apps.map(a => a.id); saveAppSel()"
      @watch-none="state.watched = []; saveAppSel()"
      @search="(v) => state.appSearch = v"
      @tag-filter="(v) => state.tagFilter = v"
      @hide-zero="(v) => { state.hideZero = v; saveAppSel() }"
      @logout="async () => { await api.logout(); location.replace('/login.html') }"
      @switch-workspace="async (id) => { const { ok } = await api.switchWorkspace(id); if (ok) location.reload() }"
    />
    <main class="main">
      <header class="topbar">
        <div class="topbar-title">
          <h2>{{ viewTitle.name }}</h2>
          <div class="meta">
            <span class="badge">{{ viewTitle.mode }}</span>
            <span class="muted">{{ viewTitle.desc }}</span>
            <span v-if="currentApp?.tags?.length" class="app-tags">
              <span v-for="t in currentApp.tags" :key="t.id" class="app-tag">{{ t.name }}</span>
            </span>
          </div>
        </div>
        <div class="topbar-controls">
          <div class="seg" title="切换看板">
            <button v-for="tab in viewTabs" :key="tab.v" :class="{ on: state.view === tab.v }" @click="setView(tab.v)">
              {{ tab.label }}
            </button>
          </div>
          <div class="seg">
            <button v-for="d in [7, 14, 30]" :key="d" :class="{ on: state.days === d }" @click="state.days = d">
              {{ d }} 天
            </button>
          </div>
          <button class="ghost" :disabled="state.syncing" @click="handleSync">
            {{ state.syncing ? '同步中…' : '同步' }}
          </button>
        </div>
      </header>

      <Dashboard1 v-if="state.view === 1" />
      <Dashboard2 v-else-if="state.view === 2" />
      <ErrorBoard v-else-if="state.view === 3" />
      <AlertsView v-else-if="state.view === 4" />
      <KnowledgeView v-else-if="state.view === 5" />
    </main>
  </div>

  <RunModal v-if="state.runModal" />
  <CardPreview v-if="state.cardPreviewOpen" @close="state.cardPreviewOpen = false" />
</template>

<style scoped>
.boot-error { min-height: 100vh; background: var(--bg); }
</style>
