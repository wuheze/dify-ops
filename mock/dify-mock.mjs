/**
 * Mock Dify Console API — mimics the read endpoints the collector depends on.
 * Same shapes as a real Dify instance, so switching DIFY_BASE_URL is a config change.
 *
 *   POST /console/api/login
 *   GET  /console/api/apps
 *   GET  /console/api/apps/:id/workflows/draft      (DSL graph)
 *   GET  /console/api/apps/:id/workflow-app-logs    (workflow logs, paged)
 *   GET  /console/api/apps/:id/chat-conversations   (chatflow logs)
 *   GET  /console/api/apps/:id/chat-messages
 *   GET  /console/api/apps/:id/workflow-runs/:runId/node-executions
 *
 * Deterministic: same seed -> same history. 每条运行按「话题」生成，话题决定检索相关度、
 * 走哪个分支、失败类型和输出，便于在看板2 演示话题洞察与 DSL 优化建议。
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

const llm = (name, temperature, prompt) => ({
  model: { provider: 'deepseek', name, mode: 'chat', completion_params: { temperature } },
  prompt_template: [{ role: 'system', text: prompt }],
});

/** 节点 data 与真实 Dify DSL 同形（variables / model / multiple_retrieval_config / cases / retry_config …） */
const APPS = [
  {
    id: 'app-ticket-classifier',
    name: '客服工单分类',
    mode: 'workflow',
    description: '接收工单文本，判定类别与紧急度，按类别分流',
    tags: ['workflow', 'production'],
    nodes: [
      { id: 'start', type: 'start', title: '开始', x: 40, y: 240, data: { variables: [
        { variable: 'ticket_text', label: '工单内容', type: 'paragraph', required: true },
        { variable: 'customer_tier', label: '客户等级', type: 'select', options: ['normal', 'vip'] },
      ] } },
      { id: 'retrieve', type: 'knowledge-retrieval', title: '检索历史工单', x: 220, y: 120, data: { dataset_names: ['历史工单库'], retrieval_mode: 'multiple', multiple_retrieval_config: { top_k: 4, score_threshold: 0.5 } } },
      { id: 'classify', type: 'llm', title: '类别判定', x: 220, y: 360, data: llm('deepseek-chat', 0.7, '你是客服工单分类助手。根据工单内容判断类别（咨询/故障/投诉/账务）和是否紧急，输出 JSON。') },
      { id: 'merge', type: 'variable-aggregator', title: '合并上下文', x: 400, y: 240, data: { output_type: 'object' } },
      { id: 'branch', type: 'if-else', title: '紧急度分支', x: 570, y: 240, data: { cases: [
        { case_id: 'urgent', logical_operator: 'and', conditions: [{ variable_selector: ['classify', 'urgent'], comparison_operator: 'is', value: 'true' }] },
        { case_id: 'vip', logical_operator: 'and', conditions: [{ variable_selector: ['start', 'customer_tier'], comparison_operator: 'is', value: 'VIP' }] },
      ] } },
      { id: 'urgent_llm', type: 'llm', title: '紧急处理建议', x: 760, y: 90, data: llm('deepseek-chat', 0.3, '为紧急工单生成处理建议。') },
      { id: 'notify', type: 'http-request', title: '通知值班群', x: 930, y: 90, data: { method: 'POST', url: 'https://hooks.example.com/oncall', timeout: { connect: 5, read: 10, write: 10 }, retry_config: { retry_enabled: false, max_retries: 0 } } },
      { id: 'vip_route', type: 'llm', title: 'VIP 专属处理', x: 760, y: 240, data: llm('deepseek-chat', 0.3, '为 VIP 客户生成专属回复。') },
      { id: 'format', type: 'template-transform', title: '格式化输出', x: 1090, y: 240, data: {} },
      { id: 'end', type: 'end', title: '结束', x: 1250, y: 240, data: {} },
    ],
    edges: [
      ['start', 'retrieve'], ['start', 'classify'], ['retrieve', 'merge'], ['classify', 'merge'],
      ['merge', 'branch'], ['branch', 'urgent_llm', 'urgent'], ['urgent_llm', 'notify'], ['notify', 'format'],
      ['branch', 'vip_route', 'vip'], ['vip_route', 'format'], ['branch', 'format', 'false'], ['format', 'end'],
    ],
    base: 220,
  },
  {
    id: 'app-kb-chat',
    name: '内部知识库问答',
    mode: 'advanced-chat',
    description: '面向员工的产品文档问答，带知识库检索与会话记忆',
    tags: ['chat', 'internal'],
    nodes: [
      { id: 'start', type: 'start', title: '开始', x: 40, y: 260, data: { variables: [] } },
      { id: 'rewrite', type: 'llm', title: '问题改写', x: 220, y: 260, data: llm('deepseek-chat', 0.2, '结合会话历史，把用户问题改写为独立、完整的检索问题。') },
      { id: 'retrieve', type: 'knowledge-retrieval', title: '知识库检索', x: 400, y: 260, data: { dataset_names: ['产品文档'], retrieval_mode: 'multiple', multiple_retrieval_config: { top_k: 6, score_threshold: 0.3, reranking_enable: true } } },
      { id: 'grade', type: 'if-else', title: '相关度判断', x: 580, y: 260, data: { cases: [
        { case_id: 'true', logical_operator: 'and', conditions: [{ variable_selector: ['retrieve', 'result'], comparison_operator: 'not empty', value: '' }] },
      ] } },
      { id: 'answer', type: 'llm', title: '生成回答', x: 770, y: 160, data: llm('deepseek-chat', 0.5, `你是公司内部产品文档助手。请严格依据检索到的文档回答，引用原文，回答要结构化、分点说明，必要时给出操作路径和注意事项。${'（规范说明）'.repeat(60)}`) },
      { id: 'fallback', type: 'llm', title: '兜底回复', x: 770, y: 370, data: llm('deepseek-chat', 0.4, '文档中没有相关内容时，礼貌说明并引导用户联系管理员。') },
      { id: 'reply', type: 'answer', title: '回复', x: 960, y: 260, data: {} },
    ],
    edges: [
      ['start', 'rewrite'], ['rewrite', 'retrieve'], ['retrieve', 'grade'], ['grade', 'answer', 'true'],
      ['grade', 'fallback', 'false'], ['answer', 'reply'], ['fallback', 'reply'],
    ],
    base: 140,
  },
  {
    id: 'app-contract-extract',
    name: '合同条款抽取',
    mode: 'workflow',
    description: '从上传合同中抽取关键条款、金额与到期日',
    tags: ['workflow', 'batch'],
    nodes: [
      { id: 'start', type: 'start', title: '开始', x: 40, y: 240, data: { variables: [
        { variable: 'file', label: '合同文件', type: 'file', required: true },
        { variable: 'contract_type', label: '合同类型', type: 'select', options: ['采购合同', '销售合同', '租赁合同', '服务协议'] },
      ] } },
      { id: 'extract', type: 'document-extractor', title: '文档解析', x: 210, y: 240, data: { is_array_file: false } },
      { id: 'chunk', type: 'code', title: '条款切分', x: 380, y: 240, data: { code_language: 'python3' } },
      { id: 'llm', type: 'llm', title: '条款抽取', x: 550, y: 240, data: llm('deepseek-reasoner', 0, '从合同条款中抽取 amount / currency / expires_at / party，输出 JSON。') },
      { id: 'validate', type: 'code', title: '字段校验', x: 720, y: 240, data: { code_language: 'python3' } },
      { id: 'retry', type: 'if-else', title: '是否需要复核', x: 890, y: 240, data: { cases: [
        { case_id: 'true', logical_operator: 'and', conditions: [{ variable_selector: ['validate', 'invalid'], comparison_operator: 'is', value: 'true' }] },
      ] } },
      { id: 'review', type: 'http-request', title: '推送人工复核', x: 1060, y: 120, data: { method: 'POST', url: 'https://oa.example.com/review', timeout: { connect: 5, read: 30, write: 30 }, retry_config: { retry_enabled: true, max_retries: 2 } } },
      { id: 'end', type: 'end', title: '结束', x: 1230, y: 240, data: {} },
    ],
    edges: [
      ['start', 'extract'], ['extract', 'chunk'], ['chunk', 'llm'], ['llm', 'validate'],
      ['validate', 'retry'], ['retry', 'review', 'true'], ['review', 'end'], ['retry', 'end', 'false'],
    ],
    base: 45,
  },
];

// 与真实 Dify 一致：所有 id 都是 UUID（控制台路由是 <uuid:app_id> 等）。key 仅供 mock 内部区分应用
function uuidOf(str) {
  let h = '';
  for (let i = 0; h.length < 32; i++) h += hashString(`${i}:${str}`).toString(16).padStart(8, '0');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${'89ab'[parseInt(h[16], 16) % 4]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
for (const a of APPS) { a.key = a.id; a.id = uuidOf(a.key); a.workflowId = uuidOf(`${a.key}-workflow`); }
const ts = (iso) => Math.floor(Date.parse(iso) / 1000);
const CREATED_AT = ts('2026-01-01T08:00:00+08:00');
const ACCOUNT = { id: uuidOf('account-admin'), name: 'admin', email: 'admin@example.com' };
const END_USER = { id: uuidOf('end-user'), type: 'service-api', is_anonymous: false, session_id: 'mock-session' };
const APP_BY_ID = new Map(APPS.map((a) => [a.id, a]));

/**
 * 话题画像：w 权重；since 只在最近 N 天出现（上升话题）；gap 知识库缺内容（检索分低→兜底）。
 */
const KB_TOPICS = [
  { name: '单点登录', w: 22, phrases: ['如何配置单点登录', '单点登录 SSO 怎么接入', '单点登录回调地址报错', '单点登录支持 LDAP 吗', 'SSO 单点登录后跳转空白页', '企业微信单点登录怎么配置'],
    answer: '在「设置 → 安全 → 单点登录」中填写 IdP 元数据，回调地址为 https://<域名>/sso/callback …' },
  { name: '报表导出', w: 18, phrases: ['报表导出在哪里', '导出 Excel 乱码', '报表导出很慢', '定时导出报表怎么设置', '导出数据超过 10 万行怎么办', '报表导出 Excel 格式错乱'],
    answer: '在报表页右上角点击「导出」，支持 Excel / CSV，超过 10 万行请使用异步导出…' },
  { name: 'API 限流', w: 16, gap: true, phrases: ['API 限流是多少', '接口返回 429 怎么办', 'API 调用频率限制能调高吗', 'API 限流规则按什么计算', 'API 返回 429 限流怎么重试', '开放平台 API 限流阈值'] },
  { name: '成员权限', w: 15, phrases: ['怎么添加成员', '成员权限怎么设置', '如何移除离职成员', '批量导入成员', '管理员权限怎么转让', '成员权限分组怎么配置'],
    answer: '管理员可在「组织 → 成员」中邀请成员并分配角色，权限分组在「角色管理」配置…' },
  { name: '发票计费', w: 12, gap: true, phrases: ['发票怎么开', '套餐价格是多少', '按量计费怎么算', '发票抬头怎么修改', '续费发票在哪里下载', '计费账单看不懂'] },
  { name: '浏览器兼容', w: 7, phrases: ['支持哪些浏览器', 'IE 浏览器打不开', 'Safari 浏览器显示异常', '浏览器兼容性要求'],
    answer: '支持 Chrome / Edge / Firefox / Safari 最新两个版本，不支持 IE…' },
  { name: '数据迁移', w: 14, since: 8, gap: true, phrases: ['数据迁移到新版本', '历史数据迁移工具在哪', '数据迁移失败怎么办', '旧系统数据迁移要多久'] },
];

const TICKET_TOPICS = [
  { name: '登录异常', w: 22, cat: '故障', urgent: 0.1, phrases: ['登录后一直转圈', '登录提示密码错误但密码是对的', '手机验证码收不到无法登录', '登录页面打不开'] },
  { name: '发票问题', w: 16, cat: '账务', urgent: 0.05, phrases: ['发票抬头开错了', '电子发票一直没收到', '电子发票下载失败', '发票金额和订单不一致'] },
  { name: '支付扣款', w: 18, cat: null, urgent: 0.35, phrases: ['会员自动续费没扣款', '重复扣款了要退款', '支付成功但订单未生效', '扣款金额不对'] },
  { name: '系统故障', w: 16, cat: '故障', urgent: 0.9, phrases: ['页面显示 502', '系统打不开报 502 错误', '接口超时页面卡死', '后台服务不可用'] },
  { name: '报表数据', w: 14, cat: '咨询', urgent: 0.05, phrases: ['导出的报表是空的', '报表数据和实际不一致', '报表统计口径是什么'] },
  { name: '退款进度', w: 16, since: 9, cat: '投诉', urgent: 0.2, phrases: ['申请退款多久到账', '退款被拒绝了', '退款一直显示处理中'] },
];
const TICKET_SUFFIX = ['', '', '', '', '', '，急！', '，麻烦尽快处理', '，请帮忙看下'];
const CONTRACT_TYPES = ['采购合同', '销售合同', '租赁合同', '服务协议'];

const pick = (r, arr) => arr[Math.floor(r() * arr.length)];
function pickTopic(r, topics, daysAgo) {
  const live = topics.filter((t) => !t.since || daysAgo < t.since);
  const total = live.reduce((n, t) => n + t.w, 0);
  let x = r() * total;
  for (const t of live) { x -= t.w; if (x < 0) return t; }
  return live[live.length - 1];
}

/** 生成一次运行的节点执行轨迹（只包含真正执行过的节点，与真实 Dify 一致：未走的分支不出现） */
function plan(app, r, daysAgo) {
  const steps = []; // { id, ms, tokens, inputs, outputs, status, error }
  const node = (id) => app.nodes.find((n) => n.id === id);
  const add = (id, ms, tokens, inputs, outputs, error = null) => steps.push({ id, ms: Math.round(ms), tokens: Math.round(tokens), inputs, outputs: error ? null : outputs, status: error ? 'failed' : 'succeeded', error });
  const fail = (p) => r() < p;
  let inputs; let outputs = null; let error = null;

  if (app.key === 'app-kb-chat') {
    const t = pickTopic(r, KB_TOPICS, daysAgo);
    const q = pick(r, t.phrases);
    inputs = { 'sys.query': q };
    add('start', 5, 0, { language: 'zh' }, {});
    add('rewrite', 400 + r() * 500, 150 + r() * 100, { query: q }, { text: q });
    const score = t.gap ? 0.3 + r() * 0.35 : 0.62 + r() * 0.3;
    const hits = t.gap && r() < 0.25 ? 0 : 6;
    if (t.gap && fail(0.05)) {
      error = 'knowledge retrieval returned 0 chunks';
      add('retrieve', 300 + r() * 400, 0, { query: q }, null, error);
    } else {
      add('retrieve', 300 + r() * 400, 0, { query: q },
        { result: Array.from({ length: hits }, (_, k) => ({ title: `${t.name}文档-${k + 1}`, content: `相关片段 ${k + 1}：…`, metadata: { score: Number(Math.max(0, score - k * 0.05).toFixed(3)), dataset_name: '产品文档' } })) });
      const ok = hits > 0 && score >= 0.6;
      add('grade', 3, 0, { score }, { result: ok, selected_case_id: ok ? 'true' : 'false' });
      if (ok) {
        if (fail(0.025)) { error = 'model rate limit exceeded'; add('answer', 1200 + r() * 600, 0, { query: q }, null, error); }
        else {
          add('answer', 2400 + r() * 2600, 1100 + r() * 700, { query: q }, { text: t.answer });
          outputs = { answer: t.answer };
        }
      } else {
        const a = `抱歉，暂未在文档中找到与「${q}」相关的内容，建议联系管理员或提交工单。`;
        add('fallback', 600 + r() * 400, 200 + r() * 100, { query: q }, { text: a });
        outputs = { answer: a };
      }
      if (outputs) add('reply', 5, 0, outputs, outputs);
    }
  } else if (app.key === 'app-ticket-classifier') {
    const t = pickTopic(r, TICKET_TOPICS, daysAgo);
    const text = pick(r, t.phrases) + pick(r, TICKET_SUFFIX);
    const tier = r() > 0.75 ? 'vip' : 'normal';
    inputs = { ticket_text: text, customer_tier: tier };
    add('start', 5, 0, inputs, inputs);
    add('retrieve', 250 + r() * 300, 0, { query: text }, { result: [1, 2, 3].map((k) => ({ title: `历史工单 ${k}`, content: '…', metadata: { score: Number((0.85 - k * 0.1).toFixed(2)) } })) });
    const urgent = r() < t.urgent;
    const category = t.cat || (r() < 0.45 ? '账务' : r() < 0.65 ? '投诉' : '咨询');
    if (fail(0.015)) {
      error = 'model rate limit exceeded';
      add('classify', 800 + r() * 400, 0, { query: text }, null, error);
    } else {
      add('classify', 900 + r() * 900, 380 + r() * 200, { query: text }, { text: JSON.stringify({ category, urgent }) });
      add('merge', 3, 0, {}, { output: { category, urgent } });
      add('branch', 3, 0, { urgent, customer_tier: tier }, { result: urgent, selected_case_id: urgent ? 'urgent' : 'false' });
      if (urgent) {
        add('urgent_llm', 1500 + r() * 1500, 600 + r() * 300, { query: text }, { text: '建议立即排查…' });
        if (fail(0.14)) error = 'HTTP request failed: timeout after 10000ms';
        add('notify', error ? 10000 : 200 + r() * 400, 0, { body: { ticket: text } }, { status_code: 200, body: '{"ok":true}' }, error);
      }
      if (!error) {
        outputs = { category, urgent, reply: urgent ? '已通知值班同学优先处理' : '已按类别分流' };
        add('format', 5, 0, outputs, { output: JSON.stringify(outputs) });
        add('end', 3, 0, outputs, outputs);
      }
    }
  } else {
    const type = pick(r, CONTRACT_TYPES);
    const fname = `合同-${Math.floor(r() * 9000 + 1000)}.pdf`;
    const fid = uuidOf(fname + r());
    inputs = { file: { dify_model_identity: '__dify__file__', id: fid, tenant_id: uuidOf('tenant'), type: 'document', transfer_method: 'local_file', remote_url: null, related_id: fid, filename: fname, extension: '.pdf', mime_type: 'application/pdf', size: 80000 + Math.floor(r() * 900000), url: `/files/${fid}/file-preview` }, contract_type: type };
    add('start', 5, 0, inputs, inputs);
    add('extract', 400 + r() * 800, 0, { file: inputs.file.filename }, { text: '合同正文…', pages: 8 + Math.floor(r() * 20) });
    add('chunk', 50 + r() * 100, 0, { code: '# 切分' }, { chunks: 6 + Math.floor(r() * 10) });
    if (fail(0.012)) {
      error = 'model rate limit exceeded';
      add('llm', 3000, 0, { prompt: '条款抽取' }, null, error);
    } else {
      const noExpire = type === '服务协议' && r() < 0.6;
      const out = { amount: Math.round(10000 + r() * 500000), currency: 'CNY', party: pick(r, ['示例科技有限公司', '华东物流集团', '星河软件', '远航制造']) };
      if (!noExpire) out.expires_at = `2027-0${1 + Math.floor(r() * 9)}-28`;
      add('llm', 8000 + r() * 9000, 3600 + r() * 2400, { prompt: '条款抽取' }, { text: JSON.stringify(out) });
      if (type === '租赁合同' && fail(0.12)) {
        error = "code node raised KeyError: 'amount'";
        add('validate', 40, 0, { input: out }, null, error);
      } else {
        const invalid = noExpire;
        add('validate', 30 + r() * 40, 0, { input: out }, { invalid });
        add('retry', 3, 0, { invalid }, { result: invalid, selected_case_id: invalid ? 'true' : 'false' });
        if (invalid) add('review', 300 + r() * 500, 0, { body: out }, { status_code: 200 });
        outputs = out;
        add('end', 3, 0, out, out);
      }
    }
  }
  const nodes = steps.map((s, i) => {
    const n = node(s.id);
    const usage = { prompt_tokens: Math.round(s.tokens * 0.7), completion_tokens: s.tokens - Math.round(s.tokens * 0.7), total_tokens: s.tokens, latency: s.ms / 1000 };
    if (s.outputs && (n.type === 'llm' || n.type === 'question-classifier')) s.outputs = { text: s.outputs.text, reasoning_content: '', usage, finish_reason: 'stop' };
    if (s.outputs && n.type === 'http-request') s.outputs = { status_code: s.outputs.status_code ?? 200, body: s.outputs.body ?? '{"ok":true}', headers: { 'content-type': 'application/json' }, files: [] };
    if (s.outputs && n.type === 'answer') s.outputs = { answer: s.outputs.answer, files: [] };
    if (s.outputs && n.type === 'knowledge-retrieval') {
      s.outputs = { result: s.outputs.result.map((it, k) => ({
        metadata: {
          _source: 'knowledge', dataset_id: uuidOf(it.metadata.dataset_name || n.title), dataset_name: it.metadata.dataset_name || '历史工单库',
          document_id: uuidOf(it.title), document_name: `${it.title}.md`, data_source_type: 'upload_file', segment_id: uuidOf(`${it.title}-${k}`),
          retriever_from: 'workflow', score: it.metadata.score, child_chunks: [], segment_hit_count: 0, segment_word_count: it.content.length,
          segment_position: k + 1, segment_index_node_hash: null, doc_metadata: null, position: k + 1,
        },
        title: it.title, files: null, content: it.content, summary: null,
      })) };
    }
    return {
      node_id: s.id, node_type: n.type, title: n.title, index: i + 1, status: s.status,
      elapsed_time: s.ms, execution_metadata: { total_tokens: s.tokens, total_price: Number((s.tokens * 0.000002).toFixed(6)) },
      inputs: s.inputs, outputs: s.outputs,
      process_data: n.type === 'llm' ? { model_mode: 'chat', prompts: [], usage, finish_reason: s.error ? null : 'stop', model_provider: n.data?.model?.provider ?? null, model_name: n.data?.model?.name ?? null } : null,
      error: s.error,
    };
  });
  return { inputs, outputs, error, nodes };
}

/** Deterministic per-app run history. */
function buildRuns(app) {
  const rnd = mulberry32(hashString(app.key));
  const runs = [];
  const now = new Date();
  let seq = 0;
  for (let d = DAYS - 1; d >= 0; d--) {
    const day = new Date(now.getTime() - d * 86400000);
    const dow = day.getDay();
    const weekendFactor = dow === 0 || dow === 6 ? 0.35 : 1;
    const growth = 1 + (DAYS - d) / (DAYS * 3);
    const count = Math.round(app.base * weekendFactor * growth * (0.8 + rnd() * 0.4));
    for (let i = 0; i < count; i++) {
      const ts = new Date(day);
      ts.setHours(8 + Math.floor(rnd() * 12), Math.floor(rnd() * 60), Math.floor(rnd() * 60), 0);
      if (ts > now) ts.setTime(now.getTime() - Math.floor(rnd() * 3600_000));
      const p = plan(app, rnd, d);
      const tokens = p.nodes.reduce((n, x) => n + x.execution_metadata.total_tokens, 0);
      const elapsed = p.nodes.reduce((n, x) => n + x.elapsed_time, 0);
      const id = uuidOf(`${app.key}-run-${++seq}`);
      runs.push({
        id,
        app_id: app.key,
        workflow_id: app.workflowId,
        status: p.error ? 'failed' : 'succeeded',
        total_tokens: tokens,
        total_price: Number((tokens * 0.000002).toFixed(6)),
        elapsed_time: elapsed,
        created_at: ts.toISOString(),
        conversation_id: app.mode === 'advanced-chat' ? `conv-${Math.floor(rnd() * 900)}` : null,
        inputs: p.inputs,
        outputs: p.outputs,
        error: p.error,
        _nodes: p.nodes.map((n) => ({ ...n, id: uuidOf(`${id}-node-${n.node_id}`) })),
      });
    }
  }
  return runs.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
}

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

const RUNS = new Map(APPS.map((a) => [a.id, buildRuns(a)]));
const RUN_BY_ID = new Map();
for (const list of RUNS.values()) for (const r of list) RUN_BY_ID.set(r.id, r);

/** 真实 Dify WorkflowRunForLogResponse 字段（不含 inputs/outputs）；时间为 Unix 秒、elapsed_time 为秒 */
const runView = (r) => ({
  id: r.id, version: '2026-01-01 00:00:00.000000', status: r.status, triggered_from: 'app-run', error: r.error,
  elapsed_time: r.elapsed_time / 1000, total_tokens: r.total_tokens, total_steps: r._nodes.length,
  created_at: ts(r.created_at), finished_at: ts(r.created_at) + Math.ceil(r.elapsed_time / 1000), exceptions_count: 0,
});

/** 真实 Dify WorkflowRunNodeExecutionResponse；start 节点 outputs 带 sys.* 系统变量 */
function nodeExecView(app, run) {
  let t = Date.parse(run.created_at) / 1000;
  let prev = null;
  return run._nodes.map((n) => {
    const started = t;
    t += n.elapsed_time / 1000;
    let outputs = n.outputs;
    if (n.node_type === 'start') {
      const sys = app.mode === 'advanced-chat'
        ? { 'sys.query': run.inputs['sys.query'], 'sys.files': [], 'sys.conversation_id': run._conv, 'sys.user_id': END_USER.session_id, 'sys.dialogue_count': 1 }
        : { 'sys.files': [], 'sys.user_id': END_USER.session_id, 'sys.timestamp': Math.floor(started) };
      outputs = { ...n.inputs, ...sys, 'sys.app_id': app.id, 'sys.workflow_id': app.workflowId, 'sys.workflow_run_id': run.id };
    }
    const v = {
      id: n.id, index: n.index, predecessor_node_id: prev, node_id: n.node_id, node_type: n.node_type, title: n.title,
      inputs: n.inputs, process_data: n.process_data, outputs, status: n.status, error: n.error,
      elapsed_time: n.elapsed_time / 1000, execution_metadata: { ...n.execution_metadata, currency: 'USD' }, extras: {},
      created_at: Math.floor(started), created_by_role: 'end_user', created_by_account: null, created_by_end_user: END_USER,
      finished_at: Math.floor(t), inputs_truncated: false, outputs_truncated: false, process_data_truncated: false,
    };
    prev = n.node_id;
    return v;
  });
}

/** 对话应用：把运行记录按 3 条一组打包成会话，消息即运行（确定性） */
const CHAT_GROUPS = new Map();
function chatGroups(app) {
  if (CHAT_GROUPS.has(app.id)) return CHAT_GROUPS.get(app.id);
  const groups = [];
  (RUNS.get(app.id) || []).forEach((r, i) => {
    if (i % 3 === 0) groups.push({ id: uuidOf(`${app.key}-conv-${groups.length + 1}`), msgs: [] });
    groups[groups.length - 1].msgs.push(r);
    r._conv = groups[groups.length - 1].id;
  });
  CHAT_GROUPS.set(app.id, groups);
  return groups;
}
for (const a of APPS) if (a.mode === 'advanced-chat') chatGroups(a);

const readBody = (req) => new Promise((resolve) => {
  let data = '';
  req.on('data', (c) => { data += c; });
  req.on('end', () => resolve(data));
  req.on('error', () => resolve(''));
});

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
    // 与新版 Dify 一致：token 通过 Set-Cookie 下发，响应体只有 result
    res.setHeader('Set-Cookie', '__Host-access_token=mock-token; Path=/; Secure; HttpOnly; SameSite=Lax');
    return send(200, { result: 'success' });
  }
  if (p === '/console/api/apps') {
    const s0 = (page - 1) * limit;
    return send(200, {
      page, limit, total: APPS.length, has_more: s0 + limit < APPS.length,
      data: APPS.slice(s0, s0 + limit).map((a) => ({
        id: a.id, name: a.name, max_active_requests: null, description: a.description, mode: a.mode,
        icon_type: 'emoji', icon: '🤖', icon_background: '#FFEAD5', model_config: null,
        workflow: { id: a.workflowId, created_by: ACCOUNT.id, created_at: CREATED_AT, updated_by: ACCOUNT.id, updated_at: CREATED_AT },
        use_icon_as_answer_icon: false, created_by: ACCOUNT.id, created_at: CREATED_AT, updated_by: ACCOUNT.id, updated_at: CREATED_AT,
        tags: [], access_mode: 'public', create_user_name: ACCOUNT.name, author_name: ACCOUNT.name, has_draft_trigger: false, permission_keys: [],
        bound_agent_id: null, app_id: null, is_starred: false, maintainer: null,
      })),
    });
  }
  const appMatch = p.match(/^\/console\/api\/apps\/([^/]+)$/);
  if (appMatch) {
    const a = APP_BY_ID.get(appMatch[1]);
    return a ? send(200, { id: a.id, name: a.name, description: a.description, mode: a.mode, icon_type: 'emoji', icon: '🤖', icon_background: '#FFEAD5', enable_site: true, enable_api: true, created_at: CREATED_AT, updated_at: CREATED_AT }) : send(404, { code: 'not_found' });
  }
  const draftMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/workflows\/draft$/);
  if (draftMatch) {
    const a = APP_BY_ID.get(draftMatch[1]);
    if (!a) return send(404, { code: 'not_found' });
    const typeOf = new Map(a.nodes.map((n) => [n.id, n.type]));
    // 与真实 DSL 一致：节点外层 type 恒为 custom，真实类型在 data.type
    return send(200, {
      id: uuidOf(`${a.key}-draft`), graph: {
        nodes: a.nodes.map((n) => ({
          id: n.id, type: 'custom', data: { type: n.type, title: n.title, desc: '', selected: false, ...n.data },
          position: { x: n.x, y: n.y }, positionAbsolute: { x: n.x, y: n.y }, width: 244, height: 90,
          sourcePosition: 'right', targetPosition: 'left', selected: false,
        })),
        edges: a.edges.map(([src, tgt, h]) => ({
          id: `${src}-${h || 'source'}-${tgt}-target`, type: 'custom', source: src, target: tgt,
          sourceHandle: h || 'source', targetHandle: 'target', zIndex: 0,
          data: { sourceType: typeOf.get(src), targetType: typeOf.get(tgt), isInIteration: false, isInLoop: false },
        })),
        viewport: { x: 0, y: 0, zoom: 0.8 },
      },
      features: {}, hash: uuidOf(`${a.key}-hash`).replace(/-/g, ''), version: 'draft', version_number: null,
      marked_name: '', marked_comment: '', created_by: ACCOUNT, created_at: CREATED_AT, updated_by: ACCOUNT, updated_at: CREATED_AT,
      tool_published: false, environment_variables: [], conversation_variables: [], rag_pipeline_variables: [],
    });
  }
  const runsMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/workflow-runs$/);
  if (runsMatch) {
    const list = RUNS.get(runsMatch[1]) || [];
    const start = (page - 1) * limit;
    return send(200, { limit, has_more: start + limit < list.length, data: list.slice(start, start + limit).map(runView) });
  }
  const appLogsMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/workflow-app-logs$/);
  if (appLogsMatch) {
    const app = APP_BY_ID.get(appLogsMatch[1]);
    // 与真实 Dify 一致：对话/聊天流应用没有 workflow-app-logs，日志走 chat-conversations
    if (!app || app.mode === 'advanced-chat') return send(404, { code: 'not_found' });
    const after = url.searchParams.get('created_at__after');
    const before = url.searchParams.get('created_at__before');
    const list = (RUNS.get(appLogsMatch[1]) || []).filter((r) =>
      (!after || Date.parse(r.created_at) >= Date.parse(after)) && (!before || Date.parse(r.created_at) <= Date.parse(before)));
    const start = (page - 1) * limit;
    return send(200, {
      page, limit, total: list.length, has_more: start + limit < list.length,
      // 与真实 Dify 一致：app-logs 的 workflow_run 不带 inputs/outputs，需通过 node-executions 的 start/end 回填
      data: list.slice(start, start + limit).map((r) => ({
        id: uuidOf(`${r.id}-log`), workflow_run: runView(r), details: null,
        created_from: 'service-api', created_by_role: 'end_user', created_by_account: null, created_by_end_user: END_USER,
        created_at: ts(r.created_at),
      })),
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
    // end 只精确到分钟，与真实控制台一致按「该分钟结束」算
    const inRange = groups.filter((g) => {
      const first = new Date(g.msgs[g.msgs.length - 1].created_at).getTime();
      const last = new Date(g.msgs[0].created_at).getTime();
      return last >= start && first <= end + 60000;
    });
    const s0 = (page - 1) * limit;
    return send(200, {
      page, limit, total: inRange.length, has_more: s0 + limit < inRange.length,
      data: inRange.slice(s0, s0 + limit).map((g) => {
        const firstMsg = g.msgs[g.msgs.length - 1];
        const failed = g.msgs.filter((m) => m.status === 'failed').length;
        return {
          id: g.id, status: 'normal', from_source: 'api', from_end_user_id: END_USER.id, from_end_user_session_id: END_USER.session_id,
          from_account_id: null, from_account_name: null, name: firstMsg.inputs['sys.query']?.slice(0, 20) || 'New conversation',
          summary: firstMsg.inputs['sys.query'] ?? '', read_at: null, created_at: ts(firstMsg.created_at), updated_at: ts(g.msgs[0].created_at),
          annotated: false, model_config: null, message_count: g.msgs.length,
          user_feedback_stats: { like: 0, dislike: 0 }, admin_feedback_stats: { like: 0, dislike: 0 },
          status_count: { success: g.msgs.length - failed, failed, partial_success: 0, paused: 0 },
        };
      }),
    });
  }
  const chatMsgMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/chat-messages$/);
  if (chatMsgMatch) {
    const app = APP_BY_ID.get(chatMsgMatch[1]);
    const convId = url.searchParams.get('conversation_id');
    const g = app && CHAT_GROUPS.get(app.id)?.find((x) => x.id === convId);
    if (!app || !g) return send(404, { code: 'not_found' });
    // 与真实 Dify 一致：按时间正序返回，first_id 往前翻页，只有 limit / has_more 没有 total
    const asc = [...g.msgs].reverse();
    const firstId = url.searchParams.get('first_id');
    const cut = firstId ? asc.findIndex((m) => uuidOf(`${m.id}-msg`) === firstId) : asc.length;
    const pageMsgs = asc.slice(Math.max(0, cut - limit), cut);
    return send(200, {
      limit, has_more: cut - limit > 0,
      data: pageMsgs.map((r, i) => {
        const failed = r.status === 'failed';
        const answer = r.outputs?.answer ?? '';
        const msgTokens = Math.round(r.total_tokens * 0.7);
        const latency = r.elapsed_time / 1000;
        return {
          retriever_resources: [], id: uuidOf(`${r.id}-msg`), conversation_id: g.id,
          // 与真实场景一致：query 是用户输入，inputs 是开始节点的额外参数
          inputs: { language: 'zh' }, query: r.inputs['sys.query'] ?? '', message: [{ role: 'user', text: r.inputs['sys.query'] ?? '' }],
          message_tokens: msgTokens, answer: failed ? '' : answer, answer_tokens: r.total_tokens - msgTokens,
          provider_response_latency: latency, from_source: 'api', from_end_user_id: END_USER.id, from_account_id: null,
          feedbacks: [], workflow_run_id: r.id, annotation: null, annotation_hit_history: null, created_at: ts(r.created_at),
          agent_thoughts: [], message_files: [],
          metadata: { usage: { prompt_tokens: msgTokens, completion_tokens: r.total_tokens - msgTokens, total_tokens: r.total_tokens, latency, currency: 'USD' } },
          status: failed ? 'error' : 'normal', error: r.error ?? null,
          parent_message_id: i > 0 ? uuidOf(`${pageMsgs[i - 1].id}-msg`) : null, extra_contents: [],
        };
      }),
    });
  }
  // ---- 工作空间 / 成员 / 账号 / 知识库（mock 演示） ----
  if (p === '/console/api/account/profile' && req.method === 'GET') {
    return send(200, { id: ACCOUNT.id, name: ACCOUNT.name, email: ACCOUNT.email, is_password_set: true, interface_language: 'zh-Hans', interface_theme: 'light', timezone: 'Asia/Shanghai', last_login_at: CREATED_AT, created_at: CREATED_AT });
  }
  if (p === '/console/api/workspaces' && req.method === 'GET') {
    return send(200, {
      workspaces: [
        { id: '3c4aba69-6c25-447d-b72d-4a9a5b2d26ac', name: '演示工作空间（默认）', plan: 'sandbox', status: 'normal', current: true, role: 'owner', created_at: CREATED_AT, last_opened_at: CREATED_AT },
        { id: 'aa15ac91-2e36-42e1-921a-91e22bd6ec45', name: '演示工作空间 B', plan: 'sandbox', status: 'normal', current: false, role: 'admin', created_at: CREATED_AT, last_opened_at: CREATED_AT },
      ],
    });
  }
  if (p === '/console/api/workspaces/switch' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse(await readBody(req)); } catch { /* ignore */ }
    return send(200, { result: 'success', new_tenant: { id: body.tenant_id || '3c4aba69-6c25-447d-b72d-4a9a5b2d26ac', name: '演示工作空间（默认）', status: 'normal', role: 'owner' } });
  }
  if (p === '/console/api/workspaces/current/members' && req.method === 'GET') {
    return send(200, {
      accounts: [
        { id: ACCOUNT.id, name: ACCOUNT.name, email: ACCOUNT.email, role: 'owner', status: 'active', last_login_at: CREATED_AT, last_active_at: CREATED_AT, created_at: CREATED_AT },
        { id: uuidOf('account-member'), name: '演示成员', email: 'member@example.com', role: 'editor', status: 'active', last_login_at: CREATED_AT, last_active_at: CREATED_AT, created_at: CREATED_AT },
      ],
    });
  }
  const MOCK_DATASETS = [
    { id: uuidOf('dataset-kb'), name: '产品文档', description: '内部知识库问答使用的产品说明文档', provider: 'vendor', permission: 'all_team_members', document_count: 2, word_count: 12600, app_count: 1, created_by: ACCOUNT.id, author_name: ACCOUNT.name, created_at: CREATED_AT, updated_at: CREATED_AT, embedding_model: 'text-embedding-3', embedding_model_provider: 'openai', retrieval_model_dict: { search_method: 'semantic_search', top_k: 6, score_threshold_enabled: true, score_threshold: 0.3 }, tags: [{ id: uuidOf('tag-1'), name: '客服' }] },
    { id: uuidOf('dataset-ticket'), name: '历史工单库', description: '客服工单分类检索历史相似工单', provider: 'vendor', permission: 'only_me', document_count: 1, word_count: 4300, app_count: 1, created_by: ACCOUNT.id, author_name: ACCOUNT.name, created_at: CREATED_AT, updated_at: CREATED_AT, embedding_model: 'text-embedding-3', embedding_model_provider: 'openai', retrieval_model_dict: null, tags: [] },
    { id: uuidOf('dataset-contract'), name: '合同范本库', description: '合同条款抽取对比用范本', provider: 'external', permission: 'all_team_members', document_count: 0, word_count: 0, app_count: 0, created_by: ACCOUNT.id, author_name: ACCOUNT.name, created_at: CREATED_AT, updated_at: CREATED_AT, embedding_model: null, embedding_model_provider: null, retrieval_model_dict: null, tags: [] },
  ];
  const MOCK_DOCS = {
    [MOCK_DATASETS[0].id]: [
      { id: uuidOf('doc-1'), name: '单点登录配置指南.md', position: 1, word_count: 6200, tokens: 5200, segment_count: 18, hit_count: 42, indexing_status: 'completed', enabled: true, created_from: 'upload_file', created_at: CREATED_AT, updated_at: CREATED_AT, error: null },
      { id: uuidOf('doc-2'), name: '报表导出使用说明.md', position: 2, word_count: 6400, tokens: 5300, segment_count: 20, hit_count: 31, indexing_status: 'completed', enabled: true, created_from: 'upload_file', created_at: CREATED_AT, updated_at: CREATED_AT, error: null },
    ],
    [MOCK_DATASETS[1].id]: [
      { id: uuidOf('doc-3'), name: '工单常见问题汇总.xlsx', position: 1, word_count: 4300, tokens: 3900, segment_count: 12, hit_count: 17, indexing_status: 'completed', enabled: true, created_from: 'upload_file', created_at: CREATED_AT, updated_at: CREATED_AT, error: null },
    ],
  };
  if (p === '/console/api/datasets' && req.method === 'GET') {
    const pg = Number(url.searchParams.get('page') || 1);
    const lim = Number(url.searchParams.get('limit') || 100);
    const s0 = (pg - 1) * lim;
    return send(200, { data: MOCK_DATASETS.slice(s0, s0 + lim), total: MOCK_DATASETS.length, has_more: s0 + lim < MOCK_DATASETS.length });
  }
  const dsDocsMatch = p.match(/^\/console\/api\/datasets\/([^/]+)\/documents$/);
  if (dsDocsMatch && req.method === 'GET') {
    const kw = String(url.searchParams.get('keyword') || '').trim().toLowerCase();
    let docs = MOCK_DOCS[dsDocsMatch[1]] || [];
    if (kw) docs = docs.filter((d) => String(d.name).toLowerCase().includes(kw));
    const pg = Number(url.searchParams.get('page') || 1);
    const lim = Number(url.searchParams.get('limit') || 50);
    const s0 = (pg - 1) * lim;
    return send(200, { data: docs.slice(s0, s0 + lim), total: docs.length, has_more: s0 + lim < docs.length });
  }

  const nodesMatch = p.match(/^\/console\/api\/apps\/([^/]+)\/workflow-runs\/([^/]+)\/node-executions$/);
  if (nodesMatch) {
    const app = APP_BY_ID.get(nodesMatch[1]);
    const run = RUN_BY_ID.get(nodesMatch[2]);
    if (!app || !run || run.app_id !== app.key) return send(404, { code: 'not_found' });
    return send(200, { data: nodeExecView(app, run) });
  }
  return send(404, { code: 'not_found', path: p });
});

server.listen(PORT, '127.0.0.1', () => {
  const totalRuns = [...RUNS.values()].reduce((n, l) => n + l.length, 0);
  console.log(`mock dify api on http://127.0.0.1:${PORT}  apps=${APPS.length} runs=${totalRuns} days=${DAYS}`);
});
