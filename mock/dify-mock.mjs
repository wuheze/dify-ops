/**
 * Mock Dify Console API — mimics the read endpoints the collector depends on.
 * Same shapes as a real Dify instance, so switching DIFY_BASE_URL is a config change.
 *
 *   POST /console/api/login
 *   GET  /console/api/apps
 *   GET  /console/api/apps/:id/workflows/draft      (DSL graph)
 *   GET  /console/api/apps/:id/workflow-runs        (run metadata, paged)
 *   GET  /console/api/apps/:id/workflow-runs/:runId/node-executions
 *
 * Deterministic: same seed -> same history.
 */
import http from 'node:http';

const PORT = Number(process.env.MOCK_PORT || 4191);
const DAYS = Number(process.env.MOCK_DAYS || 30);

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const APPS = [
  {
    id: 'app-ticket-classifier',
    name: '客服工单分类',
    mode: 'workflow',
    description: '接收工单文本，判定类别与紧急度，按类别分流',
    tags: ['workflow', 'production'],
    nodes: [
      { id: 'start', type: 'start', title: '开始', x: 60, y: 240, config: { variables: ['ticket_text', 'customer_tier'] } },
      { id: 'retrieve', type: 'knowledge-retrieval', title: '检索历史工单', x: 250, y: 120, config: { dataset: '历史工单库', top_k: 4 } },
      { id: 'classify', type: 'llm', title: '类别判定', x: 250, y: 360, config: { model: 'deepseek-chat', temperature: 0.1 } },
      { id: 'merge', type: 'variable-aggregator', title: '合并上下文', x: 450, y: 240, config: { output_type: 'object' } },
      { id: 'branch', type: 'if-else', title: '紧急度分支', x: 620, y: 240, config: { cases: ['urgent', 'normal'] } },
      { id: 'urgent_llm', type: 'llm', title: '紧急处理建议', x: 790, y: 120, config: { model: 'deepseek-chat', temperature: 0.3 } },
      { id: 'notify', type: 'http-request', title: '通知值班群', x: 790, y: 360, config: { method: 'POST', url: 'https://hooks.example.com/oncall' } },
      { id: 'format', type: 'template-transform', title: '格式化输出', x: 950, y: 240, config: {} },
      { id: 'end', type: 'end', title: '结束', x: 1090, y: 240, config: {} },
    ],
    edges: [
      ['start', 'retrieve'], ['start', 'classify'], ['retrieve', 'merge'], ['classify', 'merge'],
      ['merge', 'branch'], ['branch', 'urgent_llm'], ['branch', 'notify'], ['urgent_llm', 'format'],
      ['notify', 'format'], ['format', 'end'],
    ],
    costPerRun: 1400,
  },
  {
    id: 'app-kb-chat',
    name: '内部知识库问答',
    mode: 'advanced-chat',
    description: '面向员工的产品文档问答，带知识库检索与会话记忆',
    tags: ['chat', 'internal'],
    nodes: [
      { id: 'start', type: 'start', title: '开始', x: 60, y: 260, config: { variables: ['sys.query'] } },
      { id: 'rewrite', type: 'llm', title: '问题改写', x: 250, y: 260, config: { model: 'deepseek-chat', temperature: 0.2 } },
      { id: 'retrieve', type: 'knowledge-retrieval', title: '知识库检索', x: 450, y: 260, config: { dataset: '产品文档', top_k: 6 } },
      { id: 'grade', type: 'if-else', title: '相关度判断', x: 650, y: 260, config: { cases: ['score > 0.6'] } },
      { id: 'answer', type: 'llm', title: '生成回答', x: 850, y: 160, config: { model: 'deepseek-chat', temperature: 0.5 } },
      { id: 'fallback', type: 'llm', title: '兜底回复', x: 850, y: 370, config: { model: 'deepseek-chat', temperature: 0.4 } },
      { id: 'reply', type: 'answer', title: '回复', x: 1050, y: 260, config: {} },
    ],
    edges: [
      ['start', 'rewrite'], ['rewrite', 'retrieve'], ['retrieve', 'grade'], ['grade', 'answer'],
      ['grade', 'fallback'], ['answer', 'reply'], ['fallback', 'reply'],
    ],
    costPerRun: 3100,
  },
  {
    id: 'app-contract-extract',
    name: '合同条款抽取',
    mode: 'workflow',
    description: '从上传合同中抽取关键条款、金额与到期日',
    tags: ['workflow', 'batch'],
    nodes: [
      { id: 'start', type: 'start', title: '开始', x: 60, y: 240, config: { variables: ['file'] } },
      { id: 'extract', type: 'document-extractor', title: '文档解析', x: 240, y: 240, config: { format: 'pdf' } },
      { id: 'chunk', type: 'code', title: '条款切分', x: 430, y: 240, config: { language: 'python3' } },
      { id: 'llm', type: 'llm', title: '条款抽取', x: 620, y: 240, config: { model: 'deepseek-reasoner', temperature: 0 } },
      { id: 'validate', type: 'code', title: '字段校验', x: 810, y: 240, config: { language: 'python3' } },
      { id: 'retry', type: 'if-else', title: '是否需要重试', x: 980, y: 240, config: { cases: ['invalid'] } },
      { id: 'end', type: 'end', title: '结束', x: 1150, y: 240, config: {} },
    ],
    edges: [
      ['start', 'extract'], ['extract', 'chunk'], ['chunk', 'llm'], ['llm', 'validate'],
      ['validate', 'retry'], ['retry', 'end'],
    ],
    costPerRun: 5200,
  },
];

const APP_BY_ID = new Map(APPS.map((a) => [a.id, a]));

/** Deterministic per-app run history. */
function buildRuns(app) {
  const rnd = mulberry32(hashString(app.id));
  const runs = [];
  const now = new Date();
  let seq = 0;
  for (let d = DAYS - 1; d >= 0; d--) {
    const day = new Date(now.getTime() - d * 86400000);
    const dow = day.getDay();
    const base = app.id === 'app-kb-chat' ? 140 : app.id === 'app-contract-extract' ? 45 : 220;
    const weekendFactor = dow === 0 || dow === 6 ? 0.35 : 1;
    const growth = 1 + (DAYS - d) / (DAYS * 3);
    const count = Math.round(base * weekendFactor * growth * (0.8 + rnd() * 0.4));
    for (let i = 0; i < count; i++) {
      const ts = new Date(day);
      ts.setHours(8 + Math.floor(rnd() * 12), Math.floor(rnd() * 60), Math.floor(rnd() * 60), 0);
      const fail = rnd() < 0.035;
      const slow = rnd() < 0.06;
      const tokens = Math.round(app.costPerRun * (0.6 + rnd() * 0.9));
      runs.push({
        id: `${app.id}-run-${String(++seq).padStart(5, '0')}`,
        app_id: app.id,
        workflow_id: `${app.id}-wf`,
        status: fail ? 'failed' : 'succeeded',
        total_tokens: fail ? Math.round(tokens * 0.4) : tokens,
        total_price: Number((tokens * 0.000002).toFixed(6)),
        elapsed_time: Math.round((slow ? 9000 : 1800) + rnd() * 2500),
        created_at: ts.toISOString(),
        conversation_id: app.mode === 'advanced-chat' ? `conv-${Math.floor(rnd() * 900)}` : null,
        inputs: app.mode === 'advanced-chat'
          ? { 'sys.query': sampleQuery(rnd) }
          : { ticket_text: sampleTicket(rnd), customer_tier: rnd() > 0.7 ? 'vip' : 'normal' },
        outputs: fail ? null : sampleOutput(app, rnd),
        error: fail ? pickError(rnd) : null,
        _seed: Math.floor(rnd() * 1e9),
      });
    }
  }
  return runs.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

function sampleTicket(r) {
  const t = ['登录后一直转圈', '发票抬头开错了', '会员自动续费没扣款', '导出的报表是空的', '页面显示 502'];
  return t[Math.floor(r() * t.length)];
}
function sampleQuery(r) {
  const q = ['如何配置单点登录', '导出功能在哪', '支持哪些浏览器', 'API 限流是多少', '怎么添加成员'];
  return q[Math.floor(r() * q.length)];
}
function sampleOutput(app, r) {
  if (app.id === 'app-kb-chat') return { answer: '根据文档，你可以在「设置 → 安全」中开启单点登录…' };
  if (app.id === 'app-contract-extract') return { amount: 128000, currency: 'CNY', expires_at: '2027-03-31', party: '示例科技有限公司' };
  return { category: ['咨询', '故障', '投诉'][Math.floor(r() * 3)], urgent: r() > 0.7 };
}
function pickError(r) {
  const e = ['HTTP request failed: timeout after 10000ms', 'model rate limit exceeded', 'knowledge retrieval returned 0 chunks', 'code node raised KeyError: amount'];
  return e[Math.floor(r() * e.length)];
}

/** Deterministic node-level trace for one run (lazy: generated on request). */
function buildNodeExecutions(app, run) {
  const rnd = mulberry32(run._seed || hashString(run.id));
  const failIndex = run.status === 'failed' ? 1 + Math.floor(rnd() * (app.nodes.length - 2)) : -1;
  let remaining = run.total_tokens;
  return app.nodes.map((n, i) => {
    const status = run.status === 'failed' && i === failIndex ? 'failed' : i > failIndex && failIndex >= 0 ? 'skipped' : 'succeeded';
    const tokens = status === 'succeeded' && n.type === 'llm' ? Math.min(remaining, Math.round(200 + rnd() * 900)) : 0;
    remaining -= tokens;
    const elapsed = status === 'skipped' ? 0 : Math.round(80 + rnd() * (n.type === 'llm' ? 2200 : 500));
    return {
      id: `${run.id}-node-${n.id}`,
      workflow_run_id: run.id,
      node_id: n.id,
      node_type: n.type,
      title: n.title,
      index: i + 1,
      status,
      elapsed_time: elapsed,
      execution_metadata: { total_tokens: tokens, total_price: Number((tokens * 0.000002).toFixed(6)) },
      inputs: nodeInputs(app, n, run, rnd),
      outputs: status === 'failed' ? null : nodeOutputs(app, n, run, rnd),
      process_data: n.type === 'llm' ? { model_mode: 'chat', prompts: [{ role: 'system', text: `你是${app.name}的处理助手…` }], usage: { prompt_tokens: Math.round(tokens * 0.7), completion_tokens: Math.round(tokens * 0.3) } }
        : n.type === 'knowledge-retrieval' ? { retrieval_mode: 'multiple', top_k: n.config.top_k } : {},
      error: status === 'failed' ? run.error : null,
    };
  });
}

function nodeInputs(app, n, run, rnd) {
  switch (n.type) {
    case 'start': return { ...run.inputs };
    case 'llm': return { prompt: n.title, query: run.inputs['sys.query'] || run.inputs.ticket_text || '' };
    case 'knowledge-retrieval': return { query: run.inputs['sys.query'] || run.inputs.ticket_text || '', top_k: n.config.top_k };
    case 'if-else': return { score: Number((0.4 + rnd() * 0.5).toFixed(2)) };
    case 'http-request': return { url: n.config.url, body: { ticket: run.inputs.ticket_text } };
    case 'code': return { code: '# 业务逻辑', input: run.inputs };
    case 'document-extractor': return { file: 'contract.pdf' };
    default: return {};
  }
}
function nodeOutputs(app, n, run, rnd) {
  switch (n.type) {
    case 'start': return { ticket_text: run.inputs.ticket_text, 'sys.query': run.inputs['sys.query'] };
    case 'knowledge-retrieval': return { result: [1, 2, 3].map((k) => ({ content: `相关片段 ${k}：…`, score: Number((0.9 - k * 0.12 + rnd() * 0.05).toFixed(2)), dataset: n.config.dataset })) };
    case 'llm': return { text: n.title === '类别判定' ? '{"category":"故障","urgent":true}' : '根据检索到的文档，答案是……', usage: { total_tokens: 640 } };
    case 'if-else': return { result: rnd() > 0.6 ? 'true' : 'false' };
    case 'http-request': return { status_code: 200, body: { ok: true } };
    case 'code': return { result: { chunks: 7 } };
    case 'document-extractor': return { text: '合同正文…', pages: 12 };
    case 'template-transform': return { output: '工单已分类' };
    case 'answer': return { answer: '根据文档……' };
    case 'end': return run.outputs || {};
    case 'variable-aggregator': return { output: { history: '…', category: '故障' } };
    default: return {};
  }
}

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const RUNS = new Map(APPS.map((a) => [a.id, buildRuns(a)]));
const RUN_BY_ID = new Map();
for (const list of RUNS.values()) for (const r of list) RUN_BY_ID.set(r.id, r);

/** 对话应用：把运行记录按 3 条一组打包成会话，消息即运行（确定性） */
const CHAT_GROUPS = new Map();
function chatGroups(app) {
  if (CHAT_GROUPS.has(app.id)) return CHAT_GROUPS.get(app.id);
  const groups = [];
  (RUNS.get(app.id) || []).forEach((r, i) => {
    if (i % 3 === 0) groups.push({ id: `${app.id}-conv-${groups.length + 1}`, msgs: [] });
    groups[groups.length - 1].msgs.push(r);
  });
  CHAT_GROUPS.set(app.id, groups);
  return groups;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const send = (code, obj) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(obj));
  };
  const page = Number(url.searchParams.get('page') || 1);
  const limit = Number(url.searchParams.get('limit') || 20);

  if (req.method === 'POST' && p === '/console/api/login') {
    return send(200, { result: 'success', data: { access_token: 'mock-token', refresh_token: 'mock-refresh' } });
  }
  if (p === '/console/api/apps') {
    return send(200, { data: APPS.map((a) => ({ id: a.id, name: a.name, mode: a.mode, description: a.description, tags: a.tags })), total: APPS.length, page, limit });
  }
  const appMatch = p.match(/^\/console\/api\/apps\/([^/]+)$/);
  if (appMatch) {
    const a = APP_BY_ID.get(appMatch[1]);
    return a ? send(200, { id: a.id, name: a.name, mode: a.mode, description: a.description }) : send(404, { code: 'not_found' });
  }
  const draftMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/workflows\/draft$/);
  if (draftMatch) {
    const a = APP_BY_ID.get(draftMatch[1]);
    if (!a) return send(404, { code: 'not_found' });
    return send(200, {
      id: `${a.id}-wf`, version: 'draft', graph: {
        nodes: a.nodes.map((n) => ({ id: n.id, type: n.type, position: { x: n.x, y: n.y }, data: { type: n.type, title: n.title, ...n.config } })),
        edges: a.edges.map(([s, t], i) => ({ id: `e${i}`, source: s, target: t })),
      },
    });
  }
  const runsMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/workflow-runs$/);
  if (runsMatch) {
    const list = RUNS.get(runsMatch[1]) || [];
    const start = (page - 1) * limit;
    return send(200, {
      data: list.slice(start, start + limit).map(({ _seed, ...r }) => r),
      total: list.length, page, limit,
    });
  }
  const appLogsMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/workflow-app-logs$/);
  if (appLogsMatch) {
    const app = APP_BY_ID.get(appLogsMatch[1]);
    // 与真实 Dify 一致：对话/聊天流应用没有 workflow-app-logs，日志走 chat-conversations
    if (!app || app.mode === 'advanced-chat') return send(404, { code: 'not_found' });
    const list = RUNS.get(appLogsMatch[1]) || [];
    const start = (page - 1) * limit;
    const slice = list.slice(start, start + limit);
    return send(200, {
      data: slice.map((r) => {
        // 与真实 Dify 一致：app-logs 的 workflow_run 不带 inputs/outputs（恒为 null），
        // 需通过 enrich（node-executions 的 start/end）回填
        const { _seed, inputs, outputs, ...run } = r;
        return {
          id: `${r.id}-log`,
          workflow_run: {
            ...run,
            triggered_from: 'service-api',
            total_steps: 10,
            exceptions_count: r.status === 'failed' ? 1 : 0,
            version: '2026-01-01 00:00:00.000000',
          },
          details: { trigger_metadata: {} },
          created_from: 'service-api',
          created_by_role: 'end_user',
          created_by_account: null,
          created_by_end_user: { id: 'mock-end-user', type: 'service-api', is_anonymous: false, session_id: 'mock-session' },
          created_at: run.created_at,
        };
      }),
      total: list.length, page, limit, has_more: start + limit < list.length,
    });
  }
  // 对话应用日志：会话 + 消息（每条消息 = 一次运行）
  const convMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/chat-conversations$/);
  if (convMatch) {
    const app = APP_BY_ID.get(convMatch[1]);
    if (!app || app.mode !== 'advanced-chat') return send(404, { code: 'not_found' });
    const groups = chatGroups(app);
    const start = new Date(url.searchParams.get('start') || 0).getTime();
    const end = new Date(url.searchParams.get('end') || Date.now() + 86400000).getTime();
    const inRange = groups.filter((g) => {
      const first = new Date(g.msgs[0].created_at).getTime();
      const last = new Date(g.msgs[g.msgs.length - 1].created_at).getTime();
      return last >= start && first <= end;
    });
    const s = (page - 1) * limit;
    return send(200, {
      data: inRange.slice(s, s + limit).map((g) => ({
        id: g.id, name: g.msgs[0].inputs['sys.query']?.slice(0, 10) || `对话 ${g.id.slice(-3)}`,
        inputs: g.msgs[0].inputs, status: 'normal',
        created_at: g.msgs[0].created_at, updated_at: g.msgs[g.msgs.length - 1].created_at,
        message_count: g.msgs.length,
      })),
      total: inRange.length, page, limit,
    });
  }
  const chatMsgMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/chat-messages$/);
  if (chatMsgMatch) {
    const app = APP_BY_ID.get(chatMsgMatch[1]);
    const convId = url.searchParams.get('conversation_id');
    const g = app && CHAT_GROUPS.get(app.id)?.find((x) => x.id === convId);
    if (!app || !g) return send(404, { code: 'not_found' });
    return send(200, {
      data: g.msgs.map((r) => ({
        id: `${r.id}-msg`, conversation_id: g.id,
        // 与真实场景一致：query 是用户输入，inputs 是额外参数
        inputs: { language: 'zh' },
        query: r.inputs['sys.query'] ?? '', answer: r.outputs?.answer ?? null,
        status: r.status === 'failed' ? 'error' : 'normal', error: r.error ?? null,
        message_tokens: Math.round(r.total_tokens * 0.7), answer_tokens: Math.round(r.total_tokens * 0.3),
        total_token_count: r.total_tokens, latency: r.elapsed_time / 1000, elapsed_time: r.elapsed_time,
        created_at: r.created_at, workflow_run_id: `${r.id}-wf`,
      })),
      total: g.msgs.length,
    });
  }
  const nodesMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/workflow-runs\/([^/]+)\/node-executions$/);
  if (nodesMatch) {
    const app = APP_BY_ID.get(nodesMatch[1]);
    const run = RUN_BY_ID.get(nodesMatch[2]);
    if (!app || !run) return send(404, { code: 'not_found' });
    return send(200, { data: buildNodeExecutions(app, run), total: app.nodes.length });
  }
  return send(404, { code: 'not_found', path: p });
});

server.listen(PORT, '127.0.0.1', () => {
  const totalRuns = [...RUNS.values()].reduce((n, l) => n + l.length, 0);
  console.log(`mock dify api on http://127.0.0.1:${PORT}  apps=${APPS.length} runs=${totalRuns} days=${DAYS}`);
});
