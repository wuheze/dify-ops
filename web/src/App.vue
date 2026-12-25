<script setup>
import { onMounted, ref, computed, watch } from 'vue';
import { state, syncUrl, applyTheme } from './state.js';
import { api } from './api.js';
import Sidebar from './components/Sidebar.vue';
import Dashboard1 from './components/Dashboard1.vue';
import Tokens from './components/Tokens.vue';
import ErrorBoard from './components/ErrorBoard.vue';
import AlertsView from './components/AlertsView.vue';
import KnowledgeView from './components/KnowledgeView.vue';
import RunModal from './components/RunModal.vue';
import CardPreview from './components/CardPreview.vue';
import Overview from './components/Overview.vue';

const booted = ref(false);
const bootError = ref('');
// 服务端是否保存过明确勾选（null=未保存=全部；true 时 watched 可为空表示“一个都不选”）
const selectionExplicit = ref(false);

const viewTabs = [
  { v: 0, label: '运营总览' },
  { v: 1, label: '看板1' },
  { v: 2, label: 'Token/模型' },
  { v: 3, label: '错误看板' },
  { v: 4, label: '预警' },
  { v: 5, label: '知识库' },
];

const currentApp = computed(() => state.apps.find((a) => a.id === state.appId));

const viewTitle = computed(() => {
  if (state.view === 0) return { name: '运营总览', mode: '决策入口', desc: '优先处理、峰值时段、组件稳定性、异常场景' };
  if (state.view === 2) return { name: 'Token / 模型用量', mode: '成本与模型', desc: '各工作流 Token 用量、费用与所使用模型占比' };
  if (state.view === 3) return { name: '错误看板', mode: '全部工作流', desc: '定时同步全部工作流日志，失败运行按节点和错误信息归类' };
  if (state.view === 4) return { name: '失败预警', mode: '事前感知', desc: '高频检测全部工作流的失败异常，按基线判断突增并推送到 IM' };
  if (state.view === 5) return { name: '工作空间与知识库', mode: 'Dify', desc: '当前登录 Dify 账号所在工作空间、成员与知识库列表' };
  return { name: currentApp.value?.name || '—', mode: currentApp.value?.mode || '—', desc: currentApp.value?.description || '' };
});

function setView(v) { state.view = v; }

function setTheme(t) { state.theme = applyTheme(t); }

// ---- 同步进度 ----
const syncLabel = computed(() => {
  if (!state.syncing) return '同步';
  const p = state.syncProgress;
  return p && p.total ? `同步中 ${p.index}/${p.total}` : '同步中…';
});
const syncDetail = computed(() => {
  if (!state.syncing) return '';
  const p = state.syncProgress;
  if (!p) return '准备中…';
  if (p.phase === 'enrich') return p.total ? `补充失败节点输入输出 ${p.index}/${p.total}` : '补充失败节点输入输出…';
  if (p.phase === 'list') return p.appName || '拉取应用列表…';
  const pos = p.total ? `（第 ${p.index}/${p.total} 个）` : '';
  return `${p.finished ? '已完成' : '正在同步'}：${p.appName || ''} ${pos}`.trim();
});
const syncPercent = computed(() => {
  const p = state.syncProgress;
  if (!p || !p.total) return 0;
  return Math.min(100, Math.max(0, Math.round((p.index / p.total) * 100)));
});

async function selectApp(id) {
  state.appId = id;
  state.view = 1; // 切换应用后统一回到看板1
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
  state.syncProgress = b.syncProgress || null;
  state.appId = b.apps[0]?.id;

  // 勾选来自服务端（按账号+工作空间持久化）：null=未保存(全部)，[]=全部清空
  {
    const w = b.watched;
    selectionExplicit.value = Array.isArray(w);
    if (Array.isArray(w)) state.watched = w.length ? w.filter((id) => b.apps.some((a) => a.id === id)) : [];
    else state.watched = b.apps.map((a) => a.id);
  }
  state.hideZero = false;
  try { localStorage.removeItem(APPSEL_KEY); } catch { /* ignore */ }

  // URL 深链
  const q = new URLSearchParams(location.search);
  const wantApp = q.get('app');
  if (wantApp && b.apps.find((a) => a.id === wantApp)) state.appId = wantApp;

  // 选中的应用必须在勾选范围内；全部清空则不选任何应用
  if (!state.watched.includes(state.appId)) state.appId = state.watched[0] || null;

  // 先显示界面，工作空间列表异步加载（不阻塞启动）
  booted.value = true;
  loadWorkspaces();

  // 启动默认停在运营总览；不通过 selectApp（会强制切到看板1）
  if (state.appId) { syncUrl(); await loadAppData(); }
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

/** 切换工作空间后：重新拉取应用与数据，左右两侧同步刷新（不依赖整页刷新） */
async function applyWorkspace() {
  const b = await api.bootstrap();
  state.user = b.user;
  state.isAdmin = !!b.isAdmin;
  state.apps = b.apps || [];
  state.lastSync = b.lastSync;
  state.syncing = b.syncing;
  state.appId = state.apps[0]?.id || null;
  {
    const w = b.watched;
    selectionExplicit.value = Array.isArray(w);
    if (Array.isArray(w)) state.watched = w.length ? w.filter((id) => state.apps.some((a) => a.id === id)) : [];
    else state.watched = state.apps.map((a) => a.id);
  }
  if (!state.watched.includes(state.appId)) state.appId = state.watched[0] || null;
  state.hideZero = false;
  syncUrl();

  // 清空上一个工作空间的残留数据，避免串台
  state.summary = null;
  state.runs = [];
  state.total = 0;
  state.page = 1;
  state.errData = null; state.errApp = ''; state.errDate = ''; state.errOpen = null;
  state.alertData = null; state.alertOpen = null;
  state.wsData = null; state.kbData = null; state.kbSel = null;

  await loadWorkspaces();
  if (state.appId) await loadAppData();
  startSyncPolling();
}

async function switchWorkspace(id) {
  if (!id || id === state.activeWorkspaceId) return;
  state.switching = true;
  try {
    const { ok, data } = await api.switchWorkspace(id);
    if (!ok) {
      alert(`切换工作空间失败：${data?.error || '未知错误'}`);
      await loadWorkspaces(); // 还原下拉框显示
      return;
    }
    await applyWorkspace();
  } catch (e) {
    alert(`切换工作空间失败：${e.message}`);
    await loadWorkspaces();
  } finally {
    state.switching = false;
  }
}

function startSyncPolling() {
  clearTimeout(syncTimer.value);
  const tick = async () => {
    try {
      const b = await api.bootstrap();
      const changed = b.lastSync !== state.lastSync;
      state.syncing = b.syncing;
      state.syncProgress = b.syncProgress || null;
      if (changed) {
        state.lastSync = b.lastSync;
        state.apps = b.apps;
        // 工作空间首次为空、同步完成后应用出现：按保存的勾选校正选中项
        if (!state.appId) {
          if (!selectionExplicit.value) {
            // 从未保存过选择 → 默认全选并选第一个
            state.watched = state.apps.map((a) => a.id);
            if (state.apps[0]) { state.appId = state.apps[0].id; syncUrl(); }
          } else {
            // 有明确勾选：只在勾选范围内选第一个；全部清空则保持空
            const first = state.apps.find((a) => state.watched.includes(a.id));
            if (first) { state.appId = first.id; syncUrl(); }
          }
        }
        if (state.appId) await loadAppData();
      }
    } catch { /* 网络波动不中断轮询 */ }
    // 同步中更快刷新（每 1.5s），空闲时 10s
    syncTimer.value = setTimeout(tick, state.syncing ? 1500 : 10_000);
  };
  syncTimer.value = setTimeout(tick, state.syncing ? 1500 : 10_000);
}

async function handleSync() {
  // 按当前勾选同步（未勾选则为全部）
  const { ok } = await api.sync(state.days, state.watched);
  if (ok) {
    state.syncing = true;
    startSyncPolling(); // 立刻切到高频轮询，尽快显示同步进度
  }
}

function saveAppSel() {
  localStorage.setItem(APPSEL_KEY, JSON.stringify({ watched: state.watched, hideZero: state.hideZero }));
}

// 勾选变更持久化到服务端（防抖），供同步/预警按勾选执行
let selTimer = null;
function persistSelection() {
  clearTimeout(selTimer);
  selTimer = setTimeout(() => { api.saveSelection(state.watched).catch(() => {}); }, 400);
}

/** 根据勾选结果校正右侧当前应用：全部清空则右侧清空 */
function ensureSelectedApp() {
  if (!state.watched.length) {
    state.appId = null;
    state.summary = null;
    state.runs = [];
    state.total = 0;
    state.page = 1;
    syncUrl();
    return;
  }
  if (!state.appId || !state.watched.includes(state.appId)) {
    state.appId = state.watched[0];
    syncUrl();
    loadAppData();
  }
}

function onToggleWatch(id) {
  const s = new Set(state.watched);
  s.has(id) ? s.delete(id) : s.add(id);
  state.watched = [...s];
  selectionExplicit.value = true;
  saveAppSel();
  persistSelection();
  ensureSelectedApp();
}

function onWatchAll() { state.watched = state.apps.map((a) => a.id); selectionExplicit.value = true; saveAppSel(); persistSelection(); ensureSelectedApp(); }
function onWatchNone() { state.watched = []; selectionExplicit.value = true; saveAppSel(); persistSelection(); ensureSelectedApp(); }

/** 退出：立即跳转登录页，登出请求后台发送（keepalive），避免被服务端繁忙阻塞 */
function logout() {
  try {
    fetch('/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}', keepalive: true });
  } catch { /* ignore */ }
  location.replace('/login.html');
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
      @toggle-watch="onToggleWatch"
      @watch-all="onWatchAll"
      @watch-none="onWatchNone"
      @search="(v) => state.appSearch = v"
      @tag-filter="(v) => state.tagFilter = v"
      @hide-zero="(v) => { state.hideZero = v; saveAppSel() }"
      @logout="logout"
      @switch-workspace="switchWorkspace"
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
            {{ syncLabel }}
          </button>
          <span v-if="state.syncing" class="sync-detail muted small" :title="syncDetail">{{ syncDetail }}</span>
          <div class="seg theme-switch" title="亮度 / 主题">
            <button :class="{ on: state.theme === 'light' }" @click="setTheme('light')" title="浅色">☀ 亮</button>
            <button :class="{ on: state.theme === 'dark' }" @click="setTheme('dark')" title="深色">☾ 暗</button>
          </div>
        </div>
      </header>
      <div v-if="state.syncing" class="sync-bar"><div class="sync-bar-fill" :style="{ width: syncPercent + '%' }"></div></div>

      <Overview v-if="state.view === 0" :key="state.activeWorkspaceId + ':ov'" @open-app="selectApp" />
      <div v-else-if="state.view === 1 && !state.appId" class="empty-hint">
        左侧未勾选任何应用<br><span class="small">点开左侧「管理」勾选需要查看的应用</span>
      </div>
      <Dashboard1 v-else-if="state.view === 1" :key="state.activeWorkspaceId" />
      <Tokens v-else-if="state.view === 2" :key="state.activeWorkspaceId + ':tk'" @open-app="selectApp" />
      <ErrorBoard v-else-if="state.view === 3" :key="state.activeWorkspaceId" />
      <AlertsView v-else-if="state.view === 4" :key="state.activeWorkspaceId" />
      <KnowledgeView v-else-if="state.view === 5" :key="state.activeWorkspaceId" />
    </main>

    <div v-if="state.switching" class="ws-switching">正在切换工作空间…</div>
  </div>

  <RunModal v-if="state.runModal" />
  <CardPreview v-if="state.cardPreviewOpen" @close="state.cardPreviewOpen = false" />
</template>

<style scoped>
.boot-error { min-height: 100vh; background: var(--bg); }
.ws-switching { position: fixed; top: 14px; left: 50%; transform: translateX(-50%); z-index: 200; padding: 8px 18px; border-radius: 999px; background: var(--panel); border: 1px solid var(--accent); color: var(--accent); font-size: 12.5px; box-shadow: 0 6px 20px rgba(0,0,0,.35); }
.sync-detail { max-width: 300px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sync-bar { height: 3px; background: var(--panel-2); border-radius: 2px; overflow: hidden; margin: 2px 0 10px; }
.sync-bar-fill { height: 100%; background: var(--accent); transition: width .4s ease; }
.empty-hint { padding: 80px 20px; text-align: center; color: var(--muted); font-size: 14px; }
</style>
