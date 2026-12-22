// 多源学术元数据客户端（R4-2）：Crossref / Semantic Scholar / PubMed / DBLP / OpenReview
// 纯解析函数单独导出便于离线单测；网络请求只访问固定公网 API 主机（查询参数经 encodeURIComponent，不接受任意 URL）。
import { fetchJson, UA } from '../http.mjs';

const cleanDoi = (d) => String(d || '').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:\s*/i, '').trim();
const stripTags = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const arr = (x) => Array.isArray(x) ? x : x == null ? [] : [x];
const val = (x) => (x && typeof x === 'object' && !Array.isArray(x) && 'value' in x) ? x.value : x;
const yearOf = (v) => { const m = /\b(19|20)\d{2}\b/.exec(String(v ?? '')); return m ? +m[0] : null; };
const uniq = (list) => [...new Set(list.map(s => String(s || '').trim()).filter(Boolean))];

// ---------- 解析器（输入均为各源 JSON 响应，输出统一形状） ----------
export function parseCrossref(data, fallbackDoi = '') {
  const m = data?.message || data || {};
  const authors = arr(m.author).map(a => a.name || [a.given, a.family].filter(Boolean).join(' ')).filter(Boolean);
  const year = yearOf(m.issued?.['date-parts']?.[0]?.[0] ?? m.published?.['date-parts']?.[0]?.[0] ?? m.created?.['date-time']);
  return {
    title: stripTags(arr(m.title)[0] || ''),
    authors: uniq(authors), year,
    venue: arr(m['container-title'])[0] || arr(m['short-container-title'])[0] || '',
    doi: cleanDoi(m.DOI || fallbackDoi), arxiv_id: null,
    abstract: stripTags(m.abstract || ''),
    url: m.URL || (m.DOI ? 'https://doi.org/' + cleanDoi(m.DOI) : ''),
    type: m.type || null,
  };
}

export function parseSemanticScholar(data) {
  const p = data?.paper || data || {};
  const ext = p.externalIds || {};
  const authors = arr(p.authors).map(a => a.name || '').filter(Boolean);
  return {
    title: stripTags(p.title || ''),
    authors: uniq(authors), year: yearOf(p.year),
    venue: p.venue || p.journal?.name || '',
    doi: cleanDoi(ext.DOI || p.doi || ''), arxiv_id: ext.ArXiv || null,
    abstract: stripTags(p.abstract || ''),
    url: p.url || (ext.DOI ? 'https://doi.org/' + cleanDoi(ext.DOI) : ''),
    citationCount: p.citationCount ?? null,
  };
}

export function parsePubMedSummary(data, id) {
  const res = data?.result || {};
  const key = id && res[id] ? id : (res.uids?.[0] || (Object.keys(res).find(k => k !== 'uids') || ''));
  const r = key ? res[key] : null;
  if (!r || typeof r !== 'object') return null;
  const authors = arr(r.authors).map(a => a.name || '').filter(Boolean);
  const doi = arr(r.articleids).find(a => a.idtype === 'doi')?.value || '';
  return {
    title: String(r.title || '').replace(/\s+/g, ' ').replace(/\.$/, '').trim(),
    authors: uniq(authors), year: yearOf(r.pubdate || r.epubdate),
    venue: r.fulljournalname || r.source || '',
    doi: cleanDoi(doi), arxiv_id: null, abstract: '',
    url: 'https://pubmed.ncbi.nlm.nih.gov/' + encodeURIComponent(key) + '/',
    pmid: key,
  };
}

export function parseDblp(data) {
  const hits = arr(data?.result?.hits?.hit);
  return hits.map(h => {
    const info = h?.info || {};
    const authors = arr(info.authors?.author).map(a => typeof a === 'string' ? a : (a?.text || ''));
    return {
      title: String(info.title || '').replace(/\.$/, '').trim(),
      authors: uniq(authors), year: yearOf(info.year),
      venue: info.venue || '', doi: cleanDoi(info.doi || ''), arxiv_id: null, abstract: '',
      url: info.ee || info.url || '', type: info.type || null,
    };
  }).filter(x => x.title);
}

export function parseOpenReview(data) {
  const notes = arr(data?.notes || data?.results || data);
  return notes.filter(n => n && typeof n === 'object').map(n => {
    const c = n.content || {};
    const title = String(val(c.title) || '').trim();
    const authors = arr(val(c.authors)).map(a => String(a));
    const ts = val(c.date) || n.cdate || n.pdate || n.odate || n.tcdate;
    const year = typeof ts === 'number' ? new Date(ts).getUTCFullYear() : yearOf(ts);
    const doi = cleanDoi(val(c.doi) || '');
    return {
      title, authors: uniq(authors), year, venue: String(val(c.venue) || val(c.venueid) || 'OpenReview'),
      doi, arxiv_id: null, abstract: stripTags(val(c.abstract) || ''), url: n.id || n.forum ? 'https://openreview.net/forum?id=' + (n.forum || n.id) : '',
      type: 'openreview',
    };
  }).filter(x => x.title);
}

// ---------- 网络抓取 ----------
// 上游反爬/限流页（如 DBLP 的 Anubis 挑战返回 202 HTML）会被 fetchJson 解析成 null：显式抛错进入单源 errors[]，
// 而不是静默当作「无结果」，便于 enrich 与 live 测试如实区分「源不可达」与「查无此文」。
const j = async (url) => {
  const d = await fetchJson(url, { headers: { 'User-Agent': UA, Accept: 'application/json' } }, 20000);
  if (d == null || typeof d !== 'object') throw new Error('非 JSON 响应（上游反爬/限流或返回 HTML）');
  return d;
};

export async function crossrefByDoi(doi) {
  const d = await j(`https://api.crossref.org/works/${encodeURIComponent(doi)}`);
  return parseCrossref(d, doi);
}
export async function crossrefSearch(q, rows = 3) {
  const d = await j(`https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(q)}&rows=${rows}`);
  return arr(d?.message?.items).map(x => parseCrossref(x)).filter(x => x.title);
}
export async function semanticByDoi(doi) {
  const d = await j(`https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(doi)}?fields=title,abstract,year,venue,authors,externalIds,citationCount,url`);
  return parseSemanticScholar(d);
}
export async function semanticSearch(q, limit = 3) {
  const d = await j(`https://api.semanticscholar.org/graph/v1/paper/search?query=${encodeURIComponent(q)}&limit=${limit}&fields=title,abstract,year,venue,authors,externalIds,citationCount,url`);
  return arr(d?.data).map(x => parseSemanticScholar(x)).filter(x => x.title);
}
export async function pubmedByDoi(doi) {
  const s = await j(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&term=${encodeURIComponent(doi + '[doi]')}`);
  const ids = arr(s?.esearchresult?.idlist);
  if (!ids.length) return [];
  const sum = await j(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${ids.join(',')}`);
  return ids.slice(0, 3).map(id => parsePubMedSummary(sum, id)).filter(Boolean);
}
export async function pubmedSearch(q, limit = 3) {
  const s = await j(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=${limit}&term=${encodeURIComponent(q)}`);
  const ids = arr(s?.esearchresult?.idlist).slice(0, limit);
  if (!ids.length) return [];
  const sum = await j(`https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${ids.join(',')}`);
  return ids.map(id => parsePubMedSummary(sum, id)).filter(Boolean);
}
export async function dblpSearch(q, h = 3) {
  const d = await j(`https://dblp.org/search/publ/api?q=${encodeURIComponent(q)}&format=json&h=${h}`);
  return parseDblp(d);
}
export async function openreviewSearch(q, limit = 3) {
  const d = await j(`https://api2.openreview.net/notes/search?term=${encodeURIComponent(q)}&limit=${limit}`);
  return parseOpenReview(d).slice(0, limit);
}

export const SOURCES = ['crossref', 'semscholar', 'pubmed', 'dblp', 'openreview'];
const REG = {
  crossref: { label: 'Crossref', byDoi: crossrefByDoi, byQuery: crossrefSearch },
  semscholar: { label: 'Semantic Scholar', byDoi: semanticByDoi, byQuery: semanticSearch },
  pubmed: { label: 'PubMed', byDoi: pubmedByDoi, byQuery: pubmedSearch },
  dblp: { label: 'DBLP', byDoi: null, byQuery: dblpSearch },
  openreview: { label: 'OpenReview', byDoi: null, byQuery: openreviewSearch },
};

// 多源并发查询：单个源失败只记 errors，不拖垮其他源；有 DOI 时优先按 DOI 精确查，缺该源能力则按标题/DOI 搜索
export async function lookupMetadata({ doi, q, sources, limit = 3 } = {}) {
  const d = cleanDoi(doi), term = String(q || '').trim();
  if (!d && !term) throw Object.assign(new Error('请提供 doi 或 q'), { status: 400 });
  const want = Array.isArray(sources) && sources.length ? sources.map(String).filter(s => REG[s]) : SOURCES;
  if (!want.length) throw Object.assign(new Error('sources 无效（可选：' + SOURCES.join(' / ') + '）'), { status: 400 });
  const results = [], errors = [];
  await Promise.all(want.map(async (id) => {
    const src = REG[id];
    try {
      let list;
      if (d && src.byDoi) list = await src.byDoi(d);
      else list = await src.byQuery(term || d, limit);
      for (const r of arr(list).filter(Boolean).slice(0, limit)) results.push({ ...r, source: id, sourceLabel: src.label });
    } catch (e) { errors.push({ source: id, error: String(e?.message || e).slice(0, 200) }); }
  }));
  results.sort((a, b) => SOURCES.indexOf(a.source) - SOURCES.indexOf(b.source));
  return { query: { doi: d || null, q: term || null }, sources: want, results, errors };
}
