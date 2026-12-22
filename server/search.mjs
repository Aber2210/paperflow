// 本地混合检索与 RAG 问答（R4-1）：
//   - 关键词侧：复用 papers_fts（FTS5 unicode61），BM25 排序；
//   - 语义侧：零依赖本地哈希向量（英文词 + 中文二元组，96 维，L2 归一化），落盘在 paper_vectors；
//   - 融合：RRF（Reciprocal Rank Fusion，k=60），无需调参即可合并两路分数；
//   - 问答：检索 top-K 论文摘要/要点 → 有模型走 llmCall（计入用量/预算），无模型/失败/假模型走抽取式回答，始终带引用编号。
import { q, q1, run, tx, getSetting, setSetting } from './db.mjs';
import { llmCall } from './llm/index.mjs';

export const EMBED_DIM = 96;
export const EMBED_VER = 1;
const CACHE_TTL_MS = 30000;
const VEC_BATCH = 200;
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

// 向量增量同步（R8-P1-01）：写路径由 triggers 把变更论文放入 settings 的 `search.q:<id>` 队列；
// GET /api/search 只读不写库，改为调用 scheduleVectorSync() 在后台分批嵌入（setImmediate 让出事件循环）。
// 首次全量回填按 rowid 分批，完成后置 search.ready，之后只处理队列增量。
let syncTimer = null; let syncPromise = null;
const queueKey = (id) => 'search.q:' + id;
// 同步队列/清理旧孤儿（仅在显式 reindex 或后台首批需要时运行全表检查）
function embedOne(p) {
  return { id: p.id, updated_at: p.updated_at || '', vec: embed(vectorText(p)) };
}
function putVectors(rows, dropIds = []) {
  if (!rows.length && !dropIds.length) return;
  const prepared = rows.map(embedOne);
  tx(() => {
    for (const id of dropIds) {
      run('DELETE FROM paper_vectors WHERE paper_id=?', id);
      run('DELETE FROM settings WHERE key=?', queueKey(id));
    }
    for (const p of prepared) {
      run('INSERT INTO paper_vectors(paper_id, updated_at, dim, vec) VALUES(?,?,?,?) ON CONFLICT(paper_id) DO UPDATE SET updated_at=excluded.updated_at, dim=excluded.dim, vec=excluded.vec',
        p.id, p.updated_at || '', EMBED_DIM, JSON.stringify(p.vec));
      run('DELETE FROM settings WHERE key=?', queueKey(p.id));
    }
  });
  // 已有内存索引时原地更新，避免每次增量都整表重载
  if (vecCache) { for (const p of prepared) vecCache.set(p.id, p.vec); for (const id of dropIds) vecCache.delete(id); }
}
function processQueueBatch(limit = VEC_BATCH) {
  const keys = q("SELECT key FROM settings WHERE key GLOB 'search.q:*' ORDER BY key LIMIT ?", limit);
  if (!keys.length) return { processed: 0, keys: 0 };
  const ids = keys.map(k => k.key.slice('search.q:'.length));
  const ph = ids.map(() => '?').join(',');
  const rows = q(`SELECT id, title, abstract, tags, one_line, updated_at FROM papers WHERE id IN (${ph})`, ...ids);
  const found = new Set(rows.map(r => r.id));
  const drop = ids.filter(id => !found.has(id));
  putVectors(rows, drop);
  return { processed: rows.length + drop.length, keys: keys.length };
}
function pendingQueueCount() { return q1("SELECT COUNT(*) c FROM settings WHERE key GLOB 'search.q:*'").c; }
export { pendingQueueCount };
function backfillAllSync() {
  let changed = 0, last = 0;
  for (;;) {
    const rows = q('SELECT rowid rid, id, title, abstract, tags, one_line, updated_at FROM papers WHERE rowid > ? ORDER BY rowid LIMIT ?', last, VEC_BATCH);
    if (!rows.length) break;
    last = rows[rows.length - 1].rid;
    const need = [];
    const existing = new Map(q(`SELECT paper_id, updated_at, dim FROM paper_vectors WHERE paper_id IN (${rows.map(() => '?').join(',')})`, ...rows.map(r => r.id)).map(r => [r.paper_id, r]));
    for (const p of rows) { const v = existing.get(p.id); if (!v || v.updated_at !== (p.updated_at || '') || v.dim !== EMBED_DIM) need.push(p); }
    if (need.length) { tx(() => { for (const p of need) run('INSERT INTO paper_vectors(paper_id, updated_at, dim, vec) VALUES(?,?,?,?) ON CONFLICT(paper_id) DO UPDATE SET updated_at=excluded.updated_at, dim=excluded.dim, vec=excluded.vec', p.id, p.updated_at || '', EMBED_DIM, JSON.stringify(embed(vectorText(p)))); }); changed += need.length; }
  }
  // 清理已删论文的孤儿向量
  const orphans = q('SELECT paper_id FROM paper_vectors v WHERE NOT EXISTS (SELECT 1 FROM papers p WHERE p.id=v.paper_id)');
  if (orphans.length) { tx(() => { for (const r of orphans) run('DELETE FROM paper_vectors WHERE paper_id=?', r.paper_id); }); changed += orphans.length; }
  return changed;
}
async function backfillAllAsync() {
  let changed = 0, last = 0;
  for (;;) {
    const rows = q('SELECT rowid rid, id, title, abstract, tags, one_line, updated_at FROM papers WHERE rowid > ? ORDER BY rowid LIMIT ?', last, VEC_BATCH);
    if (!rows.length) break;
    last = rows[rows.length - 1].rid;
    const existing = new Map(q(`SELECT paper_id, updated_at, dim FROM paper_vectors WHERE paper_id IN (${rows.map(() => '?').join(',')})`, ...rows.map(r => r.id)).map(r => [r.paper_id, r]));
    const need = rows.filter(p => { const v = existing.get(p.id); return !v || v.updated_at !== (p.updated_at || '') || v.dim !== EMBED_DIM; });
    if (need.length) {
      tx(() => { for (const p of need) run('INSERT INTO paper_vectors(paper_id, updated_at, dim, vec) VALUES(?,?,?,?) ON CONFLICT(paper_id) DO UPDATE SET updated_at=excluded.updated_at, dim=excluded.dim, vec=excluded.vec', p.id, p.updated_at || '', EMBED_DIM, JSON.stringify(embed(vectorText(p)))); });
      changed += need.length;
    }
    await new Promise(r => setImmediate(r));
  }
  const orphans = q('SELECT paper_id FROM paper_vectors v WHERE NOT EXISTS (SELECT 1 FROM papers p WHERE p.id=v.paper_id)');
  if (orphans.length) { tx(() => { for (const r of orphans) run('DELETE FROM paper_vectors WHERE paper_id=?', r.paper_id); }); changed += orphans.length; }
  return changed;
}
// 同步全量同步（仅显式 reindex/旧调用方）：先补首次全量，再清空变更队列
export function syncVectors() {
  let changed = 0;
  if (getSetting('search.ready', null) !== '1') { changed += backfillAllSync(); setSetting('search.ready', '1'); }
  for (;;) { const r = processQueueBatch(VEC_BATCH * 4); if (!r.keys) break; changed += r.processed; }
  const orphans = q('SELECT paper_id FROM paper_vectors v WHERE NOT EXISTS (SELECT 1 FROM papers p WHERE p.id=v.paper_id)');
  if (orphans.length) { tx(() => { for (const r of orphans) run('DELETE FROM paper_vectors WHERE paper_id=?', r.paper_id); }); changed += orphans.length; }
  if (changed) vecCache = null;
  return changed;
}
// 异步增量（后台/显式 reindex await 使用）：首批完成一次全量补漏，之后只消费队列；不再每次搜索扫全表。
export async function syncVectorsAsync({ forceFull = false } = {}) {
  if (syncPromise) return syncPromise;
  const p = (async () => {
    let changed = 0;
    if (forceFull || getSetting('search.ready', null) !== '1') {
      changed += await backfillAllAsync();
      setSetting('search.ready', '1');
    }
    for (;;) {
      const r = processQueueBatch(VEC_BATCH);
      if (!r.keys) break;
      changed += r.processed;
      await new Promise(r => setImmediate(r));
    }
    if (changed) vecCache = null;
    return changed;
  })().catch(e => { console.error('[search] vector sync', e.message); return 0; }).finally(() => { if (syncPromise === p) syncPromise = null; });
  syncPromise = p;
  return p;
}
// GET 检索只触发后台调度，不等待也不写库；真实服务启动时也会调用一次完成存量回填
export function scheduleVectorSync(delay = 20) {
  if (syncTimer || syncPromise) return;
  syncTimer = setTimeout(() => {
    syncTimer = null;
    syncVectorsAsync().catch(e => console.error('[search] vector sync', e.message));
  }, delay);
  syncTimer.unref?.();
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
  scheduleVectorSync();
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
  const qv = embed(qstr); const idxNow = loadIndex();
  const scored = rows.map(r => {
    const lr = lexRank.has(r.id) ? lexRank.get(r.id) : null;
    const vr = vecRank.has(r.id) ? vecRank.get(r.id) : null;
    const rrf = (lr != null ? 1 / (K + lr + 1) : 0) + (vr != null ? 1 / (K + vr + 1) : 0);
    return { r, rrf, lr, vr };
  }).sort((a, b) => b.rrf - a.rrf || (a.lr ?? 1e9) - (b.lr ?? 1e9)).slice(0, lim);
  const items = scored.map(({ r, rrf, lr, vr }) => {
    const row = { ...r, one_line: r.one_line || null };
    let tags = []; try { tags = JSON.parse(r.tags || '[]'); } catch {}
    const hit = rowToHit(row, qstr, { scores: { rrf: +rrf.toFixed(4), fts: lr != null ? +lexRank.get(r.id) : null, vector: vr != null ? +cosine(qv, idxNow.get(r.id) || []).toFixed(4) : null } });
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
