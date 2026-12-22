<script setup>
import { computed, ref } from 'vue';
import { state } from '../state.js';
import { api } from '../api.js';
import { fmt, fmtMs, fmtTokens, fmtPrice, esc, shortJson, RANGE_LABEL, MODE_LABEL, fmtTime } from '../utils.js';

const props = defineProps({
  apps: { type: Array, default: () => [] },
  appId: String,
  managing: Boolean,
  watched: { type: Array, default: () => [] },
  hideZero: Boolean,
  appSearch: String,
  tagFilter: String,
  user: Object,
  isAdmin: Boolean,
  workspaces: { type: Array, default: () => [] },
  activeWorkspaceId: String,
  wsLoading: Boolean,
  sourceName: String,
  lastSync: String,
});

const emit = defineEmits([
  'select', 'toggle-manage', 'toggle-watch', 'watch-all', 'watch-none',
  'search', 'tag-filter', 'hide-zero', 'logout', 'switch-workspace',
]);

const searchInput = ref(props.appSearch);
const tagCounts = computed(() => {
  const m = new Map();
  for (const a of props.apps) for (const t of (a.tags || [])) m.set(t.name, (m.get(t.name) || 0) + 1);
  return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'));
});

const visibleApps = computed(() => {
  const kw = (props.appSearch || '').toLowerCase();
  return props.apps.filter((a) => {
    if (props.hideZero && !a.run_count) return false;
    if (props.tagFilter && !(a.tags || []).some((t) => t.name === props.tagFilter)) return false;
    return !kw || String(a.name).toLowerCase().includes(kw);
  });
});

const listViewed = computed(() => {
  if (props.managing) return visibleApps.value;
  const kw = (props.appSearch || '').toLowerCase();
  return props.apps.filter((a) =>
    props.watched.includes(a.id)
    && (!props.tagFilter || (a.tags || []).some((t) => t.name === props.tagFilter))
    && (!kw || String(a.name).toLowerCase().includes(kw)),
  );
});

function onSearch(e) { emit('search', e.target.value.trim()); }
function onTagFilter(e) { emit('tag-filter', e.target.value); }
function onHideZero(e) { emit('hide-zero', e.target.checked); }
</script>

<template>
  <aside class="rail">
    <div class="brand">
      <div class="logo">D</div>
      <div>
        <h1>工作流运营台</h1>
        <p>Dify 日志分析</p>
      </div>
    </div>

    <div class="rail-label-row">
      <div class="rail-label">应用</div>
      <button class="rail-link" @click="emit('toggle-manage')">
        {{ managing ? '完成' : '管理' }}
      </button>
    </div>
    <input class="rail-search" type="search" placeholder="搜索应用名称…" autocomplete="off" :value="appSearch" @input="onSearch" />
    <select v-if="tagCounts.length" class="rail-search rail-select" :value="tagFilter" @change="onTagFilter">
      <option value="">全部标签（{{ fmt(apps.length) }} 个应用）</option>
      <option v-for="[name, count] in tagCounts" :key="name" :value="name">{{ name }}（{{ count }}）</option>
    </select>
    <label class="rail-opt">
      <input type="checkbox" :checked="hideZero" @change="onHideZero" />仅显示有运行
    </label>

    <div v-if="managing" class="app-tools">
      <button class="ghost mini" @click="emit('watch-all')">全选</button>
      <button class="ghost mini" @click="emit('watch-none')">清空</button>
      <span class="muted small">已选 {{ watched.length }}/{{ apps.length }}</span>
    </div>

    <nav class="app-list">
      <div v-if="!listViewed.length" class="rail-empty">
        {{ managing ? '没有匹配的应用' : '还没有选择要看的应用，点上方「管理」勾选' }}
      </div>
      <button
        v-for="a in listViewed"
        :key="a.id"
        :class="['app-item', { manage: managing, on: a.id === appId }]"
        :title="a.name"
        @click="managing ? emit('toggle-watch', a.id) : emit('select', a.id)"
      >
        <template v-if="managing">
          <span class="ck"><input type="checkbox" :checked="watched.includes(a.id)" @click.stop @change="emit('toggle-watch', a.id)" /></span>
        </template>
        <span v-if="!managing" class="n">{{ a.name }}</span>
        <span v-if="!managing" class="m">
          <span>{{ a.mode || '' }}</span>
          <span>·</span>
          <span>{{ fmt(a.run_count) }} runs</span>
          <span v-for="t in (a.tags || []).slice(0, 3)" :key="t.id" class="app-tag">{{ t.name }}</span>
        </span>
        <template v-if="managing">
          <span class="ck"><input type="checkbox" :checked="watched.includes(a.id)" @click.stop @change="emit('toggle-watch', a.id)" /></span>
          <span class="n">{{ a.name }}</span>
          <span class="m"><span>{{ fmt(a.run_count) }} runs</span></span>
        </template>
      </button>
    </nav>

    <div class="rail-foot">
      <div class="account-box">
        <div class="account-row">
          <span class="account-user">
            {{ user?.displayName || user?.username }}
            <span v-if="isAdmin" class="badge">管理员</span>
          </span>
          <button class="rail-link" @click="emit('logout')">退出</button>
        </div>
        <div class="account-tenant">
          工作空间：
          <select
            v-if="workspaces.length"
            class="tenant-switch"
            :value="activeWorkspaceId"
            @change="emit('switch-workspace', $event.target.value)"
          >
            <option v-for="w in workspaces" :key="w.id" :value="w.id">{{ w.name }}</option>
          </select>
          <span v-else class="muted small">{{ wsLoading ? '加载中…' : '—' }}</span>
        </div>
        <a v-if="isAdmin" class="rail-link admin-link" href="/admin.html">管理后台（用户）</a>
      </div>
      <div>上次同步 <span>{{ lastSync ? fmtTime(lastSync) : '—' }}</span></div>
    </div>
  </aside>
</template>
