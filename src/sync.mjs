/**
 * Incremental sync: apps + DSL graph + run metadata.
 * Node-level traces are NOT synced here — they are fetched lazily per run.
 */
import { source } from './source.mjs';
import { saveApp, saveRuns, counts, setMeta } from './store.mjs';

export async function syncAll({ days = 30, maxPagesPerApp = 40, log = () => {}, appIds = null } = {}) {
  const started = Date.now();
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const all = await source.apps();
  // 只同步选中的应用：勾选后调接口更快
  const apps = appIds?.length ? all.filter((a) => appIds.includes(a.id)) : all;
  log(`apps: ${apps.length}${appIds?.length ? `（选择了 ${appIds.length} 个中的 ${apps.length} 个）` : ''}`);

  let runs = 0;
  for (const app of apps) {
    let graph = null;
    try { graph = await source.graph(app.id); } catch (e) { log(`graph ${app.name}: ${e.message}`); }
    saveApp({ ...app, graph });

    let page = 1;
    let appRuns = 0;
    try {
      while (page <= maxPagesPerApp) {
        const { data, done } = await source.runs(app.id, page, 100, { after: cutoff, mode: app.mode });
        if (!data.length) break;
        const fresh = data.filter((r) => r.created_at >= cutoff);
        if (fresh.length) {
          saveRuns(app.id, fresh);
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
  }

  const took = Date.now() - started;
  setMeta('last_sync', new Date().toISOString());
  setMeta('last_sync_runs', String(runs));
  return { apps: apps.length, runs, took_ms: took, ...counts() };
}
