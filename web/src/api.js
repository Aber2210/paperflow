// 前端 API 层：请求封装、轮询 hook、SSE hook、下载
import { useEffect, useRef, useState, useCallback } from 'react';

export class ApiError extends Error { constructor(msg, status) { super(msg); this.status = status; } }

export async function api(method, p, body, isForm, signal) {
  const r = await fetch(p, { method, headers: isForm ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body), signal });
  const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = { raw: t }; }
  if (!r.ok) throw new ApiError(d.error || t.slice(0, 200) || `${r.status}`, r.status);
  return d;
}
export const get = (p) => api('GET', p);
export const post = (p, b) => api('POST', p, b ?? {});
export const put = (p, b) => api('PUT', p, b ?? {});
export const del = (p) => api('DELETE', p);
export const qs = (o) => { const u = new URLSearchParams(); for (const [k, v] of Object.entries(o || {})) if (v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length)) u.set(k, Array.isArray(v) ? v.join(',') : v); const s = u.toString(); return s ? '?' + s : ''; };
export const dl = (p) => { const a = document.createElement('a'); a.href = p; a.download = ''; document.body.appendChild(a); a.click(); a.remove(); };
export const downloadText = (name, text, mime = 'text/plain;charset=utf-8') => { const b = new Blob([text], { type: mime }); const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000); };
export const copy = async (text) => { try { await navigator.clipboard.writeText(text); return true; } catch { return false; } };

// 响应内容未变时复用旧状态，避免轮询把 ctx/页面整体重渲染（bootstrap 每 8s 一次）
const sameData = (a, b) => { if (a === b) return true; try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; } };

// 取数 hook：deps 变化重新请求；路径/依赖变化或卸载时 abort 旧请求；返回 refresh
export function useFetch(path, deps = []) {
  const [state, setState] = useState({ data: null, error: null, loading: true });
  const tick = useRef(0);
  const ctlRef = useRef(null);
  const pathKey = typeof path === 'function' ? null : path;
  const load = useCallback(async () => {
    if (!path) return; const my = ++tick.current;
    try { ctlRef.current?.abort(); } catch {}
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    ctlRef.current = ctl;
    try {
      const data = await api('GET', path, undefined, false, ctl?.signal);
      if (my === tick.current) setState(s => (!s.error && !s.loading && sameData(s.data, data) ? s : { data, error: null, loading: false }));
    }
    catch (e) { if (e && e.name === 'AbortError') return; if (my === tick.current) setState(s => ({ ...s, error: e.message, loading: false })); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathKey, ...deps]);
  useEffect(() => { setState(s => ({ ...s, loading: true })); load(); return () => { try { ctlRef.current?.abort(); } catch {} }; }, [load]);
  return { ...state, refresh: load };
}
// 共享 visibilitychange 监听：每个轮询 hook 不再各挂一个监听器
const visSubs = new Set(); let visBound = false;
const onVisChange = () => { if (document.hidden) return; for (const fn of visSubs) { try { fn(); } catch {} } };
function subVis(fn) { if (!visBound) { document.addEventListener('visibilitychange', onVisChange); visBound = true; } visSubs.add(fn); return () => visSubs.delete(fn); }
export function usePoll(path, ms = 5000, deps = []) {
  const f = useFetch(path, deps);
  const { refresh } = f;
  const inflight = useRef(false);
  const poll = useCallback(() => {
    if (inflight.current) return;
    inflight.current = true;
    Promise.resolve(refresh()).finally(() => { inflight.current = false; });
  }, [refresh]);
  useEffect(() => {
    if (!ms || !path) return;
    // 标签页不可见时跳过轮询（后台标签页不再每几秒打一轮重接口）；切回前台立即刷新一次；上一请求未完成时跳过本轮
    const id = setInterval(() => { if (!document.hidden) poll(); }, ms);
    const unsub = subVis(() => { if (!document.hidden) poll(); });
    return () => { clearInterval(id); unsub(); };
  }, [path, ms, poll]);
  return f;
}
// SSE：handlers = { log: fn, node: fn, delta: fn, run: fn, error: fn }
export function useSSE(path, handlers, deps = []) {
  const ref = useRef(handlers); ref.current = handlers;
  const depKey = JSON.stringify(deps || []);
  useEffect(() => {
    if (!path) return;
    const es = new EventSource(path); const hs = ['log', 'node', 'delta', 'run', 'error', 'agent', 'agent_done', 'task', 'scan', 'progress', 'hub', 'events', 'state', 'backfill', 'backfill-done'];
    for (const h of hs) es.addEventListener(h, ev => { try { ref.current[h]?.(JSON.parse(ev.data)); } catch {} });
    es.onopen = () => ref.current.open?.();
    es.onerror = () => { ref.current.close?.(); if (es.readyState === 2) es.close(); };
    return () => es.close();
  }, [path, depKey]);
}

// 输入防抖：本地状态延迟跟随（搜索框每键不再立刻打接口）
export function useDebounced(value, ms = 300) {
  const [v, setV] = useState(value);
  useEffect(() => { if (value === v) return; const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms, v]);
  return v;
}
export const fmt = {
  n: (v) => v == null ? '—' : Number(v).toLocaleString('zh-CN'),
  k: (v) => v == null ? '—' : v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(v),
  date: (s) => s ? new Date(s).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—',
  day: (s) => s ? new Date(s).toLocaleDateString('zh-CN') : '—',
  ms: (ms) => ms == null ? '—' : ms < 1000 ? Math.round(ms) + ' ms' : ms < 60000 ? (ms / 1000).toFixed(1) + ' s' : Math.round(ms / 60000) + ' min',
  ago: (s) => { if (!s) return '—'; const d = Date.now() - new Date(s).getTime(); if (d < 60000) return Math.max(1, Math.round(d / 1000)) + ' 秒前'; if (d < 3600000) return Math.round(d / 60000) + ' 分钟前'; if (d < 86400000) return Math.round(d / 3600000) + ' 小时前'; return Math.round(d / 86400000) + ' 天前'; },
};
export const STATUS = { idle: ['待执行', 'idle'], queued: ['排队中', 'wait'], running: ['执行中', 'run'], waiting_agent: ['等待 Agent', 'agent'], waiting: ['等待', 'wait'], done: ['完成', 'done'], failed: ['失败', 'fail'], cancelled: ['已取消', 'idle'], skipped: ['已跳过', 'idle'], new: ['未精读', 'idle'], read: ['已精读', 'done'], read_ing: ['精读中', 'run'], reading: ['精读中', 'run'] };
export const TIERS = { high: ['高档', 'high'], low: ['低档', 'low'], medium: ['中档', 'mid'], agent: ['Agent', 'agent'] };
export const FIELDS = { cs: '计算机', math: '数学', physics: '物理', bio: '生物', medicine: '医学', social: '社科', engineering: '工程', other: '其他' };
// 实验室规范表：数据库里 papers.lab / tracker_items.lab 存的是「实验室 id」（openai / anthropic / google），
// 展示名与配色统一以这张表为准。历史数据可能残留展示名或大小写变体，labId() 负责归一，
// 避免同一个实验室在下拉、图例、配色里裂成多个条目。
export const LABS = {
  openai: { name: 'OpenAI', color: '#10a37f' },
  anthropic: { name: 'Anthropic', color: '#d97757' },
  google: { name: 'Google DeepMind', color: '#4285f4' },
  meta: { name: 'Meta AI', color: '#0668e1' },
  deepseek: { name: 'DeepSeek', color: '#5b6cff' },
  microsoft: { name: 'Microsoft Research', color: '#737bd3' },
};
const LAB_LOOKUP = {};
for (const [id, l] of Object.entries(LABS)) { LAB_LOOKUP[id] = id; LAB_LOOKUP[l.name.toLowerCase()] = id; }
Object.assign(LAB_LOOKUP, { 'google research': 'google', 'google brain': 'google', 'google inc': 'google', deepmind: 'google', 'anthropic pbc': 'anthropic', 'openai global': 'openai' });
export const labId = (v) => LAB_LOOKUP[String(v || '').trim().toLowerCase()] || null;
export const labName = (v) => { const id = labId(v); return id ? LABS[id].name : (v || ''); };
export const labColor = (v) => { const id = labId(v); return id ? LABS[id].color : (v ? '#8b5cf6' : '#64748b'); };
// 兼容旧引用：按展示名取色
export const LAB_COLORS = Object.fromEntries(Object.values(LABS).map(l => [l.name, l.color]));

// 论文归属（后端 rowToPaper 派生的 origin 字段）：
//   manual  —— 用户手工导入：有模型时由外部 provider 直连解读（不进 Agent 等待队列）
//   event   —— 事件台账核实后挂上的可读材料：AI 进展相关，不算「手动导入」，后台自动任务默认由 Agent 解读
//   tracker —— 追踪器自动收录：后台自动任务默认由 Agent 解读
//   （手动点「精读 / 批量精读 / 手动解读」属于手动激活，有模型时由 provider 执行）
export const ORIGINS = {
  manual: { label: '📥 手动导入', short: '手动', route: 'provider 直连', tone: 'idle' },
  event: { label: '📡 AI 进展材料', short: '事件材料', route: 'Agent 解读', tone: 'done' },
  tracker: { label: '📡 追踪器收录', short: '追踪', route: 'Agent 解读', tone: 'done' },
};
export const originOf = (p) => p?.origin || (p?.source === 'tracker' ? 'tracker' : 'manual');
export const originInfo = (p) => ORIGINS[originOf(p)] || ORIGINS.manual;
