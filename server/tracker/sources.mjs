// 追踪器发现源：OpenAlex(ROR / 原始机构串) · arXiv 花名册 · arXiv 进展短语 · GitHub Orgs；以及三级分诊
import { q, q1, run, J, S, now, getSetting, ftsSync, tx } from '../db.mjs';
import { fetchBuffer, UA, sleep } from '../http.mjs';
import { gh } from './github.mjs';
import { oaWorks } from './openalex.mjs';
import { parseAtom, reconstructAbstract, findExisting, createPaper } from '../ingest/import.mjs';
import { pdfPageText } from '../ingest/pdf.mjs';

export const labs = () => getSetting('tracker.labs', []);
export const labOf = (id) => labs().find(l => l.id === id) || null;
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export const labRe = (lab) => {
  // 按实验室别名列表缓存正则（R8-P3）：triageCandidate 每条候选 × 每个实验室都会重新 new RegExp
  const key = (lab.id || '') + '\u0001' + (lab.aliases || []).join('\u0001');
  let re = labReCache.get(key);
  if (!re) { if (labReCache.size >= 64) labReCache.clear(); re = new RegExp('(?:' + (lab.aliases || []).map(esc).join('|') + ')', 'i'); labReCache.set(key, re); }
  return re;
};
const labReCache = new Map();

const FIELD_BY_ID = { 17: 'cs', 26: 'math', 31: 'physics', 28: 'neuro', 13: 'bio', 27: 'medicine', 22: 'engineering', 30: 'pharma', 16: 'chemistry', 25: 'materials', 14: 'business', 33: 'social', 32: 'psychology', 18: 'decision', 19: 'earth', 23: 'environment', 21: 'energy', 20: 'economics', 12: 'arts', 11: 'agri', 15: 'chemeng', 24: 'immuno', 29: 'nursing', 34: 'vet', 35: 'health', 36: 'dentistry', 10: 'general', 4: 'health' };
export const catField = (cat = '') => /^cs\.|^stat\./i.test(cat) ? 'cs' : /^math\./i.test(cat) ? 'math' : /^(physics|astro-ph|hep-|cond-mat|nlin|quant-ph|gr-qc|physics-)/i.test(cat) ? 'physics' : /^q-bio/i.test(cat) ? 'bio' : /^eess/i.test(cat) ? 'engineering' : 'other';
const fieldOf = (w) => { const id = (w.topics?.[0]?.field?.id || '').split('/').pop(); if (FIELD_BY_ID[id]) return FIELD_BY_ID[id]; return (w.topics?.[0]?.field?.display_name || '').toLowerCase().includes('phys') ? 'physics' : 'other'; };

export function normalizeOpenAlex(w, source, labList = labs()) {
  const doi = (w.doi || '').replace('https://doi.org/', '') || null;
  let arxiv_id = null;
  // DOI 前缀大小写不敏感（10.48550/arXiv.…）；此前 split('arxiv.') 大小写敏感，大写时 am[1] 为 undefined 导致 replace 抛 TypeError
  const am = /arxiv\.org\/abs\/([^<\s]+)/i.exec(w.primary_location?.landing_page_url || '') || (/10\.48550\/arxiv\./i.test(doi || '') ? [null, doi.replace(/^10\.48550\/arxiv\./i, '')] : null);
  if (am && am[1]) arxiv_id = am[1].replace(/v\d+$/, '');
  const rorLabs = labList.filter(l => (w.authorships || []).some(a => (a.institutions || []).some(i => l.ror.includes((i.ror || '').split('/').pop()))));
  const authorAffs = (w.authorships || []).map(a => ({ name: a.author?.display_name || a.raw_author_name || '', aff: (a.raw_affiliation_strings || []).join('; ') }));
  return {
    title: (w.title || '').trim(), doi, arxiv_id, date: w.publication_date || null, type: w.type,
    venue: w.primary_location?.source?.display_name || null, authors: authorAffs.map(a => a.name).filter(Boolean), authorAffs,
    affiliations: authorAffs.map(a => a.aff).filter(Boolean), rorLabs,
    oa_url: w.best_oa_location?.pdf_url || w.open_access?.oa_url || null, landing: w.primary_location?.landing_page_url || null,
    openalex: w.id, topics: (w.topics || []).slice(0, 3).map(t => t.display_name), field: fieldOf(w), abstract: reconstructAbstract(w),
    referenced: w.referenced_works || [], cited_by: w.cited_by_count || 0, source,
  };
}

// ---------- 三级分诊 ----------
const TOOL = /\b(using|uses|used|built with|powered by|assisted by|generated (with|by|using)|written (with|using|by)|via|through|acknowledge|acknowledgement|thanks to|api key|prompt(?:ed|ing)?|consulted|made with)\b[^.;,]{0,50}$/i;
// 注意：单独的 "Claude" 是常见的法语人名（Claude Théodore、C. Claude …），不能当成模型。
// 只有带型号/厂商后缀（Claude Opus / Sonnet / Haiku / Claude AI / Claude (Anthropic) / Claude 3.x）才判为 AI 署名。
export const AI_AUTHOR = /\b(gpt-?\d|chat-?gpt|ch[a-z]{0,2}\s*-?gpt|gemini( \d)?|copilot|llama-?\d?|deepseek|qwen(-?[\d.]+|\s*(max|coder|math|plus|turbo|ultra))|grok|o1-preview|o3-mini)\b|claude(\s|-|_)?(opus|sonnet|haiku|fable|instant|ai\b|\d)|anthropic\s+claude|claude\s*\(\s*anthropic/i;
const DATA_REPO = /^10\.(5281\/zenodo|13140\/rg|6084\/m9|17632|25429|4225|7910|82507|25504|5281|25913|24339|23749|15454|60763|51940|4225)/i;
const NON_PAPER = /^(materials for paper|supplementary|data from|source code|code for|codes? to|dataset for|readme|technical supplement|preregistration|appendix for|response to reviewers|software for|scripts? for|figure|table|data and code|benchmark data|training data|model weights|experimental data|raw data|data availability|input files|output files|reproduction (package|materials)|artifact|artifacts)/i;

// labList 可由上层一次取好传入，避免对每条候选重复读 settings（台账 da5e95）
export function triageCandidate(c, labList = labs()) {
  const title = c.title || '';
  if (!title || title.length < 12) return { status: 'rejected', reason: 'no-title', lab: null };
  if (NON_PAPER.test(title)) return { status: 'rejected', reason: 'non-paper-title', lab: null };
  if (AI_AUTHOR.test((c.authors || []).join(' | '))) return { status: 'rejected', reason: 'ai-model-as-author', lab: null };
  const hits = new Map(); let toolOnly = false;
  for (const a of c.affiliations || []) for (const l of labList) {
    if (!labRe(l).test(a)) continue;
    const tool = TOOL.test(a) && !/\b(inc|llc|ltd|pbc|plc|labs?|research|university|department|institute|center|centre|\d{5}|usa|uk|kingdom|states|france|switzerland|japan|china|canada)\b/i.test(a);
    if (tool) toolOnly = true; else hits.set(l.id, (hits.get(l.id) || 0) + 1);
  }
  if (hits.size) {
    const lab = [...hits.entries()].sort((a, b) => b[1] - a[1])[0][0];
    return { status: 'confirmed', reason: `affiliation: ${lab}`, lab, labs: [...hits.keys()] };
  }
  if (toolOnly && !(c.rorLabs || []).length && !c.roster) return { status: 'rejected', reason: 'tool-acknowledgement', lab: null };
  const dataRepo = DATA_REPO.test(c.doi || '');
  if (c.roster) return { status: 'needs_review', reason: 'roster-match', lab: c.roster };
  if ((c.rorLabs || []).length) return { status: dataRepo ? 'rejected' : 'needs_review', reason: dataRepo ? 'data-repository-doi' : 'ror-without-affiliation-string', lab: c.rorLabs[0] };
  if (c.progress) return { status: 'needs_review', reason: 'progress-candidate', lab: null };
  if (dataRepo) return { status: 'rejected', reason: 'data-repository-doi', lab: null };
  return { status: 'needs_review', reason: 'no-affiliation-evidence', lab: null };
}

// ---------- 突破等级启发式（无模型时的首道打分；模型/Agent 评审可覆盖） ----------
// 3 = 解决公开难题 / 首次证明；2 = 重大进展（新 SOTA、超人表现、理论保证、量子优势…）；1 = 常规论文
const L3_RE = /\b(?:first|complete|full|elementary)\s+proof\b|\bwe\s+(?:fully\s+)?solve\b|\bsolves?\s+(?:the\s+)?(?:long-standing|open|famous|outstanding)|\bsettle[sd]?\s+(?:the\s+)?(?:conjecture|question|problem)|counterexample\s+to\b|\bdisprov|\bresolv(?:es|ed)\s+(?:an?\s+)?(?:open|long-standing)|conjecture\s+(?:is\s+)?(?:proved|resolved)|\bsolved\s+(?:an?\s+)?(?:open|long-standing)/i;
const L2_RE = /\bbreakthrough\b|\bnew state[- ]of[- ]the[- ]art|\bstate[- ]of[- ]the[- ]art\b|\bfirst\b[^.]{0,60}\b(?:human|superhuman|to\s+achieve|to\s+demonstrate|to\s+show)|\bsuperhuman\b|\brecord(?:s|\b)|\bmilestone|\btheoretical guarantee|\bexponential speedup|\bquantum (?:advantage|supremacy)|\bconstant[- ]factor approximation|\bend[- ]to[- ]end\b[^.]{0,40}\bsolv|\bgeneral-purpose\b|\bGPT-?[5-9]\b|\bfrontier\b/i;
export function heuristicLevel(c) {
  const t = `${c.title || ''}\n${(c.abstract || c.summary || '').slice(0, 1500)}`;
  if (L3_RE.test(t)) return 3;
  if (L2_RE.test(t) || c.source === 'arxiv-progress') return 2;
  return 1;
}

// ---------- 入库 ----------
export function upsertCandidate(c, triage) {
  const level = c.breakthrough_level || heuristicLevel(c);
  const existing = findExisting({ arxiv_id: c.arxiv_id, doi: c.doi, title: c.title });
  const sources = [c.source];
  if (existing) {
    const merged = [...new Set([...(existing.sources || []), ...sources])];
    const patch = { sources: merged };
    if (existing.source === 'tracker') {
      if (triage.status === 'confirmed' && existing.tracker_status !== 'confirmed') { patch.tracker_status = 'confirmed'; patch.lab = triage.lab; }
      const meta = { ...existing.meta }; if (!meta.referenced?.length && c.referenced?.length) meta.referenced = c.referenced; if (!meta.abstract && c.abstract) meta.abstract = c.abstract; patch.meta = meta;
      const cols = ['sources', 'tracker_status', 'lab', 'meta']; const sets = [], vals = [];
      for (const [k, v] of Object.entries(patch)) if (cols.includes(k)) { sets.push(`${k}=?`); vals.push(typeof v === 'object' ? S(v) : v); }
      sets.push('updated_at=?'); vals.push(now()); vals.push(existing.id);
      run(`UPDATE papers SET ${sets.join(',')} WHERE id=?`, ...vals);   // 只改来源/状态/实验室/元数据：标题、摘要、标签未变，无需重建全文索引（FTS DELETE 单次 50–200ms，是扫描入库最慢的一步）
      addProvenance(existing.id, c, triage);
      return { paperId: existing.id, dup: true };
    }
    run('UPDATE papers SET sources=?, tracker_status=COALESCE(tracker_status,?) WHERE id=?', S(merged), triage.status, existing.id);
    addProvenance(existing.id, c, triage);
    return { paperId: existing.id, dup: true };
  }
  // 索引滞后：论文发表日期早于本次扫描窗口起点（说明早已发表却刚被索引）才成立；历史回填窗口起点很早，自然不会误标
  const late = c.windowSince && c.date && c.date < c.windowSince ? 1 : 0;
  const p = createPaper({
    source: 'tracker', import_type: 'tracker', url: c.arxiv_id ? `https://arxiv.org/abs/${c.arxiv_id}` : (c.landing || (c.doi ? `https://doi.org/${c.doi}` : null)),
    title: c.title, authors: c.authors || [], year: +(c.date || '').slice(0, 4) || null, doi: c.doi || null, arxiv_id: c.arxiv_id || null, venue: c.venue || null,
    abstract: c.abstract || null, published_date: c.date || null, collections: ['tracker-ai'], lab: triage.lab || null, field: c.field || null,
    meta: { openalex: c.openalex || null, oa_url: c.oa_url || null, topics: c.topics || [], referenced: c.referenced || [], cited_by: c.cited_by || 0, authorAffs: c.authorAffs || [], affiliations: c.affiliations || [], categories: c.categories || [] },
    sources, tracker_status: triage.status,
  });
  run('INSERT INTO tracker_items(id,kind,paper_id,lab,field,event_date,payload,breakthrough_level,status,reason,late,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    'ti_' + p.id.slice(2), 'paper', p.id, triage.lab || null, c.field || null, c.date || null, S({ source: c.source, title: c.title, doi: c.doi, score: c.score || 0, sources: [c.source] }), level, triage.status, triage.reason, late, now());
  if (level >= 3) run('UPDATE tracker_items SET is_solved=1 WHERE id=?', 'ti_' + p.id.slice(2));
  return { paperId: p.id, dup: false };
}
function addProvenance(paperId, c, triage) {
  let it = q1('SELECT * FROM tracker_items WHERE paper_id=? LIMIT 1', paperId);
  if (!it) { run('INSERT INTO tracker_items(id,kind,paper_id,lab,field,event_date,payload,breakthrough_level,status,reason,late,created_at) VALUES(?,?,?,?,?,?,?,0,?,?,0,?)', 'ti_' + paperId.slice(2), 'paper', paperId, triage.lab, c.field || null, c.date || null, S({ source: c.source, title: c.title, sources: [c.source], score: c.score || 0 }), triage.status, triage.reason, now()); return; }
  const pl = J(it.payload, {}); pl.sources = [...new Set([...(pl.sources || []), c.source])]; if (c.score) pl.score = Math.max(pl.score || 0, c.score);
  const confirmed = it.status === 'confirmed' || triage.status === 'confirmed';
  // lab 只在 confirmed 时写入；rejected / needs_review 一律清空，否则「非实验室论文」会被算进实验室分类
  run('UPDATE tracker_items SET payload=?, status=?, reason=?, lab=? WHERE id=?', S(pl), confirmed ? 'confirmed' : triage.status, confirmed ? (it.status === 'confirmed' ? it.reason : triage.reason) : triage.reason, confirmed ? (triage.lab || it.lab || null) : null, it.id);
}

// ---------- OpenAlex 发现 ----------
export async function scanOpenAlex(lab, { since, to, mode, onPage }) {
  const fields = getSetting('tracker.fields', []); const useFields = getSetting('tracker.fieldFilter', true);
  // 多个别名不能写进同一个过滤器：OpenAlex 过滤器之间是 AND（"Google DeepMind" 且 "DeepMind" 且 … → 0 条）。
  // 必须每个别名各跑一次查询再按 OpenAlex id 去重，才等价于 OR。
  const queries = mode === 'ror' ? [`authorships.institutions.ror:${lab.ror.join('|')}`] : lab.aliases.map(a => `raw_affiliation_strings.search:${JSON.stringify(a)}`);
  const common = ['type:article|preprint|conference-paper|book-chapter'];
  if (useFields && fields.length) common.push(`topics.field.id:${fields.map(f => f.id).join('|')}`);
  if (since) common.push(`from_publication_date:${since}`);
  if (to) common.push(`to_publication_date:${to}`);
  const maxPages = mode === 'ror' ? 60 : 45;   // 单别名最多 9000 条（"Google Research" 命中约 7500）
  const labList = labs();
  let n = 0, fresh = 0, maxDate = since || '0000-00-00'; const seenIds = new Set(); let page_ = 0;
  for (const query of queries) {
    // 整页入库放进一个事务：本机每条语句自动提交要 10–50ms，逐条提交时一页 200 条要 40 秒以上
    let buf = [];
    const flush = () => { if (!buf.length) return; const batch = buf; buf = []; tx(() => { for (const w of batch) {
      if (!w.id || seenIds.has(w.id)) continue; seenIds.add(w.id);
      const c = normalizeOpenAlex(w, mode === 'ror' ? 'openalex-ror' : 'openalex-raw', labList);
      c.windowSince = since || null;
      if (c.date && c.date > maxDate) maxDate = c.date;
      if (c.rorLabs && !c.rorLabs.includes(lab.id)) c.rorLabs = [lab.id, ...c.rorLabs];
      const tri = triageCandidate(c, labList);
      const r = upsertCandidate(c, tri); if (!r.dup) fresh++;
      n++;
    } }); };
    for await (const w of oaWorks([query, ...common].join(','), { maxPages, onPage: (p, cnt, len) => { flush(); if (onPage) onPage(page_ + p, cnt, len); } })) buf.push(w);
    flush();
    page_ += maxPages;
    await sleep(50);
  }
  return { seen: n, fresh, maxDate, filters: queries.join('  |  ') };
}

// ---------- arXiv 花名册发现 ----------
const COMMON = new Set('wang zhang li liu chen yang huang zhao wu zhou xu sun ma zhu hu guo he gao lin luo zheng liang xie song tang han feng yu dong xiao cheng pan yuan cao deng smith johnson williams brown jones garcia miller davis rodriguez martinez hernandez lopez gonzalez wilson anderson thomas taylor moore jackson martin lee perez thompson white harris sanchez clark ramirez lewis robinson walker young allen king wright scott torres nguyen hill flores green adams nelson baker hall rivera campbell mitchell carter roberts'.split(' '));
let lastArxiv = 0;
const politeArxiv = async (ms = 3500) => { const gap = Date.now() - lastArxiv; if (gap < ms) await sleep(ms - gap); lastArxiv = Date.now(); };

export function rosterFor(lab) {
  const counts = new Map(); const re = labRe(lab);
  for (const row of q("SELECT meta FROM papers WHERE source='tracker' AND lab=? AND tracker_status='confirmed'", lab.id)) {
    const m = J(row.meta, {}); for (const a of m.authorAffs || []) { if (!a.name || !re.test(a.aff || '')) continue; counts.set(a.name, (counts.get(a.name) || 0) + 1); }
  }
  // arXiv 作者检索写法：`au:Carlini AND au:Nicholas`（"姓_首字母"写法 au:Carlini_N 永远 0 条；`au:Carlini_N` 式的 au:Lindsey_J 反而匹配到姓 Lindsey 的别人）
  const tok = s => /^[A-Za-z]+$/.test(s) ? s : JSON.stringify(s);
  return [...counts.entries()].map(([name, n]) => { const parts = name.trim().split(/\s+/); const sur = parts[parts.length - 1], first = parts[0]; return { name, n, query: `${sur}_${first[0]}`, clause: `au:${tok(sur)} AND au:${tok(first)}`, common: COMMON.has(sur.toLowerCase()) || sur.length < 3 }; })
    .filter(x => !x.common && x.n >= 2 && /^[A-Za-z.\-' ]+$/.test(x.name)).sort((a, b) => b.n - a.n).slice(0, 24);
}

export async function arxivQuery(search, max = 100) {
  await politeArxiv();
  const url = `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(search)}&sortBy=submittedDate&sortOrder=descending&max_results=${max}`;
  const { buf } = await fetchBuffer(url, { headers: { 'User-Agent': UA } }, 60000);
  const xml = buf.toString('utf8');
  if (/<error>|<summary>/.test(xml) && !/<entry>/.test(xml) && xml.length < 2000) throw new Error('arXiv API 返回错误：' + xml.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 200));
  return parseAtom(xml);
}

export async function scanArxivRoster(lab, { since, until, verifyBudget = 40 }) {
  const roster = rosterFor(lab); if (!roster.length) return { roster: 0, seen: 0, fresh: 0, verified: 0, pending: 0 };
  const range = `submittedDate:[${since.replace(/-/g, '')}0000 TO ${until.replace(/-/g, '')}2359]`;
  const seen = new Map(); const errors = [];
  for (let i = 0; i < roster.length; i += 12) {
    const clause = roster.slice(i, i + 12).map(r => `(${r.clause})`).join(' OR ');
    try { for (const e of await arxivQuery(`(${clause}) AND ${range}`, 100)) seen.set(e.arxiv_id, e); }
    catch (e) { errors.push(e.message.slice(0, 160)); if (/429|503/.test(e.message)) { await sleep(8000); continue; } }
  }
  let fresh = 0, verified = 0, pending = 0;
  const cands = [...seen.values()].filter(e => e.arxiv_id).sort((a, b) => (b.published || '').localeCompare(a.published || ''));
  const labList = labs(); const prepared = [];
  for (const e of cands) {
    const c = { title: e.title, doi: e.doi || `10.48550/arxiv.${e.arxiv_id}`, arxiv_id: e.arxiv_id, date: e.published, type: 'preprint', venue: 'arXiv', authors: e.authors, authorAffs: e.authors.map(n => ({ name: n, aff: '' })), affiliations: [], field: catField(e.primary_category), abstract: e.abstract, categories: e.categories, source: 'arxiv-roster', roster: lab.id };
    const ex = findExisting({ arxiv_id: e.arxiv_id, doi: c.doi });
    let tri = triageCandidate(c, labList);
    if (!ex && tri.status === 'needs_review' && verified < verifyBudget) { // 首页机构核验
      try { await politeArxiv(1500); const { buf } = await fetchBuffer(`https://arxiv.org/pdf/${e.arxiv_id}`, { headers: { 'User-Agent': UA } }, 120000); const t = await pdfPageText(buf, 1); verified++; if (labRe(lab).test(t)) { tri = { ...tri, status: 'confirmed', reason: 'first-page-verified' }; } else { tri = { ...tri, status: 'rejected', reason: 'first-page-no-affiliation' }; } } catch { tri = { ...tri, reason: 'roster-match(unverified)' }; }
    } else if (tri.status === 'needs_review') pending++;
    prepared.push([c, tri]);
  }
  // 入库放进单个事务：此前逐条 upsertCandidate 各自 autocommit（台账 8d98b9）
  tx(() => { for (const [c, tri] of prepared) { const r = upsertCandidate(c, tri); if (!r.dup) fresh++; } });
  return { roster: roster.length, seen: cands.length, fresh, verified, pending, errors };
}

// ---------- arXiv 进展短语（"已解决 / 重大进展"进度流） ----------
const PROGRESS_RE = /\b(we (settle|resolve|disprove|establish)|settle[sd]? (the |a |this )?(question|problem|conjecture|open)|resolv(es|ed|ing) (the |a |an? )?(open|long-standing|famous|notorious)|solves? (the |a |an? )?(open|long-standing|famous)|first (proof|algorithm|demonstration|observation|example|efficient)|tight (lower|upper)? ?bound|optimal (bound|rate|approximation)|counterexample|long-standing open|open (problem|question)|disprove[sd]?|new state(-| )of(-| )the(-| )art|superhuman|beyond human|milestone|breakthrough)/gi;
const AI_RE = /\b(large language models?|llms?|gpt-?\d?|claude|gemini|alpha(?:proof|evolve|geometry|fold|zero|tensor|star)?|o3|deepseek|qwen|reinforcement learning|ai system|neural|transformer|machine learning|foundation model)/gi;
export async function scanArxivProgress({ since, until, cap = 40 }) {
  const fields = getSetting('tracker.userResearchFields', ['cs', 'math', 'physics']);
  const CATS = { cs: 'cat:cs.*', math: 'cat:math.*', physics: 'cat:physics.*' };
  const range = `submittedDate:[${since.replace(/-/g, '')}0000 TO ${until.replace(/-/g, '')}2359]`;
  const PH = '(abs:"we settle" OR abs:"we resolve" OR abs:"we disprove" OR abs:"resolves" OR abs:"long-standing open" OR abs:"first proof" OR abs:"tight bound" OR abs:"counterexample" OR abs:"open problem" OR abs:"superhuman" OR abs:"state of the art")';
  const out = []; const errors = [];
  for (const f of fields) {
    let entries = [];
    // 失败原因不静默吞掉：记入 errors 随结果返回（台账 df81ad）
    try { entries = await arxivQuery(`${PH} AND ${CATS[f] || 'cat:cs.*'} AND ${range}`, 120); } catch (e) { errors.push(e.message.slice(0, 160)); if (/429|503/.test(e.message)) await sleep(10000); continue; }
    for (const e of entries) {
      const text = `${e.title}. ${e.abstract}`;
      const score = ((text.match(PROGRESS_RE) || []).length * 2 + (text.match(AI_RE) || []).length * 2);
      if (findExisting({ arxiv_id: e.arxiv_id, doi: e.doi })) continue;
      out.push({ title: e.title, doi: e.doi || `10.48550/arxiv.${e.arxiv_id}`, arxiv_id: e.arxiv_id, date: e.published, type: 'preprint', venue: 'arXiv', authors: e.authors, authorAffs: [], affiliations: [], field: f, abstract: e.abstract, categories: e.categories, source: 'arxiv-progress', progress: true, score });
    }
  }
  out.sort((a, b) => b.score - a.score);
  const top = out.slice(0, cap); let fresh = 0; const labList = labs();
  tx(() => { for (const c of top) { const tri = triageCandidate(c, labList); const r = upsertCandidate(c, tri); if (!r.dup) fresh++; } });
  return { candidates: out.length, kept: top.length, fresh, errors };
}

// ---------- GitHub ----------
export async function scanGithub() {
  const t = now(); let fresh = 0, pushed = 0; const repos = [];
  for (const lab of labs()) for (const org of lab.github || []) {
    try {
      // 走 github.mjs 的 gh()：带 Authorization（tracker.githubToken）与退避重试，配额 60 → 5,000 次/小时。
      // 此前这里裸调 api.github.com，即使配了 Token 也用不上（台账 F-08）。
      const r = await gh(`/orgs/${org}/repos?sort=pushed&direction=desc&per_page=30`, { accept: 'application/vnd.github+json', timeout: 40000 });
      if (!r.ok) throw new Error(`GitHub ${r.status}：${org}`);
      const list = await r.json();
      for (const x of list) {
        const id = String(x.id); const prev = q1('SELECT id, pushed_at, stars, first_seen FROM github_repos WHERE id=?', id);
        const isNew = !prev; const newRepo = (Date.now() - new Date(x.created_at).getTime()) < 45 * 864e5;
        run('INSERT OR REPLACE INTO github_repos(id,org,name,description,pushed_at,stars,url,language,created_at_repo,first_seen,new) VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, org, x.name, x.description || null, x.pushed_at, x.stargazers_count || 0, x.html_url, x.language || null, x.created_at, prev ? prev.first_seen : t, newRepo ? 1 : 0);
        if (isNew) { fresh++; repos.push({ org, name: x.name, url: x.html_url, stars: x.stargazers_count, new: newRepo, description: x.description }); run('INSERT OR IGNORE INTO tracker_items(id,kind,lab,field,event_date,payload,breakthrough_level,status,reason,late,created_at) VALUES(?,?,?,?,?,?,0,?,?,0,?)', 'repo_' + id, 'repo', lab.id, null, (x.pushed_at || t).slice(0, 10), S({ org, name: x.name, url: x.html_url, stars: x.stargazers_count, description: x.description, newRepo }), 'confirmed', newRepo ? 'new-repo' : 'newly-tracked', t); }
        if (x.pushed_at && x.pushed_at.slice(0, 10) >= new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10)) pushed++;
      }
    } catch (e) { repos.push({ org, error: e.message.slice(0, 100) }); }
  }
  return { fresh, pushed, repos };
}

export async function verifyCandidate(paperId) {
  const p = q1('SELECT * FROM papers WHERE id=?', paperId); if (!p) throw Object.assign(new Error('论文不存在'), { status: 404 });
  const meta = J(p.meta, {}); let text = null;
  try {
    if (p.arxiv_id) { const { buf } = await fetchBuffer(`https://arxiv.org/pdf/${p.arxiv_id}`, { headers: { 'User-Agent': UA } }, 120000); text = await pdfPageText(buf, 1); }
    else if (meta.oa_url) { const { buf } = await fetchBuffer(meta.oa_url, { headers: { 'User-Agent': UA } }, 120000); text = await pdfPageText(buf, 1); }
  } catch {}
  if (!text) return { ok: false, reason: '无法获取全文首页' };
  const hit = labs().find(l => labRe(l).test(text)) || null;
  run('UPDATE tracker_items SET status=?, reason=?, lab=? WHERE paper_id=?', hit ? 'confirmed' : 'rejected', hit ? 'first-page-verified' : 'first-page-no-affiliation', hit?.id || null, paperId);
  // 首页未命中实验室署名 ⇒ rejected，lab 必须清空（原来 COALESCE 会把旧 lab 留下，造成分类交叉）
  run('UPDATE papers SET tracker_status=?, lab=? WHERE id=?', hit ? 'confirmed' : 'rejected', hit?.id || null, paperId);
  return { ok: true, lab: hit?.id || null, excerpt: (text.match(new RegExp('.{0,80}(?:' + labs().flatMap(l => l.aliases).map(esc).join('|') + ').{0,80}', 'i')) || [''])[0] };
}

export { ftsSync };
