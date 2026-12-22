// 导出中心：单篇（MD / JSON / HTML / DOCX / PPTX）· 论文库（BibTeX / CSV / JSON）· 全库备份
import { Marked } from 'marked';
import { q, J } from '../db.mjs';
import { docxFromMarkdown, pptxFromMarkdown, xmlOk } from './ooxml.mjs';
// 备份实现拆到 backup.mjs（动态表清单 + SQLite 快照 + 凭据脱敏 + 流式打包）；这里保留导出名兼容旧调用方。
export { backupZip } from './backup.mjs';

const esc = (s) => String(s ?? '').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, '_').slice(0, 60);
// 单个路径段：esc 之后再把 "" / "." / ".." 这类危险段替换掉。
// 导出文件名由**外部可控数据**（作者名、标题、标签）拼成，而 tmpPath 会把它 join 进 data/backups —— 
// 实测 '文献精读_..\..\..\evil_2024_tag.md' 会落到 data/ 之外（台账 S-03）。
const seg = (s, dflt = 'x') => { const t = esc(s); return (!t || t === '.' || t === '..') ? dflt : t; };
export const readingOf = (p) => J(p.reading, null) || null;
export function readingMarkdown(p, r = readingOf(p)) {
  if (r?.markdown) return r.markdown;
  if (r?.generic) return `# ${p.title || ''}\n\n${r.generic}`;
  return null;
}
export function fileBase(p) {
  const a = (p.authors && p.authors[0]) || '佚名'; const surname = String(a).trim().split(/\s+/).pop();
  const tag = (p.tags && p.tags[0]) || (p.title || 'paper').split(/\s+/).find(w => w.replace(/[^A-Za-z]/g, '').length > 3) || 'paper';
  return `文献精读_${seg(surname, '佚名')}_${seg(String(p.year || 'nd'))}_${seg(tag)}`;
}

export function enrichedMarkdown(p, r) {
  const md = readingMarkdown(p, r) || '（尚未生成精读内容）';
  const head = [`> **${p.title_zh || p.title || ''}**`, `> ${p.title && p.title_zh ? '*' + p.title + '*' : ''}`, `> ${(p.authors || []).slice(0, 6).join('、')}${p.authors?.length > 6 ? ' 等' : ''} · ${p.venue || ''} ${p.year || ''} · DOI: ${p.doi || '—'} · arXiv: ${p.arxiv_id || '—'}`,
    `> 一句话：${r?.one_line || '—'}`, `> 标签：${(r?.tags || p.tags || []).join(' / ') || '—'} · 领域：${r?.field || p.field || '—'} · 类型：${r?.research_type || ''}`, `> 生成：${(r?.generated_at || '').slice(0, 16).replace('T', ' ')} · PaperFlow / literature-deep-reading v1.1.0`, ''];
  return head.join('\n') + '\n' + md + (r?.quotes?.length ? `\n\n---\n# 附录：可引用金句\n---\n${r.quotes.map(x => `- > "${x.en}"（p.${x.page}）\n  > ${x.zh}`).join('\n')}\n` : '');
}

const toJson = (p) => {
  const { reading: _reading, figures, ...rest } = p; const r = readingOf(p);
  return { schema: 'paperflow.reading/1.0', exported_at: new Date().toISOString(), paper: rest, reading: r ? { ...r, figures } : null };
};

// 导出 HTML 的 HTML 转义与 Markdown 渲染（服务端完成，产物不含任何 <script>、不依赖 CDN，
// 原文里的 HTML/脚本一律作为转义文本显示；链接只放行安全协议——台账 F-06）。
const h = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const mdExport = new Marked({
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
function renderMd(md) {
  try { return mdExport.parse(String(md || '')); } catch { return `<pre>${h(md)}</pre>`; }
}

function toHtml(p, r) {
  const md = enrichedMarkdown(p, r);
  const slides = md.replace(/^\s*---\s*\n/, '').split(/\n(?:---|\*\*\*|___)\s*\n/).map(s => s.trim()).filter(Boolean);
  const body = slides.map((s, i) => `<section class="slide" id="s${i + 1}">${renderMd(s)}</section>`).join('\n');
  const toc = slides.map((s, i) => { const m = /^#\s+(.+)$/m.exec(s); const label = (m ? m[1] : '').replace(/^[^\u4e00-\u9fa5A-Za-z]+/, ''); return `<a href="#s${i + 1}">${i + 1}. ${h(label)}</a>`; }).join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${h(p.title_zh || p.title || '文献精读')} · PaperFlow</title>
<style>:root{--ink:#1f2937;--mute:#6b7280;--line:#e5e7eb;--brand:#1f3864;--accent:#2e5496;--bg:#f6f8fb}*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}header{position:sticky;top:0;background:#fff;border-bottom:1px solid var(--line);padding:14px 28px;z-index:2;display:flex;gap:18px;align-items:center;flex-wrap:wrap}header b{color:var(--brand)}header small{color:var(--mute)}nav a{margin-right:12px;color:var(--accent);text-decoration:none;font-size:13px}
.slide{background:#fff;max-width:920px;margin:22px auto;padding:36px 44px;border-radius:14px;box-shadow:0 2px 14px rgba(15,23,42,.06);border:1px solid var(--line);white-space:normal}h1{color:var(--brand);font-size:26px;margin:0 0 14px;border-bottom:2px solid var(--accent);padding-bottom:8px}h2{color:var(--accent);font-size:18px;margin:18px 0 8px}h3{font-size:16px}table{border-collapse:collapse;width:100%;margin:10px 0;font-size:14px}th,td{border:1px solid var(--line);padding:6px 10px;text-align:left}th{background:#eef2f8}blockquote{margin:0 0 12px;padding:8px 14px;border-left:4px solid var(--accent);background:#f3f6fb;color:var(--mute)}code{background:#f1f5f9;padding:1px 5px;border-radius:4px;font-size:13px}pre{background:#f1f5f9;padding:12px;border-radius:8px;overflow:auto}ul,ol{padding-left:22px}li{margin:3px 0}nav.toc{max-width:920px;margin:16px auto 0;font-size:13px;columns:4}nav.toc a{display:block;color:var(--mute);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}@media print{header,nav.toc{display:none}.slide{box-shadow:none;border:0;margin:0;page-break-after:always;max-width:none;padding:0}}</style></head>
<body><header><b>PaperFlow</b> 文献精读报告<small>${h(p.title || '')}</small><small>${h(p.year || '')} · ${h(p.venue || '')}</small><span style="flex:1"></span><small>${slides.length} 页</small></header>
<nav class="toc">${toc}</nav>
<main>${body}</main></body></html>`;
}

export function exportPaper(p, format) {
  const r = readingOf(p); const base = fileBase(p);
  if (format === 'json') return { buf: Buffer.from(JSON.stringify(toJson(p), null, 2)), mime: 'application/json', name: base + '.json' };
  if (format === 'md' || format === 'markdown') return { buf: Buffer.from(enrichedMarkdown(p, r), 'utf8'), mime: 'text/markdown; charset=utf-8', name: base + '.md' };
  if (format === 'html') return { buf: Buffer.from(toHtml(p, r), 'utf8'), mime: 'text/html; charset=utf-8', name: base + '.html' };
  const md = enrichedMarkdown(p, r);
  if (format === 'docx') return { buf: docxFromMarkdown(md.replace(/^> .*$/gm, '').replace(/\n{3,}/g, '\n\n'), `${p.title_zh || p.title || '文献精读'} · PaperFlow`), mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', name: base + '.docx' };
  if (format === 'pptx') return { buf: pptxFromMarkdown(readingMarkdown(p, r) || md, `${p.title_zh || p.title || '文献精读'}`), mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', name: base + '.pptx' };
  if (format === 'ris') return { buf: Buffer.from(risOne(p), 'utf8'), mime: 'application/x-research-info-systems; charset=utf-8', name: base + '.ris' };
  if (format === 'zotero') return { buf: Buffer.from(JSON.stringify(zoteroJson([p]), null, 2), 'utf8'), mime: 'application/json; charset=utf-8', name: base + '.zotero.json' };
  throw Object.assign(new Error(`不支持的导出格式：${format}`), { status: 400 });
}

// ---------- 论文库 ----------
// 导出专用窄列：不含 meta（实测 45.0 MB）/ reading（6.0 MB）/ figures。
// BibTeX 与 CSV 不需要它们，而「导出全部」此前受 listPapers 的 200 行上限所限，只导出 200 条（台账 F-01）。
// 放开上限的同时必须换列，否则 13,918 篇会在内存里拼约 68 MB 再序列化。
export const EXPORT_COLS = `id,source,kind,title,title_zh,authors,year,doi,arxiv_id,venue,abstract,pages,published_date,status,collections,tags,rating,notes,lab,field,tracker_status,sources,research_type,created_at,import_type,url,json_extract(reading,'$.one_line') AS one_line,json_extract(reading,'$.importance') AS importance`;
// 批量导出上限（台账 F-26）：UI 文案承诺「最多 2000 篇」，查询侧必须有 LIMIT；筛选参数仍由调用方（paperFilter）传入。
export const EXPORT_LIMIT = 2000;
export function exportPapers(W, params, order, { withReading = false, limit = EXPORT_LIMIT } = {}) {
  const cols = withReading ? `${EXPORT_COLS},reading` : EXPORT_COLS;
  const lim = Math.max(1, Math.min(EXPORT_LIMIT, +limit || EXPORT_LIMIT));
  return q(`SELECT ${cols} FROM papers WHERE ${W} ORDER BY ${order} LIMIT ?`, ...params, lim)
    .map(r => ({ ...r, authors: J(r.authors, []), tags: J(r.tags, []), collections: J(r.collections, []), ...(withReading ? { reading: J(r.reading, null) } : {}) }));
}

// BibTeX 转义（台账 F-07）：之前先把 title 包成 `{...}` 再 tex 转义，导致外层花括号被二次转义成 `\{` `\}`，
// 且 `&` 又被还原回裸 `&`、`~ ^ \` 未处理。现在值不加外层花括号，由字段模板统一包；花括号只做配平不改义；
// & % $ # _ ~ ^ \ 全部转义为合法 BibTeX（\textbackslash{} 再经过后续替换时不含被替换字符）。
const tex = (s) => String(s ?? '')
  .replace(/\\/g, '\\textbackslash{}')
  .replace(/([&%$#_])/g, '\\$1')
  .replace(/~/g, '\\textasciitilde{}')
  .replace(/\^/g, '\\textasciicircum{}');
// 配平花括号：多余的 `}` 丢弃，未闭合的 `{` 在末尾补齐（保证 BibTeX 可解析）。
const balanceBraces = (s) => {
  let out = '', depth = 0;
  for (const ch of s) { if (ch === '{') { depth++; out += ch; } else if (ch === '}') { if (depth > 0) { depth--; out += ch; } } else out += ch; }
  return depth > 0 ? out + '}'.repeat(depth) : out;
};
export function bibtexOne(p) {
  const key = `${((p.authors || [])[0] || 'anon').split(/\s+/).pop().replace(/[^A-Za-z]/g, '') || 'anon'}${p.year || 'nd'}${(p.title || 'x').split(/\s+/).find(w => /^[A-Za-z]{4,}$/.test(w)) || 'x'}`.toLowerCase();
  const fields = { title: p.title || '', author: (p.authors || []).join(' and '), year: p.year || '', journal: p.venue || '', doi: p.doi || '', eprint: p.arxiv_id || '', archivePrefix: p.arxiv_id ? 'arXiv' : '', url: p.arxiv_id ? `https://arxiv.org/abs/${p.arxiv_id}` : (p.url || ''), keywords: (p.tags || []).join(', '), abstract: p.abstract || '' };
  const type = p.research_type === '综述' || /review|survey/i.test(p.venue || '') ? 'article' : p.arxiv_id ? 'misc' : 'article';
  return `@${type}{${key},\n${Object.entries(fields).filter(([, v]) => v !== '' && v != null).map(([k, v]) => `  ${k} = {${balanceBraces(tex(v))}}`).join(',\n')}\n}`;
}
export function bibtex(papers) { return papers.map(bibtexOne).join('\n\n') + '\n'; }

const CSV_COLS = ['id', 'title', 'title_zh', 'year', 'venue', 'doi', 'arxiv_id', 'source', 'lab', 'field', 'status', 'tracker_status', 'research_type', 'tags', 'one_line', 'importance', 'published_date'];
// 含逗号、双引号、CR/LF 的单元格都要加引号（之前漏了 \r，CR-only 的标题会把一条记录拆成两行——台账 F-20）。
const csvCell = (v) => { const s = Array.isArray(v) ? v.join('; ') : v == null ? '' : String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
export const csvHead = () => '\ufeff' + CSV_COLS.join(',') + '\n';
export function csvLine(p) {
  // 窄列里 one_line / importance 直接是列；完整对象里它们在 reading 内，两种来源都要认
  const r = readingOf(p);
  return CSV_COLS.map(c => csvCell(c === 'tags' ? p.tags : c === 'one_line' ? (p.one_line ?? r?.one_line) : c === 'importance' ? (p.importance ?? r?.importance) : p[c])).join(',') + '\n';
}
export function csv(papers) { return csvHead() + papers.map(csvLine).join('').replace(/\n$/, ''); }

// ---------- RIS / Zotero (CSL-JSON) 导出（R4-4） ----------
// RIS：EndNote / Zotero / NoteExpress 等通用引文格式；每行 "XX  - 值"，以 ER  - 结束。
const risClean = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
export function risOne(p) {
  const r = readingOf(p);
  const lines = [];
  const push = (tag, v) => { const t = risClean(v); if (t) lines.push(`${tag}  - ${t}`); };
  const type = p.arxiv_id && !p.venue ? 'UNPB' : (p.venue || p.doi ? 'JOUR' : 'GEN');
  push('TY', type);
  push('TI', p.title || p.title_zh || '');
  if (p.title_zh && p.title_zh !== p.title) push('TT', p.title_zh);
  for (const a of (p.authors || [])) push('AU', a);
  push('PY', p.year || '');
  if (p.published_date) push('DA', String(p.published_date).replace(/-/g, '/'));
  push('JO', p.venue || '');
  push('DO', p.doi || '');
  if (p.arxiv_id) push('AN', 'arXiv:' + p.arxiv_id);
  push('UR', p.arxiv_id ? `https://arxiv.org/abs/${p.arxiv_id}` : (p.url || (p.doi ? 'https://doi.org/' + p.doi : '')));
  push('AB', p.abstract || (r?.one_line ? r.one_line : ''));
  for (const t of (p.tags || [])) push('KW', t);
  push('N1', r?.one_line || '');
  lines.push('ER  -');
  return lines.join('\r\n') + '\r\n';
}
// Zotero：CSL-JSON（Zotero「文件 → 导入」可直接识别）；作者按「姓在前/名在后」拆 family/given。
export function zoteroItem(p) {
  const authors = (p.authors || []).map(name => {
    const s = String(name || '').trim(); const i = s.lastIndexOf(' ');
    return i > 0 ? { family: s.slice(i + 1), given: s.slice(0, i) } : (s ? { family: s } : null);
  }).filter(Boolean);
  const item = { id: p.id, type: (p.venue || p.doi) ? 'article-journal' : 'manuscript', title: p.title || p.title_zh || '' };
  if (p.title_zh && p.title_zh !== p.title) item.note = '中文标题：' + p.title_zh;
  if (authors.length) item.author = authors;
  if (p.year) item.issued = { 'date-parts': [[+p.year]] };
  if (p.venue) item['container-title'] = p.venue;
  if (p.doi) item.DOI = p.doi;
  if (p.arxiv_id) { item.number = 'arXiv:' + p.arxiv_id; item.URL = 'https://arxiv.org/abs/' + p.arxiv_id; }
  else if (p.url) item.URL = p.url;
  if (p.abstract) item.abstract = p.abstract;
  if (Array.isArray(p.tags) && p.tags.length) item.keyword = p.tags.join(', ');
  if (p.notes) item['note'] = [item.note, p.notes].filter(Boolean).join('\n');
  return item;
}
export function zoteroJson(papers) { return (papers || []).map(zoteroItem); }

export { xmlOk };
