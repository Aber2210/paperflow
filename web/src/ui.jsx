// 通用 UI 组件 + Markdown 渲染 + 轻量 SVG 图表（零图表依赖，主题变量驱动）
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Marked } from 'marked';
import { STATUS, TIERS, fmt } from './api.js';

export const cx = (...a) => a.filter(Boolean).join(' ');

// Markdown 渲染消毒（台账 BL-34 S-2）：原文 HTML 一律转义输出，不再把模型/论文里的原始 HTML 原样注入
// dangerouslySetInnerHTML；链接只放行安全协议，图片只放行 http(s)/data:image（与 server/export/index.mjs 同口径）。
const h = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const md = new Marked({
  gfm: true, breaks: false,
  renderer: {
    html(token) { return h(token.text); },
    link(token) {
      const href = String(token.href || '');
      const txt = this.parser.parseInline(token.tokens);
      if (!/^(https?:|mailto:|#|\/|\.)/i.test(href)) return txt;
      return `<a href="${h(href)}" rel="noopener noreferrer" target="_blank">${txt}</a>`;
    },
    image(token) {
      const href = String(token.href || '');
      if (!/^(https?:|data:image\/)/i.test(href)) return h(token.text || '');
      return `<img alt="${h(token.text || '')}" src="${h(href)}">`;
    },
  },
});
const mdCache = new Map();
export function mdToHtml(src) {
  const key = String(src || '');
  if (mdCache.has(key)) return mdCache.get(key);
  let html;
  try { html = md.parse(key); } catch { html = `<pre>${h(key)}</pre>`; }
  // 页码证据（p.12 / p. 3–4 / （p.7））→ 可点击，交由上层事件委托跳转 PDF
  html = html.replace(/(?:（|\()p\.?\s*(\d{1,3})(?:\s*[-–,，]\s*(\d{1,3}))?(?:\)|）)/g, (m, a, b) => `<a class="pg" data-page="${a}" data-end="${b || ''}">${m}</a>`);
  if (mdCache.size >= 120) mdCache.delete(mdCache.keys().next().value);
  mdCache.set(key, html);
  return html;
}
export const Markdown = React.memo(function Markdown({ src, className, onPage }) {
  const html = useMemo(() => mdToHtml(src), [src]);
  const onClick = (e) => { const a = e.target.closest('a.pg'); if (a) { e.preventDefault(); onPage?.(+a.dataset.page, a.dataset.end ? +a.dataset.end : undefined); } const l = e.target.closest('a[href]'); if (l && !l.classList.contains('pg')) { l.target = '_blank'; l.rel = 'noreferrer'; } };
  return <div className={cx('md', className)} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
});

export const Card = ({ title, extra, children, className, pad = true }) => (
  <section className={cx('card', className)}>
    {(title || extra) && <header className="card-h">{title && <h3>{title}</h3>}{extra && <div className="card-x">{extra}</div>}</header>}
    <div className={pad ? 'card-b' : ''}>{children}</div>
  </section>
);
export const Stat = ({ label, value, sub, tone, onClick }) => (
  <div className={cx('stat', tone && 't-' + tone, onClick && 'clickable')} onClick={onClick}>
    <div className="stat-v">{value}</div><div className="stat-l">{label}</div>{sub && <div className="stat-s">{sub}</div>}
  </div>
);
export const Chip = ({ status, label, tone }) => {
  const s = STATUS[status]; return <span className={cx('chip', tone || s?.[1] || 'idle')}>{label || s?.[0] || status}</span>;
};
export const TierChip = ({ tier }) => { const t = TIERS[tier]; return t ? <span className={cx('chip sm', t[1])}>{t[0]}</span> : null; };
export const Btn = ({ children, primary, danger, ghost, sm, icon, className, ...rest }) => (
  <button className={cx('btn', primary && 'primary', danger && 'danger', ghost && 'ghost', sm && 'sm', className)} {...rest}>{icon}{children}</button>
);
export const Input = (p) => <input className={cx('in', p.className)} {...p} />;
export const Select = ({ children, className, ...p }) => <select className={cx('in', className)} {...p}>{children}</select>;
export const Textarea = ({ children, className, ...p }) => <textarea className={cx('in ta', className)} {...p}>{children}</textarea>;
export const Field = ({ label, hint, children, className }) => <label className={cx('field', className)}><span className="field-l">{label}{hint && <em>{hint}</em>}</span>{children}</label>;
export const Toggle = ({ checked, onChange, label }) => <label className="toggle"><input type="checkbox" checked={!!checked} onChange={e => onChange?.(e.target.checked)} /><span className="tg" /><span>{label}</span></label>;
export const Prog = ({ value, tone }) => <div className="prog"><div className={cx('prog-bar', tone && 't-' + tone)} style={{ width: `${Math.max(0, Math.min(100, (value || 0) * 100))}%` }} /></div>;
export const Spin = ({ children }) => <span className="spin-wrap"><span className="spin" />{children}</span>;
export const Empty = ({ children, icon = '🗂️' }) => <div className="empty"><div className="empty-i">{icon}</div><div>{children}</div></div>;
export const Err = ({ msg }) => msg ? <div className="err">⚠ {msg}</div> : null;
export const KV = ({ items }) => <dl className="kv">{items.filter(([, v]) => v != null && v !== '').map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>;
export const Pill = ({ children, color, onClick, active }) => <span className={cx('pill', active && 'active')} style={color ? { background: color + '22', borderColor: color + '55', color } : undefined} onClick={onClick}>{children}</span>;

export function Tabs({ tabs, value, onChange, className }) {
  return <div className={cx('tabs', className)}>{tabs.map(([k, l, n]) => <button key={k} className={cx('tab', (value || tabs[0][0]) === k && 'active')} onClick={() => onChange?.(k)}>{l}{n != null && <span className="tab-n">{n}</span>}</button>)}</div>;
}
// 可折叠区块：storeKey 存在 localStorage 里，刷新后保持用户的折叠偏好
export function Fold({ title, sub, defaultOpen = true, storeKey, className, children }) {
  const [open, setOpen] = useState(() => { if (!storeKey) return defaultOpen; try { const v = localStorage.getItem(storeKey); return v == null ? defaultOpen : v === '1'; } catch { return defaultOpen; } });
  const toggle = () => setOpen(v => { const n = !v; try { storeKey && localStorage.setItem(storeKey, n ? '1' : '0'); } catch {} return n; });
  return <div className={cx('fold', className)}>
    <button type="button" className="fold-h" aria-expanded={open} onClick={toggle}><i className="fold-c">{open ? '▾' : '▸'}</i><span className="fold-t">{title}</span>{sub != null && <span className="fold-s">{sub}</span>}</button>
    {open && <div className="fold-b">{children}</div>}
  </div>;
}
// 轮询/取数的统一占位：加载中与出错（可重试）不再显示为空内容
export function LoadGate({ q, children, label }) {
  if (q?.data) return children;
  if (q?.error) return <Card><Err msg={'加载失败：' + q.error} /><div className="row mt"><Btn sm onClick={() => q.refresh?.()}>重试</Btn></div></Card>;
  return <Card><div className="empty"><Spin>{label || '加载中…'}</Spin></div></Card>;
}
export function Modal({ open, onClose, title, children, width = 640, footer }) {
  useEffect(() => { if (!open) return; const k = e => e.key === 'Escape' && onClose?.(); window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [open, onClose]);
  if (!open) return null;
  return <div className="modal-bg" onMouseDown={e => e.target === e.currentTarget && onClose?.()}><div className="modal" style={{ width }}>
    <header className="modal-h"><h3>{title}</h3><button className="x" onClick={onClose}>✕</button></header>
    <div className="modal-b">{children}</div>
    {footer && <footer className="modal-f">{footer}</footer>}
  </div></div>;
}
export function useToast() {
  const [list, setList] = useState([]);
  const toast = useCallback((msg, tone = 'ok') => { const id = Date.now() + Math.random(); setList(l => [...l, { id, msg, tone }]); setTimeout(() => setList(l => l.filter(x => x.id !== id)), 4200); }, []);
  const view = useMemo(() => <div className="toasts">{list.map(t => <div key={t.id} className={cx('toast', t.tone)}>{t.msg}</div>)}</div>, [list]);
  return [toast, view];
}

// ---- 图表 ----
export const BarRows = ({ data, color, colorOf, max = 10, unit = '' }) => {
  const items = (data || []).slice(0, max); const m = Math.max(1, ...items.map(d => d.n ?? d.c ?? 0));
  return <div className="bars">{items.map((d, i) => <div className="bar-row" key={d.k ?? i}><span className="bar-k" title={d.k}>{d.k || '—'}</span><div className="bar-t"><div className="bar-fill" style={{ width: `${(d.n ?? d.c) / m * 100}%`, background: colorOf ? colorOf(d.k) : color || 'var(--accent)' }} /></div><span className="bar-v">{fmt.n(d.n ?? d.c)}{unit}</span></div>)}</div>;
};
export const StackCols = ({ data, series = [['manual', '手动导入', 'var(--accent)'], ['tracker', '追踪器', 'var(--violet)']] }) => {
  const d = data || []; const m = Math.max(1, ...d.map(x => series.reduce((a, [k]) => a + (x[k] || 0), 0)));
  return <div className="cols">{d.map(x => { const total = series.reduce((a, [k]) => a + (x[k] || 0), 0); return <div className="col" key={x.m} title={`${x.m}：${total}`}><div className="col-stack">{series.slice().reverse().map(([k, l, c]) => x[k] ? <div key={k} style={{ height: `${x[k] / m * 100}%`, background: c }} title={`${l} ${x[k]}`} /> : null)}</div><span className="col-l">{String(x.m).slice(2)}</span><span className="col-v">{total}</span></div>; })}</div>;
};
export const Donut = ({ data, colorOf, center, size = 150, thick = 22 }) => {
  const d = (data || []).filter(x => (x.n ?? x.c) > 0); const total = d.reduce((a, x) => a + (x.n ?? x.c), 0); const r = (size - thick) / 2; const C = 2 * Math.PI * r; let off = 0;
  return <div className="donut-wrap"><svg width={size} height={size} viewBox={`0 0 ${size} ${size}`}>
    <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--line2)" strokeWidth={thick} />
    {d.map((x, i) => { const len = (x.n ?? x.c) / total * C; const el = <circle key={i} cx={size / 2} cy={size / 2} r={r} fill="none" stroke={colorOf ? colorOf(x.k) : 'var(--accent)'} strokeWidth={thick} strokeDasharray={`${len} ${C - len}`} strokeDashoffset={-off} transform={`rotate(-90 ${size / 2} ${size / 2})`}><title>{x.k}: {fmt.n(x.n ?? x.c)}</title></circle>; off += len; return el; })}
  </svg><div className="donut-c">{center || <><b>{fmt.n(total)}</b><span>合计</span></>}</div></div>;
};
export const Legend = ({ items, colorOf }) => <div className="legend">{items.map(([k, n]) => <span key={k}><i style={{ background: colorOf ? colorOf(k) : 'var(--accent)' }} />{k}<b>{n}</b></span>)}</div>;
