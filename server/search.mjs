// 本地混合检索与 RAG 问答（R4-1）：
//   - 关键词侧：复用 papers_fts（FTS5 unicode61），BM25 排序；
//   - 语义侧：零依赖本地哈希向量（英文词 + 中文二元组，96 维，L2 归一化），落盘在 paper_vectors；
//   - 融合：RRF（Reciprocal Rank Fusion，k=60），无需调参即可合并两路分数；
//   - 问答：检索 top-K 论文摘要/要点 → 有模型走 llmCall（计入用量/预算），无模型/失败/假模型走抽取式回答，始终带引用编号。
import { q, q1, run, tx } from './db.mjs';
import { llmCall } from './llm/index.mjs';

export const EMBED_DIM = 96;
export const EMBED_VER = 1;
const CACHE_TTL_MS = 30000;
let vecCache = null; let vecCacheAt = 0;

const STOP = new Set('the a an of and or to in for on with by is are was were be been this that these those we our their its it as at from into not no than then which where when what how if such can may might using used use via per each both between within based'.split(' '));

const hash32 = (s) => {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
};

// 文本特征：英文小写词（去停用词）+ 中文连续片段的二元组
export function features(text) {
  const s = String(text || '').toLowerCase().replace(/https?:\/\/\S+/g, ' ');
  const out = [];
  for (const w of s.match(/[a-z][a-z0-9_\-]{1,}/g) || []) if (!STOP.has(w)) out.push('w:' + w);
  for (const seg of s.match(/[\u4e00-\u9fff]+/g) || []) for (let i = 0; i < seg.length - 1; i++) out.push('c:' + seg.slice(i, i + 2));
  return out;
}

// 确定性哈希向量（同文本必得同向量；带符号哈希减少碰撞偏置）
export function embed(text, dim = EMBED_DIM) {
  const v = new Float64Array(dim);
  for (const f of features(text)) {
    const h = hash32(f);
    const idx = h % dim;
    const sign = (h >>> 31) ? -1 : 1;
    v[idx] += sign;
  }
  let norm = 0; for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  if (!norm) return new Array(dim).fill(0);
  const inv = 1 / Math.sqrt(norm);
  const out = new Array(dim);
  for (let i = 0; i < dim; i++) out[i] = +(v[i] * inv).toFixed(5);
  return out;
}

export function cosine(a, b) {
  if (!a?.length || !b?.length) return 0;
  const n = Math.min(a.length, b.length); let dot = 0;
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return dot;
}

const vectorText = (p) => [p.title, p.title, p.abstract, p.one_line, Array.isArray(p.tags) ? p.tags.join(' ') : p.tags].filter(Boolean).join('\n');

// 同步向量表：新增/更新的论文重新嵌入，删除的论文清理向量。返回变更条数（0 表示缓存可继续用）。
export function syncVectors() {
  const stale = q(`SELECT p.id, p.title, p.abstract, p.tags, p.one_line, p.updated_at FROM papers p
    LEFT JOIN paper_vectors v ON v.paper_id = p.id
    WHERE v.paper_id IS NULL OR v.updated_at IS NOT p.updated_at OR v.dim IS NOT ?`, EMBED_DIM);
  const orphans = q('SELECT paper_id FROM paper_vectors v WHERE NOT EXISTS (SELECT 1 FROM papers p WHERE p.id = v.paper_id)');
  if (!stale.length && !orphans.length) return 0;
  tx(() => {
    for (const r of orphans) run('DELETE FROM paper_vectors WHERE paper_id=?', r.paper_id);
    for (const p of stale) {
      run('INSERT INTO paper_vectors(paper_id, updated_at, dim, vec) VALUES(?,?,?,?) ON CONFLICT(paper_id) DO UPDATE SET updated_at=excluded.updated_at, dim=excluded.dim, vec=excluded.vec',
        p.id, p.updated_at || '', EMBED_DIM, JSON.stringify(embed(vectorText(p))));
    }
  });
  vecCache = null;
  return stale.length + orphans.length;
}

function loadIndex() {
  if (vecCache && Date.now() - vecCacheAt < CACHE_TTL_MS) return vecCache;
  const map = new Map();
  for (const r of q('SELECT paper_id, vec FROM paper_vectors')) {
    let vec; try { vec = JSON.parse(r.vec); } catch { continue; }
    map.set(r.paper_id, vec);
  }
  vecCache = map; vecCacheAt = Date.now();
  return map;
}

function ftsCandidates(query) {
  const cleaned = String(query || '').replace(/["'*:^(){}[\]\-]/g, ' ').trim();
  const terms = cleaned.split(/\s+/).filter(Boolean).slice(0, 8);
  if (!terms.length) return [];
  const match = terms.map(t => `"${t}"*`).join(' OR ');
  try {
    return q('SELECT paper_id, bm25(papers_fts) AS score FROM papers_fts WHERE papers_fts MATCH ? ORDER BY score LIMIT 200', match)
      .map(r => r.paper_id);
  } catch { return []; }
}

function vectorCandidates(query, limit = 200) {
  const qv = embed(query);
  const idx = loadIndex();
  const scored = [];
  for (const [id, vec] of idx) { const s = cosine(qv, vec); if (s > 0) scored.push([id, s]); }
  scored.sort((a, b) => b[1] - a[1]);
  return scored.slice(0, limit);
}

export function snippetOf(p, query, max = 180) {
  const raw = String(p.abstract || p.one_line || '').replace(/[#*`>\[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const terms = features(query).map(f => f.slice(2)).filter(t => t.length >= 2);
  let at = -1;
  for (const t of terms) { const i = raw.toLowerCase().indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return raw.slice(0, max) + (raw.length > max ? '…' : '');
  const start = Math.max(0, at - Math.floor(max / 3));
  return (start > 0 ? '…' : '') + raw.slice(start, start + max) + (start + max < raw.length ? '…' : '');
}

const FILTER_FIELDS = ['source', 'lab', 'field', 'status'];
function rowToHit(r, query, extra) {
  return {
    id: r.id, title: r.title, title_zh: r.title_zh, year: r.year, venue: r.venue, doi: r.doi, arxiv_id: r.arxiv_id,
    source: r.source, lab: r.lab, field: r.field, status: r.status, tags: [], one_line: r.one_line, abstract: r.abstract,
    collections: [], snippet: snippetOf(r, query), ...extra,
  };
}

// 混合检索：FTS5 + 本地向量 + RRF 融合；支持按 source/lab/field/status/collection 过滤与 mode=hybrid|fts|vector
export function hybridSearch(query, { limit = 10, mode = 'hybrid', collection, ...filters } = {}) {
  const qstr = String(query || '').trim();
  const lim = Math.max(1, Math.min(50, +limit || 10));
  const m = ['hybrid', 'fts', 'vector'].includes(mode) ? mode : 'hybrid';
  if (!qstr) return { query: '', mode: m, total: 0, items: [] };
  syncVectors();
  const lex = m === 'vector' ? [] : ftsCandidates(qstr);
  const vec = m === 'fts' ? [] : vectorCandidates(qstr);
  const lexRank = new Map(lex.map((id, i) => [id, i]));
  const vecRank = new Map(vec.map(([id], i) => [id, i]));
  const ids = [...new Set([...lex, ...vec.map(([id]) => id)])];
  if (!ids.length) return { query: qstr, mode: m, total: 0, items: [] };
  const ph = ids.map(() => '?').join(',');
  let rows = q(`SELECT id, title, title_zh, year, venue, doi, arxiv_id, source, lab, field, status, tags, collections, abstract, one_line FROM papers WHERE id IN (${ph})`, ...ids);
  // 过滤条件在 SQL 之外按解析后的值匹配，兼容大小写与集合 JSON
  if (filters.source || filters.lab || filters.field || filters.status || collection) {
    rows = rows.filter(r => {
      for (const k of FILTER_FIELDS) if (filters[k] && String(r[k] || '').toLowerCase() !== String(filters[k]).toLowerCase()) return false;
      if (collection) { let cols = []; try { cols = JSON.parse(r.collections || '[]'); } catch {} if (!cols.includes(collection)) return false; }
      return true;
    });
  }
  const K = 60;
  const scored = rows.map(r => {
    const lr = lexRank.has(r.id) ? lexRank.get(r.id) : null;
    const vr = vecRank.has(r.id) ? vecRank.get(r.id) : null;
    const rrf = (lr != null ? 1 / (K + lr + 1) : 0) + (vr != null ? 1 / (K + vr + 1) : 0);
    return { r, rrf, lr, vr };
  }).sort((a, b) => b.rrf - a.rrf || (a.lr ?? 1e9) - (b.lr ?? 1e9)).slice(0, lim);
  const items = scored.map(({ r, rrf, lr, vr }) => {
    const row = { ...r, one_line: r.one_line || null };
    let tags = []; try { tags = JSON.parse(r.tags || '[]'); } catch {}
    const hit = rowToHit(row, qstr, { scores: { rrf: +rrf.toFixed(4), fts: lr != null ? +lexRank.get(r.id) : null, vector: vr != null ? +cosine(embed(qstr), loadIndex().get(r.id) || []).toFixed(4) : null } });
    hit.tags = Array.isArray(tags) ? tags.slice(0, 8) : [];
    return hit;
  });
  return { query: qstr, mode: m, total: items.length, items };
}

const RAG_SYSTEM = '你是 PaperFlow 的本地文献问答助手。只依据用户给出的论文材料回答问题；材料不足时明确说「库内材料不足以回答」，不要编造。每个结论后用 [编号] 标注引用的论文。用中文回答，简洁分点。';

export function extractiveAnswer(question, hits) {
  if (!hits.length) return '库内没有检索到与问题相关的论文。';
  const qf = new Set(features(question));
  const lines = [`根据库内最相关的 ${hits.length} 篇论文（抽取式摘要，未调用模型）：`];
  hits.forEach((h, i) => {
    const raw = String(h.abstract || h.one_line || h.snippet || '').replace(/\s+/g, ' ').trim();
    const sentences = raw.split(/(?<=[.!?。！？；;])\s*/).filter(Boolean);
    let best = sentences[0] || raw || '（无摘要）', bestScore = -1;
    for (const s of sentences.slice(0, 12)) {
      let sc = 0; for (const f of features(s)) if (qf.has(f)) sc++;
      if (sc > bestScore) { bestScore = sc; best = s; }
    }
    const head = `[${i + 1}] 《${h.title_zh || h.title || h.id}》${h.year ? `（${h.year}${h.venue ? '，' + h.venue : ''}）` : ''}`;
    lines.push(`${head}：${best.slice(0, 220)}`);
  });
  return lines.join('\n');
}

// RAG 问答：混合检索 top-K → 组装材料 → 调模型（可关闭/失败回落）→ 抽取式兜底；返回 citations 供跳转原文
export async function ragAsk(question, { topK = 5, useLlm = true } = {}) {
  const t0 = Date.now();
  const qstr = String(question || '').trim();
  if (!qstr) throw Object.assign(new Error('请提供问题'), { status: 400 });
  const k = Math.max(1, Math.min(10, +topK || 5));
  const hits = hybridSearch(qstr, { limit: k });
  const citations = hits.items.map(h => ({ paper_id: h.id, title: h.title, title_zh: h.title_zh, year: h.year, venue: h.venue, snippet: h.snippet, scores: h.scores }));
  if (!hits.items.length) return { question: qstr, answer: '库内没有检索到与问题相关的论文。', mode: 'extractive', citations: [], took_ms: Date.now() - t0 };
  let answer = null, mode = 'extractive', llmError = null;
  if (useLlm) {
    const items = hits.items.map((h, i) => ({
      key: 'p' + (i + 1), title: `[${i + 1}] ${h.title_zh || h.title || h.id}`, priority: 1,
      text: `标题：${h.title_zh || h.title || ''}\n年份：${h.year || '—'} · 期刊/会议：${h.venue || '—'}\n摘要：${h.abstract || '—'}\n一句话要点：${h.one_line || '—'}`,
    }));
    try {
      const r = await llmCall({ runId: null, nodeKey: 'rag-ask', tier: 'low', system: RAG_SYSTEM, userTpl: `问题：${qstr}\n\n论文材料：\n{{INPUT}}\n\n请基于以上材料回答，并用 [编号] 标注引用。`, items, json: false, maxTokens: 900, temperature: 0.2 });
      if (r?.text?.trim() && r.provider !== 'fake') { answer = r.text.trim(); mode = 'llm'; }
    } catch (e) { llmError = e.message; }
  }
  if (!answer) answer = extractiveAnswer(qstr, hits.items);
  return { question: qstr, answer, mode, citations, took_ms: Date.now() - t0, ...(llmError ? { llm_error: String(llmError).slice(0, 300) } : {}) };
}

export function searchStats() {
  return { indexed: q1('SELECT COUNT(*) c FROM paper_vectors').c, papers: q1('SELECT COUNT(*) c FROM papers').c, dim: EMBED_DIM, ver: EMBED_VER };
}
