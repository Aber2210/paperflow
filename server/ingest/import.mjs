// 导入：链接（arXiv / DOI / 直链 PDF）、PDF 上传、TeX 源码包 → 论文记录
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchBuffer, UA, HttpError } from '../http.mjs';
import { q, q1, run, now, uid, S, J, DATA_DIR, tx, PAPER_COLS, rowToPaper, getSetting } from '../db.mjs';
import { unpackSource, texToDocument } from './tex.mjs';

const dec = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'");
const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();

export function parseArxivId(input) {
  const s = String(input || '').trim();
  let m = /arxiv\.org\/(?:abs|pdf|html|format|ex|src)\/([a-z\-]+\/\d{7}|\d{4}\.\d{4,5})(v\d+)?/i.exec(s);
  if (m) return { id: m[1], version: m[2] || '' };
  m = /^(\d{4}\.\d{4,5})(v\d+)?$/.exec(s); if (m) return { id: m[1], version: m[2] || '' };
  m = /^([a-z\-]+\/\d{7})(v\d+)?$/i.exec(s); if (m) return { id: m[1], version: m[2] || '' };
  return null;
}
// OpenAlex 链接（台账 F-28）：作品页 https://openalex.org/W2741809807、
// API 作品页 https://api.openalex.org/works/W2741809807、API DOI 反查 https://api.openalex.org/works/https://doi.org/10.1234/abc
export function parseOpenAlex(input) {
  const s = String(input || '').trim();
  const m = /^https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?(.+)$/i.exec(s);
  if (!m) return null;
  let rest = m[1].split(/[?#]/)[0].replace(/\/+$/, '');
  try { rest = decodeURIComponent(rest); } catch {}
  rest = rest.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  if (/^W\d+$/i.test(rest)) return { workId: rest.toUpperCase() };
  const d = /^(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)$/.exec(rest);
  return d ? { doi: d[1].replace(/[.,;]+$/, '') } : null;
}
export function parseDoi(input) {
  const s0 = String(input || '').trim();
  const oa = parseOpenAlex(s0);
  if (oa?.doi) return oa.doi;
  // OpenAlex 作品号不是 DOI，但作为可识别标识由 parseDoi 一并返回（importLink 按 W 号取 OpenAlex 作品）
  if (oa?.workId) return oa.workId;
  const s = s0.replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '');
  const m = /^(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)$/.exec(s);
  return m ? m[1].replace(/[.,;]+$/, '') : null;
}

export async function arxivMeta(ids) {
  const url = `https://export.arxiv.org/api/query?id_list=${ids.join(',')}&max_results=${ids.length}`;
  const { buf } = await fetchBuffer(url, { headers: { 'User-Agent': UA } }, 60000);
  return parseAtom(buf.toString('utf8'));
}

export function parseAtom(xml) {
  return [...String(xml).matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(m => {
    const e = m[1]; const g = (re) => dec(re.exec(e)?.[1] || '').trim();
    return {
      arxiv_id: g(/<id>https?:\/\/arxiv\.org\/abs\/([^<\s]+)<\/id>/).replace(/v\d+$/, ''), version: (g(/<id>https?:\/\/arxiv\.org\/abs\/[^<\s]+<\/id>/).match(/v\d+$/) || [''])[0],
      title: g(/<title>([\s\S]*?)<\/title>/).replace(/\s+/g, ' '), abstract: g(/<summary>([\s\S]*?)<\/summary>/).replace(/\s+/g, ' '),
      authors: [...e.matchAll(/<author>\s*<name>([^<]+)<\/name>/g)].map(x => dec(x[1])),
      published: g(/<published>([^<]+)/).slice(0, 10), updated: g(/<updated>([^<]+)/).slice(0, 10),
      doi: g(/<arxiv:doi[^>]*>([^<]+)/) || null, journal_ref: g(/<arxiv:journal_ref[^>]*>([^<]+)/), comment: g(/<arxiv:comment[^>]*>([^<]+)/),
      primary_category: g(/<arxiv:primary_category[^>]*term="([^"]+)"/), categories: [...e.matchAll(/<category term="([^"]+)"/g)].map(x => x[1]),
    };
  });
}

const OA_SELECT = 'id,doi,title,publication_date,authorships,primary_location,best_oa_location,open_access,topics,referenced_works,cited_by_count,biblio,abstract_inverted_index,ids,locations';
function openAlexUrl(pathPart) {
  const key = getSetting('tracker.openalexKey', ''), mailto = getSetting('tracker.mailto', '');
  return `https://api.openalex.org/works/${pathPart}?select=${OA_SELECT}${mailto ? '&mailto=' + encodeURIComponent(mailto) : ''}${key ? '&api_key=' + encodeURIComponent(key) : ''}`;
}
export async function openAlexByDoi(doi) {
  return fetchBuffer(openAlexUrl('https://doi.org/' + encodeURIComponent(doi)), { headers: { 'User-Agent': UA } }, 40000).then(r => JSON.parse(r.buf.toString('utf8'))).catch(e => { throw new HttpError(502, `OpenAlex 解析 DOI 失败：${e.message}`); });
}
export async function openAlexByWork(id) {
  return fetchBuffer(openAlexUrl(encodeURIComponent(id)), { headers: { 'User-Agent': UA } }, 40000).then(r => JSON.parse(r.buf.toString('utf8'))).catch(e => { throw new HttpError(502, `OpenAlex 解析作品失败：${e.message}`); });
}

const isPdf = (buf) => buf.length > 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';

export function findExisting({ arxiv_id, doi, title }) {
  if (arxiv_id) { const p = q1(`SELECT ${PAPER_COLS} FROM papers WHERE arxiv_id=? COLLATE NOCASE LIMIT 1`, arxiv_id); if (p) return rowToPaper(p); }
  if (doi) { const p = q1(`SELECT ${PAPER_COLS} FROM papers WHERE doi=? COLLATE NOCASE LIMIT 1`, doi); if (p) return rowToPaper(p); }
  if (title) {
    // 标题查重：维护「归一化标题 → id」映射（替代每次全表扫标题重新归一化）；命中后再按 DB 当前标题复核，
    // 避免 raw UPDATE 导致的陈旧映射误判（R8-P2-12）
    const nt = normTitle(title); if (nt.length > 20) {
      const map = ensureTitleMap();
      const id = map.get(nt);
      if (id) {
        const row = q1(`SELECT ${PAPER_COLS} FROM papers WHERE id=?`, id);
        if (row && normTitle(row.title) === nt) return rowToPaper(row);
        map.delete(nt);
      }
    }
  }
  return null;
}
const titleCache = { map: null };
function ensureTitleMap() {
  if (titleCache.map) return titleCache.map;
  const m = new Map();
  for (const r of q('SELECT id, title FROM papers WHERE length(title)>20')) {
    const n = normTitle(r.title);
    if (n.length > 20 && !m.has(n)) m.set(n, r.id);
  }
  titleCache.map = m; return m;
}
function titleCacheSet(title, id) { if (!titleCache.map || !title || String(title).length <= 20) return; const n = normTitle(title); if (n.length > 20) titleCache.map.set(n, id); }
function titleCacheDelete(title, id) { if (!titleCache.map || !title) return; const n = normTitle(title); if (titleCache.map.get(n) === id) titleCache.map.delete(n); }

// 文件写入异步化（R8-P2-11）：createPaper 保持同步返回（大量调用方/单测依赖返回值），但大 Buffer 落盘走 fs.promises.writeFile，
// 由异步导入入口 await flushPaperWrites(paper.id) 确保响应返回前文件已落盘。
const pendingWrites = new Map();
function queueWrite(id, file, buf) {
  const prev = pendingWrites.get(id) || Promise.resolve();
  const next = prev.then(() => fs.promises.writeFile(file, buf));
  pendingWrites.set(id, next);
  next.catch(() => {});
  return next;
}
export async function flushPaperWrites(id) { const p = pendingWrites.get(id); if (!p) return; pendingWrites.delete(id); await p; }
// 小文件同步落盘保持同步调用契约（createPaper 立即返回后文件必须可见，例如单测/备份）；
// 大文件（PDF/TeX 源码包）异步写盘，由异步导入入口 await flushPaperWrites 确保完成。
const SYNC_WRITE_MAX = 256 * 1024;
function writeOrQueue(id, file, buf) {
  if (buf.length <= SYNC_WRITE_MAX) { fs.writeFileSync(file, buf); return; }
  queueWrite(id, file, buf);
}

export function createPaper({ source = 'manual', import_type, url, title, title_zh, authors, year, doi, arxiv_id, venue, abstract, published_date, pdfBuffer, srcBuffer, collections, lab, field, meta, sources, tracker_status }) {
  const id = uid('p_'); const t = now();
  const pdfPath = path.join(DATA_DIR, 'pdfs', id + '.pdf');
  if (pdfBuffer) writeOrQueue(id, pdfPath, pdfBuffer);
  // 40MB 以上的源码包不落盘：此时 tex_path 必须为 NULL。原先无条件写入 srcPath，
  // 导致 tex_path 指向不存在的文件，ensurePaperFiles 每次都要重新尝试下载（台账 F-06）。
  const keepSrc = !!srcBuffer && srcBuffer.length < 40 * 1024 * 1024;
  const srcPath = keepSrc ? path.join(DATA_DIR, 'pdfs', id + '.src') : null;
  if (keepSrc) writeOrQueue(id, srcPath, srcBuffer);
  const cols = ['id', 'source', 'import_type', 'url', 'title', 'title_zh', 'authors', 'year', 'doi', 'arxiv_id', 'venue', 'abstract', 'pdf_path', 'tex_path', 'published_date', 'status', 'collections', 'tags', 'lab', 'field', 'meta', 'sources', 'tracker_status', 'created_at', 'updated_at'];
  run(`INSERT INTO papers(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`,
    id, source, import_type || null, url || null, title || null, title_zh || null, S(authors || []), year || null, doi || null, arxiv_id || null, venue || null, abstract || null,
    pdfBuffer ? pdfPath : null, keepSrc ? srcPath : null, published_date || null, 'new', S(collections || ['inbox']), S([]), lab || null, field || null, S(meta || {}), S(sources || ['manual']), tracker_status || null, t, t);
  titleCacheSet(title, id);   // 标题查重映射增量维护（不再每新建一篇全量重建）
  syncIdentifiers(id, meta);
  // papers_fts 由 db.mjs 的 papers_fts_ai 触发器按 rowid 同步（R8-P2-09），不再额外调用 ftsSync 双写
  return rowToPaper(q1(`SELECT ${PAPER_COLS} FROM papers WHERE id=?`, id));
}

// ---- 链接导入 ----
// 已存在论文再次导入时合并请求的集合：显式传入 collections（且不含 inbox）时把它从默认「收件箱」移出，
// 避免事件台账的进展材料因「先默认导入进 inbox、后补 event-materials」而永远留在收件箱（2026-12-17：72 篇混入）。
function withCollections(existing, want) {
  if (!Array.isArray(want) || !want.length) return existing;
  const cur = Array.isArray(existing.collections) ? existing.collections.slice() : [];
  const next = want.includes('inbox') ? [...new Set([...cur, ...want])] : [...new Set([...cur.filter(c => c !== 'inbox'), ...want])];
  if (next.length === cur.length && next.every((c, i) => c === cur[i])) return existing;
  run('UPDATE papers SET collections=?, updated_at=? WHERE id=?', S(next), now(), existing.id);
  return { ...existing, collections: next };
}

// 从 DOI / OpenAlex 作品信息里识别 arXiv 号（供抓 PDF 与 TeX 源码包）
const arxivFromDoi = (doi) => { const m = /^10\.48550\/arxiv\.(.+)$/i.exec(String(doi || '')); return m ? parseArxivId(m[1]) : null; };
function arxivOfWork(w, doi, pdfUrl) {
  for (const x of [doi, pdfUrl, w?.doi, ...(w?.locations || []).flatMap(l => [l.pdf_url, l.landing_page_url]), w?.primary_location?.landing_page_url, w?.primary_location?.pdf_url]) {
    if (!x) continue;
    const m = /^10\.48550\/arxiv\.(.+)$/i.exec(String(x));
    if (m) { const a = parseArxivId(m[1]); if (a) return a; }
    const a = parseArxivId(x); if (a) return a;
  }
  return null;
}
const dedupeOpenAlex = (existing, opts) => (existing && !opts.force ? { paper: withCollections(existing, opts.collections), existing: true } : null);

// OpenAlex 作品 → 论文（台账 F-28）：元数据 + 开放获取 PDF + 能识别出 arXiv 号时补抓 e-print（TeX 源码包）
async function importOpenAlexWork(w, opts, srcUrl, knownDoi) {
  const doi = knownDoi || parseDoi(w?.doi || '') || null;
  const ex = (doi && findExisting({ doi })) || (!doi && w?.title ? findExisting({ title: w.title }) : null);
  const dup = dedupeOpenAlex(ex, opts); if (dup) return dup;
  let ax = arxivOfWork(w, doi, w?.best_oa_location?.pdf_url || w?.open_access?.oa_url);
  const pdfUrl = w?.best_oa_location?.pdf_url || w?.open_access?.oa_url || w?.primary_location?.pdf_url || null;
  if (pdfUrl && /pdf|arxiv|\.pdf/i.test(pdfUrl)) { const a = parseArxivId(pdfUrl); if (a && !ax?.id) ax = a; }
  let pdfBuf = null;
  const candidates = [...new Set([pdfUrl, ax ? `https://arxiv.org/pdf/${ax.id}${ax.version || ''}` : null].filter(Boolean))];
  for (const u of candidates) {
    if (pdfBuf) break;
    try { const r = await fetchBuffer(u, { headers: { 'User-Agent': UA } }, 120000); if (isPdf(r.buf)) pdfBuf = r.buf; } catch {}
  }
  let srcBuf = null;
  if (ax && opts.tex !== false) {
    try { const s = await fetchBuffer(`https://arxiv.org/e-print/${ax.id}${ax.version || ''}`, { headers: { 'User-Agent': UA } }, 120000); if (!isPdf(s.buf) && s.buf.length < 40 * 1024 * 1024) srcBuf = s.buf; } catch {}
  }
  const paper = createPaper({
    import_type: doi ? 'doi' : 'openalex', url: doi ? `https://doi.org/${doi}` : (srcUrl || w?.id || null),
    title: w?.title, authors: (w?.authorships || []).map(a => a.author?.display_name).filter(Boolean), year: +(w?.publication_date || '').slice(0, 4) || null,
    doi, arxiv_id: ax?.id || null, venue: w?.primary_location?.source?.display_name || null, abstract: reconstructAbstract(w), published_date: w?.publication_date || null,
    pdfBuffer: pdfBuf, ...(srcBuf ? { srcBuffer: srcBuf } : {}), collections: opts.collections || ['inbox'],
    meta: { openalex: w?.id, oa_url: pdfUrl, arxiv: ax?.id || null, tex: srcBuf ? 'arxiv-e-print' : null, topics: (w?.topics || []).slice(0, 3).map(t => t.display_name), referenced: w?.referenced_works || [], cited_by: w?.cited_by_count || 0, affiliations: (w?.authorships || []).flatMap(a => a.raw_affiliation_strings || []).slice(0, 20) },
  });
  await flushPaperWrites(paper.id);
  return { paper, existing: false, noPdf: !pdfBuf, noTex: !srcBuf };
}

export async function importLink(rawUrl, opts = {}) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url) && !parseArxivId(url) && !parseDoi(url)) throw new HttpError(400, '无法识别的链接');
  const ax = parseArxivId(url); const oa = parseOpenAlex(url); const doi = parseDoi(url);
  if (ax) {
    const existing = findExisting({ arxiv_id: ax.id });
    if (existing && !opts.force) return { paper: withCollections(existing, opts.collections), existing: true };
    const [m] = await arxivMeta([ax.id + ax.version]);
    if (!m || !m.title) throw new HttpError(502, `arXiv 未返回 ${ax.id} 的元数据`);
    const pdf = await fetchBuffer(`https://arxiv.org/pdf/${ax.id}${ax.version}`, { headers: { 'User-Agent': UA } }, 120000);
    if (!isPdf(pdf.buf)) throw new HttpError(502, 'arXiv PDF 下载失败（内容不是 PDF）');
    await new Promise(r => setTimeout(r, 1500));
    let srcBuf = null;
    if (opts.tex !== false) { try { const s = await fetchBuffer(`https://arxiv.org/e-print/${ax.id}${ax.version}`, { headers: { 'User-Agent': UA } }, 120000); if (!isPdf(s.buf)) srcBuf = s.buf; } catch {} }
    const paper = createPaper({
      import_type: 'arxiv', url: `https://arxiv.org/abs/${ax.id}`, title: m.title, authors: m.authors, year: +(m.published || '').slice(0, 4) || null,
      doi: m.doi, arxiv_id: ax.id, venue: m.journal_ref || `arXiv ${m.primary_category}`, abstract: m.abstract, published_date: m.published,
      pdfBuffer: pdf.buf, srcBuffer: srcBuf, collections: opts.collections || ['inbox'],
      meta: { arxiv_version: ax.version, categories: m.categories, comment: m.comment, updated: m.updated, import_url: url },
    });
    await flushPaperWrites(paper.id);
    return { paper, existing: false };
  }
  // arXiv DOI（10.48550/arXiv.xxxx.xxxxx）：转走 arXiv 分支，避免落到直链下载 DOI 跳转页
  const arxivDoi = arxivFromDoi(doi);
  if (arxivDoi) return importLink(`https://arxiv.org/abs/${arxivDoi.id}${arxivDoi.version || ''}`, opts);
  // OpenAlex 作品页 / API 作品链接：按作品号取元数据（作品无 DOI 时也以 OpenAlex 记录建档）
  if (oa?.workId) {
    const w = await openAlexByWork(oa.workId);
    return importOpenAlexWork(w, opts, url);
  }
  if (doi && oa?.workId !== undefined) {
    // 显式 OpenAlex DOI URL：已知 DOI；直接走 DOI 反查（与历史行为一致）
    const dup = dedupeOpenAlex(findExisting({ doi }), opts); if (dup) return dup;
    const w = await openAlexByDoi(doi);
    return importOpenAlexWork(w, opts, url, doi);
  }
  if (doi) {
    const existing = findExisting({ doi }); if (existing && !opts.force) return { paper: withCollections(existing, opts.collections), existing: true };
    const w = await openAlexByDoi(doi);
    return importOpenAlexWork(w, opts, url, doi);
  }
  // 直链 PDF（fetchBuffer 内置 SSRF 守卫：非公网地址抛 400，不发起连接）
  const r = await fetchBuffer(url, { headers: { 'User-Agent': UA } }, 180000).catch(e => { throw e instanceof HttpError ? e : new HttpError(502, e.message); });
  if (!isPdf(r.buf)) throw new HttpError(502, '链接内容不是 PDF（暂不支持需要登录/代理的链接）');
  const title = opts.title || decodeURIComponent((url.split('/').pop() || 'PDF').replace(/\.pdf$/i, '')) || '未命名 PDF';
  const paper = createPaper({ import_type: 'url', url, title, authors: opts.authors || [], doi: opts.doi || null, pdfBuffer: r.buf, collections: opts.collections || ['inbox'] });
  await flushPaperWrites(paper.id);
  return { paper, existing: false };
}

// OpenAlex 把摘要拆成倒排索引，这里重建
export function reconstructAbstract(w) {
  if (!w?.abstract_inverted_index) return null;
  const pos = [];
  for (const [word, idxs] of Object.entries(w.abstract_inverted_index)) for (const i of idxs) pos[i] = word;
  return pos.join(' ');
}

// ---- 上传导入 ----
// 无 DOI 的 PDF 按内容 hash 查重（台账 F-12）：同一份 PDF 二次上传返回已有论文，不再重复建档。
// 先按文件大小过滤，再按文件 stat 缓存 sha256，避免每次上传都重算全库哈希。
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const pdfStatCache = new Map(); // paperId -> { path, size, mtimeMs, hash, at }
const PDF_STAT_TTL = 30000;
function findExistingPdf(data) {
  const h = sha256(data); const nowMs = Date.now();
  for (const r of q('SELECT id, pdf_path FROM papers WHERE pdf_path IS NOT NULL')) {
    let c = pdfStatCache.get(r.id);
    if (!c || c.path !== r.pdf_path || nowMs - c.at > PDF_STAT_TTL) {
      let st; try { st = fs.statSync(r.pdf_path); } catch { pdfStatCache.delete(r.id); continue; }
      if (c && c.path === r.pdf_path && c.size === st.size && c.mtimeMs === st.mtimeMs) c.at = nowMs;
      else { c = { path: r.pdf_path, size: st.size, mtimeMs: st.mtimeMs, hash: null, at: nowMs }; pdfStatCache.set(r.id, c); }
    }
    if (c.size !== data.length) continue;
    if (!c.hash) {
      try {
        const st = fs.statSync(c.path);
        if (st.size !== c.size || st.mtimeMs !== c.mtimeMs) { c.size = st.size; c.mtimeMs = st.mtimeMs; c.at = nowMs; if (c.size !== data.length) continue; }
        c.hash = sha256(fs.readFileSync(c.path));
      } catch { pdfStatCache.delete(r.id); continue; }
    }
    if (c.hash !== h) continue;
    const row = q1(`SELECT ${PAPER_COLS} FROM papers WHERE id=?`, r.id);
    if (row) return rowToPaper(row);
  }
  return null;
}

// 作者串切分（BL-25）：tex.mjs 用「; 」/逗号分隔，录入表单可能用中文分号；`and` 必须带词边界，
// 否则 Alexander / Andersen 这类姓氏会被切成 "Alex" + "er"。`\and` 同样带边界。
const splitAuthors = (s) => String(s || '').split(/\s*(?:;|,|，|；|\\and\b|\band\b)\s*/i).map(x => x.trim()).filter(Boolean);

export async function importUpload({ filename, data }, opts = {}) {
  if (isPdf(data)) {
    const existing = (opts.doi ? findExisting({ doi: opts.doi }) : null) || findExistingPdf(data);
    if (existing && !opts.force) return { paper: withCollections(existing, opts.collections), existing: true };
    const paper = createPaper({ import_type: 'pdf', title: opts.title || filename.replace(/\.pdf$/i, ''), authors: splitAuthors(opts.authors), doi: opts.doi || null, venue: opts.venue || null, year: opts.year ? +opts.year : null, pdfBuffer: data, collections: opts.collections || ['inbox'] });
    await flushPaperWrites(paper.id);
    return { paper, existing: false };
  }
  try {
    const un = unpackSource(data, filename); const doc = texToDocument(un.files, filename);
    const mainRaw = Buffer.from(un.files[doc.meta.mainFile] || new Uint8Array()).subarray(0, 3000).toString('latin1');
    const ax = /arXiv:\s*(\d{4}\.\d{4,5})(v\d+)?/i.exec(mainRaw); // arXiv 源码包首行注释：arXiv:1512.03385v1 [cs.CV]
    const meta = { tex_main: doc.meta.mainFile, tex_files: Object.keys(un.files).length };
    const existing = ax ? findExisting({ arxiv_id: ax[1] }) : findExisting({ title: opts.title || doc.meta.title });
    // 库里已有同一篇（例如先传了 PDF）：把源码挂上去，而不是重复建档
    if (existing && !opts.force) return await attachSource(withCollections(existing, opts.collections), data, meta, ax?.[1]);
    // arXiv 源码且库里没有：联网补全元数据与 PDF；离线时退回"仅按源码解析"
    if (ax && !opts.doi) { try { const r = await importLink(`https://arxiv.org/abs/${ax[1]}`, { tex: true, collections: opts.collections }); return r.existing ? await attachSource(r.paper, data, meta) : { paper: r.paper, existing: false }; } catch {} }
    const paper = createPaper({ import_type: 'tex', title: opts.title || doc.meta.title, authors: opts.authors ? splitAuthors(opts.authors) : (doc.meta.authorsRaw ? splitAuthors(doc.meta.authorsRaw) : []), arxiv_id: ax?.[1] || null, doi: opts.doi || null, year: opts.year ? +opts.year : null, srcBuffer: data, abstract: null, collections: opts.collections || ['inbox'], meta });
    await flushPaperWrites(paper.id);
    return { paper, existing: false };
  } catch (e) { throw new HttpError(400, `文件既不是 PDF，也无法按 TeX 源码解析：${e.message}`); }
}

// 把 TeX 源码包挂到已有论文上，并作废旧文档缓存，使下次精读走"PDF + TeX"双通道
async function attachSource(paper, data, meta, arxivId) {
  const srcPath = path.join(DATA_DIR, 'pdfs', paper.id + '.src');
  if (data.length < 40 * 1024 * 1024) await fs.promises.writeFile(srcPath, data);
  run('UPDATE papers SET tex_path=? WHERE id=?', data.length < 40 * 1024 * 1024 ? srcPath : null, paper.id);
  if (arxivId && !paper.arxiv_id) run('UPDATE papers SET arxiv_id=? WHERE id=?', arxivId, paper.id);
  updatePaper(paper.id, { meta: { ...(paper.meta || {}), ...meta } });
  run('DELETE FROM docs WHERE paper_id=?', paper.id);
  return { paper: getPaper(paper.id), existing: true, attached: 'tex' };
}

// 维护 paper_identifiers：relate 建引用边时按 OpenAlex 号直接命中，
// 不再全表 LIKE + 逐行 JSON.parse(meta)（实测单次 71.7 秒，台账 P-03）
function syncIdentifiers(paperId, meta) {
  const oa = meta?.openalex;
  if (!oa) return;   // 只增改不删：避免调用方传入不含 openalex 的 meta 时误删映射
  run('INSERT INTO paper_identifiers(paper_id,openalex_id) VALUES(?,?) ON CONFLICT(paper_id) DO UPDATE SET openalex_id=excluded.openalex_id', paperId, oa);
}

export function getPaper(id) { return rowToPaper(q1(`SELECT ${PAPER_COLS} FROM papers WHERE id=?`, id)); }
export function updatePaper(id, patch) {
  const cols = ['title', 'title_zh', 'year', 'doi', 'venue', 'abstract', 'status', 'authors', 'arxiv_id', 'collections', 'tags', 'rating', 'notes', 'lab', 'field', 'tracker_status', 'research_type', 'meta', 'reading', 'figures', 'published_date', 'pages', 'sources', 'kind'];
  const sets = [], vals = [];
  for (const [k, v] of Object.entries(patch)) if (cols.includes(k)) { sets.push(`${k}=?`); vals.push(v !== null && typeof v === 'object' ? S(v) : v); }
  // 同步物化列（见 db.mjs）：列表/事件台账/图谱读 one_line / importance 时不再解析 80KB 的 reading JSON
  if (patch.reading !== undefined) {
    const r = patch.reading && typeof patch.reading === 'object' ? patch.reading : (J(patch.reading, null) || {});
    sets.push('one_line=?', 'importance=?'); vals.push(r.one_line ?? null, r.importance ?? null);
  }
  if (!sets.length) return getPaper(id);
  sets.push('updated_at=?'); vals.push(now()); vals.push(id);
  // 标题变了 → 增量更新标题查重映射（台账 F-21：此前 rename 后旧标题仍命中、新标题查不到）
  const oldTitle = patch.title !== undefined ? q1('SELECT title FROM papers WHERE id=?', id)?.title : undefined;
  run(`UPDATE papers SET ${sets.join(', ')} WHERE id=?`, ...vals);
  if (patch.title !== undefined) { titleCacheDelete(oldTitle, id); titleCacheSet(patch.title, id); }
  if (patch.meta) syncIdentifiers(id, patch.meta);
  // papers_fts 由 db.mjs 的 papers_fts_au 触发器按行同步（台账 F-10），这里不再逐次调用 ftsSync（code-audit 0846ff）
  return getPaper(id);
}

// 追踪器论文：首次精读时才下载全文（arXiv PDF + e-print；或开放获取链接）
let lastFetch = 0;
const polite = async (ms = 1200) => { const gap = Date.now() - lastFetch; if (gap < ms) await new Promise(r => setTimeout(r, ms - gap)); lastFetch = Date.now(); };
// 额外的全文来源（集合仓库等由各自模块注册）：(paper) => { pdf?: Buffer, text?: { buf, lang } } | null
export const fileResolvers = [];
export async function ensurePaperFiles(paper) {
  const row = q1('SELECT pdf_path, tex_path FROM papers WHERE id=?', paper.id);
  let pdf = row?.pdf_path && fs.existsSync(row.pdf_path) ? row.pdf_path : null, tex = row?.tex_path && fs.existsSync(row.tex_path) ? row.tex_path : null;
  if (pdf && tex) return { pdf, tex };
  const pdfPath = path.join(DATA_DIR, 'pdfs', paper.id + '.pdf'), srcPath = path.join(DATA_DIR, 'pdfs', paper.id + '.src');
  // 集合仓库条目：全文在 GitHub 仓库里（arXiv / 开放获取链接都拿不到），由 hub 模块注册的解析器负责；
  // GitHub 限额耗尽时把错误抛出去让本次精读失败（否则会退化成"仅凭摘要精读"并把论文标成已读）
  let resolved = false;
  for (const res of fileResolvers) {
    const r = await res(paper).catch(e => { if (e?.code === 'GH_RATE') throw e; return null; });
    if (!r) continue;
    if (r.pdf && !pdf && isPdf(r.pdf)) { await fs.promises.writeFile(pdfPath, r.pdf); pdf = pdfPath; }
    if (r.text && !tex && r.text.buf?.length) { await fs.promises.writeFile(srcPath, r.text.buf); tex = srcPath; }
    resolved = true; break;
  }
  if (resolved && !pdf && !tex) { run('UPDATE papers SET pdf_path=NULL, tex_path=NULL WHERE id=?', paper.id); throw Object.assign(new Error('集合仓库里没有找到可读的全文文件'), { code: 'NO_SOURCE' }); }
  if (!resolved) {
  if (!pdf && paper.arxiv_id) {
    try { await polite(1500); const r = await fetchBuffer(`https://arxiv.org/pdf/${paper.arxiv_id}`, { headers: { 'User-Agent': UA } }, 120000); if (isPdf(r.buf)) { await fs.promises.writeFile(pdfPath, r.buf); pdf = pdfPath; } } catch {}
    if (pdf && !tex) { try { await polite(1500); const s = await fetchBuffer(`https://arxiv.org/e-print/${paper.arxiv_id}`, { headers: { 'User-Agent': UA } }, 120000); if (!isPdf(s.buf) && s.buf.length < 40 * 1024 * 1024) { await fs.promises.writeFile(srcPath, s.buf); tex = srcPath; } } catch {} }
  }
  if (!pdf && paper.url && /\.pdf(\?|$)/i.test(paper.url)) { try { await polite(); const r = await fetchBuffer(paper.url, { headers: { 'User-Agent': UA } }, 120000); if (isPdf(r.buf)) { await fs.promises.writeFile(pdfPath, r.buf); pdf = pdfPath; } } catch {} }
  if (!pdf && !paper.arxiv_id) {
    const oa = paper.meta?.oa_url || paper.meta?.pdf_url;
    if (oa) { try { await polite(); const r = await fetchBuffer(oa, { headers: { 'User-Agent': UA } }, 120000); if (isPdf(r.buf)) { await fs.promises.writeFile(pdfPath, r.buf); pdf = pdfPath; } } catch {} }
    if (!pdf && paper.doi) { const m = /^10\.48550\/arxiv\.(.+)$/i.exec(paper.doi); if (m) { try { await polite(1500); const r = await fetchBuffer(`https://arxiv.org/pdf/${m[1]}`, { headers: { 'User-Agent': UA } }, 120000); if (isPdf(r.buf)) { await fs.promises.writeFile(pdfPath, r.buf); pdf = pdfPath; } } catch {} } }
  }
  }
  run('UPDATE papers SET pdf_path=?, tex_path=? WHERE id=?', pdf, tex, paper.id);
  return { pdf, tex };
}
export function deletePaper(id) {
  const p = q1('SELECT pdf_path, tex_path, title FROM papers WHERE id=?', id);
  const runIds = q('SELECT id FROM runs WHERE paper_id=?', id).map(r => r.id);
  // 级联清理放进单事务（R8-P2-10）：此前几十条逐条 autocommit；papers_fts 由 papers_fts_ad 触发器按 rowid 删除
  tx(() => {
    run('DELETE FROM papers WHERE id=?', id);
    run('DELETE FROM docs WHERE paper_id=?', id);
    run('DELETE FROM paper_edges WHERE a=? OR b=?', id, id);
    run('UPDATE tracker_items SET paper_id=NULL WHERE paper_id=?', id);
    run('DELETE FROM paper_identifiers WHERE paper_id=?', id);
    run('DELETE FROM briefs WHERE paper_id=?', id);
    for (const rid of runIds) {
      run('DELETE FROM nodes WHERE run_id=?', rid);
      run('DELETE FROM events WHERE run_id=?', rid);
      run('DELETE FROM agent_tasks WHERE run_id=?', rid);
      run('DELETE FROM llm_calls WHERE run_id=?', rid);
    }
    run('DELETE FROM runs WHERE paper_id=?', id);
    run('DELETE FROM agent_tasks WHERE paper_id=?', id);
  });
  // 标题查重映射增量移除；文件删除放到事务之后（失败不回滚 DB，也不在事务里做 I/O）
  titleCacheDelete(p?.title, id); pdfStatCache.delete(id);
  for (const f of [p?.pdf_path, p?.tex_path]) if (f && fs.existsSync(f)) fs.unlinkSync(f);
}
