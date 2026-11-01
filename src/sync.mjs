/**
 * Incremental sync: apps + DSL graph + run metadata.
 * Node-level traces are NOT synced here — they are fetched lazily per run.
 */
import { source } from './source.mjs';
import { saveApp, saveRuns, counts, setMeta } from './store.mjs';

export async function syncAll({ days = 30, maxPagesPerApp = 40, log = () => {} } = {}) {
  const started = Date.now();
  const cutoff = new Date(Date.now() - days * 86400000).toISOString();
  const apps = await source.apps();
  log(`apps: ${apps.length}`);

  let runs = 0;
  for (const app of apps) {
    let graph = null;
    try { graph = await source.graph(app.id); } catch (e) { log(`graph ${app.name}: ${e.message}`); }
    saveApp({ ...app, graph });

    let page = 1;
    let appRuns = 0;
    while (page <= maxPagesPerApp) {
      const { data } = await source.runs(app.id, page, 100);
      if (!data.length) break;
      const fresh = data.filter((r) => r.created_at >= cutoff);
      if (fresh.length) {
        saveRuns(app.id, fresh);
        appRuns += fresh.length;
      }
      const oldest = data[data.length - 1]?.created_at;
      if (!fresh.length || (oldest && oldest < cutoff) || data.length < 100) break;
      page++;
    }
    runs += appRuns;
    log(`${app.name}: ${appRuns} runs`);
  }

  const took = Date.now() - started;
  setMeta('last_sync', new Date().toISOString());
  setMeta('last_sync_runs', String(runs));
  return { apps: apps.length, runs, took_ms: took, ...counts() };
}
