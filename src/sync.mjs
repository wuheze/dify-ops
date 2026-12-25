/**
 * Incremental sync: apps + DSL graph + run metadata.
 * Node-level traces are NOT synced here — they are fetched lazily per run.
 * source / store 由调用方按产品线传入，互不共享。
 */
export async function syncAll({ source, store, days = 30, maxPagesPerApp = 40, log = () => {}, appIds = null, skipGraph = false, touchMeta = true, onProgress = () => {} } = {}) {
  const started = Date.now();
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const all = await source.apps();
  // appIds 为数组时表示明确的勾选范围（可为空=一个都不同步）；为 null 表示全部
  const filtered = Array.isArray(appIds);
  const apps = filtered ? all.filter((a) => appIds.includes(a.id)) : all;
  log(`apps: ${apps.length}${filtered ? `（勾选 ${appIds.length} 个）` : ''}`);
  onProgress({ phase: 'list', index: 0, total: apps.length, appName: '', runs: 0 });

  // 只同步选中的应用时，仍然把其余应用的元数据存入，保证侧边栏能列出全部应用供勾选
  if (filtered) {
    const selectedIds = new Set(apps.map((a) => a.id));
    for (const a of all) if (!selectedIds.has(a.id)) store.saveApp({ ...a, graph: null });
  }

  let runs = 0;
  for (let i = 0; i < apps.length; i++) {
    const app = apps[i];
    // 进度：正在同步第几个工作流（应用）
    onProgress({ phase: 'app', index: i + 1, total: apps.length, appName: app.name, runs });
    let graph = null;
    // 高频增量检测只需要运行日志，跳过 DSL 拉取（saveApp 的 COALESCE 会保留已有 graph）
    if (!skipGraph) {
      try { graph = await source.graph(app.id); } catch (e) { log(`graph ${app.name}: ${e.message}`); }
    }
    store.saveApp({ ...app, graph });

    let page = 1;
    let appRuns = 0;
    try {
      while (page <= maxPagesPerApp) {
        const { data, done } = await source.runs(app.id, page, 100, { after: cutoff, mode: app.mode });
        if (!data.length) break;
        const fresh = data.filter((r) => r.created_at >= cutoff);
        if (fresh.length) {
          store.saveRuns(app.id, fresh);
          appRuns += fresh.length;
        }
        const oldest = data[data.length - 1]?.created_at;
        if (!fresh.length || (oldest && oldest < cutoff) || done) break;
        page++;
      }
    } catch (e) {
      // 非 workflow / 非对话应用没有对应的日志端点（404），跳过即可
      log(`${app.name}: 跳过 (${e.message})`);
    }
    runs += appRuns;
    log(`${app.name}: ${appRuns} runs`);
    onProgress({ phase: 'app', index: i + 1, total: apps.length, appName: app.name, runs, appRuns, finished: true });
  }
  onProgress({ phase: 'done', index: apps.length, total: apps.length, appName: '', runs });

  const took = Date.now() - started;
  // 清理不属于当前工作空间的应用（全量同步时才清理；按勾选同步时保留全部应用元数据）
  if (!Array.isArray(appIds)) {
    const currentIds = new Set(all.map((a) => a.id));
    const dbApps = store.listApps();
    let pruned = 0;
    for (const a of dbApps) {
      if (!currentIds.has(a.id)) {
        store.pruneApp(a.id);
        pruned++;
      }
    }
    if (pruned) log(`pruned ${pruned} stale apps (not in current workspace)`);
  }
  // 高频检测不写 last_sync，避免每 10 分钟把前端列表刷新回第一页；预警页用 last_risk_check 感知更新
  if (touchMeta) {
    store.setMeta('last_sync', new Date().toISOString());
    store.setMeta('last_sync_runs', String(runs));
  }
  return { ...store.counts(), apps: apps.length, runs, took_ms: took };
}
