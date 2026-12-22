/** 全局 reactive 状态（替代原 app.js 里的 state 对象） */
import { reactive } from 'vue';

export const state = reactive({
  // 登录 / 用户
  user: null,
  isAdmin: false,
  workspaces: [],
  activeWorkspaceId: '',
  wsLoading: false,

  // 应用
  apps: [],
  appId: null,
  appSearch: '',
  tagFilter: '',
  hideZero: false,
  managing: false,
  watched: [],

  // 全局
  view: 1,
  days: 7,

  // 看板1
  summary: null,
  runs: [],
  runFilter: 'all',
  runQuery: '',
  page: 1,
  total: 0,
  pageSize: 50,
  lastSync: null,
  syncing: false,

  // 弹窗
  runModal: null,   // { appId, runId, run, nodes, chatTrace, runs }
  cardPreviewOpen: false,

  // 错误看板
  errStatus: 'open',
  errApp: '',
  errDate: '',
  errData: null,
  errOpen: null,

  // 预警
  alertStatus: 'open',
  alertData: null,
  alertOpen: null,

  // 知识库
  wsData: null,
  kbData: null,
  kbSel: null,
  kbDocPage: 1,
  kbDocKeyword: '',

  // 同步轮询
  lastSeenSync: null,
});

/** 路由辅助：不依赖 vue-router，用 URLSearchParams 持久化选中状态 */
export function syncUrl() {
  const u = new URL(location.href);
  if (state.appId) u.searchParams.set('app', state.appId); else u.searchParams.delete('app');
  history.replaceState(null, '', u);
}
