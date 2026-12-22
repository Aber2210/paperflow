// PDF 解析：pdf.js 抽取带坐标的文本行 → 行分组 → 段落(L0 块)
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const median = (arr) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); return s[s.length >> 1]; };

function toLines(items) {
  const lines = []; let cur = null;
  const push = () => { if (cur) { lines.push(cur); cur = null; } };
  for (const it of items) {
    if (!it.str || !it.str.trim()) { if (cur && it.hasEOL) push(); continue; }
    const x = it.transform[4], y = it.transform[5];
    const size = Math.hypot(it.transform[0], it.transform[1]) || 10;
    const w = it.width || it.str.length * size * 0.5;
    if (!cur || Math.abs(y - cur.y) > Math.max(2.2, size * 0.3)) { push(); cur = { parts: [], y, x0: x, x1: x + w, max: 0 }; }
    cur.parts.push({ x, w, str: it.str, size });
    if (Math.abs(it.transform[1]) > 0.02 || Math.abs(it.transform[2]) > 0.02) cur.rot = true;
    cur.x0 = Math.min(cur.x0, x); cur.x1 = Math.max(cur.x1, x + w); cur.max = Math.max(cur.max, size);
    if (it.hasEOL) push();
  }
  push();
  const out = [];
  for (const l of lines) {
    l.parts.sort((a, b) => a.x - b.x);
    let text = '';
    for (let i = 0; i < l.parts.length; i++) {
      const p = l.parts[i], prev = l.parts[i - 1];
      if (prev && p.x - (prev.x + prev.w) > p.size * 0.18 && !text.endsWith(' ') && !p.str.startsWith(' ')) text += ' ';
      text += p.str;
    }
    text = text.replace(/\s+/g, ' ').trim();
    if (text) out.push({ text, size: l.max, x: l.x0, x2: l.x1, y: l.y, rot: !!l.rot });
  }
  return out;
}

export async function parsePdf(buffer) {
  const doc = await getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, disableFontFace: true, verbosity: 0 }).promise;
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages && i <= 400; i++) {
      try {
        const page = await doc.getPage(i);
        const tc = await page.getTextContent();
        const vp = page.getViewport({ scale: 1 });
        const lines = toLines(tc.items);
        pages.push({ page: i, width: vp.width, height: vp.height, lines, chars: lines.reduce((s, l) => s + l.text.length, 0) });
      } catch (e) { pages.push({ page: i, width: 612, height: 792, lines: [], chars: 0 }); }
    }
    const info = await doc.getMetadata().catch(() => null);
    const metaTitle = info?.info?.Title && info.info.Title.length < 300 ? info.info.Title.trim() : null;
    return { pages, metaTitle, numPages: doc.numPages };
  } finally {
    try { await doc.destroy(); } catch { /* 释放失败不影响结果 */ }
  }
}

// ---- 行 → 文档模型 ----
const KEY = 'abstract|summary|introduction|background|related works?|preliminar(y|ies)|problem (setup|statement|formulation)|method(s|ology)?|approach|model|framework|architecture|experiments?|experimental (setup|results)|implementation|setup|training|results?|analysis|evaluation|ablations?( stud(y|ies))?|discussion|conclusions?|concluding remarks|limita(tions|tion)|acknowledge?ments?|funding|references|bibliography|appendix|appendices|supplementary( material| information)?|derivations?|proofs?( of [a-z ]+)?|theorems?|algorithms?|datasets?|data|inference|broader impact|ethics?( statement)?|reproducibility|future work|key contributions|contributions|notation|overview';
const HEAD_NUM = /^\s*(?:(?:\d{1,2}(?:\.\d{1,2}){0,2})\.?|(?:[IVXLC]{1,5})\.?|(?:[A-H])(?:\.\d{1,2})?)\s+(\S.*)$/;
const HEAD_KEYWORD = new RegExp('^\\s*(' + KEY + ')\\b\\s*\\.?\\s*$', 'i');
const CAPTION = /^(Figure|Fig\.|FIGURE|Fig|Table|TABLE|Tab\.|Scheme|Algorithm)\s*\.?\s*(\d{1,3}|[IVXLC]{1,5}|[A-Z]\.?\d{1,3}|S\d{1,3})\s*[:.|—–-]\s*(.{3,})$/;
const CN_CAPTION = /^(图|表)\s*(\d{1,3})\s*[:：.]?\s*(.{3,})$/;

const KIND = [[/^(related|background|preliminar|problem|notation|overview)/i, 'related'], [/^(introduction)/i, 'introduction'], [/^(method|approach|model|framework|architecture|algorithm|proposed)/i, 'method'],
  [/^(experiment|implementation|setup|training|evaluation)/i, 'experiments'], [/^(result|analysis|ablation|evaluation)/i, 'results'], [/^(discussion|limita)/i, 'discussion'],
  [/^(conclusion|concluding|future)/i, 'conclusion'], [/^(references|bibliography)/i, 'references'], [/^(appendix|supplement|derivation|proof|theorem)/i, 'appendix'], [/^abstract|^summary/i, 'abstract']];

export function sectionKind(title) { const t = (title || '').replace(HEAD_NUM, '$1').trim(); for (const [re, k] of KIND) if (re.test(t)) return k; return 'other'; }

export function isCaption(text) { return CAPTION.test(text) || CN_CAPTION.test(text); }
const HEAD_KW_PREFIX = new RegExp('^\\s*(' + KEY + ')\\b', 'i');
// 单行短段落 + 关键词（或"编号 + 关键词"）→ 视为章节标题
export function isHeadingText(text) {
  if (text.length > 72 || (/[.?!;,:]$/.test(text) && !/^\s*\d+\.\s+[A-Z]/.test(text))) return false;
  const bare = text.replace(HEAD_NUM, '$1').trim();
  const numbered = bare !== text.trim() && /^\s*\d{1,2}(\.\d{1,2}){0,2}\.?\s+/.test(text);
  const tail = (numbered ? bare : text.trim()).replace(HEAD_KW_PREFIX, '').trim().split(/\s+/).length;
  return HEAD_KW_PREFIX.test(numbered ? bare : text.trim()) && tail <= 5;
}

export function buildFromPages(pages, metaIn = {}) {
  const sizes = [], xs = [], xe = [];
  for (const p of pages) for (const l of p.lines) { if (l.text.length > 25) { sizes.push(l.size); xs.push(l.x); xe.push(l.x2); } }
  const body = median(sizes) || 10, left = median(xs) || 60, right = median(xe) || 550;
  const col = Math.max(120, right - left);
  const short = (l) => l.x2 < right - col * 0.08;

  const sections = [{ id: 's0', title: '首页（标题/作者/摘要）', kind: 'front', level: 0, page: 1 }];
  const blocks = [], figures = [], seenCap = new Set();
  let sec = sections[0], last = null, cap = null;

  for (const p of pages) {
    const topCut = p.height * 0.055, botCut = p.height * 0.945;
    for (const l of p.lines) {
      const isEdge = l.y < topCut || l.y > botCut;
      const t = l.text;
      if (l.rot && /arXiv:\d/i.test(t)) continue;
      if (isEdge && (p.page > 1 ? t.length < 80 : t.length < 60) ) continue; // 页眉页脚 / arXiv 水印
      if (cap) {
        if (cap.lines < 6 && l.size <= body * 1.02 && !isHeadingText(t) && !/[.?!]["”)]?$/.test(cap.caption) && t.length < 300) { cap.caption += ' ' + t; cap.lines++; continue; }
        cap = null;
      }
      const cm = CAPTION.exec(t) || CN_CAPTION.exec(t);
      if (cm) {
        const id = `${cm[1].replace(/\.$/, '').replace(/^Fig$/, 'Figure').replace(/^Tab$/, 'Table')} ${cm[2]}`;
        if (!seenCap.has(id)) {
          seenCap.add(id);
          cap = { id, kind: /表|Table|TABLE|Tab/.test(cm[1]) ? 'table' : /Algorithm/.test(cm[1]) ? 'algorithm' : 'figure', number: cm[2], caption: cm[3].trim(), page: p.page, section: sec.id, lines: 1 };
          figures.push(cap);
        }
        last = null; continue;
      }
      const lastIsHeading = last && last.nLines === 1 && isHeadingText(last.text);
      const newPara = !last || lastIsHeading
        || last.page !== p.page && short(last.line) && /[.?!:;”"）)]$/.test(last.text)
        || /[.?!:;”"]$/.test(last.text) && short(last.line)
        || /^\s*([•·▪◦–—-]|\(\d{1,2}\)|\d{1,2}[.)]|[a-z][.)])\s+\S/.test(t) && !/\d+[.]\d/.test(t.slice(0, 6))
        || Math.abs(l.size - last.size) > last.size * 0.25
        || l.x > left + col * 0.22;
      if (newPara) { last = { id: 'b' + blocks.length, page: p.page, section: sec.id, text: t, size: l.size, line: l, nLines: 1, heading: isHeadingText(t) }; blocks.push(last); }
      else { last.text += (/[A-Za-z0-9,;:)]$/.test(last.text) && /^[A-Za-z0-9(]/.test(t) ? ' ' : '') + t; last.line = l; last.nLines++; last.heading = false; }
    }
  }
  // 标题段落 → 章节切分点
  const kept = []; let n = 0;
  for (const b of blocks) {
    if (b.heading) { n++; sec = { id: 's' + n, title: b.text.replace(/\s+/g, ' ').trim(), kind: sectionKind(b.text), level: HEAD_NUM.test(b.text) ? (b.text.trim().split(' ')[0].split('.').length) : 1, page: b.page }; sections.push(sec); continue; }
    b.section = sec.id; kept.push(b);
  }
  for (const f of figures) { const nb = kept.find(b => b.page >= f.page) || kept[kept.length - 1]; if (nb) f.section = nb.section; }
  const secOf = Object.fromEntries(sections.map(s => [s.id, s])); for (const f of figures) f.sectionTitle = secOf[f.section]?.title || '';

  // 标题：首页最大字号的连续行
  const p1 = pages[0]?.lines || [];
  let title = metaIn.metaTitle || '';
  if (!title || title.length < 8 || /\.pdf|arxiv|untitled|doi/i.test(title)) {
    const max2 = Math.max(0, ...p1.filter(l => !l.rot && !/arXiv:\d/i.test(l.text)).map(l => l.size));
    const tl = p1.filter(l => !l.rot && !/arXiv:\d/i.test(l.text) && l.size >= max2 * 0.93 && l.y > (pages[0]?.height || 792) * 0.55 && l.text.length < 240);
    if (tl.length && tl.length <= 6) title = tl.map(l => l.text).join(' ');
  }
  const firstText = p1.slice(0, 40).map(l => l.text).join('\n');
  const doi = /10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+/.exec(firstText)?.[0]?.replace(/[.,;)]+$/, '') || null;
  const blocks2 = kept.filter(b => b.text.length > 1);
  const pageText = pages.map(p => p.text || p.lines.map(l => l.text).join('\n'));
  const chars = pageText.join('').length;
  return {
    source: 'pdf', sections, blocks: blocks2, figures, pages: pageText, meta: { title: title.trim(), doi, pdfInfoTitle: metaIn.metaTitle || null },
    stats: { pages: pages.length, chars, tokens: Math.ceil(chars / 3.2), sections: sections.length, figures: figures.length, body, empty: chars < 200 },
    layout: { body, left, right },
  };
}

export async function extractPdf(buffer, metaTitle) {
  const { pages, metaTitle: mt, numPages } = await parsePdf(buffer);
  const doc = buildFromPages(pages, { metaTitle: metaTitle || mt });
  doc.stats.pages = numPages;
  return doc;
}

// 仅抽取指定页文本（用于追踪器"首页机构核验"，避免整本解析）
export async function pdfPageText(buffer, pageNo = 1) {
  const doc = await getDocument({ data: new Uint8Array(buffer), isEvalSupported: false, disableFontFace: true, verbosity: 0 }).promise;
  try {
    const page = await doc.getPage(Math.min(pageNo, doc.numPages));
    const tc = await page.getTextContent();
    return toLines(tc.items).map(l => l.text).join('\n');
  } finally {
    try { await doc.destroy(); } catch { /* 释放失败不影响结果 */ }
  }
}
