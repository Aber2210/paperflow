// 追踪器编排：每日扫描（五路发现源取并集）· 首次全量回填 · 同期交卷检测 · 精读队列 · 调度器 · 评审
import { q, q1, run, J, S, now, getSetting, setSetting, tx } from '../db.mjs';
import { emit } from '../http.mjs';
import { scanOpenAlex, scanArxivRoster, scanArxivProgress, scanGithub, labs, labOf, heuristicLevel, AI_AUTHOR, triageCandidate } from './sources.mjs';
import { scanHubs, invalidateHubOverview } from './hub.mjs';
import { scanArxivAiMention, applyVerify, verifyStale } from './events.mjs';
import { pumpDigest, saveBrief, digestCounts } from './digest.mjs';
import { startRun, fallbackStaleWaiting, recoverOrphanWaiting, cleanupPendingAgentTasks } from '../pipeline/engine.mjs';
import { scheduleMathSync } from '../mathuniverse.mjs';
import { routeFor, llmCall, createAgentTask } from '../llm/index.mjs';
import { getPrompt, fill } from '../skills.mjs';
import { scheduleDue } from './schedule.mjs';

const pad = (n) => String(n).padStart(2, '0');
const localDay = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// 北京时间当日 00:00 对应的 UTC 时间戳（ISO 串，用于和 runs.created_at 做字典序比较）。
// 额度按北京时间零点重置，所以「今日配额」必须按 +8 切日，不能用 UTC 切日。
const bjMidnightISO = () => {
  const shifted = Date.now() + 8 * 3600e3;
  const midnight = shifted - (shifted % 864e5);
  return new Date(midnight - 8 * 3600e3).toISOString();
};
export const day = localDay;
export const addDays = (d, n) => { const x = new Date(d + 'T00:00:00'); x.setDate(x.getDate() + n); return localDay(x); };
const daysAgo = (date) => date ? Math.round((Date.now() - new Date(date).getTime()) / 864e5) : null;

let scanning = false, backfilling = false;
export const trackerState = () => ({
  scanning, backfilling, backfilled: getSetting('tracker.backfilled', null), backfillState: getSetting('tracker.backfillState', null),
  cursor: getSetting('tracker.cursor', null), lastScanAt: getSetting('tracker.lastScanAt', null), lastScan: getSetting('tracker.lastScan', null),
  schedule: getSetting('tracker.schedule', {}), mode: routeFor('tracker'),
});

function srcUpdate(id, name, kind, patch) {
  const row = q1('SELECT * FROM tracker_sources WHERE id=?', id);
  if (!row) run('INSERT INTO tracker_sources(id,name,kind,status,cursor,stats) VALUES(?,?,?,?,?,?)', id, name, kind, patch.status || 'idle', S(patch.cursor || {}), S(patch.stats || {}));
  else run('UPDATE tracker_sources SET status=COALESCE(?,status), cursor=COALESCE(?,cursor), stats=COALESCE(?,stats), log=COALESCE(?,log), last_run=COALESCE(?,last_run) WHERE id=?',
    patch.status || null, patch.cursor ? S(patch.cursor) : null, patch.stats ? S(patch.stats) : null, patch.log || null, patch.last_run || null, id);
}

// ---------- 每日扫描 ----------
// 有限并发执行独立任务组（R8-P2-15）：此前五路发现源全部串行（最近一次 165s），
// 并发展开「OpenAlex 组 / arXiv 花名册 / arXiv 进展 / arXiv AI 署名 / GitHub / Hubs」；
// 同源内部保持串行（共享 politeArxiv 限速与 OpenAlex 预算熔断语义），结果按任务组顺序拼接保持稳定。
async function runPool(tasks, limit = 3) {
  const out = new Array(tasks.length); let next = 0;
  const worker = async () => { while (next < tasks.length) { const i = next++; out[i] = await tasks[i](); } };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
  return out;
}
export async function runScan({ manual = false } = {}) {
  if (scanning) return { skipped: true, reason: '已有扫描在进行中' };
  scanning = true; invalidateOverview(); emit('tracker', 'state', trackerState());
  const s = getSetting('tracker.schedule', {}); const look = s.lookbackDays || 21; const until = day();
  const cur = J(getSetting('tracker.cursor', null), null) || {};
  const since = addDays(cur.last || until, -look);
  const results = []; const t0 = Date.now();
  try {
    const tasks = [];
    tasks.push(async () => {
      const out = []; let stop = false;
      for (const lab of labs()) {
        if (stop) break;
        for (const m of ['ror', 'raw']) {
          const id = `openalex-${m}:${lab.id}`; const t = Date.now();
          try { const r = await scanOpenAlex(lab, { since, to: until, mode: m }); out.push({ source: id, ...r, ms: Date.now() - t }); srcUpdate(id, `OpenAlex ${m === 'ror' ? '机构 ROR' : '原始机构串'} · ${lab.name}`, 'openalex', { status: 'ok', stats: r, cursor: { since, until }, last_run: now() }); }
          catch (e) { out.push({ source: id, error: e.message }); srcUpdate(id, `OpenAlex ${m} · ${lab.name}`, 'openalex', { status: 'error', log: e.message, last_run: now() }); if (/预算耗尽/.test(e.message)) { stop = true; break; } }
        }
      }
      return out;
    });
    tasks.push(async () => {
      const out = [];
      for (const lab of labs()) {
        const id = `arxiv-roster:${lab.id}`; const t = Date.now();
        try { const r = await scanArxivRoster(lab, { since, until, verifyBudget: s.verifyBudget ?? 40 }); out.push({ source: id, ...r, ms: Date.now() - t }); srcUpdate(id, `arXiv 花名册 · ${lab.name}`, 'arxiv', { status: 'ok', stats: r, cursor: { since, until }, last_run: now() }); }
        catch (e) { out.push({ source: id, error: e.message }); srcUpdate(id, `arXiv 花名册 · ${lab.name}`, 'arxiv', { status: 'error', log: e.message, last_run: now() }); }
      }
      return out;
    });
    if (s.progressFeed !== false) tasks.push(async () => {
      const t = Date.now();
      try { const r = await scanArxivProgress({ since, until, cap: s.progressCap ?? 40 }); srcUpdate('arxiv-progress', 'arXiv 重大进展短语', 'arxiv', { status: 'ok', stats: r, cursor: { since, until }, last_run: now() }); return [{ source: 'arxiv-progress', ...r, ms: Date.now() - t }]; }
      catch (e) { srcUpdate('arxiv-progress', 'arXiv 重大进展短语', 'arxiv', { status: 'error', log: e.message, last_run: now() }); return [{ source: 'arxiv-progress', error: e.message }]; }
    });
    if (s.github !== false) tasks.push(async () => {
      const t = Date.now();
      try { const r = await scanGithub(); srcUpdate('github', 'GitHub Orgs', 'github', { status: r.repos.some(x => x.error) ? 'partial' : 'ok', stats: r, cursor: { until }, last_run: now() }); return [{ source: 'github', fresh: r.fresh, pushed: r.pushed, errors: r.repos.filter(x => x.error), ms: Date.now() - t }]; }
      catch (e) { srcUpdate('github', 'GitHub Orgs', 'github', { status: 'error', log: e.message, last_run: now() }); return [{ source: 'github', error: e.message }]; }
    });
    if (s.hubs !== false) tasks.push(async () => {
      // 集合仓库通道：AI 攻克开放难题的成果集中在这里（而非论文）；目录页有 ETag 缓存，未改动时不耗 GitHub 限额
      const t = Date.now();
      try { const r = await scanHubs(); return [{ source: 'hubs', hubs: Object.fromEntries(Object.entries(r.hubs || {}).map(([k, v]) => [k, v.error ? { error: v.error } : { manuscripts: v.manuscripts, fresh: v.fresh }])), errors: Object.values(r.hubs || {}).filter(v => v.error).length, ms: Date.now() - t }]; }
      catch (e) { return [{ source: 'hubs', error: e.message }]; }
    });
    if (s.eventDiscovery !== false) tasks.push(async () => {
      // 事件定位：arXiv 上「同时提到 Lean / 形式化与具体模型」的新论文 → 事件候选（在「事件台账」里核查后才成为事件）
      const out = []; const t = Date.now();
      try {
        const r = await scanArxivAiMention({ since, until, cap: s.eventCap ?? 40 }); out.push({ source: 'arxiv-ai-mention', ...r, ms: Date.now() - t });
        srcUpdate('arxiv-ai-mention', 'arXiv AI 署名（事件定位）', 'arxiv', { status: r.errors.length ? 'partial' : 'ok', stats: r, cursor: { since, until }, last_run: now() });
        // 台账里超过 48 小时没核查的事件自动排队复核（Agent 模式下等待 Agent 领取；tracker.schedule.eventAutoVerify=false 可关）
        if (s.eventAutoVerify !== false) { try { out.push({ source: 'event-verify', ...verifyStale({ maxAgeH: s.eventVerifyAgeH ?? 48, limit: s.eventVerifyLimit ?? 10 }) }); } catch (e) { out.push({ source: 'event-verify', error: e.message }); } }
      } catch (e) { out.push({ source: 'arxiv-ai-mention', error: e.message }); srcUpdate('arxiv-ai-mention', 'arXiv AI 署名（事件定位）', 'arxiv', { status: 'error', log: e.message, last_run: now() }); }
      return out;
    });
    for (const arr of await runPool(tasks, 3)) results.push(...arr);
    setSetting('tracker.cursor', { last: until, previous: cur.last || null, since, runs: (cur.runs || 0) + 1 });
    setSetting('tracker.lastScanAt', now());
  } finally { scanning = false; invalidateOverview(); }
  const summary = { at: now(), manual, since, until, ms: Date.now() - t0, results, errors: results.filter(r => r.error).length };
  setSetting('tracker.lastScan', summary);
  computeBursts();
  emit('tracker', 'scan', summary); emit('tracker', 'state', trackerState());
  kickDigest(); // 采集阶段结束立即消化当日新增论文/事件材料（后台单飞，不阻塞扫描返回）
  return summary;
}

// ---------- 首次全量回填 ----------
export async function runBackfill({ since } = {}) {
  if (backfilling) return { skipped: true, reason: '已有回填在进行中' };
  if (!labs().length) throw Object.assign(new Error('未配置实验室'), { status: 400 });
  backfilling = true; const state = { running: true, started: now(), labs: {}, progress: null };
  invalidateOverview();
  setSetting('tracker.backfillState', state); emit('tracker', 'state', trackerState());
  try {
    outer: for (const lab of labs()) for (const m of ['ror', 'raw']) {
      const key = `${lab.id}:${m}`; const start = since || lab.since || '2015-01-01';
      try {
        const r = await scanOpenAlex(lab, { since: start, to: day(), mode: m, onPage: (page, total, n) => { state.progress = { lab: lab.id, mode: m, page, total, n }; emit('tracker', 'backfill', state.progress); } });
        state.labs[key] = r;
      } catch (e) { state.labs[key] = { error: e.message }; if (/预算耗尽/.test(e.message)) { state.aborted = e.message; break outer; } }
      emit('tracker', 'backfill', state.progress = { lab: lab.id, mode: m, done: true, ...state.labs[key] });
    }
    if (!state.aborted) {
      for (const lab of labs()) { try { state.labs[`${lab.id}:roster`] = await scanArxivRoster(lab, { since: addDays(day(), -30), until: day(), verifyBudget: 20 }); } catch (e) { state.labs[`${lab.id}:roster`] = { error: e.message }; } }
      try { state.progressFeed = await scanArxivProgress({ since: addDays(day(), -14), until: day(), cap: 80 }); } catch (e) { state.progressFeed = { error: e.message }; }
      try { state.github = await scanGithub(); } catch (e) { state.github = { error: e.message }; }
      try { state.hubs = await scanHubs(); } catch (e) { state.hubs = { error: e.message }; }
      setSetting('tracker.backfilled', { at: now(), since: since || 'per-lab', labs: Object.keys(state.labs) });
      setSetting('tracker.cursor', { last: day(), since: addDays(day(), -21), runs: 1 });
      setSetting('tracker.lastScanAt', now());
    }
  } catch (e) { state.error = e.message; }
  finally { backfilling = false; state.running = false; state.finished = now(); setSetting('tracker.backfillState', state); }
  computeBursts(); emit('tracker', 'state', trackerState()); emit('tracker', 'backfill-done', state);
  kickDigest();
  return state;
}

// ---------- 同期交卷（Burst）----------
export function computeBursts() {
  const rows = q("SELECT paper_id, lab, event_date FROM tracker_items WHERE kind='paper' AND status='confirmed' AND event_date IS NOT NULL AND paper_id IS NOT NULL");
  const byDay = new Map(); for (const r of rows) { if (!byDay.has(r.event_date)) byDay.set(r.event_date, []); byDay.get(r.event_date).push(r); }
  // 597 个窗口逐条 autocommit 写入实测要 169 秒（每次提交一次落盘）→ 放进单个事务，整个「重评」从 169s 降到 ~3s
  const days = [...byDay.keys()].sort(); let n = 0;
  tx(() => {
  for (let i = 0; i < days.length; i++) {
    const start = days[i]; const end = addDays(start, 3); const labsIn = new Set(); const papers = new Set(); let last = start;
    for (let j = i; j < days.length && days[j] < end; j++) { last = days[j]; for (const r of byDay.get(days[j])) { if (r.lab) labsIn.add(r.lab); papers.add(r.paper_id); } }
    if (labsIn.size >= 2 && papers.size >= 3) {
      const names = [...labsIn].map(id => labOf(id)?.name || id);
      const title = `${names.join(' / ')} 在 72 小时内先后发表 ${papers.size} 篇`;
      run('INSERT OR REPLACE INTO bursts(id,window_start,window_end,labs,paper_ids,score,title,created_at) VALUES(?,?,?,?,?,?,?,?)', 'burst-' + start, start, last, S([...labsIn]), S([...papers]), labsIn.size * 2 + papers.size, title, now()); n++;
    }
  }
  });
  invalidateOverview();
  return n;
}

// 对尚未评审打分的论文做启发式突破等级重评（已有 judge 结论的不覆盖）
export function rescoreLevels() {
  const rows = q("SELECT t.id, p.title, p.abstract, t.payload, t.breakthrough_level FROM tracker_items t LEFT JOIN papers p ON p.id=t.paper_id WHERE t.kind='paper' AND COALESCE(t.breakthrough_level,0)<=1");
  let n = 0, aiRejected = 0, restored = 0;
  const labList = labs();
  // 两个重写循环放进单个事务（此前逐条 autocommit UPDATE，台账 afdce8）
  tx(() => {
  for (const r of rows) {
    const pl = J(r.payload, {}) || {}; if (pl.judge) continue;
    const lv = heuristicLevel({ title: r.title, abstract: r.abstract, source: pl.source });
    if (lv >= 2) { run('UPDATE tracker_items SET breakthrough_level=?, is_solved=? WHERE id=?', lv, lv >= 3 ? 1 : 0, r.id); n++; }
  }
  // 规则升级后的重判（两个方向）：新命中的 AI 署名（如拼写变体 "ChapGPT(OpenAI)"）改判拒绝；
  // 此前被旧规则误拒的（如真人 "Claude Théodore"）按其余证据重新分诊
  for (const r of q("SELECT t.id, t.status, t.reason, p.id pid, p.title, p.doi, p.authors, p.meta FROM tracker_items t JOIN papers p ON p.id=t.paper_id WHERE t.kind='paper' AND (t.status='confirmed' OR t.reason='ai-model-as-author')")) {
    const meta = J(r.meta, {}) || {}; const authorAffs = meta.authorAffs || [];
    const names = [...(J(r.authors, []) || []), ...authorAffs.map(a => a.name || '')];
    if (names.some(n => AI_AUTHOR.test(String(n)))) {
      if (r.reason === 'ai-model-as-author') continue;
      run("UPDATE tracker_items SET status='rejected', reason='ai-model-as-author', lab=NULL, is_solved=0 WHERE id=?", r.id);
      run("UPDATE papers SET tracker_status='rejected', lab=NULL WHERE id=? AND source='tracker'", r.pid);
      aiRejected++; continue;
    }
    if (r.reason !== 'ai-model-as-author') continue;
    const tri = triageCandidate({ title: r.title, doi: r.doi, authors: J(r.authors, []) || [], authorAffs, affiliations: meta.affiliations || [] }, labList);
    run('UPDATE tracker_items SET status=?, reason=?, lab=? WHERE id=?', tri.status, tri.reason, tri.lab || null, r.id);
    run("UPDATE papers SET tracker_status=?, lab=COALESCE(?, NULL) WHERE id=? AND source='tracker'", tri.status, tri.lab || null, r.pid);
    restored++;
  }
  });
  // 重评后的同期交卷改为延迟合并（R8-P2-07）：computeBursts 要扫 1.1 万条并 upsert 数百 burst，不再阻塞重评响应
  scheduleBursts(); return { rescored: n, scanned: rows.length, aiRejected, restored };
}

// ---------- 精读队列（惰性物化）----------
export function pumpDeepRead() {
  const s = getSetting('tracker.schedule', {});
  // 默认关闭：只有显式开启（autoDeepRead === true）才自动入队（台账 F-22，与界面文案一致）
  if (s.autoDeepRead !== true) return { started: 0, reason: '已关闭自动精读' };
  const cap = routeFor('tracker') === 'agent' ? Math.min(s.deepReadConcurrency || 2, getSetting('agent.maxWaitingRuns', 3)) : (s.deepReadConcurrency || 2);
  // 在途 = 已准入（running / waiting_agent）的运行。此前把 queued 也算进在途，
  // 而 startRun 落库即处于 queued，积压一多 room 恒为 0，自动精读会被永久堵死。
  const active = q1("SELECT COUNT(*) c FROM runs WHERE kind='tracker' AND status IN ('running','waiting_agent')").c;
  // ---- 入队闸门（2026-12-14）----
  // 只按 active 算 room 会让「排队中」的运行不占位：引擎实际只同时跑 normalConcurrency + 4 篇，
  // 多出来的运行停在 queued，下一分钟的 tick 又按 room 补一批，队列于是无限增长
  // （12-14 事故：额度 1 pt/天在约 40 分钟内被烧空，随后 1,336 个运行集体失败）。
  // 现在加两道闸：① 总在途（含 queued）上限 tracker.maxOutstandingRuns；② 每轮最多准入 tracker.maxPapersPerRound。
  const pending = q1("SELECT COUNT(*) c FROM runs WHERE kind='tracker' AND status='queued'").c;
  const outstanding = active + pending;
  const outstandingCap = Math.max(1, +(s.maxOutstandingRuns ?? 8) || 8);
  const perRound = Math.max(1, +(s.maxPapersPerRound ?? 4) || 4);
  const room = Math.max(0, Math.min(cap - active, outstandingCap - outstanding, perRound));
  if (!room) return { started: 0, active, pending, outstanding, outstandingCap, perRound, cap, mode: routeFor('tracker'), scope: s.deepReadScope };
  // ③ 每日精读配额（tracker.dailyRunBudget，0 = 不限）。外部额度是「每天 N 篇」级别，
  // 而扫描每天会新增数百个候选：没有这道闸，额度一恢复就会在一小时内被烧空，随后整批运行失败。
  // 计数口径为「北京时间今日创建的 tracker 运行」，与其他闸门互补（前两道只管瞬时在途量）。
  const dailyBudget = Math.max(0, +(s.dailyRunBudget ?? 0) || 0);
  if (dailyBudget > 0) {
    const used = q1("SELECT COUNT(*) c FROM runs WHERE kind='tracker' AND created_at >= ?", bjMidnightISO()).c;
    if (used >= dailyBudget) return { started: 0, reason: `今日自动精读已达配额 ${used}/${dailyBudget}`, active, pending, outstanding, outstandingCap, perRound, cap, dailyBudget, used, mode: routeFor('tracker'), scope: s.deepReadScope };
  }
  // 6 小时内失败过的运行不再自动捞起（否则 GitHub 限额耗尽这类持续性失败会每分钟重跑一次）；手动精读不受影响
  const recentFail = "NOT EXISTS (SELECT 1 FROM runs r WHERE r.paper_id=p.id AND r.status='failed' AND r.finished_at > datetime('now','-6 hours'))";
  // 范围（deepReadScope）：默认 hub —— 只精读「集合仓库」里 AI 攻克开放难题的条目（主结果优先于配套手稿）；
  // all —— 集合仓库条目排完后，再按突破等级轮到常规机构署名论文
  const hubRows = q(`SELECT p.id FROM papers p JOIN tracker_items t ON t.paper_id=p.id WHERE t.kind='hub' AND t.status='confirmed' AND p.status='new' AND ${recentFail} ORDER BY (json_extract(t.payload,'$.role')='principal') DESC, COALESCE(t.breakthrough_level,0) DESC, t.event_date DESC LIMIT ?`, room);
  // 事件台账核实到的论文与可读材料（集合 event-materials）与集合仓库条目同等对待。
  // frontier：人工/规则给的前沿优先级（2 前沿结果 / 1 支撑材料 / 0 微条目，缺省 1），见 papers.meta.frontier。
  // 没有这一列时曾是纯 FIFO（按 created_at），导致「引理级微条目」与「新反例」抢同一批槽位。
  // 注意：两条查询原先都写 LIMIT room，两项相加最多 2×room，闸门失效；这里按剩余名额分配。
  const evRows = q(`SELECT p.id FROM papers p WHERE p.collections LIKE '%"event-materials"%' AND p.status='new' AND ${recentFail} ORDER BY COALESCE(json_extract(p.meta,'$.frontier'),1) DESC, p.created_at ASC LIMIT ?`, Math.max(0, room - hubRows.length));
  hubRows.push(...evRows);
  let rows = hubRows, regular = 0;
  if (s.deepReadScope === 'all' && hubRows.length < room) {
    const regularRows = q(`SELECT p.id FROM papers p LEFT JOIN tracker_items t ON t.paper_id=p.id WHERE p.source='tracker' AND COALESCE(p.import_type,'')<>'hub' AND p.tracker_status='confirmed' AND p.status='new' AND ${recentFail} ORDER BY COALESCE(t.breakthrough_level,0) DESC, p.published_date DESC LIMIT ?`, room - hubRows.length);
    rows = hubRows.concat(regularRows); regular = regularRows.length;
  }
  let started = 0;
  for (const r of rows) { try { startRun(r.id, { trigger: 'tracker-auto' }); started++; } catch {} }
  if (started) invalidateOverview();
  return { started, active, pending, outstanding: outstanding + started, outstandingCap, perRound, cap, mode: routeFor('tracker'), scope: s.deepReadScope === 'all' ? 'all' : 'hub', hub: hubRows.length, regular };
}

// ---------- 评审（needs_review）----------
const JUDGE_SCHEMA = { type: 'json', fields: { is_lab_paper: '布尔', lab: 'openai|anthropic|google|null', confidence: '0-1', field: 'cs|math|physics|other', subfield: '细分方向', breakthrough_level: '0-3', is_solved: '是否解决公开难题', is_major_progress: '布尔', summary_zh: '≤120字', reason: '理由' }, required: ['is_lab_paper', 'breakthrough_level', 'summary_zh'] };

export function judgeInput(it, p) {
  const meta = J(p?.meta, {}) || {};
  return JSON.stringify({ title: p?.title, authors: p?.authors || [], affiliations: meta.affiliations || [], doi: p?.doi, arxiv: p?.arxiv_id, venue: p?.venue, date: p?.published_date, abstract: (p?.abstract || meta.abstract || '').slice(0, 1800), discovery: it.reason, candidate_lab: labOf(it.lab)?.name || null, score: J(it.payload, {}).score || 0 }, null, 1);
}
export function applyJudge(itemId, d) {
  const it = q1('SELECT * FROM tracker_items WHERE id=?', itemId); if (!it) return null;
  const labId = d.is_lab_paper ? (d.lab && labOf(d.lab) ? d.lab : it.lab) : null;
  const status = d.is_lab_paper ? 'confirmed' : 'rejected';
  const pl = { ...J(it.payload, {}), judge: d, summary_zh: d.summary_zh };
  run('UPDATE tracker_items SET status=?, reason=?, lab=?, field=COALESCE(?,field), breakthrough_level=?, is_solved=?, payload=? WHERE id=?', status, `judge: ${String(d.reason || '').slice(0, 200)}`, labId, ['cs', 'math', 'physics', 'bio', 'neuro'].includes(d.field) ? d.field : null, Math.min(3, Math.max(0, +d.breakthrough_level || 0)), d.is_solved ? 1 : 0, S(pl), itemId);
  // 评审判定为非实验室论文时 lab 必须清空（原来 COALESCE 会保留旧 lab）
  if (it.paper_id) run('UPDATE papers SET tracker_status=?, lab=? WHERE id=?', status, labId, it.paper_id);
  if (status === 'confirmed') scheduleBursts();
  invalidateOverview();
  return { itemId, status, lab: labId, level: d.breakthrough_level };
}
export async function judgeItems(ids) {
  const out = { judged: 0, queued: 0, errors: [] };
  const sys = fill(getPrompt('judge').system, {}) + `\n候选实验室：${labs().map(l => `${l.id}=${l.name}(${l.aliases.join('/')})`).join('；')}`;
  if (routeFor('tracker') === 'model') {
    // 并发评审（R8-P2-07）：最多 3 路并行调用 LLM，此前 40 条串行（单条失败/慢请求会拖住整批）
    let next = 0; const total = ids.length;
    const worker = async () => {
      while (next < total) {
        const id = ids[next++];
        const it = q1('SELECT * FROM tracker_items WHERE id=?', id); if (!it) continue;
        const p = it.paper_id ? q1('SELECT * FROM papers WHERE id=?', it.paper_id) : null;
        const input = judgeInput(it, p);
        try {
          const r = await llmCall({ nodeKey: 'judge:' + id, tier: 'low', system: sys, userTpl: '{{INPUT}}', items: [{ key: 'meta', title: '论文元数据', priority: 1, text: input }], maxTokens: 700 });
          applyJudge(id, r.data); out.judged++;
        } catch (e) { out.errors.push({ id, error: e.message.slice(0, 160) }); }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, Math.max(1, total)) }, worker));
  } else {
    for (const id of ids) {
      const it = q1('SELECT * FROM tracker_items WHERE id=?', id); if (!it) continue;
      const p = it.paper_id ? q1('SELECT * FROM papers WHERE id=?', it.paper_id) : null;
      // 去重：同一 tracker_item 已有 pending 的 judge 任务时不再重复建（此前连续两次调用各建一条，实测 40 项 × 2 条待处理）
      const key = 'judge:' + id;
      if (q1("SELECT id FROM agent_tasks WHERE node_key=? AND status='pending'", key)) { out.queued++; continue; }
      const taskId = createAgentTask({ runId: null, paperId: p?.id || null, nodeKey: key, title: `追踪评审：《${(p?.title || it.id).slice(0, 60)}》`, system: sys, contextText: judgeInput(it, p), schema: JUDGE_SCHEMA });
      run('UPDATE tracker_items SET payload=? WHERE id=?', S({ ...J(it.payload, {}), judgeTask: taskId }), id); out.queued++;
    }
  }
  emit('tracker', 'judge', out);
  return out;
}
export function onAgentTaskSubmitted(task, data) {
  if (task.node_key?.startsWith('judge:')) applyJudge(task.node_key.slice(6), data);
  if (task.node_key?.startsWith('event:')) { try { applyVerify(task.node_key.slice(6), data); } catch (e) { console.error('[events] applyVerify', e.message); } }
  // 速读任务：结果进 briefs 表（不建 run/node，不进精读管线）
  if (task.node_key === 'digest') { try { saveBrief(task.paper_id, data, task.reviewer); } catch (e) { console.error('[digest] save', e.message); } }
  invalidateOverview();
  emit('tracker', 'state', trackerState());
}

// ---------- 调度器 ----------
// 后台触发一轮速读：单飞由 pumpDigest 内部保证；完成后刷新概览，有产出/错误时推送 SSE。
function kickDigest() {
  return pumpDigest()
    .catch(e => { console.error('[tracker] digest', e.message); return null; })
    .then(r => { if (r && !r.skipped && (r.created || r.errors?.length)) { invalidateOverview(); try { emit('tracker', 'digest', r); } catch {} } return r; });
}
let dueTimer = null;
export function startScheduler() {
  clearInterval(dueTimer); dueTimer = setInterval(() => tick().catch(() => {}), 60000);
  setTimeout(async () => {
    try { pumpDeepRead(); } catch {}
    try { fallbackStaleWaiting(); } catch {}
    try { cleanupPendingAgentTasks(); } catch {}
    try { recoverOrphanWaiting(); } catch {}
    kickDigest();
    try { scheduleMathSync(0); } catch {}
    bootCatchUp();
  }, 15000);
}
function bootCatchUp() {
  // 未手动回填也按回看天数执行每日扫描（台账 F-24：此前未 backfilled 直接 return，默认开启的每日扫描永不执行）
  const s = getSetting('tracker.schedule', {}); if (!s.enabled) return;
  const last = getSetting('tracker.lastScanAt', null);
  if (!last || Date.now() - new Date(last).getTime() > 26 * 3600e3) runScan({ manual: false }).catch(e => console.error('[tracker]', e.message));
}
let ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const s = getSetting('tracker.schedule', {});
    try { pumpDeepRead(); } catch {}
    // 等待 Agent 的运行若长期无人领取（且当前无 Agent 会话/无强制 agent），自动交还 provider 继续（见 engine.fallbackStaleWaiting）
    try { fallbackStaleWaiting(); } catch (e) { console.error('[tracker] fallback', e.message); }
    // 清理超时未认领的 pending 任务（无主任务取消；绑定运行的交还并唤醒孤儿等待运行），再回收无执行器的孤儿等待运行（R5-3）
    try { cleanupPendingAgentTasks(); } catch (e) { console.error('[tracker] cleanup', e.message); }
    try { recoverOrphanWaiting(); } catch (e) { console.error('[tracker] recover', e.message); }
    kickDigest(); // 不 await：速读一轮可能耗时数分钟，避免阻塞到点的每日扫描
    if (!s.enabled) return;
    const nowD = new Date(); const due = scheduleDue(s.time, nowD);
    const last = getSetting('tracker.lastScanAt', null);
    if (nowD >= due && (!last || new Date(last) < due)) await runScan({});
  } finally { ticking = false; }
}

// 概览被三个轮询器同时打：/api/bootstrap（外壳 8s）、/api/tracker/overview（追踪页 6s）、/api/stats（仪表盘 6s）。
// 每次要跑 20 条 COUNT/GROUP BY（warm ~60ms，冷页 ~220ms）并序列化出 90KB → 3s 内复用同一份，写操作显式失效。
let _ovCache = null;
export function invalidateOverview() { _ovCache = null; invalidateHubOverview(); }
export function trackerOverview() {
  if (_ovCache && Date.now() - _ovCache.at < 15000) return _ovCache.val;
  const c = (sql, ...p) => q1(sql, ...p)?.c || 0;
  const val = {
    mode: routeFor('tracker'), scanning, backfilling, digest: digestCounts(),
    backfilled: getSetting('tracker.backfilled', null), backfillState: getSetting('tracker.backfillState', null),
    cursor: getSetting('tracker.cursor', null), lastScanAt: getSetting('tracker.lastScanAt', null), lastScan: getSetting('tracker.lastScan', null),
    schedule: getSetting('tracker.schedule', {}), labs: labs(), fields: getSetting('tracker.fields', []),
    counts: {
      total: c("SELECT COUNT(*) c FROM tracker_items WHERE kind='paper'"),
      confirmed: c("SELECT COUNT(*) c FROM tracker_items WHERE kind='paper' AND status='confirmed'"),
      rejected: c("SELECT COUNT(*) c FROM tracker_items WHERE kind='paper' AND status='rejected'"),
      needs_review: c("SELECT COUNT(*) c FROM tracker_items WHERE kind='paper' AND status='needs_review'"),
      late: c("SELECT COUNT(*) c FROM tracker_items WHERE kind='paper' AND late=1"),
      solved: c("SELECT COUNT(*) c FROM tracker_items WHERE kind='paper' AND is_solved=1"),
      major: c("SELECT COUNT(*) c FROM tracker_items WHERE kind='paper' AND breakthrough_level>=2"),
      read: c("SELECT COUNT(*) c FROM papers WHERE source='tracker' AND status='read'"),
      reading: c("SELECT COUNT(*) c FROM runs WHERE kind='tracker' AND status IN ('queued','running','waiting_agent')"),
      queue: c("SELECT COUNT(*) c FROM papers WHERE source='tracker' AND tracker_status='confirmed' AND status='new' AND COALESCE(import_type,'')<>'hub'"),
      queueHub: c("SELECT COUNT(*) c FROM tracker_items t JOIN papers p ON p.id=t.paper_id WHERE t.kind='hub' AND t.status='confirmed' AND p.status='new'"),
      readHub: c("SELECT COUNT(*) c FROM tracker_items t JOIN papers p ON p.id=t.paper_id WHERE t.kind='hub' AND p.status='read'"),
      repos: c("SELECT COUNT(*) c FROM github_repos"),
      briefed: c('SELECT COUNT(*) c FROM briefs'),
      digestPending: c("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'"),
    },
    byLab: q("SELECT lab, status, COUNT(*) n FROM tracker_items WHERE kind='paper' GROUP BY lab, status"),
    byField: q("SELECT field, COUNT(*) n FROM tracker_items WHERE kind='paper' AND status='confirmed' GROUP BY field"),
    byDay: q("SELECT event_date d, lab, COUNT(*) n FROM tracker_items WHERE kind='paper' AND status='confirmed' AND event_date >= ? GROUP BY event_date, lab ORDER BY event_date", addDays(day(), -60)),
    sources: q('SELECT * FROM tracker_sources ORDER BY id').map(r => ({ ...r, stats: J(r.stats, {}), cursor: J(r.cursor, {}) })),
    bursts: q('SELECT * FROM bursts ORDER BY score DESC, window_start DESC LIMIT 30').map(b => ({ ...b, labs: J(b.labs, []), paper_ids: J(b.paper_ids, []) })),
    activeRuns: q1("SELECT COUNT(*) c FROM runs WHERE kind='tracker' AND status IN ('queued','running','waiting_agent')").c,
  };
  _ovCache = { at: Date.now(), val };
  return val;
}
// 条目状态 / 实验室变更后重算同期交卷：computeBursts 要扫 1.1 万条已确认条目（~0.3–2s），
// 原先在 PUT /api/tracker/items/:id 里同步调用，点一下「确认」整个服务就卡 2 秒。改为延迟合并执行，并在完成后再失效概览缓存。
let _burstTimer = null;
export function scheduleBursts(ms = 350) {
  if (_burstTimer) return;
  _burstTimer = setTimeout(() => {
    _burstTimer = null;
    try { computeBursts(); } catch (e) { console.error('[tracker] computeBursts', e.message); }
    invalidateOverview();
  }, ms);
}
export { daysAgo, pumpDigest, digestCounts, tick, bootCatchUp };
