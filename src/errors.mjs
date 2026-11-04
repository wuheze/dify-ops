/**
 * 错误看板：把失败运行按「应用 + 失败节点 + 归一化后的错误信息」归类，附带处理状态。
 */
import { classifyError } from './insights.mjs';

export const ERROR_ADVICE = {
  timeout: '外部接口或模型响应超时：开启节点「失败重试」，适当调大超时，异常处理设为「失败分支」，并排查下游服务。',
  ratelimit: '被限流：开启重试、配置备用模型 / 负载均衡，或错峰调用；检查额度是否用尽。',
  code: '代码节点处理到缺失或异常字段：对上游输出判空并给默认值，上游 LLM 用结构化输出约束字段。',
  empty: '检索为空：检查知识库是否覆盖该问题，适当降低 score_threshold 或增大 top_k。',
  other: '查看样本运行的节点追踪，定位输入与报错。',
};

// 去掉 UUID、长数字等易变部分，让同类错误归为一组
export const normalizeError = (msg) => String(msg || '（无错误信息）')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
  .replace(/\d{3,}/g, 'N')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 300);

export function buildErrorGroups(rows, states) {
  const stateMap = new Map(states.map((s) => [`${s.app_id}\u0000${s.sig}`, s]));
  const day = Date.now() - 86400000;
  const groups = new Map();
  for (const r of rows) {
    const message = r.node_error || r.error || '';
    const sig = `${r.node_id || '-'}|${normalizeError(message)}`;
    const key = `${r.app_id}\u0000${sig}`;
    let g = groups.get(key);
    if (!g) {
      g = {
        key, sig, appId: r.app_id, appName: r.app_name, nodeId: r.node_id || null, nodeTitle: r.node_title || null,
        nodeType: r.node_type || null, message: message || '（无错误信息）', count: 0, last24h: 0,
        firstSeen: r.created_at, lastSeen: r.created_at, samples: [],
      };
      groups.set(key, g);
    }
    g.count++;
    if (Date.parse(r.created_at) >= day) g.last24h++;
    if (r.created_at < g.firstSeen) g.firstSeen = r.created_at;
    if (r.created_at > g.lastSeen) { g.lastSeen = r.created_at; g.message = message || g.message; }
    if (g.samples.length < 8) g.samples.push({ id: r.id, created_at: r.created_at, status: 'failed', total_tokens: r.total_tokens, elapsed_time: r.elapsed_time, error: message });
  }
  return [...groups.values()].map((g) => {
    const category = classifyError(g.message);
    const st = stateMap.get(g.key);
    let status = 'open';
    if (st?.status === 'resolved') status = g.lastSeen > st.updated_at ? 'reopened' : 'resolved';
    return { ...g, category, advice: ERROR_ADVICE[category], status, note: st?.note || '', updatedAt: st?.updated_at || null };
  }).sort((a, b) => (b.last24h - a.last24h) || (b.count - a.count));
}
