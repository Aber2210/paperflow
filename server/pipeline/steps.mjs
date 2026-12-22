// 工作流步骤处理器：每个节点读取上游产物的"有界摘要"，从不直接依赖对话历史
import fs from 'node:fs';
import { q, q1, run, J, S, now, getSetting } from '../db.mjs';
import { tok, chunkBlocks, BM25, pageRefs, findPage } from './compiler.mjs';
import { getPrompt, fill, SCHEMAS } from '../skills.mjs';
import { LIMITS } from '../llm/limits.mjs';
import { parsePdfInWorker, parseTexInWorker, parsePlainInWorker } from '../ingest/parse-pool.mjs';
import { ensurePaperFiles, getPaper, updatePaper } from '../ingest/import.mjs';
import { hubContextOf } from '../tracker/hub.mjs';

const BLOCK_TITLES = ['', '文献基本资料', '主要研究内容', '研究方法', '样本量', '研究时间', '图表解析', '主要结论', '创新点', '局限性', '研究可复刻性', '核心要点总结'];
const PREF = { 1: ['front', 'abstract'], 2: ['abstract', 'introduction', 'related'], 3: ['method', 'experiments', 'appendix'], 4: ['experiments', 'method', 'results'], 5: ['experiments', 'method'], 6: [], 7: ['abstract', 'conclusion', 'results', 'discussion'], 8: ['abstract', 'introduction', 'conclusion', 'discussion', 'related'], 9: ['discussion', 'conclusion', 'method'], 10: ['method', 'experiments', 'appendix'], 11: ['abstract', 'conclusion'] };
const FOCUS = {
  1: 'doi arxiv corresponding author affiliation university email journal published conference',
  4: 'sample size participants dataset n = patients subjects examples training set test set instances cohort inclusion exclusion criteria power analysis benchmark',
  5: 'conducted between from to period dates years months follow-up study period enrolled recruited data collection',
  8: 'novel first new state-of-the-art outperforms improvement over prior work contribution we introduce we propose',
  9: 'limitation however although caveat future work threat to validity does not failed weakness assumptions',
  10: 'code data availability github open source implementation details hyperparameters compute GPU hours reproducible ethics approval',
};
const ID_RE = /^block(\d{2})$/;

const secBlocks = (doc, id) => doc.blocks.filter(b => b.section === id).map(b => b.text).join('\n');
const secTitle = (doc, id) => doc.sections.find(s => s.id === id)?.title || '';
// 模型可能把应为数组的字段返回成字符串 / null（真实模型也会这样）：消费端统一数组化，绝不因类型问题崩溃
export const arrOf = (v) => Array.isArray(v) ? v : (v == null || v === '' || v === '[]') ? [] : [v];

function bm25Of(ctx) {
  if (!ctx.bm) ctx.bm = new BM25(ctx.doc.blocks.map(b => ({ id: b.id, page: b.page, text: b.text, section: b.section })));
  return ctx.bm;
}

// ---------------- P1 ----------------
// 把一份补充文档（如集合仓库的 README）接到主文档末尾：节 id 改用 h 前缀避免与主文档冲突
function appendDoc(doc, extra) {
  const map = {};
  extra.sections.forEach((s, i) => { map[s.id] = 'h' + i; doc.sections.push({ ...s, id: 'h' + i }); });
  for (const b of extra.blocks) doc.blocks.push({ ...b, id: 'hb' + doc.blocks.length, section: map[b.section] || 'h0' });
}

export async function ingest(ctx) {
  const paper = getPaper(ctx.paperId);
  const saved = q1('SELECT doc FROM docs WHERE paper_id=?', paper.id)?.doc;
  if (saved) {
    ctx.doc = J(saved);
  } else {
    const paths = await ensurePaperFiles(paper);
    let base = null, pdfDoc = null, textDoc = null; const notes = [];
    const hubLang = paper.meta?.hub?.textLang;   // 集合仓库条目：.src 是仓库里的 README / Lean 源文件，不是 TeX
    // 读盘异步化 + 解析进 worker 线程（R8-P1-06 / P3 TeX）：主线程只传字节，不跑 pdf.js / TeX 切分
    if (paths.tex) {
      if (hubLang) {
        try {
          const text = await fs.promises.readFile(paths.tex, 'utf8');
          textDoc = await parsePlainInWorker(text, { title: '仓库说明与定理陈述', lang: hubLang });
          notes.push(`仓库文本解析（${hubLang}）：${textDoc.sections.length} 节 / ${textDoc.blocks.length} 段`);
        } catch (e) { notes.push('仓库文本解析失败：' + e.message); }
      } else {
        try {
          const buf = await fs.promises.readFile(paths.tex);
          const t = await parseTexInWorker(buf, 'src');
          base = t; notes.push(`TeX 源码解析：${t.sections.length} 节 / ${t.figures.length} 图表`);
        } catch (e) { notes.push('TeX 解析失败：' + e.message); }
      }
    }
    if (paths.pdf) {
      const buf = await fs.promises.readFile(paths.pdf);
      pdfDoc = await parsePdfInWorker(buf);
      notes.push(`PDF 解析：${pdfDoc.stats.pages} 页 / ${pdfDoc.sections.length} 节 / ${pdfDoc.figures.length} 图表`);
      if (!base) base = pdfDoc;
    }
    if (pdfDoc && textDoc) { appendDoc(pdfDoc, textDoc); base = pdfDoc; }   // 论文 PDF 为主，仓库说明（贡献方式、验证方式）附在末尾
    if (!base) {
      base = { source: 'meta', sections: [{ id: 's0', title: '元数据（仅摘要）', kind: 'abstract', level: 0, page: null }], figures: [], pages: [],
        blocks: [paper.title, paper.abstract].filter(Boolean).map((t, i) => ({ id: 'b' + i, page: null, section: 's0', text: String(t) })), meta: {}, stats: {} };
      notes.push('无法获取全文：仅基于元数据与摘要');
    }
    if (base !== pdfDoc && pdfDoc) base.pages = pdfDoc.pages;
    else if (base === pdfDoc) base.pages = pdfDoc.pages;
    if (pdfDoc) { base.pageCount = pdfDoc.stats.pages; let last = 0; for (const s of base.sections) { if (!s.page) s.page = findPage(pdfDoc.pages, s.title, last); if (s.page) last = s.page - 1; } for (const f of base.figures || []) if (!f.page) f.page = findPage(pdfDoc.pages, f.caption); for (const b of base.blocks || []) if (!b.page) b.page = base.sections.find(s => s.id === b.section)?.page ?? null; }
    const fullText = base.pages?.join('') || base.blocks.map(b => b.text).join('');
    const chars = fullText.length;
    base.stats = { ...(base.stats || {}), pages: pdfDoc?.stats.pages || base.stats?.pages || null, chars, tokens: tok(fullText), sections: base.sections.length, figures: base.figures.length, metadataOnly: base.source === 'meta' };
    base.pdf = !!pdfDoc; base.notes = notes;
    run('INSERT OR REPLACE INTO docs(paper_id, doc) VALUES(?,?)', paper.id, S(base));
    if ((!paper.title || /未命名|^x$|\.pdf$/i.test(paper.title || '')) && base.meta.title) updatePaper(paper.id, { title: base.meta.title });
    if (!paper.abstract && base.source !== 'meta') updatePaper(paper.id, { pages: base.stats.pages });
    ctx.doc = base;   // 直接放对象，避免 S(base) + J(saved) 的二次序列化/解析
  }
  await ctx.log(`文档就绪：${ctx.doc.source} · ${ctx.doc.stats.pages || '—'} 页 · ${ctx.doc.stats.tokens} tok · ${ctx.doc.sections.length} 节 · ${ctx.doc.figures.length} 图表`);
  return { output: { ...ctx.doc.stats, source: ctx.doc.source, pdf: ctx.doc.pdf, notes: ctx.doc.notes || [], title: ctx.doc.meta?.title }, limited: ctx.doc.stats.metadataOnly };
}

export async function structure(ctx) {
  const doc = ctx.doc;
  const sections = doc.sections.map(s => ({ ...s, chars: doc.blocks.filter(b => b.section === s.id).reduce((a, b) => a + b.text.length, 0) })).filter(s => s.chars > 0 || s.kind === 'front');
  const absSec = sections.find(s => s.kind === 'abstract' && s.chars > 200);
  let abstract = absSec ? secBlocks(doc, absSec.id).slice(0, 3000) : '';
  if (!abstract) { const front = sections.find(s => s.kind === 'front'); const t = front ? secBlocks(doc, front.id) : ''; const i = t.search(/abstract|summary/i); abstract = (i >= 0 ? t.slice(i, i + 2600) : t.slice(-2200)).trim(); }
  const kinds = new Set(sections.map(s => s.kind)); const title = (ctx.paper().title || '').toLowerCase();
  let typeGuess = 'research';
  if (/\bsurvey\b|\breview\b|overview of|a review of|systematic review|meta-analysis|meta analysis|state of the art\b/.test(title) && !kinds.has('experiments') && !kinds.has('method')) typeGuess = 'review';
  else if (/\bcase report\b|a case of|case study/.test(title)) typeGuess = 'case';
  else if ((doc.blocks.filter(b => /^(\s*\\begin\{theorem\})|theorem|lemma|proof/i.test(b.text)).length > 3) && !kinds.has('experiments') && !kinds.has('results')) typeGuess = 'theory';
  const hasReferences = kinds.has('references') || doc.blocks.some(b => /^references/i.test(b.text.slice(0, 40)));
  await ctx.log(`识别 ${sections.length} 个章节；摘要 ${abstract.length} 字符；类型初判：${typeGuess}`);
  return { output: { sections: sections.map(s => ({ id: s.id, title: s.title, kind: s.kind, level: s.level, page: s.page, chars: s.chars })), abstract, typeGuess, hasReferences, fullText: doc.source === 'meta' ? false : true } };
}

export async function assets(ctx) {
  const doc = ctx.doc;
  const figures = (doc.figures || []).map(f => {
    const num = String(f.number); const re = new RegExp(`(?:figure|fig\\.?|table|tab\\.?|图|表|algorithm|algo\\.?)\\s*${num.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b(?![\\d.])`, 'gi');
    const refs = [];
    for (const b of doc.blocks) { const m = re.exec(b.text); if (!m) continue; const s = Math.max(0, m.index - 260); refs.push({ page: b.page, text: b.text.slice(s, m.index + 420).trim() }); if (refs.length >= 4) break; }
    return { id: f.id, kind: f.kind, number: f.number, caption: f.caption, label: f.label || null, page: f.page, section: f.section, sectionTitle: f.sectionTitle || secTitle(doc, f.section), refs };
  });
  await ctx.log(`识别 ${figures.length} 个图表（${figures.filter(f => f.kind === 'figure').length} 图 / ${figures.filter(f => f.kind === 'table').length} 表）`);
  return { output: { figures, count: figures.length } };
}

// ---------------- P2 ----------------
export async function map(ctx, { node }) {
  const doc = ctx.doc; const limit = +getSetting('pipeline.shortCircuitTokens', 28000);
  if (doc.stats.tokens <= limit) { await ctx.log(`全文 ${doc.stats.tokens} tok ≤ 直通阈值 ${limit}，跳过分片精读（信息零损失）`); return { output: { mode: 'short-circuit', digests: [], count: 0 } }; }
  const chunks = chunkBlocks(doc.blocks); const prog = J(node.progress, {}) || {}; prog.done = prog.done || [];
  const role = getPrompt('role').system, pm = getPrompt('map');
  for (const c of chunks) {
    if (prog.done.some(d => d.id === c.id)) continue;
    // 逐分片检查取消：map 可能有多达数十片，没有这一步时「取消」要等整节点跑完才生效，
    // 期间会继续消耗额度（实测取消后仍跑了 18 分钟 / 9 万 tokens）。
    if (ctx.cancelled?.()) { await ctx.log('已取消，停止剩余分片精读'); break; }
    ctx.progress({ done: prog.done.length, total: chunks.length });
    const items = [{ key: 'chunk', title: `原文分片 ${c.id}`, priority: 1, text: c.text }];
    const r = await ctx.llm({ nodeKey: node.key, tier: 'low', label: `分节精读 ${c.id}（${secTitle(doc, c.section)}，p.${c.pages?.[0]}）`, system: fill(pm.system, { ROLE: role }), userTpl: fill(pm.user, { TITLE: ctx.paper().title, CHUNK_META: `节「${secTitle(doc, c.section)}」第 ${c.pages?.join(',') || '?'} 页，${c.tokenCount} tok` }), items, schema: { type: 'json', fields: { section: '节标题', purpose: '本目的', key_points: '要点≤6', evidence: '[{quote,page}]', numbers: '关键数值', figures: '引用的图表', limitations: '局限线索', terms: '术语对照' }, required: ['key_points'] }, maxTokens: 8000 });
    prog.done.push({ id: c.id, section: c.section, title: secTitle(doc, c.section), page: c.pages?.[0], data: r.data, model: r.model, via: r.via });
    run('UPDATE nodes SET progress=? WHERE run_id=? AND key=?', S(prog), ctx.runId, node.key);
  }
  await ctx.log(`分片精读完成：${chunks.length} 片`);
  return { output: { mode: 'map', digests: prog.done, count: chunks.length } };
}

export function blockItems(ctx, n) {
  // 节点级记忆化（R8-P2-02）：block06 分批 / QA 重生成会反复调用同一 n，此前每次都重查 structure/assets/map/已生成板块并重拼全文
  const cache = (ctx._blockItems ||= new Map());
  const cached = cache.get(n);
  if (cached) return cached;
  const doc = ctx.doc, p = ctx.paper(), st = ctx.out('structure'), as = ctx.out('assets'), mp = ctx.out('map');
  const items = [];
  items.push({ key: 'meta', title: '论文元数据', priority: 1, softCap: 700, text: `标题：${p.title || doc.meta?.title || ''}\n作者：${(p.authors || []).slice(0, 14).join('、')}\n发表：${p.venue || '—'} ${p.year || ''}\nDOI：${p.doi || '—'}\u3000arXiv：${p.arxiv_id || '—'}\n文献类型初判：${st?.typeGuess || '未知'}\n篇幅：${doc.stats.pages || '—'} 页，${doc.stats.sections} 节，${doc.stats.figures} 个图表\n文本来源：${doc.source === 'tex' ? 'LaTeX 源码' : doc.source === 'pdf' ? 'PDF 全文' : doc.source === 'lean' ? 'Lean 源文件（定理陈述）' : doc.source === 'text' ? '仓库说明文本' : '仅元数据/摘要'}` });
  const hubCtx = p.meta?.hub ? hubContextOf(p) : null;   // 集合仓库条目：这道题是什么、谁做的、验证到什么程度——每个板块都要看到
  if (hubCtx) items.push({ key: 'hub', title: '集合仓库条目说明（题目、贡献方式、验证状态）', priority: 1, softCap: 1400, text: hubCtx });
  if (st?.abstract) items.push({ key: 'abstract', title: '摘要', priority: 1, softCap: 800, text: st.abstract });
  if (mp?.mode === 'map') {
    mp.digests.forEach((d, i) => items.push({ key: 'digest:' + i, title: `节段精读「${d.title}」(p.${d.page || '?'})`, priority: 2, softCap: 650, text: JSON.stringify(d.data) }));
  } else {
    const prefs = PREF[n] || [];
    for (const s of st?.sections || []) {
      const rank = prefs.indexOf(s.kind); const primary = rank >= 0; const text = secBlocks(doc, s.id);
      if (!text) continue;
      items.push({ key: 'sec:' + s.id, title: `原文节「${s.title}」(p.${s.page || '?'})`, priority: primary ? 2 : (s.kind === 'references' || s.kind === 'appendix') ? 4 : 3, relevance: primary ? prefs.length - rank : 0, softCap: primary ? 3600 : 900, text });
    }
  }
  if (FOCUS[n]) for (const [i, h] of bm25Of(ctx).search(FOCUS[n], 6).entries()) items.push({ key: 'passage:' + i, title: `检索原文段落 (p.${h.page || '?'})`, priority: 3, relevance: h.score, softCap: 600, text: h.text });
  if (n === 6 && as?.figures?.length) as.figures.forEach(f => items.push({ key: 'fig:' + f.id, title: `${f.id}（${f.sectionTitle || ''}，p.${f.page || '?'}）图注与正文引用`, priority: 2, softCap: 1000, text: `图注：${f.caption}\n正文引用：\n${f.refs.map(r => `[p.${r.page || '?'}] ${r.text}`).join('\n')}` }));
  else if (as?.figures?.length) items.push({ key: 'figures', title: '图表清单（图注）', priority: 3, softCap: 1200, text: as.figures.map(f => `${f.id} (p.${f.page || '?'}): ${f.caption}`).join('\n') });
  if (n >= 10) items.push({ key: 'profile', title: '用户研究背景（个性化分析依据）', priority: 1, softCap: 700, text: getSetting('profile.research', '') });
  if (n >= 10) for (let k = 1; k <= (n === 10 ? 9 : 10); k++) { const b = ctx.out('block' + String(k).padStart(2, '0')); if (b?.markdown) items.push({ key: 'card:' + k, title: `已生成 · 板块 ${k} ${BLOCK_TITLES[k]}`, priority: 2, softCap: 170, text: b.markdown }); }
  cache.set(n, items);
  return items;
}

export async function block(ctx, { node, def }) {
  const n = def.spec.n; const role = getPrompt('role').system, pb = getPrompt('block');
  const spec = def.spec; const specText = [spec.template && '```markdown\n' + spec.template + '\n```', ...spec.tips.map(t => `**${t.name}**：${t.text}`)].filter(Boolean).join('\n\n');
  const schema = { type: 'json', fields: SCHEMAS[n], required: ['markdown'] };
  // 长度约束随 schema 一起落库，提交时由 validateResult 强制（见 server/llm/limits.mjs）
  if (LIMITS['block' + n]) schema.limits = LIMITS['block' + n];
  const sys = fill(pb.system, { ROLE: role, TITLE: ctx.paper().title, N: n, BLOCK_TITLE: spec.title, PAGES: spec.pages, SPEC: specText || '（技能未提供模板，按板块标题与常识生成）', SCHEMA: JSON.stringify(SCHEMAS[n]), PERSONAL: spec.personal ? '。本板块需结合用户研究背景做个性化分析' : '' });
  const userTpl = fill(pb.user, { TITLE: ctx.paper().title });
  const figs = ctx.out('assets')?.figures || []; const per = +getSetting('pipeline.maxFiguresPerCall', 4);
  // 模型偶尔返回合法 JSON 却不含 markdown（真实发生过）。原先直接 r.data.markdown.replace(...) 会抛 TypeError，
  // 把整个板块节点打失败且错误不可读。这里补一次明确提醒；仍缺失才抛可定位的错误（台账 F-04）。
  const call = async (items, label, extraNote) => {
    const ask = (note) => ctx.llm({ nodeKey: node.key, tier: 'high', label, system: sys + (note ? `\n\n## 特别提醒\n${note}` : ''), userTpl, items, schema, maxTokens: 10000, onDelta: true });
    let r = await ask(extraNote);
    if (typeof r.data?.markdown !== 'string' || !r.data.markdown.trim()) {
      await ctx.log(`${label}：模型输出缺少 markdown 字段，追加提示重试一次`);
      r = await ask((extraNote ? extraNote + '\n' : '') + '上一版输出缺少 markdown 字段。必须输出 markdown 字段（Markdown 正文字符串），不能只给其它字段。');
      if (typeof r.data?.markdown !== 'string' || !r.data.markdown.trim()) throw new Error(`${label}：模型连续两次未返回 markdown 字段`);
    }
    return r;
  };
  let data, models = [], ledgers = [];
  if (n === 6 && figs.length > per) {
    const parts = [], all = []; let misses = null;
    for (let i = 0; i < figs.length; i += per) {
      const group = figs.slice(i, i + per);
      const items = blockItems(ctx, n).filter(it => it.key === 'meta' || it.key === 'abstract' || group.some(f => it.key === 'fig:' + f.id));
      const r = await call(items, `板块 6 图表解析（第 ${i / per + 1} 批：${group.map(f => f.id).join(', ')}）`, `本批只需解析以下图表：${group.map(f => f.id).join('、')}。markdown 字段仅包含这些图表的页面（以 --- 分隔）。`);
      parts.push(r.data.markdown.replace(/^#\s*📊.*\n/, '')); all.push(...(Array.isArray(r.data.figures) ? r.data.figures : [])); models.push(r.model); ledgers.push(r.ledger);
      if (misses === null) misses = r.data.missing;
    }
    data = { markdown: '# 📊 图表解析\n\n---\n' + parts.join('\n---\n'), figures: all, covered: all.length, missing: misses || [] };
  } else {
    const r = await call(blockItems(ctx, n), `板块 ${n} ${spec.title}`);
    data = r.data; models = [r.model]; ledgers = [r.ledger];
  }
  data.missing = Array.isArray(data.missing) ? data.missing : [];
  const pages = pageRefs(data.markdown);
  await ctx.log(`板块 ${n} 完成：${tok(data.markdown)} tok 输出，证据页 ${pages.join(',') || '—'}${data.missing.length ? '，缺失信息 ' + data.missing.length + ' 项' : ''}`);
  return { output: { data, markdown: data.markdown, pages, model: models.join(','), via: ctx.lastVia, ledger: ledgers }, tokens: true };
}

// ---------------- P3 ----------------
export async function qa(ctx, { node, def }) {
  const checks = []; const get = k => ctx.out(k)?.data; const regen = [];
  const blocks = {}; for (let n = 1; n <= 11; n++) blocks[n] = get('block' + String(n).padStart(2, '0'));
  const check = (name, pass, detail) => { checks.push({ name, pass: !!pass, detail }); return !!pass; };
  check('板块完整性', Object.values(blocks).every(b => b && tok(b.markdown || '') > 25), `11 个板块均已生成`);
  const expected = (ctx.out('assets')?.figures || []).map(f => f.id.replace(/\s+/g, '').toLowerCase());
  // 模型可能把应为数组的字段返回成字符串 / null：统一数组化，避免 QA 自身崩溃
  const arr = arrOf;
  const covered = new Set(arr(blocks[6]?.figures).map(f => String((typeof f === 'string' ? f : f?.id) || '').replace(/\s+/g, '').toLowerCase()));
  const missingFigs = expected.filter(e => !covered.has(e));
  const figOk = check('图表完整性', missingFigs.length === 0, missingFigs.length ? `遗漏：${missingFigs.join(', ')}` : `图表清单 ${expected.length} 项全部覆盖`);
  check('文献类型标注', !!(blocks[1]?.research_type && blocks[1]?.type_reason), blocks[1]?.research_type ? `${blocks[1].research_type}：${(blocks[1].type_reason || '').slice(0, 80)}` : '板块 1 未给出类型');
  const silent = Object.entries(blocks).filter(([n, b]) => b && arr(b.missing).length && !/无法确认|不适用|未能|未报告|缺少/.test(b.markdown || '')).map(([n]) => n);
  check('缺失信息处理', silent.length === 0, silent.length ? `板块 ${silent.join(',')} 声明缺失但正文未说明` : '缺失信息均已注明');
  check('个性化分析', !!(blocks[10]?.relation && arr(blocks[11]?.insights).length), '板块 10 关联分析与板块 11 研究启示均已生成');
  const quotes = arr(blocks[10]?.quotes).filter(q => q && typeof q === 'object');
  check('金句标注', quotes.every(q => q.en && q.zh && q.page), quotes.length ? `${quotes.length} 条金句均含原文/译文/页码` : '无金句（可选）');
  const all = Object.values(blocks).map(b => b?.markdown || '').join('\n'); const lines = all.split('\n').filter(l => l.trim()); const listy = lines.filter(l => /^\s*(?:[-*•]|\d+[.)])\s/.test(l)).length;
  check('PPT 适用性', listy / Math.max(1, lines.length) >= 0.35, `${Math.round(100 * listy / Math.max(1, lines.length))}% 的行是要点`);
  // 定点重生成（仅 1 轮）
  if (!figOk) {
    await ctx.log(`QA：图表遗漏 ${missingFigs.join(', ')}，定点重生成板块 6`);
    const def6 = (J(q1('SELECT config FROM runs WHERE id=?', ctx.runId)?.config, {}).workflow?.nodes || []).find(x => x.key === 'block06') || def;
    const figs = ctx.out('assets').figures || [];
    const norm = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
    const role = getPrompt('role').system, pb = getPrompt('block');
    const sys6 = fill(pb.system, { ROLE: role, TITLE: ctx.paper().title, N: 6, BLOCK_TITLE: '图表解析', PAGES: '每图 1 页', SPEC: def6.spec?.template || '', SCHEMA: JSON.stringify(SCHEMAS[6]), PERSONAL: '' });
    const user6 = fill(pb.user, { TITLE: ctx.paper().title });
    // 按「每批图表数」分批重生成。单次调用要求 10 个以上图表各写一页时，输出长度超过单次 max_tokens 上限，
    // 推理型模型更会把预算耗在 reasoning 上直接返回空内容（2026-12-15 实测 24 图表论文的 QA 卡死于此）。
    const per = Math.max(1, +getSetting('pipeline.maxFiguresPerCall', 4) || 4);
    const parts = [], all = [];
    try {
      for (let i = 0; i < missingFigs.length; i += per) {
        const group = missingFigs.slice(i, i + per); const gset = new Set(group);
        const items = blockItems(ctx, 6).filter(it => ['meta', 'abstract'].includes(it.key) || figs.some(f => it.key === 'fig:' + f.id && gset.has(norm(f.id))));
        const note = `上一版遗漏了以下图表：${group.join('、')}。本批只需解析：${group.join('、')}，必须为其中每一个图表各生成一页解析。markdown 字段仅包含这些图表的页面（以 --- 分隔）。`;
        const r = await ctx.llm({ nodeKey: 'block06', tier: 'high', label: `板块 6 图表解析（QA 重生成第 ${Math.floor(i / per) + 1} 批：${group.join(', ')}）`, system: sys6 + '\n\n## 特别提醒\n' + note, userTpl: user6, items, schema: { type: 'json', fields: SCHEMAS[6], required: ['markdown'] }, maxTokens: 10000 });
        if (typeof r.data?.markdown !== 'string' || !r.data.markdown.trim()) throw new Error(`第 ${Math.floor(i / per) + 1} 批未返回 markdown 字段`);
        parts.push(r.data.markdown.replace(/^#\s*📊.*\n/, '')); all.push(...arrOf(r.data.figures));
      }
      const data6 = { markdown: '# 📊 图表解析\n\n---\n' + parts.join('\n---\n'), figures: all, covered: all.length, missing: arr(blocks[6]?.missing) };
      blocks[6] = data6; regen.push('block06');
      run('UPDATE nodes SET status=?, output=?, finished_at=? WHERE run_id=? AND key=?', 'done', S({ data: data6, markdown: data6.markdown, pages: pageRefs(data6.markdown), model: 'qa-regen', via: ctx.lastVia, regenerated: true }), now(), ctx.runId, 'block06');
      const cov = new Set(arrOf(all).map(f => norm(typeof f === 'string' ? f : f?.id)));
      checks[1] = { name: '图表完整性', pass: expected.every(e => cov.has(e)), detail: `重生成后覆盖 ${cov.size}/${expected.length}` };
    } catch (e) {
      // 重生成失败不再把整个 qa 节点打失败：保留原板块 6，把该项检查记为未通过，由后续节点继续归档导出。
      await ctx.log('QA 定点重生成板块 6 失败，保留原板块 6：' + String(e.message || e).slice(0, 200));
      checks[1] = { name: '图表完整性', pass: false, detail: `遗漏：${missingFigs.join(', ')}（重生成失败）` };
    }
  }
  // 模型评审
  let critic = null; let score = Math.round(100 * checks.filter(c => c.pass).length / checks.length);
  if (getSetting('pipeline.qaCritic', true) && ctx.route === 'model') {
    const pc = getPrompt('critic');
    const items = Object.entries(blocks).map(([n, b]) => ({ key: 'b' + n, title: `板块 ${n}`, priority: 2, softCap: 450, text: b?.markdown || '(缺失)' }));
    items.push({ key: 'checks', title: '程序化检查结果', priority: 1, text: JSON.stringify(checks) });
    try { const r = await ctx.llm({ nodeKey: node.key, tier: 'low', label: 'QA 模型评审', system: fill(pc.system, { ROLE: getPrompt('role').system }), userTpl: pc.user, items, schema: { type: 'json', fields: { pass: '布尔', score: '0-100', issues: '[{block,severity,detail,fix}]' }, required: ['pass'] }, maxTokens: 3000 });
      critic = r.data; score = Math.min(score, +r.data.score || score); } catch (e) { await ctx.log('评审模型不可用，仅保留程序化检查：' + e.message.slice(0, 120)); }
  } else await ctx.log('Agent 模式：跳过模型评审，仅执行程序化清单');
  const passed = checks.every(c => c.pass) && (critic ? critic.pass !== false : true);
  await ctx.log(`QA ${passed ? '通过' : '存在待改进项'}：得分 ${score}${critic?.issues?.length ? `，评审意见 ${critic.issues.length} 条` : ''}`);
  return { output: { checks, score, critic, passed, regenerated: regen, limited: ctx.route === 'agent' ? 'agent' : null } };
}

export async function relate(ctx, { node, def }) {
  const p = ctx.paper(); const get = k => ctx.out(k)?.data;
  const b2 = get('block02'), b7 = get('block07'), b11 = get('block11');
  const card = [b2?.objective, b7?.findings?.[0], b11?.quick].filter(Boolean).join(' ');
  const words = [...new Set(((p.title || '') + ' ' + (p.abstract || '') + ' ' + card).toLowerCase().match(/[a-z][a-z\-]{3,}/g) || [])].filter(w => !STOP.has(w)).slice(0, 10);
  // 候选检索：FTS 命中先用「已精读论文」的部分索引（idx_papers_has_reading，仅数十行）做交集，
  // 再取这 8 篇的详情。原写法 `JOIN papers p ... AND p.reading IS NOT NULL LIMIT 8` 让 LIMIT 无法下推：
  // 10 个词的 OR 命中上千行，每行都要回表到 600MB 的 papers 上随机读，实测 11~25 秒。
  // 只取 id 而不做交集的版本虽快，但全库仅 60 篇已读，80 个随机命中里几乎选不出候选（实测只剩 1 篇）。
  const candIds = words.length ? q(`SELECT f.paper_id FROM papers_fts f WHERE f.papers_fts MATCH ? AND f.paper_id<>?
      AND f.paper_id IN (SELECT id FROM papers WHERE reading IS NOT NULL) LIMIT 8`, words.map(w => '"' + w + '"').join(' OR '), p.id).map(r => r.paper_id) : [];
  const cands = candIds.length
    ? q(`SELECT id, title, year, source, reading FROM papers WHERE id IN (${candIds.map(() => '?').join(',')})`, ...candIds)
      .map(row => { const r = J(row.reading, {}); return { id: row.id, title: row.title, year: row.year, source: row.source, one_line: r.quick || r.take_home?.[0] || '' }; })
    : [];
  const pr = getPrompt('relate');
  const items = [{ key: 'card', title: '论文核心卡片', priority: 1, text: `标题：${p.title}\n摘要：${(p.abstract || '').slice(0, 1500)}\n要点：${card}\n来源：${p.source === 'tracker' ? `追踪器 · ${p.lab || '实验室'}` : '手动导入'}` }, { key: 'cands', title: '库内候选', priority: 2, text: cands.map((c, i) => `${i + 1}. ${c.title} (${c.year || '—'}) — ${c.one_line || ''}`).join('\n') || '（库内暂无其他论文）' }];
  const r = await ctx.llm({ nodeKey: node.key, tier: 'low', label: '标签与关系图谱', system: fill(pr.system, { ROLE: getPrompt('role').system }), userTpl: fill(pr.user, { TITLE: p.title }), items, schema: { type: 'json', fields: { tags: '标签≤8', field: 'cs|math|physics|bio|medicine|social|engineering|other', subfield: '细分方向', keywords: '关键词≤6', lab: '实验室名或null', importance: '1-5整数', one_line: '一句话总结≤80字', methods: '方法/系统名', related_titles: '库内相关论文标题≤5' }, required: ['tags', 'field', 'one_line'], limits: LIMITS.relate }, maxTokens: 3000 });
  const d = r.data; const edges = [];
  cands.forEach((c, i) => edges.push({ a: p.id, b: c.id, kind: 'semantic', weight: +(1 - i / Math.max(1, cands.length)).toFixed(2) }));
  for (const t of arrOf(d.related_titles)) { const c = cands.find(x => x.title.toLowerCase() === String(t).toLowerCase()); if (c) edges.push({ a: p.id, b: c.id, kind: 'related', weight: 1 }); }
  // 引用边（OpenAlex referenced_works ↔ 库内论文）：走 paper_identifiers 映射表。
  // 原实现扫全表并在 JS 里逐个 JSON.parse(meta)，13.9k 篇 ≈ 71.7 秒，且全程阻塞事件循环（台账 P-03）。
  const meta = J(q1('SELECT meta FROM papers WHERE id=?', p.id)?.meta, {}) || {}; const refs = new Set(meta.referenced || []);
  if (refs.size) {
    const list = [...refs];
    for (let i = 0; i < list.length; i += 400) {   // 分块：避免 IN (...) 参数个数超过 SQLite 上限
      const chunk = list.slice(i, i + 400);
      for (const o of q(`SELECT paper_id FROM paper_identifiers WHERE openalex_id IN (${chunk.map(() => '?').join(',')}) AND paper_id<>?`, ...chunk, p.id))
        edges.push({ a: p.id, b: o.paper_id, kind: 'cite', weight: 1 });
    }
  }
  if (d.lab && !p.lab) updatePaper(p.id, { lab: d.lab });
  for (const e of edges) run('INSERT OR REPLACE INTO paper_edges(a,b,kind,weight) VALUES(?,?,?,?)', e.a, e.b, e.kind, e.weight);
  await ctx.log(`生成 ${arrOf(d.tags).length} 个标签，领域 ${d.field}，关联 ${cands.length} 篇`);
  return { output: { tags: arrOf(d.tags), field: d.field, subfield: d.subfield, lab: d.lab || null, importance: d.importance || null, one_line: d.one_line, keywords: arrOf(d.keywords), methods: arrOf(d.methods), related: cands.map(c => ({ id: c.id, title: c.title, one_line: c.one_line })), edges } };
}

export async function exportStep(ctx, { def }) {
  const nodes = q('SELECT key, output FROM nodes WHERE run_id=? AND status=? ORDER BY idx', ctx.runId, 'done').map(n => ({ key: n.key, out: J(n.output, {}) }));
  const blocks = {}; let md = '';
  for (const n of nodes.filter(x => ID_RE.test(x.key))) { const i = +n.key.slice(5); blocks[n.key] = { n: i, title: n.out.data?.title || BLOCK_TITLES[i], ...n.out }; md += `---\n# 板块 ${i}：${BLOCK_TITLES[i]}\n---\n\n${n.out.markdown}\n\n`; }
  const b1 = blocks.block01?.data || {}, b6 = blocks.block06?.data || {}, b8 = blocks.block08?.data || {}, b10 = blocks.block10?.data || {}, b11 = blocks.block11?.data || {}, rel = nodes.find(n => n.key === 'relate')?.out || {};
  const generic = nodes.filter(x => x.key.startsWith('step')).map(x => `## ${x.out.title || x.key}\n\n${x.out.markdown || x.out.data?.markdown || ''}`).join('\n\n');
  const reading = {
    skill: 'literature-deep-reading', version: '1.1.0', generated_at: now(), run_id: ctx.runId,
    blocks, quick: b11.quick, take_home: b11.tips, insights: b11.insights, research_type: b1.research_type, title_zh: b1.title_zh,
    innovation: b8.rating, reproducibility: { overall: b10.overall, dimensions: b10.dimensions, red_flags: b10.red_flags }, quotes: b10.quotes || [],
    figures: b6.figures || [], tags: rel.tags || [], field: rel.field, subfield: rel.subfield, importance: rel.importance, one_line: rel.one_line,
    markdown: md, generic, qa: nodes.find(n => n.key === 'qa')?.out || null,
  };
  const prev = getPaper(ctx.paperId); const oldTags = arrOf(prev.tags);
  const tags = [...new Set([...oldTags, ...arrOf(rel.tags).map(String)])];
  for (const k of ['take_home', 'insights']) reading[k] = arrOf(reading[k]);
  reading.quotes = arrOf(reading.quotes); reading.figures = arrOf(reading.figures); reading.tags = tags; reading.keywords = arrOf(rel.keywords); reading.methods = arrOf(rel.methods);
  updatePaper(ctx.paperId, { status: 'read', reading, figures: ctx.out('assets')?.figures || [], tags, research_type: b1.research_type || null, title_zh: prev.title_zh || b1.title_zh || null, field: rel.field || prev.field || null });
  await ctx.log(`已归档：${Object.keys(blocks).length} 板块，Markdown ${md.length} 字符`);
  return { output: { slides: md.split(/\n---\n/).length, chars: md.length, formats: ['md', 'json', 'html', 'docx', 'pptx'], tags } };
}

// 导入的第三方技能：按标题拆解的通用步骤
export async function generic(ctx, { node, def }) {
  const doc = ctx.doc; const role = getPrompt('role').system, pg = getPrompt('generic');
  const items = [{ key: 'meta', title: '论文元数据', priority: 1, softCap: 600, text: `标题：${ctx.paper().title}\n作者：${(ctx.paper().authors || []).slice(0, 12).join('、')}` }, { key: 'abstract', title: '摘要', priority: 1, text: ctx.out('structure')?.abstract || ctx.paper().abstract || '' }];
  if (ctx.out('map')?.mode === 'map') ctx.out('map').digests.forEach((d, i) => items.push({ key: 'digest:' + i, title: `节段精读「${d.title}」`, priority: 2, softCap: 650, text: JSON.stringify(d.data) }));
  else for (const s of ctx.doc.sections) { const t = secBlocks(doc, s.id); if (t && s.kind !== 'references') items.push({ key: 'sec:' + s.id, title: `原文节「${s.title}」`, priority: s.kind === 'references' || s.kind === 'appendix' ? 4 : 2, softCap: 4000, text: t }); }
  const prev = q('SELECT key, output FROM nodes WHERE run_id=? AND key LIKE ? AND status=? ORDER BY idx', ctx.runId, 'step%', 'done');
  for (const p of prev.slice(-3)) { const o = J(p.output, {}); items.push({ key: 'prev:' + p.key, title: `上一步骤产出`, priority: 2, softCap: 500, text: o.markdown || '' }); }
  const r = await ctx.llm({ nodeKey: node.key, tier: 'high', label: node.title, system: fill(pg.system, { ROLE: role, SPEC: def.spec.instruction }), userTpl: fill(pg.user, { TITLE: ctx.paper().title }), items, schema: { type: 'json', fields: { markdown: '本步骤产出', notes: '说明' }, required: ['markdown'] }, maxTokens: 4000 });
  const prevP = getPaper(ctx.paperId); const reading = J(prevP.reading, null) || { blocks: {}, generic: '' };
  reading.generic = (reading.generic || '') + `\n## ${node.title}\n\n${r.data.markdown}\n\n`;
  updatePaper(ctx.paperId, { status: 'reading', reading, title_zh: prevP.title_zh });
  return { output: { title: node.title, markdown: r.data.markdown, model: r.model, via: r.via } };
}

const STOP = new Set('this that with from into using based been their these those which where while through approach propose propose'.split(' '));
export const handlers = { ingest, structure, assets, map, block, qa, relate, export: exportStep, generic };
