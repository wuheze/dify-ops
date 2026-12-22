/** 格式化 & 工具函数 */

export const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const fmt = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
export const fmtTokens = (n) => (n == null ? '—' : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n));
export const fmtPrice = (n) => (n == null ? '—' : n >= 1 ? n.toFixed(2) : n >= 0.01 ? n.toFixed(4) : n.toExponential(1));
export const fmtMs = (n) => {
  if (n == null) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  if (n < 60_000) return `${(n / 1000).toFixed(1)}s`;
  return `${Math.floor(n / 60_000)}m${Math.round((n % 60_000) / 1000)}s`;
};

const fmtDT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
export const fmtFull = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : fmtDT.format(d);
};
export const fmtTime = (iso) => {
  if (!iso) return '—';
  return fmtFull(iso).slice(5, 16);
};
export const fmtDate = (iso) => fmtFull(iso).slice(0, 10);

export const parseJson = (v) => {
  if (typeof v !== 'string') return v ?? null;
  try { return JSON.parse(v); } catch { return v; }
};

export const shortJson = (v, max = 46) => {
  if (v == null) return '—';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  const t = s.replace(/\n/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t || '—';
};

export const trunc = (s, n) => {
  const str = String(s ?? '');
  return str.length > n ? `${str.slice(0, n)}…` : str;
};

export const RANGE_LABEL = { succeeded: '成功', failed: '失败', 'partial-succeeded': '部分成功' };
export const MODE_LABEL = { workflow: '工作流', 'advanced-chat': '对话', chat: '对话', completion: '文本生成', agent: '智能体' };

export const debounce = (fn, ms) => {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
};
