// 事件台账（Event ledger）：以「事件」而不是「论文 / 仓库」为单位跟踪「AI 攻克开放难题」。
// 动机：集合仓库通道（hub.mjs）只覆盖三家官方集中发布的仓库；但同一类事件的发布形态很多——
//   · 研究者个人网站 / 博客（Alpöge × Claude 的黎曼猜想 Lean 代码挂在 alpo.ge）
//   · 机构官网公告 + 独立 GitHub 仓库（OpenAI 的 Navier–Stokes、Yang–Mills）
//   · 数学家 / 物理学家借助工具写的 arXiv 预印本（Norin–Steiner × GPT-6 Astra、Aiger 等 × Gemini 4 Carbon）
//   · 其他团队仓库（Google Research 的 Cogentic 六篇）
// 所以策略是「先定位事件，再核查确认」：
//   1) 自动定位：arXiv「AI 署名」检索（摘要同时提到 Lean / 形式化与具体模型）→ 候选（stage=candidate）
//   2) 核查确认：Agent 任务（联网检索一手来源）或人工编辑 → stage=verified，记录主导方 / AI / 验证状态 / 剩余缺口 / 来源
//   3) 关联：用正则在集合仓库条目与论文库里自动挂相关材料，供精读
// 口径与 hub 一致：事件里的「已解决」是被核查对象的声称；verification 字段只描述「核验到了哪一步」。
import crypto from 'node:crypto';
import { q, q1, run, J, S, now, getSetting, setSetting } from '../db.mjs';
import { emit } from '../http.mjs';
import { routeFor, createAgentTask } from '../llm/index.mjs';
import { scheduleMathSync } from '../mathuniverse.mjs';
import { arxivQuery } from './sources.mjs';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export const VERIFY = { certified: '社区认证', lean: '有 Lean 核验', review: '专家审读中', preprint: '预印本未评审', unverified: '未验证', retracted: '部分撤回' };
export const CHANNEL = { hub: '集合仓库', personal: '个人发布', website: '机构官网', repo: 'GitHub 仓库', arxiv: 'arXiv' };
export const STAGE = { verified: '已核查', seed: '待核查', candidate: '候选', dismissed: '已忽略' };

run(`CREATE TABLE IF NOT EXISTS tracker_events (
  id TEXT PRIMARY KEY, stage TEXT NOT NULL DEFAULT 'seed', sort INTEGER NOT NULL DEFAULT 1000,
  problem TEXT NOT NULL, lead TEXT, ai TEXT, date TEXT, status TEXT, gap TEXT,
  verification TEXT, channel TEXT, sources TEXT, paper_ids TEXT, auto_ids TEXT, match TEXT,
  notes TEXT, checked_at TEXT, payload TEXT, created_at TEXT, updated_at TEXT)`);
// 里程碑（进展以天计，按时间轴呈现）：[{date, label, kind}]，kind ∈ claim 主张 / verify 机器核验 / review 评审与社区 / readable 可读材料 / retract 撤回更正 / dispute 争议
if (!q('PRAGMA table_info(tracker_events)').some(c => c.name === 'milestones')) run('ALTER TABLE tracker_events ADD COLUMN milestones TEXT');

const COLS = ['stage', 'problem', 'lead', 'ai', 'date', 'status', 'gap', 'verification', 'channel', 'sources', 'paper_ids', 'match', 'notes', 'sort', 'milestones'];
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 12);
const mapRow = (r) => r && ({ ...r, sources: J(r.sources, []), paper_ids: J(r.paper_ids, []), auto_ids: J(r.auto_ids, []), payload: J(r.payload, {}), milestones: J(r.milestones, []) });

// 来源 URL 协议白名单（台账 BL-34 S-7）：只允许 http/https，拒绝 javascript:/data: 等进入前端 href / window.open
const cleanUrl = (u) => { try { const x = new URL(String(u || '').trim()); return (x.protocol === 'http:' || x.protocol === 'https:') ? x.toString() : null; } catch { return null; } };
const cleanSources = (arr) => (Array.isArray(arr) ? arr : []).map(s => {
  if (!s || typeof s !== 'object') return null;
  const url = cleanUrl(s.url); if (!url) return null;
  return { label: String(s.label || url).slice(0, 120), url, kind: ['primary', 'verification', 'secondary'].includes(s.kind) ? s.kind : 'secondary' };
}).filter(Boolean);

// ---------- 读写 ----------
export function saveEvent(patch) {
  patch = patch && typeof patch === 'object' ? patch : {};
  // 先按确定 id 查既有事件再决定 INSERT/UPDATE：同一 problem/date 重复提交（如两次 POST /api/tracker/events）
  // 此前因未带 patch.id 查不到旧行而重复 INSERT 撞 UNIQUE；按确定 id upsert 与 seedEvents/scan 的去重口径一致（R3-3）
  const id = patch.id || 'ev_' + hash(patch.problem + '|' + (patch.date || ''));
  const cur = q1('SELECT * FROM tracker_events WHERE id=?', id);
  const clean = {};
  for (const k of COLS) if (patch[k] !== undefined) clean[k] = k === 'sources' ? S(cleanSources(patch[k])) : (k === 'paper_ids' || k === 'milestones') ? S(patch[k] || []) : (k === 'sort' ? +patch[k] : patch[k]);
  if (!cur) { clean.id = id; clean.created_at = now(); clean.problem ||= '(未命名事件)'; if (clean.sort === undefined) clean.sort = 1000; }
  if (patch.payload !== undefined) clean.payload = S(patch.payload);
  if (patch.checked_at !== undefined) clean.checked_at = patch.checked_at;
  if (cur) { const sets = Object.keys(clean).map(k => `${k}=?`); if (!sets.length) return mapRow(q1('SELECT * FROM tracker_events WHERE id=?', id)); run(`UPDATE tracker_events SET ${sets.join(',')}, updated_at=? WHERE id=?`, ...Object.values(clean), now(), id); }
  else { const keys = Object.keys(clean); run(`INSERT INTO tracker_events(${keys.join(',')}) VALUES(${keys.map(() => '?').join(',')})`, ...keys.map(k => clean[k])); }
  const ev = mapRow(q1('SELECT * FROM tracker_events WHERE id=?', id));
  if (ev.stage !== 'dismissed') scheduleAutoLink(ev);
  invalidateEventsCache();
  if (ev.stage !== 'candidate') scheduleMathSync();
  return mapRow(q1('SELECT * FROM tracker_events WHERE id=?', id));
}
export function deleteEvent(id) { run('DELETE FROM tracker_events WHERE id=?', id); invalidateEventsCache(); scheduleMathSync(); }
export const getEvent = (id) => mapRow(q1('SELECT * FROM tracker_events WHERE id=?', id));

// ---------- 自动关联：按正则在集合仓库条目 + 论文库里找相关材料 ----------
// R8-P1-03：同步保存路径不再扫 833 hub + 329 篇已读论文（实测 0.36–0.55s）；改为去抖合并后台执行，
// 候选摘要在进程内缓存 60s（论文库 329 篇回表是主要耗时），批量更新后显式失效列表缓存。
let _linkCand = { at: 0, hubs: null, papers: null };
let _autoTimer = null; const _autoPending = new Map();
function linkCandidates() {
  if (Date.now() - _linkCand.at < 60000 && _linkCand.hubs && _linkCand.papers) return _linkCand;
  _linkCand = {
    at: Date.now(),
    hubs: q("SELECT t.paper_id id, COALESCE(p.title,'') title, json_extract(t.payload,'$.family.title') ftitle FROM tracker_items t LEFT JOIN papers p ON p.id=t.paper_id WHERE t.kind='hub'"),
    papers: q("SELECT p.id, p.title, COALESCE(p.abstract,'') abstract FROM papers p WHERE p.status IN ('read','done','reading') AND COALESCE(p.import_type,'')<>'hub'"),
  };
  return _linkCand;
}
export function autoLink(ev) {
  let re; try { re = ev.match ? new RegExp(ev.match, 'i') : null; } catch { re = null; }
  const ids = [];
  if (re) {
    const cand = linkCandidates();
    for (const r of cand.hubs) if (re.test(r.title) || re.test(r.ftitle || '')) ids.push(r.id);
    for (const r of cand.papers) if (re.test(r.title || '') || re.test(r.abstract)) ids.push(r.id);
  }
  run('UPDATE tracker_events SET auto_ids=? WHERE id=?', S([...new Set(ids)]), ev.id);
}
function scheduleAutoLink(ev) {
  if (!ev?.match || !ev.id) return;
  _autoPending.set(ev.id, { id: ev.id, match: ev.match });
  if (_autoTimer) return;
  _autoTimer = setTimeout(() => {
    _autoTimer = null;
    const batch = [..._autoPending.values()]; _autoPending.clear();
    let touched = false;
    for (const e of batch) { try { autoLink(e); touched = true; } catch (err) { console.error('[events] autoLink', err.message); } }
    if (touched) invalidateEventsCache();
  }, 150);
  _autoTimer.unref?.();
}

// 列表响应缓存：事件台账 ~700 条 / 约 2.4MB，前端两个面板（30s / 60s）轮询 + 切 Tab 都会打这里，
// 而事件只在编辑 / 核查 / 扫描时变化 → 8s 内共享同一份序列化前的对象，写入时显式失效。
let _listCache = null;
export function invalidateEventsCache() { _listCache = null; }
export function listEvents(query = {}) {
  const key = JSON.stringify(query);
  if (_listCache && _listCache.key === key && Date.now() - _listCache.at < 65000) return _listCache.val;
  const where = []; const p = [];
  if (query.stage) { where.push('stage=?'); p.push(query.stage); } else where.push("stage<>'dismissed'");
  if (query.q) { where.push('(problem LIKE ? OR lead LIKE ? OR ai LIKE ? OR status LIKE ? OR gap LIKE ?)'); p.push(`%${query.q}%`, `%${query.q}%`, `%${query.q}%`, `%${query.q}%`, `%${query.q}%`); }
  const W = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const lim = query.limit ? Math.max(1, Math.min(1000, +query.limit || 200)) : 0;
  const off = lim ? Math.max(0, +query.offset || 0) : 0;
  const rows = q(`SELECT * FROM tracker_events ${W} ORDER BY sort, date DESC${lim ? ' LIMIT ? OFFSET ?' : ''}`, ...p, ...(lim ? [lim, off] : [])).map(mapRow);
  const want = [...new Set(rows.flatMap(r => [...r.paper_ids, ...r.auto_ids]))];
  const ph = want.map(() => '?').join(',');
  // 原先一条 SQL：papers LEFT JOIN tracker_items(kind='hub') + json_extract(reading,'$.one_line')。
  // ① 504 篇的 reading 解析（每篇 ~80KB）约 270ms；② LEFT JOIN 的 hub 分支对每篇论文都扫一遍 829 条 hub 条目（~170ms）。
  // 拆成两条查询：one_line 读物化列；hub 角色按 paper_id 单独取（只用 idx_ti_paper 索引）。
  const papers = want.length ? Object.fromEntries(q(`SELECT p.id, p.title, p.status, p.arxiv_id, p.import_type, p.pages, p.collections, p.one_line FROM papers p WHERE p.id IN (${ph})`, ...want).map(r => [r.id, { ...r, tkind: null, role: null }])) : {};
  if (want.length) for (const r of q(`SELECT t.paper_id, json_extract(t.payload,'$.role') role FROM tracker_items t WHERE t.kind='hub' AND t.paper_id IN (${ph})`, ...want)) { const x = papers[r.paper_id]; if (x) { x.tkind = 'hub'; x.role = r.role; } }
  const stats = { verified: 0, seed: 0, candidate: 0, linked: 0 };
  if (lim) {
    // 分页时统计仍覆盖全部匹配事件（不因当前页截断而错报）
    for (const r of q(`SELECT stage, COUNT(*) n, SUM(CASE WHEN COALESCE(auto_ids,'') NOT IN ('','[]') THEN 1 ELSE 0 END) linked FROM tracker_events ${W} GROUP BY stage`, ...p)) {
      stats[r.stage] = (stats[r.stage] || 0) + r.n; if (r.linked) stats.linked += r.linked;
    }
  } else for (const r of rows) { stats[r.stage] = (stats[r.stage] || 0) + 1; if (r.auto_ids.length) stats.linked++; }
  const val = { items: rows.map(r => ({ ...r, auto_ids: undefined, payload: r.stage === 'candidate' ? { arxiv_id: r.payload?.arxiv_id || null, abstract: r.payload?.abstract || null } : undefined, papers: [...r.paper_ids, ...r.auto_ids].map(id => papers[id]).filter(Boolean) })), stats, verify: VERIFY, channel: CHANNEL, stage: STAGE, lastScan: getSetting('tracker.eventScan', null), ...(lim ? { limit: lim, offset: off } : {}) };
  _listCache = { key, at: Date.now(), val };
  return val;
}

// ---------- 自动定位：arXiv「AI 署名」检索 ----------
// 单飞：并发的扫描请求（定时扫描 / 手动「立即检索」）共享同一次 arXiv 查询，避免重复打 arXiv 与重复写候选。
let _arxivScanInFlight = null;
export function scanArxivAiMention(opts = {}) {
  if (_arxivScanInFlight) return _arxivScanInFlight;
  const p = _scanArxivAiMention(opts).finally(() => { if (_arxivScanInFlight === p) _arxivScanInFlight = null; });
  _arxivScanInFlight = p;
  return p;
}
async function _scanArxivAiMention({ since, until, cap = 40 } = {}) {
  const day = (d) => String(d).replace(/-/g, '');
  if (!until) { const d = new Date(); until = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  if (!since) { const d = new Date(Date.now() - 30 * 864e5); since = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  const range = `submittedDate:[${day(since)}0000 TO ${day(until)}2359]`;
  const PROOF = '(abs:"Lean" OR abs:"formalization" OR abs:"formalized" OR abs:"proof assistant" OR abs:"Mathlib" OR abs:"machine-verified" OR abs:"computer-verified")';
  const MODELS = '(abs:"Gemini" OR abs:"GPT-6" OR abs:"GPT-5" OR abs:"Claude" OR abs:"AlphaProof" OR abs:"OpenAI" OR abs:"Anthropic" OR abs:"DeepMind" OR abs:"language model")';
  let entries = []; const errors = [];
  for (const c of ['math.*', 'cs.*', 'physics.*']) {
    try { entries.push(...await arxivQuery(`${PROOF} AND ${MODELS} AND cat:${c} AND ${range}`, 150)); }
    catch (e) { errors.push(`${c}: ${e.message}`); if (/429|503/.test(e.message)) await sleep(10000); }
    await sleep(3200);
  }
  const seen = new Map(); for (const e of entries) seen.set(e.arxiv_id, e);
  let fresh = 0; const out = [];
  for (const e of [...seen.values()].sort((a, b) => (b.published || '').localeCompare(a.published || ''))) {
    const text = `${e.title}. ${e.abstract}`;
    // 必须同时出现「证明发现」类动词与模型名，才像「AI 参与发现」而不只是「用 Lean 做了形式化工具」的普通论文
    const near = /(found|discovered|generated|written|produced|obtained|proved|proven|verified|formalized|obtained)\b[^.]{0,80}\b(gemini|gpt|claude|alphaproof|alphaevolve|openai|anthropic|deepmind|language model|ai|agent)/i;
    const nearRev = /\b(gemini|gpt|claude|alphaproof|alphaevolve|openai|anthropic|deepmind|language model|ai|agent)\b[^.]{0,60}\b(found|discovered|generated|wrote|written|proved|proven|formalized)/i;
    if (!near.test(text) && !nearRev.test(text)) continue;
    const id = 'ev_c_' + hash(e.arxiv_id); if (q1('SELECT id FROM tracker_events WHERE id=?', id)) continue;
    out.push(e);
  }
  for (const e of out.slice(0, cap)) {
    saveEvent({ id: 'ev_c_' + hash(e.arxiv_id), stage: 'candidate', sort: 900, problem: e.title, date: (e.published || '').slice(0, 10), channel: 'arxiv',
      lead: (e.authors || []).slice(0, 6).join(', ') + ((e.authors || []).length > 6 ? ' 等' : ''), ai: null,
      sources: [{ label: `arXiv:${e.arxiv_id}`, url: `https://arxiv.org/abs/${e.arxiv_id}`, kind: 'primary' }],
      payload: { arxiv_id: e.arxiv_id, abstract: e.abstract, authors: e.authors, categories: e.categories } });
    fresh++;
  }
  const res = { at: now(), since, until, found: seen.size, candidates: out.length, fresh, errors };
  setSetting('tracker.eventScan', res); invalidateEventsCache(); emit('tracker', 'events', res);
  return res;
}

// ---------- 核查确认：Agent 任务（联网检索一手来源） ----------
const SCHEMA = { type: 'json', fields: { problem: '问题的规范名称（中文，可附英文）', lead: '主导方：人类研究者及所属机构；机构主导则写机构', ai: '参与的 AI 模型 / 智能体及扮演的角色（发现证明 / 形式化 / 辅助计算）', date: '关键日期 YYYY-MM-DD（首次公开；有多个关键节点在 status 里写）', status: '≤160 字：目前核验到了哪一步（Lean 核验 / 专家评审 / 仅预印本），只写有来源支持的事实', gap: '≤120 字：尚未解决的部分（问题本身的缺口 + 评审 / 理解 / 优先权争议）', verification: 'certified | lean | review | preprint | unverified | retracted 之一', channel: 'hub | personal | website | repo | arxiv 之一', sources: '数组，2–6 条一手或权威来源 {label, url, kind: primary|verification|secondary}', notes: '≤200 字：与用户已知说法不一致之处、存疑点' }, required: ['problem', 'status', 'gap', 'verification', 'sources'] };
export function verifyTask(id) {
  const ev = getEvent(id); if (!ev) throw Object.assign(new Error('事件不存在'), { status: 404 });
  if (ev.stage === 'candidate') { run('UPDATE tracker_events SET stage=? WHERE id=?', 'seed', id); invalidateEventsCache(); }
  // 事件核查要联网检索一手来源，外部 provider 没有检索能力 —— 无论当前路由模式都生成 Agent 任务，
  // 由 Agent 在会话/定时任务运行时领取（以前在 model 模式下直接返回 skipped，按钮点了等于没反应）。
  const taskId = createAgentTask({ runId: null, paperId: null, nodeKey: 'event:' + id, title: `事件核查：《${ev.problem.slice(0, 50)}》`,
    system: '你是「AI 攻克开放难题」事件的核查员。请联网检索，先定位事件的一手来源（个人网站 / arXiv / 官方公告 / GitHub / 形式化社区声明 / 权威媒体报道），再逐项核对。只写有来源支持的事实；区分「机器核验通过」「专家评审」「仅预印本」「当事方声称」；不要替数学共同体下结论。若检索不到可靠来源，verification 填 unverified 并在 notes 说明。',
    contextText: JSON.stringify({ 事件: ev.problem, 已知主导方: ev.lead, '已知 AI': ev.ai, 日期: ev.date, 当前状态: ev.status, 剩余缺口: ev.gap, 已有来源: ev.sources, 候选摘要: ev.payload?.abstract || null, arXiv: ev.payload?.arxiv_id || null }, null, 1), schema: SCHEMA });
  return { taskId, mode: 'agent' };
}
// 主动复核：这类事件的进展以天计（黎曼猜想从发布到 MIT 全量复验只隔 8 天），超过 maxAgeH 没核查的事件在每日扫描时自动排队复核
export function verifyStale({ maxAgeH = 48, limit = 10 } = {}) {
  const cut = new Date(Date.now() - maxAgeH * 3600e3).toISOString(); const out = { queued: 0, skipped: [], mode: routeFor('tracker') };
  if (routeFor('tracker') !== 'agent') { out.reason = '模型模式没有联网检索能力，复核需手工进行'; return out; }
  const rows = q("SELECT * FROM tracker_events WHERE stage IN ('verified','seed') AND (checked_at IS NULL OR checked_at<?) ORDER BY COALESCE(checked_at,'') LIMIT ?", cut, limit + 20);
  for (const r of rows.map(mapRow)) {
    if (q1("SELECT id FROM agent_tasks WHERE node_key=? AND status IN ('pending','claimed')", 'event:' + r.id)) continue;   // 已有未完成的核查任务不重复排
    if (out.queued >= limit) break;
    try { verifyTask(r.id); out.queued++; } catch (e) { out.skipped.push(r.problem + ': ' + e.message); }
  }
  return out;
}
export function applyVerify(id, d) {
  const patch = { stage: 'verified', checked_at: now() };
  for (const k of ['problem', 'lead', 'ai', 'date', 'status', 'gap', 'verification', 'channel', 'notes']) if (d?.[k] != null && d[k] !== '') patch[k] = d[k];
  if (Array.isArray(d?.sources) && d.sources.length) { const ss = cleanSources(d.sources); if (ss.length) patch.sources = ss; }
  if (!VERIFY[patch.verification]) delete patch.verification;
  if (!CHANNEL[patch.channel]) delete patch.channel;
  return saveEvent({ id, ...patch });
}

// ---------- 初始台账：用户整理的 12 个事件（已按一手 / 权威来源核对，2026-11-29） ----------
const OAI = 'https://openai.com/index/building-scientific-understanding-with-academic-communities/';
const SEEDS = [
  { sort: 1, problem: '黎曼猜想 + Dirichlet 广义黎曼猜想', lead: 'Levent Alpöge（Anthropic 数学家，以个人名义发布）', ai: 'Claude（参与推导与寻找突破口；约 1700 万行 Lean 代码）', date: '2026-11-20', verification: 'certified', channel: 'personal',
    status: '11-20 在个人网站发布 4 页说明 + 14 卷 Lean 代码；11-21 Lean 与 Mathlib 社区联合声明：可编译、只用标准公理、命题与 Mathlib 的 RiemannHypothesis 定义一致（comparator / con-leche 比对），并经多个独立内核复核。',
    gap: '人类理解与可读论证（约 25 万页文本未公开，Alpöge 11-23 称其为玩笑并承认代码质量不佳）；完整 GRH 未经该路径核验；克雷仍列为未解决，需两年评审程序。', match: '\\briemann(?!ian)|zeta zeros|critical line',
    sources: [{ label: 'Alpöge 声明（4 页 PDF）', url: 'https://alpo.ge/remark.pdf', kind: 'primary' }, { label: 'Lean 代码分卷 part01（共 14 卷）', url: 'https://alpo.ge/lean.tar.gz.part01', kind: 'primary' }, { label: 'Lean + Mathlib 社区联合声明', url: 'https://leanprover-community.github.io/blog/posts/riemann-hypothesis/', kind: 'verification' }, { label: '科学网：Lean 社区认证报道', url: 'https://wap.sciencenet.cn/mobile.php?cat=yaowen&id=575149&mobile=1&type=detail', kind: 'secondary' }, { label: '腾讯新闻：数学界争论综述', url: 'https://news.qq.com/rain/a/20261122A074L600', kind: 'secondary' }],
    notes: '不在 anthropics/formal-math 仓库里——该仓库的 zeta23 形式化的是 Alpöge–Furman 的「超过三分之二零点单且在临界线上」（arXiv:2608.13637），是本事件的前置工作，不是黎曼猜想证明本身。同日 Vakil 博客流传的 Masullo 940 页 GRH 手稿（称未用 AI）数小时内被用不同 AI 模型发现疑点。' },
  { sort: 2, problem: '准黎曼猜想（Re s > 7/8 无零点）+ Landau–Siegel 零点一致排除', lead: 'OpenAI（内部模型，未署名）', ai: '内部模型', date: '2026-09-30', verification: 'review', channel: 'hub',
    status: 'openai/math 收录主手稿「The Quasi-Riemann Hypothesis: A Zero-Free Half-Plane Re s > 7/8」（09-30）、备选证明 11/12（10-05）与「Uniform exclusion of Landau–Siegel zeros」（10-01）；属 10-06 的 722 篇发布。',
    gap: '社区消化中；此前最强无条件零点-free 区域被大幅推进，但与完整黎曼猜想的关系需重估（RH 已于 11-20 被形式化）。', match: 'quasi-?riemann|7/8|landau|siegel',
    sources: [{ label: 'openai/math 仓库', url: 'https://github.com/openai/math', kind: 'primary' }], notes: '库内已自动关联集合仓库条目，可直接精读 PDF。' },
  { sort: 3, problem: '三维 Euler 方程爆破（带光滑外力）', lead: 'Tristan Buckmaster（NYU）× Levent Alpöge（Anthropic）', ai: 'Claude、Codex（GPT-5.6 Sol / GPT-6 Astra）；AI 生成的证明 08-22 通过 Lean 核验', date: '2026-08-22', verification: 'lean', channel: 'personal',
    status: '带光滑外力的不可压多孔介质方程、二维 Boussinesq、三维不可压缩 Euler 方程有限时间爆破；08-15 取得结果，08-22 Lean 验证，09-07 公开；思路承自 Córdoba–Martínez-Zoroa。',
    gap: '与 OpenAI 09-08 公告的优先权 / 署名争议未决；人类可读论文仍在整理（Buckmaster 称初稿「接近 AI slop」）。', match: 'euler|boussinesq|porous medium|buckmaster',
    sources: [{ label: '新浪新闻：争议全过程（含双方声明）', url: 'https://3g.sina.com.cn/news/detail/5341242289292257.html', kind: 'secondary' }, { label: '中国指挥与控制学会：三项奇点结果评述', url: 'https://www.c2.org.cn/h-nd-3312.html', kind: 'secondary' }, { label: 'OpenAI：Navier–Stokes 公告（同期工作部分）', url: 'https://openai.com/index/navier-stokes-solution/', kind: 'primary' }],
    notes: '私人学术合作，不涉及双方雇主机构协议；未发现公开的 GitHub 仓库地址（Lean 代码随论文发布，待补一手链接）。' },
  { sort: 4, problem: '三维 Navier–Stokes 奇点（克雷题 C/D 方向）', lead: 'OpenAI（未公开的下一代模型，约 1 万个智能体 / 88 小时）', ai: '内部模型 + GPT-6 Astra（17 小时完成 Lean 形式化）', date: '2026-09-08', verification: 'lean', channel: 'website',
    status: '构造有限且处处光滑的外力，使光滑解不能维持到所有时间；09-05 得到解法，09-08 公开 166 页论文 + Lean 验证代码；OpenAI 称不申领千禧年奖金。',
    gap: '克雷措辞「精神」之争，克雷未表态；与 Buckmaster–Alpöge 的优先权争议（Codex 对话是否影响训练数据）；无外力情形未证。', match: 'navier|stokes|solenoidal|incompressible flow',
    sources: [{ label: 'OpenAI 公告（中文）', url: 'https://openai.com/zh-Hans-CN/index/navier-stokes-solution/', kind: 'primary' }, { label: '新华网报道', url: 'https://www.news.cn/tech/20260910/490068b55c8d445980d779a37d55cf8e/c.html', kind: 'secondary' }], notes: '不在 openai/math 目录里；库内关联的是同期的「Navier–Stokes forcing 中做计算」结果族（相关但不是本事件）。' },
  { sort: 5, problem: '四维 Yang–Mills 存在性（非质量间隙）', lead: 'OpenAI（内部模型）→ David Gross 牵头的外部专家组', ai: '内部模型；近 100 万行 Lean', date: '2026-11-10', verification: 'review', channel: 'repo',
    status: '09-09 得到纯 Yang–Mills 存在性证明、10-16 完成 Lean；10-26 公告；11-10 专家组 35 页评估：构造成立（带限定）；11-25 全部材料以「未评估」释放。',
    gap: '质量间隙未触及；未建立无穷体积极限唯一性；1147 页自然语言证明未公开；署名争议；Alpöge–Sussman（Claude）同方向独立工作。', match: 'yang.?mills|balaban',
    sources: [{ label: 'OpenAI：携手学术界公告', url: OAI, kind: 'primary' }, { label: '专家组评估报告（assessment-1.pdf）', url: 'https://github.com/yang-mills-group/YM/blob/main/docs/assessment-1.pdf', kind: 'verification' }, { label: '澎湃：近百万行 Lean 通过检验', url: 'https://m.thepaper.cn/newsDetail_forward_34479956', kind: 'secondary' }, { label: '克雷研究所题目页', url: 'https://www.claymath.org/millennium/yang-mills-the-maths-gap/', kind: 'secondary' }] },
  { sort: 6, problem: '局部光滑化猜想（全维度）⟹ Kakeya + Stein 限制猜想', lead: 'OpenAI（内部模型）', ai: '内部模型', date: '2026-10-18', verification: 'lean', channel: 'repo',
    status: '10-18 得到 AI 输出、10-19 完成 Lean 形式化；10-26 公告并在 GitHub 公开自然语言文稿与 Lean 证明；证明基于一个新的辅助偏微分方程。',
    gap: '社区审读；人类可读的阐释版本；与 Wang–Zahl 三维 Kakeya 的关系梳理。', match: 'local smooth|sogge|kakeya|restriction conjecture|stein restriction',
    sources: [{ label: 'OpenAI：携手学术界公告', url: OAI, kind: 'primary' }, { label: '科普中国：三项新发现解读', url: 'https://www.kepuchina.cn/article/articleinfo?ar_id=751243&business_type=100', kind: 'secondary' }], notes: '库内关联 openai/math 第 074 族（三维 Kakeya 极大、四维 Kakeya 维数）——那是 722 篇里的早期结果，不是本事件的全维度证明。' },
  { sort: 7, problem: '指数时间假说（ETH）反证', lead: 'OpenAI（内部模型）；数小时后 Anthropic（Claude）独立给出类似结果', ai: 'OpenAI 内部模型；Claude', date: '2026-10-16', verification: 'review', channel: 'repo',
    status: 'OpenAI 10-16 得到自然语言反证、10-17 完成 Lean、10-26 公布；Williams、Impagliazzo、Paturi（ETH 原提出者）牵头公开审查（ethdiscussion.blog），并声明「不背书」；Ryan O\'Donnell 10-29 给出更短的独立证明。',
    gap: '非 P vs NP；待审（年底虚拟评审会、2027 线下会）；Alpöge 质疑 OpenAI 解法是否建立在既有文献上。', match: 'exponential time|\\bETH\\b|subexponential',
    sources: [{ label: 'OpenAI：携手学术界公告', url: OAI, kind: 'primary' }, { label: '科学网：Williams 团队核查', url: 'https://news.sciencenet.cn/htmlnews/2026/10/573840.shtm', kind: 'secondary' }, { label: 'anthropics/formal-math（Claude 版本）', url: 'https://github.com/anthropics/formal-math', kind: 'primary' }, { label: '科普中国：两家突破综述', url: 'https://www.kepuchina.cn/article/articleinfo?ar_id=766171&business_type=100', kind: 'secondary' }],
    notes: '同一事件有两个来源：OpenAI 版不在 openai/math 目录；Anthropic 版在集合仓库里（eth 项目，含 paper.pdf + Lean），可直接精读。' },
  { sort: 8, problem: 'Hadwiger 覆盖猜想（三维凸几何）', lead: 'Dror Aiger、Goran Žužić（Google）× Sariel Har-Peled（UIUC）', ai: 'Gemini 4 Carbon（发现证明并完成 Lean 4 形式化：34 文件、约 1.37 万行、零 sorry）', date: '2026-11-24', verification: 'lean', channel: 'arxiv',
    status: 'arXiv:2611.32334（6 页证明，「2+6=8」晨昏线照明法）；Lean 4 形式化经 lean4export 核验，定理陈述直接取自 Mathlib 标准定义。',
    gap: '高维 d≥4 仍开放；未经期刊同行评审。', match: 'hadwiger.{0,40}(cover|illum)|illumination conjecture',
    sources: [{ label: 'arXiv:2611.32334', url: 'https://arxiv.org/abs/2611.32334', kind: 'primary' }, { label: 'MathWorld: Hadwiger Covering Conjecture', url: 'https://mathworld.wolfram.com/HadwigerCoveringConjecture.html', kind: 'secondary' }, { label: '36 氪解读', url: 'https://36kr.com/p/4087355247540614', kind: 'secondary' }] },
  { sort: 9, problem: '线性 Hadwiger 猜想（图论版）', lead: 'Sergey Norin（McGill）、Raphael Steiner（ETH Zürich）', ai: 'GPT-6 Astra（按作者给出的方向找到证明）', date: '2026-10-04', verification: 'preprint', channel: 'arxiv',
    status: 'arXiv:2610.05291：存在 C 使 K_t-minor free 图可 Ct-染色；David Wood 随后用 AI 把常数优化到 1,118,430（arXiv:2610.10831）。',
    gap: '原版（t−1 染色）仍开放；无 Lean 形式化；未经同行评审。', match: 'hadwiger',
    sources: [{ label: 'arXiv:2610.05291', url: 'https://arxiv.org/abs/2610.05291', kind: 'primary' }, { label: 'arXiv:2610.10831（Wood，常数优化）', url: 'https://arxiv.org/abs/2610.10831', kind: 'primary' }], notes: '库内关联的 openai/math「A counterexample to Hadwiger\'s conjecture」「线性列表染色界」是 OpenAI 的相关手稿，需与本事件区分。' },
  { sort: 10, problem: '四维真空引力零锥量子化', lead: 'Venkatesa Chandrasekaran（Stanford；OpenAI 推理团队研究员）', ai: 'GPT-6 Astra（数月协作，约 4 亿 token；算力由 OpenAI 提供）', date: '2026-11-25', verification: 'preprint', channel: 'arxiv',
    status: 'arXiv:2611.34924（83 页）：从零锥上的约化相空间出发的非微扰、背景无关量子化；重现 Bekenstein–Hawking 熵与一圈修正，低能极限回到半经典 Einstein 方程。',
    gap: '仅真空引力，未含物质场；双圈检验与黏合一致性；「大一统」说法夸大；学界质疑正确性 / 创新性 / 可检验性；AI 具体承担的工作未披露；无评审、无 Lean。', match: 'null cone|quantum gravity|quantization of gravity',
    sources: [{ label: 'arXiv:2611.34924', url: 'https://arxiv.org/abs/2611.34924', kind: 'primary' }, { label: '澎湃：引争议报道', url: 'https://www.thepaper.cn/newsDetail_forward_34575304', kind: 'secondary' }] },
  { sort: 11, problem: '整数分解 L_N[1/3, 105]（Cogentic 六篇之一）', lead: 'Google Research / DeepMind（Cogentic 多智能体框架，基于 Gemini 4）', ai: 'Gemini 4（除初始提示外无人类参与）', date: '2026-11-25', verification: 'unverified', channel: 'repo',
    status: '11-25 六篇论文进入 google-research 仓库（注明非正式产品）：无条件 Las Vegas 分解算法期望时间 L_N[1/3,105]（此前严格界 L_N[1/2,1]）、确定性分解、固定特征有限域离散对数、双矩阵博弈 1/5-近似纳什均衡、对数秩猜想改进、图边重建。',
    gap: '全部六篇待审；Lean 4 形式化声称存在但未公开；常数为理论值，不构成对 RSA 的实际加速。', match: 'integer factori|factoring algorithm|discrete logarithm|log-rank|nash equilibri|edge reconstruction',
    sources: [{ label: 'ChooseAI：六篇论文要点', url: 'https://www.chooseai.io/news/8304', kind: 'secondary' }, { label: 'Gate: 论文主张与验证状态', url: 'https://www.gateweb3.net/zh-tw/news/detail/cogentic-agent-generates-six-math-papers-on-github-25863983', kind: 'secondary' }], notes: '尚未定位到 google-research 仓库里的具体目录（一手链接待补）。' },
  { sort: 12, problem: '722 预印本浪潮（含 Hodge / BSD 情形、Catalan 无理性等数论结果族）', lead: 'OpenAI（内部模型）', ai: '内部模型（尝试约 4000 个研究问题）', date: '2026-10-06', verification: 'retracted', channel: 'hub',
    status: '10-06 一次发布 722 篇手稿、按 372 族归类；10-07 因 Hodge 相关论文一处正负号错误撤回 3 篇、修订 14 篇（降至 719）。openai/math 现收录 375 族 / 730 份手稿，其中 184 份有 Lean 形式化。',
    gap: '整体无系统审读；不到一半有 Lean 形式化；「slop drop」成为发布规范负样本。', match: null,
    sources: [{ label: 'openai/math 仓库', url: 'https://github.com/openai/math', kind: 'primary' }, { label: '央视：AI 数学成果井喷争议', url: 'https://news.cctv.cn/2026/11/26/ARTIv26RoSrh26PvQIom2prD261126.shtml', kind: 'secondary' }, { label: '返朴：撤回三篇评述', url: 'https://k.sina.com.cn/article_7096020377_1a6f4ad9901901p2o8.html', kind: 'secondary' }], notes: '这是整个集合仓库通道的主体，库内 730 条 OpenAI 条目都属于本事件；逐条状态见「🎯 AI 攻克开放难题」标签。' },
  // 核查过程中顺带发现、尚待确认的线索（stage=seed）
  { sort: 20, stage: 'seed', problem: 'Alpöge × Claude：雅可比猜想、六维球面复结构问题（待确认）', lead: 'Levent Alpöge（Anthropic）', ai: 'Claude', date: null, verification: 'unverified', channel: 'personal',
    status: '百度百科称 Alpöge 多次与 Claude 合作在雅可比猜想、六维球面复结构问题及 zeta 零点研究上「取得进展」——只有二手来源，未定位到一手材料。', gap: '需定位一手来源并确认是「进展」还是「解决」。', match: 'jacobian conjecture|six[- ]dimensional sphere',
    sources: [{ label: '百度百科：11·20 事件词条', url: 'https://baike.baidu.com/item/11%C2%B720%20Claude%E5%8F%82%E4%B8%8E%E9%BB%8E%E6%9B%BC%E7%8C%9C%E6%83%B3%E5%BD%A2%E5%BC%8F%E5%8C%96%E8%AF%81%E6%98%8E%E4%BA%8B%E4%BB%B6/69839141', kind: 'secondary' }] },
];
export function seedEvents() {
  let n = 0;
  for (const s of SEEDS) {
    const id = 'ev_' + hash(s.problem + '|' + (s.date || '')); if (q1('SELECT id FROM tracker_events WHERE id=?', id)) continue;
    saveEvent({ id, stage: s.stage || 'verified', checked_at: now(), ...s }); n++;
  }
  return { seeded: n };
}
