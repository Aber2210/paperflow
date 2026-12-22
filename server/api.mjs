// HTTP API：论文 / 导入 / 运行 / LLM 配置 / 提示词 / 技能 / Agent / 追踪器 / 图谱 / 统计 / 备份
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Router, json, parseRequest, sendFile, sendBuffer, sseInit, emit, HttpError } from './http.mjs';
import { q, q1, run, J, S, now, uid, getSetting, setSetting, rowToPaper, PAPER_COLS, DATA_DIR, tx } from './db.mjs';
import { importLink, importUpload, getPaper, updatePaper, deletePaper } from './ingest/import.mjs';
import { startRun, runSummary, runSummaries, cancelRun, retryRun, skipNode, setRunRoute, cleanupPendingAgentTasks, activeRunsLite, activeRunCount } from './pipeline/engine.mjs';
import { mathStatus, syncMathUniverse } from './mathuniverse.mjs';
import { routerState, inferTier, chainFor, activeModels, submitAgentTask, claimNextAgentTask, LEASE_MS, touchAgentPresence, agentPresence, clearAgentPresence, budgetStatus, pricingNow } from './llm/index.mjs';
import { listModels, PROTOCOLS, baseOf, chat } from './llm/providers.mjs';
import { workflowFor, parseBlocks } from './skills.mjs';
import * as tracker from './tracker/index.mjs';
import { verifyCandidate, labs } from './tracker/sources.mjs';
import * as hub from './tracker/hub.mjs';
import * as events from './tracker/events.mjs';
import { exportPaper, bibtexOne, csvHead, csvLine, exportPapers, EXPORT_LIMIT, risOne, zoteroJson } from './export/index.mjs';
import * as search from './search.mjs';
import { lookupMetadata } from './tracker/metasources.mjs';

const router = new Router();
const H = (fn) => async (req, res, params, query) => {
  try {
    const r = await fn(req, res, params, query);
    if (r?.__raw) return;
    // 既未流式响应也未返回值：此前直接 return 导致连接挂起（客户端只能等超时）；明确 500 暴露缺陷（R3-3）
    if (r === undefined) { if (!res.headersSent) json(res, 500, { error: '接口未返回响应' }); return; }
    json(res, r?.__status || 200, r);
  }
  catch (e) { if (!res.headersSent) json(res, e.status || 500, { error: e.message, detail: e.errors || undefined }); else res.end(); }
};
const need = (cond, msg, status = 400) => { if (!cond) throw new HttpError(status, msg); };
const cleanProvider = (p) => ({ ...p, enabled: !!p.enabled, extra: J(p.extra, {}), has_key: !!p.api_key, api_key: undefined });
// 短 TTL 结果缓存（零参聚合端点用）：多个轮询器 / 多个标签页在同一窗口内共享同一份同步重计算结果，
// 避免每个轮询都重跑几百毫秒的 SQL 把单线程事件循环堵住。写操作立即失效的端点不用它（见 tracker/index.mjs、tracker/events.mjs）。
const memo = (ms, fn) => { let at = 0, val; return () => { if (val !== undefined && Date.now() - at < ms) return val; const v = fn(); if (v !== undefined) { val = v; at = Date.now(); } return v; }; };

// ---------- 系统 ----------
router.get('/api/health', H(() => ({ ok: true, name: 'PaperFlow', time: now(), mode: routerState().mode, papers: q1('SELECT COUNT(*) c FROM papers').c, runs: q1('SELECT COUNT(*) c FROM runs').c })));
// 2026-12-17：bootstrap 不再带 tracker 概览（90KB / ~220ms，被外壳每 8s 轮询一次；且 /api/tracker/overview 已由追踪页单独轮询，前端从不读 boot.tracker）。
router.get('/api/bootstrap', H(() => ({
  router: routerState(), collections: q('SELECT * FROM collections ORDER BY sort, created_at'), skills: q('SELECT id,name,slug,version,description,source,enabled,is_default,length(body) size,updated_at FROM skills ORDER BY is_default DESC, id'),
  prompts: q('SELECT * FROM prompts ORDER BY key'), protocols: PROTOCOLS, settings: publicSettings(), labs: labs(), activeRuns: activeRunsLite(24), activeCount: activeRunCount(),
})));
const PUBLIC = ['profile.research', 'profile.name', 'agent.budgetTokens', 'agent.maxWaitingRuns', 'pipeline.shortCircuitTokens', 'pipeline.qaCritic', 'pipeline.maxFiguresPerCall', 'tracker.labs', 'tracker.fields', 'tracker.fieldFilter', 'tracker.openalexKey', 'tracker.mailto', 'tracker.schedule', 'tracker.agentOnly', 'tracker.userResearchFields', 'tracker.githubToken', 'tracker.normalConcurrency', 'llm.fake', 'llm.progressRoute', 'llm.pricing', 'llm.dailyBudgetUsd', 'llm.monthlyBudgetUsd', 'mathuniverse.dir', 'mathuniverse.autoSync'];
// 影响 MathUniverse 展示内容的设置键（保存后触发单源同步；无变化不写盘）
const MATH_SETTING_KEYS = new Set(['profile.research', 'profile.name', 'tracker.labs', 'tracker.fields', 'tracker.userResearchFields', 'mathuniverse.dir', 'mathuniverse.autoSync']);
// 密钥类设置：只回显「是否已配置」（******），保存时传回占位符不会覆盖真实值。
// openalexKey 此前是明文回传，与 githubToken 的策略不一致（台账 S-05）。
const SECRETS = new Set(['tracker.githubToken', 'tracker.openalexKey']);
const MASK = '******';
const publicSettings = () => Object.fromEntries(PUBLIC.map(k => [k, SECRETS.has(k) ? (getSetting(k, null) ? MASK : null) : getSetting(k, null)]));
router.get('/api/settings', H(() => publicSettings()));
router.put('/api/settings', H(async (req) => {
  const body = await parseRequest(req);
  let touchedMath = false;
  for (const [k, v] of Object.entries(body)) {
    if (!PUBLIC.includes(k)) continue;
    if (SECRETS.has(k) && v === MASK) continue;              // 占位符回传：保持原值
    if (k === 'tracker.githubToken' && v === '') continue;   // 该键没有 UI 入口，空值视为「未改动」，避免误清
    setSetting(k, v);
    if (MATH_SETTING_KEYS.has(k)) touchedMath = true;
  }
  const out = publicSettings();
  // 调度/实验室等设置变化后概览缓存立即失效（TTL 已对齐轮询周期，避免保存后仍读旧概览）
  tracker.invalidateOverview();
  // 展示相关设置更新后立即同步到 /math-universe/main.html（R5-4 单源）；失败不影响设置保存，摘要放 _sync
  if (touchedMath) { try { out._sync = syncMathUniverse({ manual: true }); } catch (e) { out._sync = { ok: false, error: e.message }; } }
  return out;
}));

// ---------- 论文 ----------
const SORTS = { created: 'created_at DESC', published: 'published_date DESC', year: 'year DESC', title: 'title COLLATE NOCASE ASC', importance: "COALESCE(json_extract(reading,'$.importance'),0) DESC", rating: 'COALESCE(rating,0) DESC', updated: 'updated_at DESC' };
// 过滤条件构造器：列表与全量导出共用同一份 WHERE 逻辑，避免两处漂移（导出此前另走一条 size 被夹到 200 的路径，台账 F-01）
function paperFilter(query) {
  const where = ['1=1']; const p = [];
  for (const k of ['source', 'status', 'field', 'lab', 'tracker_status', 'kind']) if (query[k]) { where.push(k === 'lab' ? 'LOWER(lab)=LOWER(?)' : `${k}=?`); p.push(query[k]); }
  if (query.origin) { where.push(`CASE WHEN source='tracker' THEN 'tracker' WHEN collections LIKE '%"event-materials"%' THEN 'event' ELSE 'manual' END = ?`); p.push(query.origin); }
  if (query.collection) { where.push("collections LIKE ?"); p.push(`%"${query.collection}"%`); }
  if (query.tag) { where.push('tags LIKE ?'); p.push(`%"${query.tag}"%`); }
  if (query.import_type) { where.push('import_type=?'); p.push(query.import_type); }
  if (query.ids) { const ids = String(query.ids).split(','); where.push(`id IN (${ids.map(() => '?').join(',')})`); p.push(...ids); }
  if (query.q) { const fq = String(query.q).replace(/["'*]/g, ' ').trim(); where.push('(id IN (SELECT paper_id FROM papers_fts WHERE papers_fts MATCH ?) OR title LIKE ? OR title_zh LIKE ?)'); p.push(`"${fq}"*`, `%${query.q}%`, `%${query.q}%`); }
  return { W: where.join(' AND '), p, order: SORTS[query.sort] || SORTS.created };
}
// 列表窄列：不取 reading / meta / figures（单篇 reading 平均 80KB，20 篇响应 1.2–2.4MB，序列化 + 前端解析都贵）；
// 只取列表真正渲染的标量。one_line / importance 是物化列（见 db.mjs），reading 以 { one_line, importance } 形状返回，
// 与 Library.jsx 的 rd(p)（读 r.importance / r.one_line）兼容。
const LIST_COLS = "id,source,kind,title,title_zh,authors,year,doi,arxiv_id,venue,abstract,pages,published_date,status,collections,tags,rating,notes,lab,field,tracker_status,sources,research_type,created_at,updated_at,import_type,url,one_line,importance,CASE WHEN pdf_path IS NOT NULL THEN 1 ELSE 0 END has_pdf,CASE WHEN tex_path IS NOT NULL THEN 1 ELSE 0 END has_tex";
const rowToListPaper = (r) => {
  const collections = J(r.collections, []) || [], tags = J(r.tags, []) || [];
  return {
    id: r.id, source: r.source, kind: r.kind, title: r.title, title_zh: r.title_zh, authors: J(r.authors, []) || [], year: r.year, doi: r.doi, arxiv_id: r.arxiv_id, venue: r.venue, abstract: r.abstract, pages: r.pages, published_date: r.published_date, status: r.status,
    collections, tags, rating: r.rating, notes: r.notes, lab: r.lab, field: r.field, tracker_status: r.tracker_status, sources: J(r.sources, []) || [], research_type: r.research_type, created_at: r.created_at, updated_at: r.updated_at, import_type: r.import_type, url: r.url,
    has_pdf: !!r.has_pdf, has_tex: !!r.has_tex,
    origin: r.source === 'tracker' ? 'tracker' : (collections.includes('event-materials') ? 'event' : 'manual'),
    reading: (r.one_line || r.importance) ? { one_line: r.one_line, importance: r.importance } : null,
  };
};
function listPapers(query) {
  const { W, p, order } = paperFilter(query);
  const page = Math.max(1, +query.page || 1); const size = Math.min(200, Math.max(1, +query.size || 30));
  const total = q1(`SELECT COUNT(*) c FROM papers WHERE ${W}`, ...p).c;
  const rows = q(`SELECT ${LIST_COLS} FROM papers WHERE ${W} ORDER BY ${order} LIMIT ? OFFSET ?`, ...p, size, (page - 1) * size).map(rowToListPaper);
  const count = (sql, ...a) => q(sql, ...a);
  // origin 分面：区分「用户手工导入」与「事件台账材料 / 追踪器收录」，AI 进展相关的论文不再混进手动导入
  const originRows = q(`SELECT CASE WHEN source='tracker' THEN 'tracker' WHEN collections LIKE '%"event-materials"%' THEN 'event' ELSE 'manual' END k, COUNT(*) n FROM papers GROUP BY 1`);
  return { items: rows, total, page, size, facets: { source: count('SELECT source k, COUNT(*) n FROM papers GROUP BY source'), origin: originRows, status: count('SELECT status k, COUNT(*) n FROM papers GROUP BY status'), field: count('SELECT field k, COUNT(*) n FROM papers WHERE field IS NOT NULL GROUP BY field'), lab: count('SELECT lab k, COUNT(*) n FROM papers WHERE lab IS NOT NULL GROUP BY lab'), tracker_status: count('SELECT tracker_status k, COUNT(*) n FROM papers WHERE tracker_status IS NOT NULL GROUP BY tracker_status') } };
}
router.get('/api/papers', H((req, res, params, query) => listPapers(query)));
router.post('/api/papers/query', H(async (req) => listPapers(await parseRequest(req))));
const fullPaper = (id) => { const raw = q1(`SELECT ${PAPER_COLS}, pdf_path, tex_path FROM papers WHERE id=?`, id); if (!raw) return null; const p = rowToPaper(raw); p.has_pdf = !!raw.pdf_path && fs.existsSync(raw.pdf_path); p.has_tex = !!raw.tex_path && fs.existsSync(raw.tex_path); return p; };
router.get('/api/papers/:id', H((req, res, params) => {
  const p = fullPaper(params.id); need(p, '论文不存在', 404);
  const runs = q('SELECT * FROM runs WHERE paper_id=? ORDER BY created_at DESC LIMIT 5', p.id).map(runSummary);
  // 只取文档摘要字段（不读 pages/blocks 大数组再 JSON.parse，单篇 doc 最大 9.7MB，R8-P2-14）
  const dr = q1(`SELECT json_extract(doc,'$.sections') sections, json_extract(doc,'$.figures') figures, json_extract(doc,'$.stats') stats,
    json_extract(doc,'$.source') source, json_extract(doc,'$.meta') meta, json_extract(doc,'$.pdf') pdf FROM docs WHERE paper_id=?`, p.id);
  const doc = dr ? { sections: J(dr.sections, []) || [], figures: (J(dr.figures, []) || []).map(f => ({ id: f.id, kind: f.kind, caption: f.caption, page: f.page, sectionTitle: f.sectionTitle })), stats: J(dr.stats, {}) || {}, source: dr.source, meta: J(dr.meta, null), pdf: J(dr.pdf, null) } : null;
  const edges = q('SELECT e.*, a.title ta, b.title tb, a.source sa, b.source sb FROM paper_edges e JOIN papers a ON a.id=e.a JOIN papers b ON b.id=e.b WHERE e.a=? OR e.b=?', p.id, p.id).map(e => ({ id: e.a === p.id ? e.b : e.a, title: e.a === p.id ? e.tb : e.ta, kind: e.kind, weight: e.weight, dir: e.a === p.id ? 'out' : 'in' }));
  const items = q('SELECT * FROM tracker_items WHERE paper_id=?', p.id).map(r => ({ ...r, payload: J(r.payload, {}) }));
  return { paper: p, runs, doc, edges, tracker: items[0] || null, related: relatedOf(p, 8) };
}));
function relatedOf(p, n = 8) {
    const out = []; const seen = new Set([p.id]);
  // 一次 JOIN 取邻居论文，替代逐条边点查（N+1，台账 e616ba）；达到 n 条即提前结束
  const rows = q('SELECT e.kind, e.weight, o.id, o.title, o.source, o.lab, o.field, o.year, o.reading FROM paper_edges e JOIN papers o ON o.id = CASE WHEN e.a=? THEN e.b ELSE e.a END WHERE e.a=? OR e.b=? ORDER BY e.weight DESC', p.id, p.id, p.id);
  for (const o of rows) {
    if (out.length >= n) break;
    if (seen.has(o.id)) continue;
    seen.add(o.id); out.push({ id: o.id, title: o.title, source: o.source, lab: o.lab, field: o.field, year: o.year, kind: o.kind, one_line: J(o.reading, {})?.one_line });
  }
  const words = [...new Set(((p.title || '') + ' ' + (J(p.reading, {})?.one_line || '')).toLowerCase().match(/[a-z][a-z\-]{3,}/g) || [])].slice(0, 8);
  if (words.length && out.length < n) for (const r of q(`SELECT p.id, p.title, p.source, p.lab, p.field, p.year, p.reading FROM papers_fts f JOIN papers p ON p.id=f.paper_id WHERE papers_fts MATCH ? AND p.id<>? LIMIT ?`, words.map(w => `"${w}"`).join(' OR '), p.id, n - out.length)) if (!seen.has(r.id)) { seen.add(r.id); out.push({ id: r.id, title: r.title, source: r.source, lab: r.lab, field: r.field, year: r.year, kind: 'semantic', one_line: J(r.reading, {})?.one_line }); }
  return out.slice(0, n);
}
router.put('/api/papers/:id', H(async (req, res, params) => { need(getPaper(params.id), '论文不存在', 404); return getPaper(updatePaper(params.id, await parseRequest(req)).id); }));
router.delete('/api/papers/:id', H((req, res, params) => { deletePaper(params.id); return { ok: true }; }));
router.get('/api/papers/:id/pdf', H((req, res, params) => { const raw = q1('SELECT pdf_path FROM papers WHERE id=?', params.id); need(raw?.pdf_path && fs.existsSync(raw.pdf_path), '没有 PDF 文件', 404); res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': fs.statSync(raw.pdf_path).size, 'Content-Disposition': 'inline' }); const rs = fs.createReadStream(raw.pdf_path); rs.on('error', () => res.destroy()); res.on('close', () => rs.destroy()); rs.pipe(res); return { __raw: true }; }));
router.get('/api/papers/:id/tex', H((req, res, params) => { const raw = q1('SELECT tex_path, title FROM papers WHERE id=?', params.id); need(raw?.tex_path && fs.existsSync(raw.tex_path), '没有 TeX 源码包', 404); sendFile(res, raw.tex_path, (raw.title || 'source').replace(/[\\/:*?"<>|]+/g, '_') + '.tar.gz', 'application/gzip'); return { __raw: true }; }));
router.get('/api/papers/:id/doc', H((req, res, params, query) => {
  // 按需只取请求字段（SQLite JSON 路径/扫描），不再每次整段读 9.7MB doc 并在 JS 里 parse（R8-P2-14）
  if (query.page) {
    const idx = Math.max(0, Math.floor(+query.page) - 1);
    const row = q1("SELECT json_type(doc,'$.pages') t, json_extract(doc, ?) v FROM docs WHERE paper_id=?", `$.pages[${idx}]`, params.id);
    need(row?.t, '尚未解析文档', 404);
    return { page: +query.page, text: row.v || '' };
  }
  if (query.section) {
    const exists = q1('SELECT 1 x FROM docs WHERE paper_id=?', params.id); need(exists, '尚未解析文档', 404);
    const secRaw = q1("SELECT json_extract(doc,'$.sections') s FROM docs WHERE paper_id=?", params.id)?.s;
    const section = (J(secRaw, []) || []).find(s => s.id === query.section);
    const blocks = q("SELECT json_extract(value,'$') b FROM docs, json_each(docs.doc,'$.blocks') WHERE docs.paper_id=? AND json_extract(value,'$.section')=?", params.id, query.section).map(r => J(r.b, null));
    return { section, blocks };
  }
  const row = q1(`SELECT json_extract(doc,'$.sections') sections, json_extract(doc,'$.figures') figures, json_extract(doc,'$.stats') stats,
    json_extract(doc,'$.source') source, json_array_length(doc,'$.pages') pages FROM docs WHERE paper_id=?`, params.id);
  need(row && row.sections != null, '尚未解析文档', 404);
  return { sections: J(row.sections, []) || [], figures: J(row.figures, []) || [], stats: J(row.stats, {}) || {}, source: row.source, pages: row.pages };
}));
router.get('/api/papers/:id/export', H((req, res, params, query) => { const p = fullPaper(params.id); need(p, '论文不存在', 404); const out = exportPaper(p, query.format || 'md'); sendBuffer(res, out.buf, out.mime, out.name, query.inline === 'md'); return { __raw: true }; }));
// 导出文件落盘：文件名由作者/标题拼成（外部可控），必须 basename + 目录断言。
// 实测 '文献精读_..\..\..\evil_2024_tag.md' 曾可写到 data/ 之外（台账 S-03）。
// R8-P2-10：单篇导出改为内存直接回传（sendBuffer），不再在 data/backups 残留临时文件。
// force: 'model' | 'agent' —— 界面上「手动解读」按钮用，可对任意论文强制指定解读通道
router.post('/api/papers/:id/analyze', H(async (req, res, params) => { need(getPaper(params.id), '论文不存在', 404); const body = await parseRequest(req); return startRun(params.id, { skillId: body.skillId, reread: !!body.reread, trigger: body.trigger || 'manual', force: body.force === 'model' || body.force === 'agent' ? body.force : undefined }); }));
// 全量导出：走窄列（不含 meta/reading/figures）并逐行写出。
// 原先复用 listPapers(size:2000)，而 listPapers 把 size 夹到 200 —— 「导出全部」实际只有 200 条（台账 F-01）。
router.get('/api/papers/export', H(async (req, res, params, query) => {
  const fmt = query.format || 'bibtex';
  const { W, p, order } = paperFilter(query);
  // JSON 导出流式逐批写出（R8-P1-08）：物化列 + 每批 100 行读取、逐行序列化并按背压等待 drain，
  // 避免 2000 篇含 reading ~80MB 一次 stringify + H 包装二次整包序列化。
  if (fmt === 'json') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.write('[');
    let first = true, written = 0;
    const CHUNK = 100;
    while (written < EXPORT_LIMIT && !res.destroyed) {
      const chunkSize = Math.min(CHUNK, EXPORT_LIMIT - written);
      const rows = exportPapers(W, p, order, { withReading: true, limit: chunkSize, offset: written });
      if (!rows.length) break;
      for (const r of rows) {
        const s = JSON.stringify(r);
        const okWrite = res.write((first ? '' : ',') + s);
        if (okWrite === false && typeof res.once === 'function') await new Promise(resolve => { res.once('drain', resolve); res.once('close', resolve); });
        first = false;
      }
      written += rows.length;
      if (rows.length < chunkSize) break;
    }
    res.end(']'); return { __raw: true };
  }
  const rows = exportPapers(W, p, order);
  if (fmt === 'ris') {
    res.writeHead(200, { 'Content-Type': 'application/x-research-info-systems; charset=utf-8', 'Content-Disposition': "attachment; filename*=UTF-8''paperflow.ris" });
    for (const x of rows) res.write(risOne(x));
    res.end(); return { __raw: true };
  }
  if (fmt === 'zotero') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': "attachment; filename*=UTF-8''paperflow-zotero.json" });
    res.write('[');
    let first = true;
    for (const item of zoteroJson(rows)) {
      const okWrite = res.write((first ? '' : ',') + JSON.stringify(item));
      if (okWrite === false && typeof res.once === 'function') await new Promise(resolve => { res.once('drain', resolve); res.once('close', resolve); });
      first = false;
    }
    res.end(']'); return { __raw: true };
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''paperflow-${fmt}.${fmt === 'bibtex' ? 'bib' : 'csv'}` });
  if (fmt === 'bibtex') { rows.forEach((x, i) => res.write((i ? '\n\n' : '') + bibtexOne(x))); res.write('\n'); }
  else { res.write(csvHead()); for (const x of rows) res.write(csvLine(x)); }
  res.end(); return { __raw: true };
}));

// ---------- 分类 ----------
router.get('/api/collections', H(() => q('SELECT c.* FROM collections c ORDER BY c.sort, c.created_at').map(c => ({ ...c, n: q1("SELECT COUNT(*) n FROM papers WHERE collections LIKE ?", `%"${c.id}"%`).n }))));
router.post('/api/collections', H(async (req) => { const b = await parseRequest(req); need(b.name, '分类名称必填'); const id = uid('c_'); run('INSERT INTO collections(id,name,kind,color,icon,description,created_at) VALUES(?,?,?,?,?,?,?)', id, b.name, b.kind || 'manual', b.color || '#6366f1', b.icon || '📁', b.description || '', now()); return q1('SELECT * FROM collections WHERE id=?', id); }));
router.put('/api/collections/:id', H(async (req, res, params) => { const b = (await parseRequest(req)) || {}; need(q1('SELECT id FROM collections WHERE id=?', params.id), '分类不存在', 404); const cols = ['name', 'color', 'icon', 'description', 'sort']; const sets = [], vals = []; for (const k of cols) if (b[k] !== undefined) { sets.push(`${k}=?`); vals.push(b[k]); } if (sets.length) run(`UPDATE collections SET ${sets.join(',')} WHERE id=?`, ...vals, params.id); return q1('SELECT * FROM collections WHERE id=?', params.id); }));
// R8-P2-06：用 SQLite JSON1 原地过滤集合成员，只更新真正含该集合的行且不改 updated_at
// （原先全表读 papers + JS parse + 逐行 UPDATE 并刷新 updated_at，会让 13,913 行向量/缓存全部失效）。
router.delete('/api/collections/:id', H((req, res, params) => { tx(() => { run("UPDATE papers SET collections = (SELECT json_group_array(value) FROM json_each(papers.collections) WHERE value <> ?) WHERE collections LIKE ? AND json_valid(collections)", params.id, `%"${params.id}"%`); run('DELETE FROM collections WHERE id=?', params.id); }); return { ok: true }; }));

// ---------- 导入 ----------
// collections：导入时直接打集合标签。事件台账的材料传 ['inbox','event-materials']，这样它不会被归成「手动导入」，
// 解读路由也会走 Agent 而不是外部 provider。
router.post('/api/import/link', H(async (req, res, params, query) => { const b = await parseRequest(req); return importLink(b.url, { force: query.force === '1', collections: Array.isArray(b.collections) ? b.collections : undefined }); }));
router.post('/api/import/upload', H(async (req) => { const b = await parseRequest(req); need(b.files?.length, '未收到文件'); const f = b.files[0]; return importUpload({ filename: f.filename, data: f.data }, { title: b.fields.title, authors: b.fields.authors, doi: b.fields.doi, venue: b.fields.venue, year: b.fields.year, force: b.fields.force === '1', collections: Array.isArray(b.collections) ? b.collections : undefined }); }));

// ---------- 运行 ----------
// 列表批量摘要：200 行原先逐行 runSummary（每行 `SELECT * FROM nodes` 读 input/output/log 大字段 + 1 次 papers）→ 0.64s（最新 200 条）/ 4.7s（status=done），响应 1.26MB。
// 现在 1 次批量节点查询（lite：key/title/status/model）+ 1 次 papers 查询；`/api/runs/:id` 仍为完整摘要。
router.get('/api/runs', H((req, res, params, query) => {
  const st = query.status ? `WHERE status='${query.status.replace(/[^a-z_]/g, '')}'` : '';
  const rows = q(`SELECT id, paper_id, kind, status, progress, current, created_at, started_at, finished_at, trigger, stats, config FROM runs ${st} ORDER BY created_at DESC LIMIT ?`, Math.min(200, Math.max(1, +query.limit || 50)));
  // 全库各状态总数（列表只取最近 200 条；前端分组/卡片显示「本页 X / 全库 Y」，避免把窗口数当成总量 —— 40 条新运行把 40 条已完成挤出窗口后曾被误读为「回退」）
  const totals = Object.fromEntries(q('SELECT status, COUNT(*) c FROM runs GROUP BY status').map(r => [r.status, r.c]));
  const activeByLane = Object.fromEntries(q("SELECT COALESCE(json_extract(config,'$.lane'),'normal') lane, COUNT(*) c FROM runs WHERE status IN ('queued','running','waiting_agent') GROUP BY 1").map(r => [r.lane, r.c]));
  return { items: runSummaries(rows, { lite: true }), active: activeRunCount(), totals, activeByLane };
}));
router.get('/api/runs/:id', H((req, res, params) => {
  const r = q1('SELECT * FROM runs WHERE id=?', params.id); need(r, '运行不存在', 404);
  const s = runSummary(r); s.config = { ...J(r.config, {}), workflow: undefined };
  s.events = q('SELECT * FROM events WHERE run_id=? ORDER BY id DESC LIMIT 200', r.id).reverse().map(e => ({ ...e, data: J(e.data, {}) }));
  // 节点 input/output 一次批量取（原先每节点 1 次点查 = 18 次/4s 轮询）；log 未在画布中使用，不再读取
  const byKey = Object.fromEntries(q('SELECT key, input, output FROM nodes WHERE run_id=?', r.id).map(x => [x.key, x]));
  s.nodes = s.nodes.map(n => ({ ...n, input: J(byKey[n.key]?.input), output: byKey[n.key]?.output ? J(byKey[n.key].output) : null }));
  return s;
}));
router.get('/api/runs/:id/events', H((req, res, params) => { sseInit(res, 'run:' + params.id); return { __raw: true }; }));
router.post('/api/runs/:id/retry', H(async (req, res, params) => retryRun(params.id, await parseRequest(req))));
router.post('/api/runs/:id/cancel', H((req, res, params) => cancelRun(params.id)));
router.post('/api/runs/:id/skip', H(async (req, res, params) => skipNode(params.id, (await parseRequest(req)).node)));
// 运行中手动切换通道（R5-3）：model ↔ agent，立即生效（waiting_agent 转 model 会交还 pending 任务并续跑）
router.post('/api/runs/:id/route', H(async (req, res, params) => setRunRoute(params.id, (await parseRequest(req)).route)));
router.get('/api/runs/:id/export', H((req, res, params, query) => { const r = q1('SELECT paper_id FROM runs WHERE id=?', params.id); const p = fullPaper(r?.paper_id); need(p?.reading, '运行尚未产出精读内容', 404); const out = exportPaper(p, query.format || 'md'); sendBuffer(res, out.buf, out.mime, out.name); return { __raw: true }; }));

// ---------- Provider / 模型 ----------
router.get('/api/providers', H(() => q('SELECT * FROM providers ORDER BY sort, created_at').map(p => ({ ...cleanProvider(p), models: q('SELECT * FROM models WHERE provider_id=? ORDER BY rowid', p.id).map(m => ({ ...m, effective_tier: m.tier === 'auto' || !m.tier ? inferTier(m.id, m.context_window) : m.tier })) }))));
router.post('/api/providers', H(async (req) => { const b = await parseRequest(req); need(b.name && b.protocol, '名称与协议必填'); const id = uid('pv_'); run('INSERT INTO providers(id,name,protocol,base_url,api_key,enabled,extra,sort,created_at) VALUES(?,?,?,?,?,?,?,?,?)', id, b.name, b.protocol, b.base_url || '', b.api_key || '', b.enabled === false ? 0 : 1, S(b.extra || {}), +b.sort || 0, now()); return cleanProvider(q1('SELECT * FROM providers WHERE id=?', id)); }));
router.put('/api/providers/:id', H(async (req, res, params) => { const b = (await parseRequest(req)) || {}; const cur = q1('SELECT * FROM providers WHERE id=?', params.id); need(cur, 'provider 不存在', 404); const cols = ['name', 'protocol', 'base_url', 'enabled', 'sort']; const sets = [], vals = []; for (const k of cols) if (b[k] !== undefined) { sets.push(`${k}=?`); vals.push(k === 'enabled' ? (b[k] ? 1 : 0) : b[k]); } if (b.api_key !== undefined) { sets.push('api_key=?'); vals.push(b.api_key); } if (b.extra !== undefined) { sets.push('extra=?'); vals.push(S(b.extra)); } if (sets.length) run(`UPDATE providers SET ${sets.join(',')} WHERE id=?`, ...vals, params.id); return cleanProvider(q1('SELECT * FROM providers WHERE id=?', params.id)); }));
router.delete('/api/providers/:id', H((req, res, params) => { run('DELETE FROM models WHERE provider_id=?', params.id); run('DELETE FROM providers WHERE id=?', params.id); return { ok: true }; }));
router.post('/api/providers/:id/fetch-models', H(async (req, res, params) => { const p = q1('SELECT * FROM providers WHERE id=?', params.id); need(p, 'provider 不存在', 404); const list = await listModels(p); const auto = (await parseRequest(req)).auto !== false;
  // 上下文窗口/最大输出改用 provider 自报的值（绝大多数 OpenAI 兼容网关都在 /models 里给 context_length，
  // 部分还给 max_output_length）；缺值时按协议回落到保守默认。已有行只在「仍是旧默认值」时才覆盖，
  // 避免把用户手工改过的数字冲掉。
  const DFLT_CTX = p.protocol === 'anthropic' ? 200000 : 128000; const DFLT_OUT = 6000;
  let added = 0; let filled = 0;
  for (const m of list) {
    const ex = q1('SELECT * FROM models WHERE provider_id=? AND id=?', p.id, m.id);
    const ctx = m.context || DFLT_CTX; const out = m.maxOutput || DFLT_OUT;
    if (!ex) { run('INSERT INTO models(provider_id,id,label,tier,enabled,context_window,max_output) VALUES(?,?,?,?,?,?,?)', p.id, m.id, m.label || m.id, auto ? 'auto' : 'medium', 1, ctx, out); added++; }
    else {
      const keepCtx = ex.context_window === 128000 || ex.context_window === 200000 || !ex.context_window;
      const keepOut = ex.max_output === 6000 || !ex.max_output;
      const nc = keepCtx ? ctx : ex.context_window; const no = keepOut ? out : ex.max_output;
      if (nc !== ex.context_window || no !== ex.max_output) { run('UPDATE models SET context_window=?, max_output=? WHERE provider_id=? AND id=?', nc, no, p.id, m.id); filled++; }
    }
  }
  return { ok: true, total: list.length, added, filled, models: q('SELECT * FROM models WHERE provider_id=? ORDER BY rowid', p.id).map(m => ({ ...m, effective_tier: m.tier === 'auto' || !m.tier ? inferTier(m.id, m.context_window) : m.tier })) }; }));
router.post('/api/providers/:id/test', H(async (req, res, params) => { const p = q1('SELECT * FROM providers WHERE id=?', params.id); need(p, 'provider 不存在', 404); const b = await parseRequest(req); const model = b.model || q1('SELECT id FROM models WHERE provider_id=? AND enabled=1 ORDER BY rowid', p.id)?.id; need(model, '没有可用模型，请先获取模型列表'); const t0 = Date.now(); try { const r = await chat(p, model, { system: 'You are a connectivity probe.', user: 'Reply with exactly: OK', maxTokens: 2000, json: false, temperature: 0 }); return { ok: true, model, ms: Date.now() - t0, reply: r.text.slice(0, 100), tokensIn: r.tokensIn, tokensOut: r.tokensOut, base_url: baseOf(p) }; } catch (e) { return { ok: false, model, ms: Date.now() - t0, error: e.message }; } }));
router.get('/api/models', H(() => ({ chainHigh: chainFor('high').map(x => `${x.provider.name}/${x.model.id}`), chainLow: chainFor('low').map(x => `${x.provider.name}/${x.model.id}`), items: activeModels().map(x => ({ providerId: x.provider.id, provider: x.provider.name, protocol: x.provider.protocol, ...x.model })) })));
router.put('/api/models', H(async (req) => { const b = await parseRequest(req); need(b.providerId && b.id, '缺少模型标识'); const m = q1('SELECT * FROM models WHERE provider_id=? AND id=?', b.providerId, b.id); if (!m) { run('INSERT INTO models(provider_id,id,label,tier,enabled,context_window,max_output) VALUES(?,?,?,?,?,?,?)', b.providerId, b.id, b.label || b.id, b.tier || 'auto', b.enabled === undefined ? 1 : (b.enabled ? 1 : 0), b.context_window || 128000, b.max_output || 6000); } else { const cols = ['label', 'tier', 'enabled', 'context_window', 'max_output']; const sets = [], vals = []; for (const k of cols) if (b[k] !== undefined) { sets.push(`${k}=?`); vals.push(k === 'enabled' ? (b[k] ? 1 : 0) : b[k]); } if (sets.length) run(`UPDATE models SET ${sets.join(',')} WHERE provider_id=? AND id=?`, ...vals, b.providerId, b.id); } return { ok: true }; }));
router.delete('/api/models', H(async (req, res, params, query) => { const b = { ...await parseRequest(req), ...query }; run('DELETE FROM models WHERE provider_id=? AND id=?', b.providerId, b.id); return { ok: true }; }));
// 3.9 万行（8.5MB）原来被扫 4 遍（COUNT/SUM×2、byModel、byDay、recent）≈ 250ms，仪表盘每 15s 轮询。
// 现在：byModel / byDay 走覆盖索引 idx_llm_calls_agg / idx_llm_calls_day，总量由 byModel 结果求和（不再全表 SUM）；8s 内多标签页共享。
const usagePayload = memo(16000, () => {
  const byModel = q('SELECT provider, model, tier, COUNT(*) calls, SUM(tokens_in) tokens_in, SUM(tokens_out) tokens_out, SUM(ok) ok, AVG(ms) avg_ms, COALESCE(SUM(cost),0) cost FROM llm_calls GROUP BY provider, model ORDER BY calls DESC');
  const calls = { c: 0, i: 0, o: 0, ok: 0, cost: 0 };
  for (const r of byModel) { calls.c += r.calls; calls.i += r.tokens_in || 0; calls.o += r.tokens_out || 0; calls.ok += r.ok || 0; calls.cost += r.cost || 0; }
  calls.cost = +calls.cost.toFixed(6);
  const byDay = q("SELECT substr(ts,1,10) d, COUNT(*) calls, SUM(tokens_in+tokens_out) tokens, COALESCE(SUM(cost),0) cost FROM llm_calls GROUP BY d ORDER BY d DESC LIMIT 14");
  const recent = q('SELECT * FROM llm_calls ORDER BY id DESC LIMIT 30');
  return { calls, byModel, byDay, recent, budget: budgetStatus(), pricing: pricingNow() };
});
router.get('/api/usage', H(() => usagePayload()));

// ---------- 混合检索 / RAG 问答（R4-1） ----------
router.get('/api/search', H((req, res, params, query) => search.hybridSearch(query.q, {
  limit: query.limit, mode: query.mode, source: query.source, lab: query.lab, field: query.field, status: query.status, collection: query.collection,
})));
router.post('/api/rag/ask', H(async (req) => {
  const b = (await parseRequest(req)) || {};
  const question = String(b.question || b.q || '').trim();
  need(question, '请提供问题');
  return search.ragAsk(question, { topK: b.topK, useLlm: b.useLlm !== false });
}));
router.post('/api/search/reindex', H(async () => ({ ok: true, changed: await search.syncVectorsAsync(), ...search.searchStats() })));

// ---------- 多源元数据（R4-2）：Crossref / Semantic Scholar / PubMed / DBLP / OpenReview ----------
router.get('/api/metadata/lookup', H(async (req, res, params, query) => {
  const sources = query.sources ? String(query.sources).split(',').map(s => s.trim()).filter(Boolean) : undefined;
  return lookupMetadata({ doi: query.doi, q: query.q, sources, limit: Math.max(1, Math.min(10, +query.limit || 3)) });
}));
// 单篇补全：只用检索到的元数据填补空白字段，不覆盖用户已填写的内容
router.post('/api/papers/:id/enrich', H(async (req, res, params) => {
  const p = getPaper(params.id); need(p, '论文不存在', 404);
  const b = (await parseRequest(req)) || {};
  const sources = Array.isArray(b.sources) ? b.sources : undefined;
  const found = await lookupMetadata({ doi: p.doi, q: p.title, sources, limit: 3 });
  const pick = found.results.find(r => !b.source || r.source === b.source) || null;
  if (!pick) {
    if (found.errors.length) throw new HttpError(502, '元数据源均查询失败：' + found.errors.map(e => `${e.source}: ${e.error}`).join('；'));
    throw new HttpError(404, '未找到匹配的元数据');
  }
  const patch = {}; const filled = [];
  const blank = (v) => v == null || String(v).trim() === '';
  if (blank(p.title) && pick.title) { patch.title = pick.title; filled.push('title'); }
  if (blank(p.abstract) && pick.abstract) { patch.abstract = pick.abstract; filled.push('abstract'); }
  if (blank(p.venue) && pick.venue) { patch.venue = pick.venue; filled.push('venue'); }
  if (blank(p.doi) && pick.doi) { patch.doi = pick.doi; filled.push('doi'); }
  if (blank(p.year) && pick.year) { patch.year = pick.year; filled.push('year'); }
  if (blank(p.published_date) && pick.year) { patch.published_date = `${pick.year}-01-01`; filled.push('published_date'); }
  if (pick.authors?.length && (!p.authors?.length || blank(p.authors[0]))) { patch.authors = pick.authors; filled.push('authors'); }
  if (blank(p.arxiv_id) && pick.arxiv_id) { patch.arxiv_id = pick.arxiv_id; filled.push('arxiv_id'); }
  if (filled.length) updatePaper(p.id, patch);
  return { ok: true, source: pick.source, sourceLabel: pick.sourceLabel, filled, metadata: pick, errors: found.errors, paper: getPaper(p.id) };
}));

// ---------- 提示词 / 技能 ----------
router.get('/api/prompts', H(() => q('SELECT * FROM prompts ORDER BY key')));
router.put('/api/prompts/:key', H(async (req, res, params) => { const b = (await parseRequest(req)) || {}; need(q1('SELECT key FROM prompts WHERE key=?', params.key), '提示词不存在', 404); run('UPDATE prompts SET system=?, user=?, name=COALESCE(?,name), notes=COALESCE(?,notes), updated_at=? WHERE key=?', b.system ?? '', b.user ?? '', b.name, b.notes, now(), params.key); return q1('SELECT * FROM prompts WHERE key=?', params.key); }));
router.get('/api/skills', H(() => q('SELECT id,name,slug,version,description,source,enabled,is_default,length(body) size,updated_at FROM skills ORDER BY is_default DESC, id')));
router.post('/api/skills', H(async (req) => { const b = await parseRequest(req); need(b.body, '请提供技能 Markdown 内容'); const id = b.id || (b.name || 'skill').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || uid('skill-');
  // 内置技能不可被导入覆盖（此前 INSERT OR REPLACE 可顶掉 workbuddy-skill，台账 c175de）
  const old = q1('SELECT id, source FROM skills WHERE id=?', id);
  if (old?.source === 'workbuddy-skill') throw new HttpError(400, '内置技能不可覆盖；如需修改请编辑内置技能内容');
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(b.body); const meta = {}; for (const l of (fm?.[1] || '').split('\n')) { const m = /^(\w+)\s*:\s*"?(.+?)"?\s*$/.exec(l); if (m) meta[m[1]] = m[2]; } run('INSERT OR REPLACE INTO skills(id,name,slug,version,description,source,body,workflow,enabled,is_default,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)', id, b.name || meta.displayName || meta.name || id, meta.slug || id, meta.version || b.version || '1.0.0', b.description || meta.description_zh || meta.description || '', b.source || 'imported', b.body, S(workflowFor({ id, body: b.body })), 1, 0, now()); return { ok: true, id, workflow: workflowFor({ id, body: b.body }).nodes.length }; }));
router.get('/api/skills/:id', H((req, res, params) => { const s = q1('SELECT * FROM skills WHERE id=?', params.id); need(s, '技能不存在', 404); return { ...s, workflow: J(s.workflow, null), blocks: parseBlocks(s.body).map(b => ({ n: b.n, title: b.title, en: b.en, pages: b.pages, personal: b.personal })) }; }));
router.put('/api/skills/:id', H(async (req, res, params) => { const b = await parseRequest(req); const s = q1('SELECT * FROM skills WHERE id=?', params.id); need(s, '技能不存在', 404); const body = b.body ?? s.body; const wf = workflowFor({ id: s.id, body }); run('UPDATE skills SET body=?, name=COALESCE(?,name), description=COALESCE(?,description), enabled=COALESCE(?,enabled), version=COALESCE(?,version), workflow=?, updated_at=? WHERE id=?', body, b.name, b.description, b.enabled === undefined ? null : (b.enabled ? 1 : 0), b.version, S(wf), now(), params.id); return { ok: true, workflow: wf }; }));
router.post('/api/skills/:id/default', H((req, res, params) => { run('UPDATE skills SET is_default=0'); run('UPDATE skills SET is_default=1, enabled=1 WHERE id=?', params.id); return { ok: true }; }));
router.delete('/api/skills/:id', H((req, res, params) => { const s = q1('SELECT * FROM skills WHERE id=?', params.id); need(s, '技能不存在', 404); need(s.source !== 'workbuddy-skill', '内置技能不可删除（可在设置中禁用）', 400); run('DELETE FROM skills WHERE id=?', params.id); return { ok: true }; }));

// ---------- Agent 接管 ----------
router.get('/api/agent/tasks', H((req, res, params, query) => {
  const st = query.status ? `WHERE t.status='${query.status.replace(/[^a-z_]/g, '')}'` : '';
  // 只取元数据列，且**仅 pending 才带 instruction**。instruction/context/result 是超大字段
  // （agent_tasks 表 160MB / 1,989 行，单条 instruction 最大 196KB）；原来的 SELECT t.* 让
  // limit=100 的响应达 6.6MB、耗时 17.6 秒，而设置页 Agent 面板每 5 秒轮询一次 —— 
  // 那 17 秒里整个服务不可用（台账 A2-3）。UI 只对 pending 项显示「查看指令」，故其余行无需该字段。
  const items = q(`SELECT t.id, t.run_id, t.paper_id, t.node_key, t.title, t.est_tokens, t.status, t.created_at, t.done_at, t.reviewer, t.claimed_at,
      CASE WHEN t.status='pending' THEN t.instruction ELSE NULL END AS instruction,
      p.title paper_title, r.status run_status
    FROM agent_tasks t LEFT JOIN papers p ON p.id=t.paper_id LEFT JOIN runs r ON r.id=t.run_id ${st}
    ORDER BY t.created_at ${query.order === 'asc' ? 'ASC' : 'DESC'} LIMIT ${Math.min(500, Math.max(1, +query.limit || 100))}`);
  return { items, pending: q1("SELECT COUNT(*) c FROM agent_tasks WHERE status='pending'").c };
}));
router.get('/api/agent/presence', H(() => agentPresence()));
router.post('/api/agent/presence', H(async (req) => { const b = await parseRequest(req) || {}; return touchAgentPresence({ ttlSec: b.ttlSec ?? b.ttl, source: b.source || 'api' }); }));
router.delete('/api/agent/presence', H(() => clearAgentPresence()));
// Agent 领取 / 提交携带身份（台账 F-13）：query/body 的 agent 或请求头 X-Agent-Id；
// 未提供时服务端为每次领取生成 agent_xxx 并随响应返回 claimed_by，提交时必须带同一身份。
const agentOf = (req, b) => (b && (b.agent || b.agentId)) || req.headers['x-agent-id'] || '';
// 领取任务会写入 claimed_at（有副作用），正门为 POST；GET 仅为兼容旧脚本/探针保留（台账 BL-34 S-5）
const agentNext = H((req, res, params, query) => { touchAgentPresence({ source: 'api:next' }); const t = claimNextAgentTask({ paperIds: String(query.papers || '').split(',').filter(Boolean), agent: query.agent || agentOf(req) }); return t ? { ...t, leaseMs: LEASE_MS } : { task: null, message: '没有待处理的 Agent 任务（其他 Agent 已领取的任务会随租约到期自动重新发放）' }; });
router.post('/api/agent/next', agentNext);
router.get('/api/agent/next', agentNext);
router.get('/api/agent/tasks/:id', H((req, res, params) => { touchAgentPresence({ source: 'api:show' }); const t = q1('SELECT * FROM agent_tasks WHERE id=?', params.id); need(t, '任务不存在', 404); return { ...t, schema: J(t.schema), context: J(t.context) }; }));
router.post('/api/agent/tasks/:id/submit', H(async (req, res, params) => { const b = await parseRequest(req); const text = b.result ?? b.text; const r = await submitAgentTask(params.id, text, b.reviewer || 'agent', { agent: agentOf(req, b) }); touchAgentPresence({ source: 'api:submit' }); const t = q1('SELECT * FROM agent_tasks WHERE id=?', params.id); if (t) { tracker.onAgentTaskSubmitted(t, J(t.result)?.data); emit('agent', 'task', { id: t.id, status: 'done' }); } return r; }));
router.post('/api/agent/tasks/:id/cancel', H((req, res, params) => { run("UPDATE agent_tasks SET status='cancelled' WHERE id=? AND status='pending'", params.id); return { ok: true }; }));
// 交还 provider：只把任务标 handed_over，不续 Agent 会话租约（续约会让 mode 继续停留在 agent，与「交还模型」相反）
router.post('/api/agent/handover', H(async (req) => {
  const b = await parseRequest(req);
  const ids = Array.isArray(b.ids) && b.ids.length ? b.ids.map(String) : q("SELECT id FROM agent_tasks WHERE status='pending'").map(t => t.id);
  // 单条批量 UPDATE（R8-P2-16）：不再逐条 autocommit
  tx(() => {
    if (Array.isArray(b.ids) && b.ids.length) {
      const ph = ids.map(() => '?').join(',');
      run(`UPDATE agent_tasks SET status='handed_over' WHERE status='pending' AND id IN (${ph})`, ...ids);
    } else run("UPDATE agent_tasks SET status='handed_over' WHERE status='pending'");
  });
  return { ok: true, count: ids.length, mode: routerState().mode };
}));
// 清理过期待认领任务（R5-3）：默认按 agent.taskTtlHours（默认 24h）取消/交还旧 pending，并回收无执行器的孤儿等待运行；body {olderThanHours, all:true}
router.post('/api/agent/cleanup', H(async (req) => { const b = (await parseRequest(req)) || {}; return cleanupPendingAgentTasks({ ...b, handoverBound: b.handover === true }); }));
router.get('/api/agent/export', H((req, res, params, query) => { const items = q("SELECT * FROM agent_tasks WHERE status='pending' ORDER BY created_at").map(t => ({ id: t.id, node: t.node_key, title: t.title, instruction: t.instruction })); res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Content-Disposition': `attachment; filename="paperflow-agent-tasks.ndjson"` }); res.end(items.map(i => JSON.stringify(i)).join('\n')); return { __raw: true }; }));

// ---------- 追踪器 ----------
router.get('/api/tracker/overview', H(() => tracker.trackerOverview()));
router.get('/api/tracker/events', H((req, res) => { sseInit(res, 'tracker'); return { __raw: true }; }));
// 长任务路由后台化（R8-P2-17）：立即返回 started，前端/SSE 靠 overview 轮询与 SSE 感知状态；避免 HTTP 请求挂到扫描结束
// （scan 在扫描进行中重复触发时 runScan 自身单飞返回 skipped）。
router.post('/api/tracker/scan', H(() => {
  tracker.runScan({ manual: true }).catch(e => console.error('[tracker] scan', e.message));
  return { started: true, state: tracker.trackerState() };
}));
router.post('/api/tracker/backfill', H(async (req) => { tracker.runBackfill(await parseRequest(req)).catch(() => {}); return { started: true, state: tracker.trackerState() }; }));
router.get('/api/tracker/items', H((req, res, params, query) => {
  const where = ['1=1']; const p = [];
  for (const k of ['status', 'lab', 'kind', 'field']) if (query[k]) { where.push(`t.${k}=?`); p.push(query[k]); }
  if (query.reason) { where.push('t.reason LIKE ?'); p.push(`%${query.reason}%`); }
  if (query.major) where.push('t.breakthrough_level>=2');
  if (query.min_level) { where.push('t.breakthrough_level>=?'); p.push(+query.min_level); }
  if (query.since) { where.push('t.event_date>=?'); p.push(query.since); }
  if (query.q) { where.push('(t.payload LIKE ? OR p.title LIKE ?)'); p.push(`%${query.q}%`, `%${query.q}%`); }
  if (query.kind !== 'hub') where.push("t.kind<>'hub'");   // 集合仓库条目有独立标签页；时间线默认只看机构署名论文（选了「集合仓库」类型才显示）
  const W = where.join(' AND '); const page = Math.max(1, +query.page || 1); const size = Math.min(200, Math.max(1, +query.size || 40));
  const total = q1(`SELECT COUNT(*) c FROM tracker_items t LEFT JOIN papers p ON p.id=t.paper_id WHERE ${W}`, ...p).c;
  // 只取物化列 p.one_line / p.importance（原先 SELECT p.reading 把 40 篇的 80KB reading JSON 整段读出并在 JS 里 parse 3 次）
  const items = q(`SELECT t.*, p.title paper_title, p.arxiv_id, p.doi p_doi, p.status p_status, p.published_date, p.year, p.abstract, p.lab p_lab, p.one_line r_one_line, p.importance r_importance FROM tracker_items t LEFT JOIN papers p ON p.id=t.paper_id WHERE ${W} ORDER BY ${query.sort === 'date' ? 't.event_date DESC' : 't.breakthrough_level DESC, t.event_date DESC'} LIMIT ? OFFSET ?`, ...p, size, (page - 1) * size).map(r => ({ ...r, payload: J(r.payload, {}), reading: (r.r_one_line || r.r_importance) ? { one_line: r.r_one_line, quick: null, importance: r.r_importance } : null, r_one_line: undefined, r_importance: undefined }));
  return { items, total, page, size };
}));
router.put('/api/tracker/items/:id', H(async (req, res, params) => { const b = await parseRequest(req); const it = q1('SELECT * FROM tracker_items WHERE id=?', params.id); need(it, '条目不存在', 404); const cols = { status: 1, lab: 1, field: 1, breakthrough_level: 1, is_solved: 1, reason: 1 }; const sets = [], vals = []; for (const k of Object.keys(b)) if (cols[k]) { sets.push(`${k}=?`); vals.push(b[k]); } if (sets.length) run(`UPDATE tracker_items SET ${sets.join(',')} WHERE id=?`, ...vals, params.id); if (b.status && it.paper_id) run('UPDATE papers SET tracker_status=? WHERE id=?', b.status, it.paper_id); tracker.invalidateOverview(); if (b.status !== undefined || b.lab !== undefined) tracker.scheduleBursts(); return { ok: true }; }));
router.post('/api/tracker/items/:id/verify', H(async (req, res, params) => { const it = q1('SELECT paper_id FROM tracker_items WHERE id=?', params.id); need(it?.paper_id, '条目没有论文记录', 404); const r = await verifyCandidate(it.paper_id); tracker.invalidateOverview(); return r; }));
router.post('/api/tracker/judge', H(async (req) => { const b = await parseRequest(req); let ids = b.ids || []; if (!ids.length) ids = q("SELECT id FROM tracker_items WHERE kind='paper' AND status='needs_review' ORDER BY event_date DESC LIMIT ?", Math.max(1, Math.min(300, +b.limit || 40))).map(r => r.id); return tracker.judgeItems(ids); }));
router.post('/api/tracker/rescore', H(() => tracker.rescoreLevels()));
// 集合仓库（AI 攻克开放难题）：GET = 总览 + 列表；POST = 立即重扫
router.get('/api/tracker/hubs', H((req, res, params, query) => ({ ...hub.hubOverview(), ...hub.listHubItems(query) })));
router.post('/api/tracker/hubs/scan', H(async (req) => {
  const b = (await parseRequest(req)) || {};
  hub.scanHubs({ ids: b.ids }).then(() => { tracker.invalidateOverview(); emit('tracker', 'state', tracker.trackerState()); })
    .catch(e => { console.error('[tracker] hubs scan', e.message); try { emit('tracker', 'error', { msg: e.message }); } catch {} });
  return { started: true, scanning: true };
}));
const scanEventsSafe = async (b) => events.scanArxivAiMention({ since: b.since || undefined, until: b.until || undefined });
// 事件台账：以「事件」为单位跟踪 AI 攻克开放难题（定位 → 核查 → 关联）
router.get('/api/tracker/event-ledger', H((req, res, params, query) => events.listEvents(query)));
// README 列的 POST /api/tracker/event-ledger 此前缺失（台账 F-25），补为与 POST /api/tracker/events 等价的新建/更新入口
router.post('/api/tracker/event-ledger', H(async (req) => events.saveEvent(await parseRequest(req))));
router.post('/api/tracker/events', H(async (req) => events.saveEvent(await parseRequest(req))));
router.put('/api/tracker/events/:id', H(async (req, res, params) => events.saveEvent({ id: params.id, ...(await parseRequest(req)) })));
router.delete('/api/tracker/events/:id', H((req, res, params) => { events.deleteEvent(params.id); return { ok: true }; }));
router.post('/api/tracker/events/:id/verify', H((req, res, params) => events.verifyTask(params.id)));
router.post('/api/tracker/events/scan', H(async (req) => {
  const b = (await parseRequest(req)) || {};
  scanEventsSafe(b).then(() => { tracker.invalidateOverview(); emit('tracker', 'scan', { source: 'events-scan' }); })
    .catch(e => { console.error('[tracker] events scan', e.message); try { emit('tracker', 'error', { msg: e.message }); } catch {} });
  return { started: true };
}));
router.post('/api/tracker/deep-read', H(async (req) => { const b = await parseRequest(req); const force = b.force === 'model' || b.force === 'agent' ? b.force : undefined; const out = []; for (const id of b.ids || []) { try { out.push({ id, ...startRun(id, { trigger: 'tracker-manual', force }) }); } catch (e) { out.push({ id, error: e.message }); } } tracker.invalidateOverview(); return { started: out }; }));
// 速读队列：手动触发一轮（每日自动由调度器 tick 调用 pumpDigest；此处用于排障与立即补批）
router.post('/api/tracker/digest', H(async () => { const r = await tracker.pumpDigest(); tracker.invalidateOverview(); return r; }));
router.get('/api/tracker/repos', H((req, res, params, query) => { const w = query.org ? "WHERE org=?" : ''; const p = query.org ? [query.org] : []; return { items: q(`SELECT * FROM github_repos ${w} ORDER BY pushed_at DESC LIMIT 120`, ...p), orgs: [...new Set(q('SELECT org FROM github_repos').map(r => r.org))] }; }));
// 覆盖审计每次载入 1.29 万条 tracker_items 并逐行 JSON.parse（warm ~150ms，HTTP 0.4–1.3s），追踪页每 15s 轮询一次（不管当前在哪个 Tab）。
// 20s 缓存 + 前端降频后，同一窗口内多标签页共享一份结果。
const auditPayload = memo(32000, () => {
  const all = q("SELECT * FROM tracker_items WHERE kind='paper'").map(r => ({ ...r, payload: J(r.payload, {}) }));
  const single = new Map(); const bySource = {}; const byReason = {};
  for (const it of all) { const s = it.payload.sources || [it.payload.source]; for (const x of s) bySource[x] = (bySource[x] || 0) + 1; byReason[it.status + ':' + it.reason] = (byReason[it.status + ':' + it.reason] || 0) + 1; if (s.length === 1) single.set(s[0], (single.get(s[0]) || 0) + 1); }
  return { total: all.length, bySource, singleSource: Object.fromEntries(single), byReason: Object.fromEntries(Object.entries(byReason).sort((a, b) => b[1] - a[1]).slice(0, 20)), multiSource: all.filter(it => (it.payload.sources || []).length > 1).length,
    late: q("SELECT t.*, p.title FROM tracker_items t LEFT JOIN papers p ON p.id=t.paper_id WHERE t.late=1 AND t.kind='paper' ORDER BY t.event_date DESC LIMIT 60"),
    byDay: q("SELECT event_date d, lab, COUNT(*) n FROM tracker_items WHERE kind='paper' GROUP BY event_date, lab ORDER BY event_date"),
    oa: q1("SELECT * FROM tracker_sources WHERE id='openalex'"), sources: q('SELECT * FROM tracker_sources ORDER BY id').map(r => ({ ...r, stats: J(r.stats, {}), cursor: J(r.cursor, {}) })) };
});
router.get('/api/tracker/audit', H(() => auditPayload()));

// ---------- 图谱 ----------
// 响应缓存（10s）：图谱页切筛选/切路由/多标签页会重复请求同一组参数，命中直接返回上次结果（X-Graph-Cache: hit/miss）。
// 边瘦身：默认每节点每类（semantic/related/cite/tag/burst）只保留权重最高的 4 条（topk 可调，topk=0 返回全量），
// 实测 600 节点场景边数 ~11k → ~2.5k、响应 ~1.1MB → ~250KB；按类型分别保留，五类边开关都仍有图可看。
const GRAPH_MEMO_TTL = 10000;
const graphMemo = new Map();
router.get('/api/graph', H((req, res, params, query) => {
  const topkRaw = query.topk === undefined || query.topk === '' ? 4 : +query.topk;
  const topk = Number.isFinite(topkRaw) ? Math.max(0, Math.min(20, Math.floor(topkRaw))) : 4;
  const cacheKey = [query.source || '', query.lab || '', query.field || '', query.q || '', query.limit || '', topk].join('\u0001');
  const hit = graphMemo.get(cacheKey);
  if (hit && Date.now() - hit.at < GRAPH_MEMO_TTL) { res.setHeader('X-Graph-Cache', 'hit'); return hit.val; }
  const where = ['1=1']; const p = [];
  for (const k of ['source', 'lab', 'field']) if (query[k]) { where.push(k === 'lab' ? 'LOWER(lab)=LOWER(?)' : `${k}=?`); p.push(query[k]); }
  if (query.q) { where.push('(title LIKE ? OR id IN (SELECT paper_id FROM papers_fts WHERE papers_fts MATCH ?))'); p.push(`%${query.q}%`, `"${String(query.q).replace(/["*]/g, ' ')}"*`); }
  const limit = Math.min(600, Math.max(1, +query.limit || 260));
  // 只取图谱需要的标量：原先 SELECT PAPER_COLS 把 600 篇的 reading / meta 大 JSON 全读出来再 JSON.parse，实测 1.0–1.3s。
  // importance 用物化列返回，排序列仍是 idx_papers_importance 的表达式；tags / openalex / referenced 在 SQL 里摘出（600 行 ~25ms）。
  const rows = q(`SELECT id, title, title_zh, source, lab, field, year, status, tags, arxiv_id, COALESCE(importance,0) importance, one_line, json_extract(meta,'$.openalex') openalex, json_extract(meta,'$.referenced') refs FROM papers WHERE ${where.join(' AND ')} ORDER BY COALESCE(json_extract(reading,'$.importance'),0) DESC, published_date DESC LIMIT ?`, ...p, limit);
  const papers = rows.map(r => ({ ...r, tags: J(r.tags, []) || [], importance: r.importance || 1, openalex: r.openalex || null, referenced: J(r.refs, []) || [] }));
  const ids = new Set(papers.map(x => x.id)); const nodes = papers.map(x => ({ id: x.id, title: x.title_zh && x.title_zh.length < x.title.length ? x.title_zh : x.title, en: x.title, source: x.source, lab: x.lab, field: x.field, year: x.year, status: x.status, importance: x.importance, tags: x.tags.slice(0, 4), arxiv: x.arxiv_id }));
  const edges = []; const seen = new Set(); const key = (a, b) => [a, b].sort().join('~');
  // 只查与当前节点集相关的边（a IN ids 再校验 b ∈ ids），不再每次扫描整张 paper_edges（台账 820385）
  const idArr = [...ids];
  if (idArr.length) for (const e of q(`SELECT * FROM paper_edges WHERE a IN (${idArr.map(() => '?').join(',')})`, ...idArr)) if (ids.has(e.a) && ids.has(e.b) && !seen.has(key(e.a, e.b))) { seen.add(key(e.a, e.b)); edges.push({ a: e.a, b: e.b, kind: e.kind, weight: e.weight }); }
  const byOa = {}; for (const x of papers) { if (x.openalex) byOa[x.openalex] = x.id; }
  for (const x of papers) for (const r of x.referenced) if (byOa[r] && byOa[r] !== x.id && !seen.has(key(x.id, byOa[r]))) { seen.add(key(x.id, byOa[r])); edges.push({ a: x.id, b: byOa[r], kind: 'cite', weight: 1 }); }
  // 共享标签：按标签建索引，避免 O(n²) 两两比较，支持更多节点
  const tagIdx = {}; for (const x of papers) for (const t of x.tags || []) (tagIdx[t] = tagIdx[t] || []).push(x.id);
  for (const list of Object.values(tagIdx)) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { if (!seen.has(key(list[i], list[j]))) { seen.add(key(list[i], list[j])); edges.push({ a: list[i], b: list[j], kind: 'tag', weight: 1 / 3 }); } }
  // 同期交卷：追踪器识别出的「同一时间窗多实验室同时发布」，同一 burst 内按链相连（避免团状密集连线）
  for (const b of q('SELECT paper_ids, score FROM bursts')) { const ids2 = (J(b.paper_ids, []) || []).filter(id => ids.has(id)); for (let i = 1; i < ids2.length; i++) { if (!seen.has(key(ids2[i - 1], ids2[i]))) { seen.add(key(ids2[i - 1], ids2[i])); edges.push({ a: ids2[i - 1], b: ids2[i], kind: 'burst', weight: Math.max(1, Math.min(3, b.score || 1)) }); } } }
  // 每节点每类保留权重最高的 topk 条边（并集；topk=0 返回全量）
  let outEdges = edges;
  if (topk > 0 && edges.length) {
    const inc = new Map();
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i];
      let la = inc.get(e.a + '\u0000' + e.kind); if (!la) inc.set(e.a + '\u0000' + e.kind, la = []); la.push(e);
      let lb = inc.get(e.b + '\u0000' + e.kind); if (!lb) inc.set(e.b + '\u0000' + e.kind, lb = []); lb.push(e);
    }
    const pick = new Set();
    for (const list of inc.values()) {
      if (list.length > topk) list.sort((x, y) => (y.weight || 0) - (x.weight || 0));
      const m = Math.min(topk, list.length);
      for (let i = 0; i < m; i++) pick.add(list[i]);
    }
    outEdges = [...pick];
  }
  const val = { nodes, edges: outEdges, total: q1(`SELECT COUNT(*) c FROM papers WHERE ${where.join(' AND ')}`, ...p).c, edgesTotal: edges.length, topk };
  const now = Date.now();
  if (graphMemo.size >= 32) for (const [k, v] of graphMemo) if (now - v.at >= GRAPH_MEMO_TTL) graphMemo.delete(k);
  if (graphMemo.size >= 64) graphMemo.delete(graphMemo.keys().next().value);
  graphMemo.set(cacheKey, { at: now, val });
  res.setHeader('X-Graph-Cache', 'miss');
  return val;
}));

// ---------- 统计 ----------
// 5s→16s 缓存：与仪表盘 12s / 设置页 15s 轮询对齐（R8-P1-04），写操作走 table 级失效或下次自然刷新
// 附件目录大小单独 120s 缓存（每次统计 1,610 文件 readdir+stat 72–85ms），保持 number 类型
const pdfsSizeMB = memo(120000, () => { try { const dir = path.join(DATA_DIR, 'pdfs'); let bytes = 0; for (const f of fs.readdirSync(dir)) { try { const s = fs.statSync(path.join(dir, f)); if (s.isFile()) bytes += s.size; } catch { /* 单个附件 stat 失败不影响汇总 */ } } return +(bytes / 1048576).toFixed(2); } catch { return 0; } });
const statsPayload = memo(16000, () => {
  const c = (sql, ...a) => q1(sql, ...a)?.c || 0;
  const by = (sql, ...a) => q(sql, ...a);
  // 只取 3 个分数（idx_papers_scores 覆盖索引）：原先 SELECT reading 要读出 61 行的大 JSON（实测 3.3s）
  const scores = q("SELECT json_extract(reading,'$.innovation') innovation, json_extract(reading,'$.reproducibility.overall') repro, json_extract(reading,'$.importance') importance FROM papers WHERE reading IS NOT NULL");
  const months = by(`SELECT substr(COALESCE(published_date, created_at),1,7) m, source, COUNT(*) n FROM papers GROUP BY m, source ORDER BY m DESC LIMIT 24`);
  const bucket = {}; for (const r of months) { bucket[r.m] = bucket[r.m] || { m: r.m, manual: 0, tracker: 0 }; bucket[r.m][r.source === 'tracker' ? 'tracker' : 'manual'] = r.n; }
  const dist = (arr, f) => arr.reduce((m, x) => { const k = f(x); if (k) m[k] = (m[k] || 0) + 1; return m; }, {});
  const t = tracker.trackerOverview();
  const dbPath = DATA_DIR + '/paperflow.sqlite';
  // 附件目录实际占用（MB）：此前写成 COUNT(*) * 0 恒为 0（台账 ee7673）；单独长缓存避免每次 stats 扫目录
  const pdfsMB = pdfsSizeMB();
  return {
    papers: { total: c('SELECT COUNT(*) c FROM papers'), manual: c("SELECT COUNT(*) c FROM papers WHERE source='manual'"), tracker: c("SELECT COUNT(*) c FROM papers WHERE source='tracker'"), read: c("SELECT COUNT(*) c FROM papers WHERE status='read'"), reading: c("SELECT COUNT(*) c FROM papers WHERE status IN ('queued','reading')"), withPdf: c('SELECT COUNT(*) c FROM papers WHERE pdf_path IS NOT NULL') },
    byField: by('SELECT field k, COUNT(*) n FROM papers WHERE field IS NOT NULL GROUP BY field'), byLab: by('SELECT lab k, COUNT(*) n FROM papers WHERE lab IS NOT NULL GROUP BY lab'), byStatus: by('SELECT status k, COUNT(*) n FROM papers GROUP BY status'),
    bySource: by('SELECT source k, COUNT(*) n FROM papers GROUP BY source'), byType: by("SELECT research_type k, COUNT(*) n FROM papers WHERE research_type IS NOT NULL GROUP BY research_type"),
    byMonth: Object.values(bucket).sort((a, b) => a.m.localeCompare(b.m)).slice(-12),
    runs: { byStatus: by('SELECT status k, COUNT(*) n FROM runs GROUP BY status'), total: c('SELECT COUNT(*) c FROM runs'), avgMs: q1('SELECT AVG((julianday(finished_at)-julianday(started_at))*86400000) v FROM runs WHERE status=?', 'done').v },
    scores: { innovation: dist(scores, r => r.innovation), reproducibility: dist(scores, r => r.repro), importance: dist(scores, r => r.importance) },
    tags: by("SELECT value t, COUNT(*) n FROM papers, json_each(papers.tags) GROUP BY value ORDER BY n DESC LIMIT 18"),
    // 原写法 `(SELECT COUNT(*) ... LIKE ?) n` 绑定的是 '%""%'（恒为 0 或全表扫描），随后又被 map 里的真实计数覆盖 —— 白扫一遍
    collections: by('SELECT id, name, kind FROM collections ORDER BY sort').map(x => ({ ...x, n: c('SELECT COUNT(*) c FROM papers WHERE collections LIKE ?', `%"${x.id}"%`) })),
    agent: { pending: c("SELECT COUNT(*) c FROM agent_tasks WHERE status='pending'"), done: c("SELECT COUNT(*) c FROM agent_tasks WHERE status='done'"), waitingRuns: c("SELECT COUNT(*) c FROM runs WHERE status='waiting_agent'") },
    llm: (() => { const rows = by('SELECT provider, model, COUNT(*) calls, SUM(tokens_in) ti, SUM(tokens_out) to_, SUM(tokens_in+tokens_out) tokens, COALESCE(SUM(cost),0) cost FROM llm_calls GROUP BY provider, model ORDER BY calls DESC'); const t = { calls: 0, tokensIn: 0, tokensOut: 0, cost: 0 }; for (const r of rows) { t.calls += r.calls; t.tokensIn += r.ti || 0; t.tokensOut += r.to_ || 0; t.cost += r.cost || 0; } t.cost = +t.cost.toFixed(6); return { ...t, byModel: rows.slice(0, 12).map(r => ({ provider: r.provider, model: r.model, calls: r.calls, tokens: r.tokens, cost: +r.cost.toFixed(6) })) }; })(),
    tracker: { counts: t.counts, byLab: t.byLab, byField: t.byField, byDay: t.byDay, bursts: t.bursts.slice(0, 4), mode: t.mode, scanning: t.scanning, backfilled: !!t.backfilled, lastScanAt: t.lastScanAt, sources: t.sources },
    activity: q("SELECT e.ts, e.type, e.data, r.paper_id, p.title FROM events e JOIN runs r ON r.id=e.run_id JOIN papers p ON p.id=r.paper_id WHERE e.type IN ('log','agent','error') ORDER BY e.id DESC LIMIT 14").map(e => ({ ...e, data: J(e.data, {}) })),
    storage: { dbMB: +((fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0) / 1048576).toFixed(2), pdfsMB, docs: c('SELECT COUNT(*) c FROM docs') },
    router: routerState(),
  };
});
router.get('/api/stats', H(() => statsPayload()));

// ---------- MathUniverse 展示同步（R5-4，DB 单源 → /math-universe/main.html + materials） ----------
router.get('/api/mathuniverse/status', H(() => mathStatus()));
// body {force:true} 强制重写 main.html 与全部材料页；默认增量（无变化不写盘）
router.post('/api/mathuniverse/sync', H(async (req) => { const b = (await parseRequest(req)) || {}; return syncMathUniverse({ manual: true, force: b.force === true }); }));

// 全库备份：独立进程打包（VACUUM INTO 快照 + 全部业务表 + 脱敏 + 附件），主进程只流式回传文件，
// 不再同步压缩阻塞事件循环（台账 F-19）。
const BACKUP_WORKER = fileURLToPath(new URL('./export/backup-worker.mjs', import.meta.url));
function runBackupWorker(outFile) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BACKUP_WORKER, outFile], { stdio: ['ignore', 'ignore', 'pipe'], env: process.env });
    let err = '';
    child.stderr.on('data', (d) => { if (err.length < 8000) err += d; });
    child.on('error', reject);
    child.on('exit', (code) => { if (code === 0) resolve(); else reject(new Error(`备份打包失败（exit ${code}）：${err.trim().slice(-600)}`)); });
  });
}
let backupInFlight = false;
router.get('/api/backup', H(async (req, res) => {
  if (backupInFlight) throw new HttpError(409, '已有备份任务在进行中，请稍后重试');
  backupInFlight = true;
  const name = `paperflow-backup-${now().slice(0, 10)}.zip`;
  const tmp = path.join(DATA_DIR, 'backups', `.backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.zip`);
  let released = false;
  const release = () => { if (!released) { released = true; backupInFlight = false; } };
  const cleanup = () => { try { fs.unlinkSync(tmp); } catch {} release(); };
  try {
    await runBackupWorker(tmp);
    const st = fs.statSync(tmp);
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
    const rs = fs.createReadStream(tmp);
    rs.on('error', () => { cleanup(); try { res.destroy(); } catch {} });
    res.on('close', cleanup);
    rs.pipe(res);
  } catch (e) { cleanup(); throw e; }
  return { __raw: true };
}));

export { router, runSummary };
