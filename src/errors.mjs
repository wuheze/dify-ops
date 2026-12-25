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

// 去掉 UUID、req_id、长数字等易变部分，让同类错误归为一组
export const normalizeError = (msg) => String(msg || '（无错误信息）')
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
  .replace(/req_id:\s*[0-9a-f]{6,}/gi, 'req_id: <id>')
  .replace(/\d{3,}/g, 'N')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 300);

/**
 * 预警卡片用的错误类型归类（基于近 7 天真实报错日志归纳，按匹配优先级从具体到泛化）：
 *   timeout   API/节点超时
 *   llm       模型接口报错（[models] Error / OpenAI-API-compatible / 5xx / 429 / KeyError choices 等）
 *   docparse  文档解析失败（PDFium / 非 zip / 加密 PDF / pdf_process / spaCy 等）
 *   code      代码节点报错（执行退出码 / 输出超长 / 沙箱不可用等）
 *   service   Dify 服务或插件异常（连接拒绝/重置、插件运行时错误、工具调用失败、下载中断等）
 *   other     其他
 */
export const ERROR_TYPES = {
  timeout: 'API 超时',
  llm: 'LLM 报错',
  docparse: '文档解析失败',
  code: '代码节点报错',
  service: 'Dify 服务/插件异常',
  other: '其他',
};

const ERROR_TYPE_RULES = [
  ['timeout', /timeout|timed out|time out|deadline exceeded|ETIMEDOUT|ReadTimeout/i],
  ['llm', /\[models\]\s*Error|OpenAI-API-compatible|Model is disabled|KeyError:\s*'choices'|API request failed with status code|Bad gateway|upstream service returned error|ChunkedEncodingError/i],
  ['docparse', /PDFium|Failed to extract text|File is not a zip file|no item named 'NULL'|no relationship of type|Incorrect password|pdf_process|spaCy model|PyPDF2|Failed to load document|is not a Word file/i],
  ['code', /Code execution service is unavailable|sandbox service is running|process exited with code|output variable .* must be less than|Not all output parameters are validated|SyntaxError|Traceback/i],
  ['service', /Connection refused|Connection reset|Server disconnected|Errno 104|Errno 111|PluginRuntimeError|PluginInvokeError|413 Request Entity Too Large|Failed to invoke tool|An error occurred in the .*?\/|Connection broken|IncompleteRead|Error downloading file/i],
];

/** 返回 { key, label } */
export function classifyErrorType(message) {
  const text = String(message || '');
  for (const [key, re] of ERROR_TYPE_RULES) {
    if (re.test(text)) return { key, label: ERROR_TYPES[key] };
  }
  return { key: 'other', label: ERROR_TYPES.other };
}

/* ---------- 更细的异常分类（运营总览用，按“具体→泛化”匹配） ---------- */
export const ERROR_TYPES_DETAIL = {
  ratelimit: '限流/配额',
  timeout: '超时',
  json: '输出解析失败',
  retrieval: '检索为空/未命中',
  docparse: '文档解析失败',
  file: '文件/附件问题',
  code: '代码节点报错',
  validation: '参数/输出校验',
  llm: '模型接口报错',
  connection: '连接/插件/网络',
  other: '其他',
};

export const ERROR_ADVICE_DETAIL = {
  ratelimit: '申请提额或做限流、错峰调用',
  timeout: '扩容 / 调大超时 / 节点失败重试',
  json: '约束结构化输出（JSON 模式）+ 重试 + 校验',
  retrieval: '优化知识库覆盖、降低阈值或提高 top_k',
  docparse: '校验文件格式/加密，检查 OCR 与抽取组件',
  file: '校验上传与 file_url、文件大小/存在性',
  code: '修代码节点：入参判空、异常兜底',
  validation: '补全必填字段，校正输出变量类型/长度',
  llm: '换模型/备用通道、降并发、加重试',
  connection: '检查下游服务与网络，加入重试/降级',
  other: '按样本运行追踪定位',
};

// 顺序很重要：越具体越靠前
const DETAIL_RULES = [
  ['ratelimit', /429|rate limit|too many requests|quota|TPM|RPM|限流|额度|超出配额/i],
  ['timeout', /timeout|timed out|time out|deadline exceeded|ETIMEDOUT|ReadTimeout|超时/i],
  // 模型相关的高优先级特征（避免 KeyError:'choices' 被误判成代码错误）
  ['llm', /\[models\]\s*Error|KeyError:\s*['"]?choices|Model is disabled|OpenAI-API-compatible|ChunkedEncodingError/i],
  ['json', /JSONDecodeError|Expecting value|Unexpected token|Invalid JSON|json[^\n]{0,20}(parse|decode)|(parse|decode)[^\n]{0,20}json|无法解析[^\n]{0,10}(json|JSON)|返回格式/i],
  ['retrieval', /0 chunks|no result|no relevant|empty result|no data|检索[^\n]{0,6}(空|无|未命中)|未找到[^\n]{0,8}(文档|内容|相关)|knowledge[^\n]{0,10}(not found|empty)/i],
  ['docparse', /PDFium|Failed to extract text|not a zip file|no item named|no relationship of type|Incorrect password|pdf_process|spaCy|PyPDF2|Failed to load document|is not a Word file|OCR|文档解析/i],
  ['file', /file_url|file not found|No such file|FileNotFoundError|file size|too large|413 Request Entity|upload[^\n]{0,10}(fail|error)|附件|文件[^\n]{0,4}(不存在|超限|过大)/i],
  ['validation', /must be less than|validation|required (field|parameter)|invalid (parameter|argument)|不能为空|必填|参数[^\n]{0,4}(错误|无效|不合法)/i],
  ['code', /Code execution service is unavailable|sandbox service|process exited with code|output variable|Not all output parameters|SyntaxError|Traceback|KeyError|TypeError|NoneType|IndexError|AttributeError|ValueError|NameError/i],
  ['llm', /\[models\]\s*Error|OpenAI-API-compatible|Model is disabled|'choices'|API request failed with status code|Bad gateway|upstream service returned error|ChunkedEncodingError|模型[^\n]{0,6}(错误|不可用|失败)|LLM/i],
  ['connection', /Connection refused|Connection reset|Server disconnected|Errno 104|Errno 111|Failed to invoke tool|PluginRuntimeError|PluginInvokeError|Connection broken|IncompleteRead|Error downloading file|插件|网络[^\n]{0,4}(错误|异常)/i],
];

/** 更细的错误分类，返回 { key, label, advice } */
export function classifyErrorDetail(message) {
  const text = String(message || '');
  for (const [key, re] of DETAIL_RULES) {
    if (re.test(text)) return { key, label: ERROR_TYPES_DETAIL[key], advice: ERROR_ADVICE_DETAIL[key] };
  }
  return { key: 'other', label: ERROR_TYPES_DETAIL.other, advice: ERROR_ADVICE_DETAIL.other };
}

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
    if (g.samples.length < 50) g.samples.push({ id: r.id, appId: r.app_id, appName: r.app_name, created_at: r.created_at, status: 'failed', total_tokens: r.total_tokens, elapsed_time: r.elapsed_time, error: message });
  }
  return [...groups.values()].map((g) => {
    const category = classifyError(g.message);
    const st = stateMap.get(g.key);
    let status = 'open';
    if (st?.status === 'resolved') status = g.lastSeen > st.updated_at ? 'reopened' : 'resolved';
    return { ...g, category, advice: ERROR_ADVICE[category], status, note: st?.note || '', updatedAt: st?.updated_at || null };
  }).sort((a, b) => new Date(b.lastSeen) - new Date(a.lastSeen));
}
