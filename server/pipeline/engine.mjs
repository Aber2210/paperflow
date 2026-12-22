// 工作流引擎：DAG 顺序执行、断点续跑、SSE 事件、无模型时自动转 Agent（等待期间释放并发槽）
// 路由口径（2026-12-22 晚）：默认 Agent 处理；外部 provider 只处理两类主动操作：
//   ① 手动导入的论文（直连通道 direct：用户手工导入，由 provider 直接执行，不进 Agent 等待队列）；
//   ② 手动激活的运行/流水线队列（trigger 为 manual / tracker-manual：点「精读 / 开始精读 / 批量精读 / 精读未读材料」等）；
// 追踪器自动收录、自动深读（tracker-auto）、每日速读/评审/核查等后台任务默认交 Agent；显式 force 或「切模型」可改派。
import { q, q1, run, now, uid, S, J, getSetting, tx, rowToPaper } from '../db.mjs';
import { emit, hasSse } from '../http.mjs';
import { llmCall, routeFor, agentBudget, createAgentTask, waitAgentTask, agentPresenceActive, activeModels, LEASE_MS } from '../llm/index.mjs';
import { compile, tok } from './compiler.mjs';
import { workflowFor } from '../skills.mjs';
import { handlers } from './steps.mjs';
import { getPaper, updatePaper } from '../ingest/import.mjs';

// 普通通道并发槽：Agent 模式下运行在等待 Agent 期间会释放槽位，所以槽位不是瓶颈；
// 真正限制「同时在途的论文数」的是下方 pump() 的在途上限（MAX_CONCURRENT + 4）。
// 由设置项 tracker.normalConcurrency 控制（默认 12 → 在途上限 16），避免一次只跑 2 篇把队列堵死。
const MAX_CONCURRENT = Math.max(1, +getSetting('tracker.normalConcurrency', 12) || 12); let slots = MAX_CONCURRENT; const waiters = [];
const acquire = () => slots > 0 ? (slots--, Promise.resolve()) : new Promise(r => waiters.push(r));
const release = () => { const w = waiters.shift(); if (w) w(); else slots++; };
// 直连通道的并发槽与在途上限独立于普通通道：普通通道被 waiting_agent 占满时，手工导入的论文仍能立即执行
const directLimit = () => Math.max(1, +getSetting('tracker.directConcurrency', 4) || 4);
let dslots = 0; const dwaiters = [];
const dAcquire = () => { const lim = directLimit(); if (dslots < lim) { dslots++; return Promise.resolve(); } return new Promise(r => dwaiters.push(r)); };
const dRelease = () => { const w = dwaiters.shift(); if (w) w(); else dslots = Math.max(0, dslots - 1); };
const queue = []; const dqueue = []; const scheduled = new Set(); const inflight = new Set(); const dinflight = new Set();
// live：本进程内仍有存活执行器的运行（含 parked 等待 Agent 中的）。孤儿回收据此区分「有执行器在等」与「只剩 DB 行的等待运行」。
const live = new Set();
// parked：已进入 waiting_agent、等待外部 Agent 领取的运行。它们不占「在途」名额：
// 此前把它们算在 inflight 里，8 个 parked（cap = normalConcurrency+4 = 8）就把引擎塞满，
// 之后所有新运行永远停在 queued（12-15 实测 9 个 tracker-manual 运行被饿死），与「等待 Agent 期间释放并发槽」的设计相悖。
const parked = new Set(); const unparkWaiters = []; let reservedInflight = 0;
const inflightCap = () => MAX_CONCURRENT + 4;
const ACTIVE = "('queued','running','waiting_agent')";
// 论文归属（决定解读路由）：
//   manual  —— 用户手工导入的论文：优先由外部 provider 直接解读，走直连通道，不进 Agent 等待队列；
//   tracker —— 追踪器收录，或事件台账核实后挂上的可读材料（event-materials）：默认交给 Agent 解读。
// 两类都可以在界面上点「手动解读」强制改走 provider（force: 'model'）或 Agent（force: 'agent'）。
export const originOf = (p) => {
  if (!p) return 'tracker';
  if (p.source === 'tracker') return 'tracker';
  const cols = Array.isArray(p.collections) ? p.collections : J(p.collections, []) || [];
  return cols.includes('event-materials') ? 'tracker' : 'manual';
};
const isDirectPaper = (p) => originOf(p) === 'manual';
const runIsDirect = (r) => {
  if (!r) return false;
  const cfg = J(r.config, {}) || {};
  if (cfg.lane) return cfg.lane === 'direct';
  if (cfg.mode === 'model' || cfg.mode === 'agent') return cfg.mode === 'model';
  return isDirectPaper(q1('SELECT source, collections FROM papers WHERE id=?', r.paper_id));
};

// 路由解析（R7，startRun 与 makeCtx 共用，纯函数便于单测）：
//   · 显式 force（界面「手动解读 / 交给 Agent / 切通道」）优先；
//   · 手动导入的论文（kind='manual' / direct）与手动激活的运行（trigger 为 manual / tracker-manual）在有模型时走 provider；
//   · 后台自动任务（tracker-auto 等）默认 Agent；显式 tracker.agentOnly=false 才允许走 provider。
export function routeOfRun({ kind, trigger, force, direct = false } = {}) {
  if (force === 'model' || force === 'agent') return force;
  const t = trigger || '';
  const manual = t === 'manual' || t === 'tracker-manual';
  return routeFor(direct || kind === 'manual' ? 'manual' : (kind || 'tracker'), { manual });
}

export function startRun(paperId, opts = {}) {
  const paper = getPaper(paperId); if (!paper) throw Object.assign(new Error('论文不存在'), { status: 404 });
  if (paper.status === 'read' && !opts.reread) { const last = q1("SELECT id FROM runs WHERE paper_id=? AND status='done' ORDER BY created_at DESC LIMIT 1", paperId); if (last) return { id: last.id, resumed: true, done: true }; }
  const active = q1(`SELECT id FROM runs WHERE paper_id=? AND status IN ${ACTIVE} ORDER BY created_at DESC LIMIT 1`, paperId);
  if (active) return { id: active.id, resumed: true };
  const skill = (opts.skillId && q1('SELECT * FROM skills WHERE id=?', opts.skillId)) || q1('SELECT * FROM skills WHERE is_default=1 AND enabled=1') || q1('SELECT * FROM skills WHERE id=?', 'literature-deep-reading');
  if (!skill) throw Object.assign(new Error('没有可用技能，请先在设置中导入'), { status: 400 });
  const wf = workflowFor(skill); const id = uid('run_'); const t = now();
  const kind = originOf(paper) === 'manual' ? 'manual' : 'tracker';
  const trigger = opts.trigger || 'manual';
  // 新默认路由（2026-12-22 晚）：手动导入论文 / 手动激活运行走 provider；后台自动任务默认 Agent
  const route = routeOfRun({ kind, trigger, force: opts.force });
  const direct = route === 'model'; const lane = direct ? 'direct' : 'normal';
  run('INSERT INTO runs(id,paper_id,kind,skill_id,status,progress,created_at,config,stats,trigger) VALUES(?,?,?,?,?,?,?,?,?,?)', id, paperId, kind, skill.id, 'queued', 0, t, S({ workflow: wf, mode: route, lane, forced: opts.force || null, skill: { id: skill.id, name: skill.name, version: skill.version } }), '{}', trigger);
  wf.nodes.forEach((n, i) => run('INSERT INTO nodes(run_id,key,title,phase,idx,status,tier,deps) VALUES(?,?,?,?,?,?,?,?)', id, n.key, n.title, n.phase, i, 'idle', n.tier, S(n.deps)));
  updatePaper(paperId, { status: 'queued' });
  enqueue(id, direct);
  return { id, nodes: wf.nodes.length, lane, route };
}

export function enqueue(runId, direct = false) { if (scheduled.has(runId)) return; scheduled.add(runId); (direct ? dqueue : queue).push(runId); pump(); }
// 唤醒等待「在途」名额的已唤醒运行：先按人头预留名额，再放新运行，避免排队运行把回归的 parked 运行再次饿死
function grantUnpark() {
  while (unparkWaiters.length && inflight.size + reservedInflight < inflightCap()) { reservedInflight++; unparkWaiters.shift()(); }
}
// waiting_agent 期间让出在途名额（返回 true 表示确实由本函数让出，等待结束后需要 reacquireInflight）
function parkRun(runId) { if (!inflight.delete(runId)) return false; parked.add(runId); pump(); return true; }
async function reacquireInflight(runId, gen) {
  parked.delete(runId);
  if (isStale(runId, gen)) return false;
  if (inflight.size + reservedInflight < inflightCap()) { inflight.add(runId); return true; }
  await new Promise(r => unparkWaiters.push(r));
  reservedInflight--;
  if (isStale(runId, gen)) { pump(); return false; }
  inflight.add(runId); return true;
}
// 换代后重新入队的运行：queue 里被弹到但旧执行器还在途时先记到 pendingGen，待旧执行器收尾时再放行。
const pendingGen = new Set();
function flushPendingGen() {
  for (const id of [...pendingGen]) {
    if (inflight.has(id) || dinflight.has(id)) continue;
    pendingGen.delete(id);
    const r = q1('SELECT * FROM runs WHERE id=?', id);
    scheduled.delete(id);
    if (r && r.status === 'queued') enqueue(id, runIsDirect(r));
  }
}
function pump() {
  grantUnpark();
  // 直连通道：手工导入的论文直接走外部 provider，不受普通通道 waiting_agent 占位影响
  while (dinflight.size < directLimit() && dqueue.length) {
    const id = dqueue.shift();
    if (dinflight.has(id)) { pendingGen.add(id); continue; }
    dinflight.add(id); live.add(id);
    const gen = runState(id)?.generation || 0;
    executeRun(id, gen).catch(e => console.error('[run]', id, e)).finally(() => { dinflight.delete(id); live.delete(id); flushPendingGen(); pump(); });
  }
  while (inflight.size + reservedInflight < inflightCap() && queue.length) {
    const id = queue.shift();
    if (inflight.has(id)) { pendingGen.add(id); continue; }
    inflight.add(id); live.add(id);
    const gen = runState(id)?.generation || 0;
    executeRun(id, gen).catch(e => console.error('[run]', id, e)).finally(() => { inflight.delete(id); parked.delete(id); live.delete(id); flushPendingGen(); pump(); });
  }
}

const setRun = (id, patch) => { const keys = Object.keys(patch); if (!keys.length) return; run(`UPDATE runs SET ${keys.map(k => `${k}=?`).join(',')} WHERE id=?`, ...keys.map(k => typeof patch[k] === 'object' && patch[k] !== null ? S(patch[k]) : patch[k]), id); };
const setNode = (runId, key, patch) => { const keys = Object.keys(patch); run(`UPDATE nodes SET ${keys.map(k => `${k}=?`).join(',')} WHERE run_id=? AND key=?`, ...keys.map(k => typeof patch[k] === 'object' && patch[k] !== null ? S(patch[k]) : patch[k]), runId, key); };
const isCancelled = (id) => q1('SELECT status FROM runs WHERE id=?', id)?.status === 'cancelled';
// 运行代际（台账 F-03 / F-15）：skip / retry / cancel 都会把 runs.generation +1。
// 旧代执行器在每个写回点校验 (generation 一致且未取消)，发现过期就静默退出，不再回写节点、任务或 llm_calls。
const runState = (id) => q1('SELECT status, generation FROM runs WHERE id=?', id);
const isStale = (runId, gen) => { const r = runState(runId); return !r || r.status === 'cancelled' || (r.generation || 0) !== gen; };

function nodeSummary(n) { return { key: n.key, title: n.title, phase: n.phase, idx: n.idx, status: n.status, model: n.model, tier: n.tier, progress: J(n.progress), tokens_in: n.tokens_in, tokens_out: n.tokens_out, error: n.error, started_at: n.started_at, finished_at: n.finished_at, deps: J(n.deps, []) }; }
// 只取摘要真正用到的列：原 `SELECT * FROM nodes` 会把 input/output/log（单列最长 79 万字符，全表 138MB）整行读出来再丢弃，
// 详情页 4s 轮询与广播都白读这些大字段。
const NODE_SUMMARY_COLS = 'key, title, phase, idx, status, model, tier, progress, tokens_in, tokens_out, error, started_at, finished_at, deps';
export function runSummary(r) {
  const nodes = q(`SELECT ${NODE_SUMMARY_COLS} FROM nodes WHERE run_id=? ORDER BY idx`, r.id);
  const cfg = J(r.config, {}) || {};
  const paper = q1('SELECT title, source, collections, arxiv_id FROM papers WHERE id=?', r.paper_id);
  return { id: r.id, paper_id: r.paper_id, kind: r.kind, status: r.status, progress: +(r.progress || 0).toFixed(3), current: r.current, created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at, trigger: r.trigger, stats: J(r.stats, {}), nodes: nodes.map(nodeSummary),
    mode: cfg.mode || null, lane: cfg.lane || (runIsDirect(r) ? 'direct' : 'normal'), forced: cfg.forced || null, skill: cfg.skill || null,
    paper: paper ? { ...paper, origin: originOf(paper) } : null };
}

// 列表专用批量摘要（/api/runs）：原实现对每行调 runSummary → 每行 1 次 `SELECT * FROM nodes`（读全部大字段）+ 1 次 papers 查询。
// 200 行 = 3,600 次大字段读取：最新 200 条 0.64s / status=done 的 200 条 4.7s（期间事件循环被同步 SQL 独占），响应 1.26MB，前端每 6s 轮询。
// 现为：1 次批量节点查询（lite 只取 key/title/status/model）+ 1 次 papers 查询；lite 节点正好是 MiniFlow 渲染所需字段。
export function runSummaries(rows, { lite = false } = {}) {
  if (!rows.length) return [];
  const ids = rows.map(r => r.id);
  const ph = ids.map(() => '?').join(',');
  const cols = lite ? 'run_id, key, title, status, model' : `run_id, ${NODE_SUMMARY_COLS}`;
  const byRun = {};
  for (const n of q(`SELECT ${cols} FROM nodes WHERE run_id IN (${ph}) ORDER BY run_id, idx`, ...ids)) (byRun[n.run_id] ||= []).push(lite ? { key: n.key, title: n.title, status: n.status, model: n.model } : nodeSummary(n));
  const pids = [...new Set(rows.map(r => r.paper_id).filter(Boolean))];
  const papers = pids.length ? Object.fromEntries(q(`SELECT id, title, source, collections, arxiv_id FROM papers WHERE id IN (${pids.map(() => '?').join(',')})`, ...pids).map(p => [p.id, p])) : {};
  return rows.map(r => {
    const cfg = J(r.config, {}) || {}; const paper = papers[r.paper_id];
    return { id: r.id, paper_id: r.paper_id, kind: r.kind, status: r.status, progress: +(r.progress || 0).toFixed(3), current: r.current, created_at: r.created_at, started_at: r.started_at, finished_at: r.finished_at, trigger: r.trigger, stats: J(r.stats, {}), nodes: byRun[r.id] || [],
      mode: cfg.mode || null, lane: cfg.lane || (runIsDirect(r) ? 'direct' : 'normal'), forced: cfg.forced || null, skill: cfg.skill || null,
      paper: paper ? { ...paper, origin: originOf(paper) } : null };
  });
}

// 在途 LLM 调用的取消控制（R8-P2-03）：cancel / retry / skip / 切通道换代时主动 abort 旧代 fetch，不再白等 120s。
const runAbort = new Map();
export function abortRunCalls(runId) {
  const set = runAbort.get(runId); if (!set) return;
  for (const ctl of [...set]) { try { ctl.abort(); } catch {} }
}
function registerAbort(runId, ctl) { let s = runAbort.get(runId); if (!s) runAbort.set(runId, s = new Set()); s.add(ctl); }
function unregisterAbort(runId, ctl) { const s = runAbort.get(runId); if (!s) return; s.delete(ctl); if (!s.size) runAbort.delete(runId); }

function makeCtx(runId, gen = 0) {
  const ctx = { runId, gen, ledgers: [], usage: { in: 0, out: 0, calls: 0, agent: 0 }, lastVia: null, lastModel: null };
  const abortCtl = new AbortController(); ctx.signal = abortCtl.signal; ctx._abortCtl = abortCtl; registerAbort(runId, abortCtl);
  // 本执行器是否已过期：运行被取消，或被 skip/retry/cancel 换代（此时旧执行器不得再写任何状态）
  ctx.stale = () => isStale(runId, gen);
  const row = q1('SELECT * FROM runs WHERE id=?', runId);
  const kind = row?.kind; const cfg = J(row?.config, {}) || {}; const trigger = row?.trigger || '';
  ctx.kind = kind; ctx.direct = runIsDirect(row);
  // 路由口径（2026-12-22 晚）：显式 forced 优先（「手动解读 / 切模型 / 切 Agent」）；其余按当前策略重新判定：
  // 手动导入（direct）与手动激活（manual / tracker-manual）走 provider，后台自动任务默认 Agent。
  // 这样旧版本按「默认模型」写下的 cfg.mode='model'（forced 为空）在重启/恢复后会回归新默认策略，不会继续自动烧 provider。
  ctx.route = routeOfRun({ kind, trigger, force: cfg.forced, direct: ctx.direct });
  if (ctx.route !== cfg.mode) { try { run('UPDATE runs SET config=? WHERE id=?', S({ ...cfg, mode: ctx.route }), runId); } catch {} }
  ctx.acq = ctx.direct ? dAcquire : acquire; ctx.rel = ctx.direct ? dRelease : release;
  ctx.paperId = q1('SELECT paper_id FROM runs WHERE id=?', runId)?.paper_id;
  // 断点续跑用的文档改为惰性加载（R8-P2-01/14）：只有真正进入需要 ctx.doc 的节点时才读 docs 并 JSON.parse（单篇可达 9.7MB）；
  // 旧实现在 makeCtx 里预加载并解析，随后 ingest 又 SELECT/stringify/parse 一遍。
  let docVal = undefined;
  try {
    Object.defineProperty(ctx, 'doc', {
      enumerable: true, configurable: true,
      get() {
        if (docVal === undefined) {
          const raw = q1('SELECT doc FROM docs WHERE paper_id=?', ctx.paperId)?.doc;
          if (raw) { try { docVal = J(raw); } catch { docVal = null; } } else docVal = null;
        }
        return docVal;
      },
      set(v) { docVal = v; },
    });
  } catch { ctx.doc = null; }
  // 节点级论文元数据缓存（R8-P2-14）：只取节点实际用到的列（不读 reading/figures 等大字段），同一执行器内只查一次
  let paperCache = null, paperLoaded = false;
  ctx.paper = () => {
    if (!paperLoaded) {
      paperLoaded = true;
      const r = q1('SELECT id, source, kind, title, title_zh, authors, year, doi, arxiv_id, venue, abstract, status, collections, tags, lab, field, tracker_status, meta, created_at, updated_at FROM papers WHERE id=?', ctx.paperId);
      paperCache = r ? rowToPaper(r) : null;
    }
    return paperCache;
  };
  // 暴露取消查询：多批次节点（map 逐分片、block06 分批）必须自己在循环里检查，
  // 否则一次取消只会等该节点跑完全部分片才生效 —— 实测取消后 map 又跑了 18 分钟、
  // 烧掉 9 万 tokens 才被发现（台账 A2-8）。
  ctx.cancelled = () => ctx.stale();
  ctx.out = (key) => { const n = q1('SELECT status, output FROM nodes WHERE run_id=? AND key=?', runId, key); return n && n.status === 'done' ? J(n.output, null) : null; };
  ctx.log = async (msg) => { if (ctx.stale()) return; run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'log', S({ msg })); emit('run:' + runId, 'log', { msg }); };
  ctx.progress = (p) => { if (ctx.stale()) return; const cur = q1("SELECT key FROM nodes WHERE run_id=? AND status='running'", runId); if (cur) { setNode(runId, cur.key, { progress: p }); emit('run:' + runId, 'node', { key: cur.key, progress: p }); } };
  let lastDelta = 0; let buf = '';
  const onDelta = (d) => { buf += d; const t = Date.now(); if (t - lastDelta > 280) { lastDelta = t; emit('run:' + runId, 'delta', { key: ctx.currentNode, text: buf.slice(-600) }); } };
  ctx.llm = async (o) => {
    ctx.ledgers = [];
    for (let loop = 0; loop < 4; loop++) {
      if (ctx.stale()) throw new Error('运行已取消');
      if (ctx.route === 'model') {
        try {
          const r = await llmCall({ runId, nodeKey: o.nodeKey, tier: o.tier, system: o.system, userTpl: o.userTpl, items: o.items, json: true, maxTokens: o.maxTokens, onDelta: o.onDelta ? onDelta : undefined, schema: o.schema, generation: gen, signal: ctx.signal });
          if (ctx.stale()) throw new Error('运行已取消');
          ctx.usage.in += r.usage.in; ctx.usage.out += r.usage.out; ctx.usage.calls++; ctx.lastVia = 'model'; ctx.lastModel = r.model; ctx.ledgers.push(r.ledger);
          const cur = q1('SELECT tokens_in, tokens_out FROM nodes WHERE run_id=? AND key=?', runId, o.nodeKey);
          setNode(runId, o.nodeKey, { model: r.model, tokens_in: (cur?.tokens_in || 0) + r.usage.in, tokens_out: (cur?.tokens_out || 0) + r.usage.out });
          return r;
        } catch (e) {
          // 取消 / 换代：直接终止，不转 Agent
          if (ctx.stale() || e.cancelled || /运行已取消/.test(e.message || '')) throw new Error('运行已取消');
          // 模型链失败（全链不可用或全链报错）：记录错误后转 Agent 接管，生成 pending 任务并进入 waiting_agent（台账 F-09）
          if (o.nodeKey) {
            run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'error', S({ msg: `模型调用失败，转 Agent 接管：${e.message}`, node: o.nodeKey }));
            emit('run:' + runId, 'log', { msg: `模型调用失败，转 Agent 接管：${String(e.message).slice(0, 200)}` });
            ctx.ledgers.push({ via: 'model_failed', error: String(e.message).slice(0, 300) });
          }
        }
      }
      if (ctx.stale()) throw new Error('运行已取消');
      // ---- Agent 接管 ----
      const compiled = compile(o.items, agentBudget() - (o.maxTokens || 2000));
      const extras = o.userTpl.replace(/\{\{INPUT\}\}/g, '').trim();
      let task = q1("SELECT id FROM agent_tasks WHERE run_id=? AND node_key=? AND status='pending' ORDER BY created_at LIMIT 1", runId, o.nodeKey);
      const taskId = task?.id || createAgentTask({ runId, paperId: ctx.paper().id, nodeKey: o.nodeKey, title: o.label || o.nodeKey, system: o.system + (extras ? '\n\n' + extras : ''), contextText: compiled.text, schema: o.schema });
      ctx.ledgers.push({ ...compiled.ledger, via: 'agent' });
      setNode(runId, o.nodeKey, { status: 'waiting_agent', model: 'agent', progress: { agentTask: taskId } });
      setRun(runId, { status: 'waiting_agent', current: o.nodeKey });
      run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'agent', S({ task: taskId, label: o.label }));
      emit('run:' + runId, 'node', { key: o.nodeKey, status: 'waiting_agent', agentTask: taskId }); broadcast(runId);
      ctx.rel(); // 等待期间不占用并发槽
      // 同时让出「在途」名额：否则 parked 的运行会占满 inflight cap，把排队中的新运行全部饿死
      const yielded = parkRun(runId);
      let res;
      try {
        try { res = await waitAgentTask(taskId, () => ctx.stale()); }
        finally { if (yielded) await reacquireInflight(runId, gen); }
      }
      catch (e) { await ctx.acq(); if (ctx.stale() || isCancelled(runId) || /cancelled/.test(e.message || '')) throw new Error('运行已取消');
        // 交还 provider（手动「交接给模型」或 fallbackStaleWaiting 自动兜底）：把本运行切到 model 路由并持久化到 config，
        // 本轮循环 continue 后走 llmCall，后续节点也继续用 provider。此前只 continue 不改 route，会再次进入 Agent 分支
        // 重新生成一个 pending 任务 —— 交接等于没发生，运行永远停在 waiting_agent。
        if (/handed_over/.test(e.message)) {
          ctx.route = 'model';
          const c = J(q1('SELECT config FROM runs WHERE id=?', runId)?.config, {}) || {}; c.mode = 'model'; c.forced = 'model';
          run('UPDATE runs SET config=? WHERE id=?', S(c), runId);
          // 状态也要从 waiting_agent 改回 running：否则运行在 provider 上继续跑，流水线/概览却一直显示「等待 Agent」
          setRun(runId, { status: 'running' });
          setNode(runId, o.nodeKey, { status: 'running', progress: null });
          run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'log', S({ msg: `节点 ${o.nodeKey}：无 Agent 接手，已交还 provider 继续` }));
          continue;
        }
        throw e; }
      await ctx.acq();
      if (ctx.stale()) throw new Error('运行已取消');
      run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'agent_done', S({ task: taskId }));
      const text = res.text || '';
      ctx.usage.in += tok(compiled.text); ctx.usage.out += tok(text); ctx.usage.agent++; ctx.lastVia = 'agent'; ctx.lastModel = 'agent';
      setNode(runId, o.nodeKey, { status: 'running', progress: null });
      setRun(runId, { status: 'running' });
      return { ok: true, text, data: res.data || J(null), usage: { in: tok(compiled.text), out: tok(text) }, ms: 0, provider: 'agent', model: 'agent', via: 'agent', ledger: compiled.ledger };
    }
    throw new Error('LLM 调用循环异常');
  };
  return ctx;
}

function broadcast(runId) { if (!hasSse('runs')) return; const r = q1('SELECT * FROM runs WHERE id=?', runId); if (r) emit('runs', 'run', runSummary(r)); }

async function executeRun(runId, gen = 0) {
  let r = q1('SELECT * FROM runs WHERE id=?', runId); if (!r) return;
  // 已被取消/完成，或入队后已被 skip/retry 换代（gen 过期）：本执行器什么都不做
  if ((r.generation || 0) !== gen || r.status === 'cancelled' || r.status === 'done') return;
  const cfg = J(r.config, {}); const defs = Object.fromEntries((cfg.workflow?.nodes || []).map(n => [n.key, n]));
  const ctx = makeCtx(runId, gen);
  setRun(runId, { status: 'running', started_at: r.started_at || now(), finished_at: null });
  broadcast(runId);
  try {
    // 窄列：不读 input/output/log（单列最长 79 万字符，nodes 表 138MB）；runNode 只用到 key/status/started_at 等
    const nodes = q('SELECT run_id, key, title, phase, idx, status, model, tier, started_at, deps FROM nodes WHERE run_id=? ORDER BY idx', runId);
    for (const n of nodes) {
      if (ctx.stale()) return;
      if (n.status === 'done' || n.status === 'skipped') continue;
      const def = defs[n.key] || {}; ctx.currentNode = n.key;
      await ctx.acq();
      if (ctx.stale()) { ctx.rel(); return; }
      try { await runNode(ctx, n, def, nodes.length); }
      finally { ctx.rel(); }
      if (ctx.stale()) return;
      r = q1('SELECT status FROM runs WHERE id=?', runId); if (r.status === 'failed' || r.status === 'cancelled') return;
    }
    if (ctx.stale()) return;
    const paper = ctx.paper();
    setRun(runId, { status: 'done', progress: 1, current: null, finished_at: now(), stats: ctx.usage });
    if (paper.status !== 'read') updatePaper(paper.id, { status: paper.status === 'queued' || paper.status === 'reading' ? 'read' : paper.status });
    run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'run', S({ status: 'done' }));
    emit('run:' + runId, 'run', { status: 'done' }); broadcast(runId);
  } catch (e) {
    if (ctx.stale()) return;
    setRun(runId, { status: 'failed', finished_at: now(), stats: ctx.usage }); releasePaper(runId);
    run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'error', S({ msg: e.message }));
    emit('run:' + runId, 'error', { msg: e.message }); broadcast(runId);
  } finally {
    unregisterAbort(runId, ctx._abortCtl);
  }
}

async function runNode(ctx, n, def, total) {
  const runId = ctx.runId;
  if (ctx.stale()) return;
  setNode(runId, n.key, { status: 'running', started_at: n.started_at || now(), error: null });
  setRun(runId, { current: n.key });
  emit('run:' + runId, 'node', { key: n.key, status: 'running' }); broadcast(runId);
  try {
    const handler = handlers[def.handler] || handlers.generic;
    const out = await handler(ctx, { node: n, def });
    if (ctx.stale()) return;
    const done = q1("SELECT COUNT(*) c FROM nodes WHERE run_id=? AND status IN ('done','skipped')", runId).c;
    const progress = +(done / total).toFixed(3);
    setNode(runId, n.key, { status: 'done', finished_at: now(), output: S(out.output ?? null), progress: null, tier: def.tier || null, input: S({ ledgers: ctx.ledgers, via: ctx.lastVia }) });
    setRun(runId, { progress });
    emit('run:' + runId, 'node', { key: n.key, status: 'done', progress }); broadcast(runId);
  } catch (e) {
    // 旧代执行器（被 skip/retry/cancel 换代）：静默退出，不把 skipped 等新状态覆盖回 idle
    if (ctx.stale()) return;
    if (/取消/.test(e.message)) { setNode(runId, n.key, { status: 'idle', progress: null }); return; }
    setNode(runId, n.key, { status: 'failed', error: e.message.slice(0, 600), progress: null, finished_at: now() });
    setRun(runId, { status: 'failed', finished_at: now() }); releasePaper(runId);
    run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'error', S({ msg: e.message, node: n.key }));
    emit('run:' + runId, 'node', { key: n.key, status: 'failed', error: e.message }); emit('run:' + runId, 'error', { msg: e.message, node: n.key }); broadcast(runId);
  }
}

// 运行失败时把论文从 reading 放回 new：失败原因（如 GitHub 限额耗尽、全文拿不到）消除后才能被自动精读重新捞起
function releasePaper(runId) { const p = q1('SELECT paper_id FROM runs WHERE id=?', runId); if (p) run("UPDATE papers SET status='new' WHERE id=? AND status IN ('queued','reading')", p.paper_id); }

function finishCancel(runId) {
  run("UPDATE nodes SET status='idle', progress=NULL WHERE run_id=? AND status IN ('running','waiting_agent')", runId);
  run("UPDATE agent_tasks SET status='cancelled' WHERE run_id=? AND status='pending'", runId);
  setRun(runId, { status: 'cancelled', current: null, finished_at: now() });
  const p = q1('SELECT paper_id FROM runs WHERE id=?', runId); if (p?.paper_id) run("UPDATE papers SET status='new' WHERE id=? AND status IN ('queued','reading')", p.paper_id);
  emit('run:' + runId, 'run', { status: 'cancelled' }); broadcast(runId);
}

// 取消（台账 F-15）：先把 generation +1 使在途执行器全部失效（其在途 LLM 返回后不再记账、不再写节点），
// 再无条件做一次终态收敛（含 running 中的节点 → idle、current 清空、pending 任务作废、论文回到 new）。
export function cancelRun(runId) {
  const before = q1('SELECT status, generation FROM runs WHERE id=?', runId);
  if (!before) throw Object.assign(new Error('运行不存在'), { status: 404 });
  setRun(runId, { status: 'cancelled', finished_at: now(), generation: (before.generation || 0) + 1 });
  abortRunCalls(runId);
  finishCancel(runId);
  return runSummary(q1('SELECT * FROM runs WHERE id=?', runId));
}

export function retryRun(runId, { node } = {}) {
  const r = q1('SELECT * FROM runs WHERE id=?', runId); if (!r) throw Object.assign(new Error('运行不存在'), { status: 404 });
  // 换代：旧执行器（可能仍在等待 Agent 或模型返回）立即失效，只有新执行器能写回
  run('UPDATE runs SET generation=? WHERE id=?', (r.generation || 0) + 1, runId);
  abortRunCalls(runId);
  if (node) run('UPDATE nodes SET status=?, error=NULL WHERE run_id=? AND key=?', 'idle', runId, node);
  else run("UPDATE nodes SET status='idle', error=NULL WHERE run_id=? AND status IN ('failed','waiting_agent')", runId);
  run("UPDATE agent_tasks SET status='cancelled' WHERE run_id=? AND status='pending'", runId);
  setRun(runId, { status: 'queued', finished_at: null });
  const p = q1('SELECT paper_id FROM runs WHERE id=?', runId); if (p?.paper_id) run("UPDATE papers SET status='queued' WHERE id=?", p.paper_id);
  inflight.delete(runId); dinflight.delete(runId); parked.delete(runId); scheduled.delete(runId); enqueue(runId, runIsDirect(r)); return runSummary(q1('SELECT * FROM runs WHERE id=?', runId));
}

// 无 Agent 会话时的兜底：等待 Agent 的运行若其当前节点的 pending 任务无人领取（或领取后超过租约未提交），
// 可自动标记为 handed_over → 引擎（ctx.llm）把该运行切到 provider 继续本节点与后续节点。
// 默认关闭（agent.fallbackMinutes 默认 0）：用户 2026-12-22 指示「默认 Agent 处理，provider 只处理手动导入/手动激活」，
// 后台自动任务不得在 1 分钟后自动改走 provider；需要旧自动兜底时显式设置 agent.fallbackMinutes > 0。
//   · agentPresenceActive() 为真（Agent 正在 claim/submit，租约 15 分钟）→ 不动，让 Agent 先处理；
//   · config.forced==='agent'（界面明确强制 Agent 的运行）→ 永不自动交还；
//   · 无可用模型 → 不交还。
export function fallbackStaleWaiting() {
  const mins = getSetting('agent.fallbackMinutes', 0); if (!(mins > 0)) return { skipped: 'disabled' };
  if (agentPresenceActive()) return { skipped: 'agent-active' };
  if (!activeModels().length) return { skipped: 'no-model' };
  const cut = new Date(Date.now() - mins * 60000).toISOString();
  const staleClaim = new Date(Date.now() - LEASE_MS).toISOString();
  const rows = q(`SELECT t.id FROM agent_tasks t JOIN runs r ON r.id=t.run_id
    WHERE r.status='waiting_agent' AND t.status='pending' AND t.node_key=r.current
      AND COALESCE(json_extract(r.config,'$.forced'),'')<>'agent'
      AND ((t.claimed_at IS NULL AND t.created_at < ?) OR t.claimed_at < ?)`, cut, staleClaim);
  let n = 0;
  if (rows.length) {
    tx(() => {
      for (let i = 0; i < rows.length; i += 400) {
        const ch = rows.slice(i, i + 400); // 批量 UPDATE（R8-P2-16）：逐条 autocommit 在积压时放大 10–50ms/条
        n += Number(run(`UPDATE agent_tasks SET status='handed_over' WHERE status='pending' AND id IN (${ch.map(() => '?').join(',')})`, ...ch.map(t => t.id)).changes || 0);
      }
    });
  }
  if (n) { console.log(`[engine] 无 Agent 会话：${n} 个等待运行交还 provider 继续`); emit('agent', 'task', { handedOver: n }); }
  return { handedOver: n };
}

// 手动切换运行通道（R5-3）：已存在的运行可随时在 provider（model）/ Agent 之间改派。
//   · 等待 Agent 且执行器存活：只改 config + 把当前 pending 任务标 handed_over，执行器 1.5s 内感知后沿新通道继续本节点；
//   · 其余活动运行（排队/执行中/执行器不在的等待）：换代重排，旧执行器按代际静默退出，从当前未完成节点重跑；
//   · 已结束运行（done/cancelled）：仅记下通道偏好供重试使用。
export function setRunRoute(runId, route) {
  if (route !== 'model' && route !== 'agent') throw Object.assign(new Error('通道只能是 model 或 agent'), { status: 400 });
  const r = q1('SELECT * FROM runs WHERE id=?', runId); if (!r) throw Object.assign(new Error('运行不存在'), { status: 404 });
  const cfg = J(r.config, {}) || {}; cfg.mode = route; cfg.forced = route;
  if (r.status === 'done' || r.status === 'cancelled') { run('UPDATE runs SET config=? WHERE id=?', S(cfg), runId); return runSummary(q1('SELECT * FROM runs WHERE id=?', runId)); }
  if (r.status === 'waiting_agent' && route === 'model' && live.has(runId)) {
    run('UPDATE runs SET config=? WHERE id=?', S(cfg), runId);
    run("UPDATE agent_tasks SET status='handed_over' WHERE run_id=? AND status='pending'", runId);
    run('INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)', runId, now(), 'log', S({ msg: '手动切换通道：交还 provider 继续本节点与后续节点' }));
    return runSummary(q1('SELECT * FROM runs WHERE id=?', runId));
  }
  run('UPDATE runs SET config=?, generation=? WHERE id=?', S(cfg), (r.generation || 0) + 1, runId);
  abortRunCalls(runId);
  run("UPDATE nodes SET status='idle', progress=NULL, error=NULL WHERE run_id=? AND status IN ('running','waiting_agent')", runId);
  // 等待 Agent 的运行切回模型：语义上是「交还给模型」，把待领取任务标 handed_over（而非 cancelled），便于审计与回收判断
  if (r.status === 'waiting_agent' && route === 'model') run("UPDATE agent_tasks SET status='handed_over' WHERE run_id=? AND status='pending'", runId);
  else run("UPDATE agent_tasks SET status='cancelled' WHERE run_id=? AND status='pending'", runId);
  setRun(runId, { status: 'queued', finished_at: null });
  const p = q1('SELECT paper_id FROM runs WHERE id=?', runId); if (p?.paper_id) run("UPDATE papers SET status='queued' WHERE id=? AND status IN ('new','queued','reading')", p.paper_id);
  inflight.delete(runId); dinflight.delete(runId); parked.delete(runId); scheduled.delete(runId);
  enqueue(runId, runIsDirect(q1('SELECT * FROM runs WHERE id=?', runId)));
  return runSummary(q1('SELECT * FROM runs WHERE id=?', runId));
}

// 孤儿等待运行回收（R5-3）：DB 里 status='waiting_agent' 但本进程已无存活执行器（live 为空，如重启前遗留、
// 或在途/并发名额排队中丢失唤醒）。它们的任务可能已被 handed_over 却无人推进 —— 不回收就永远卡在「等待 Agent」。
//   · 当前节点任务已 handed_over 且不是强制 Agent → 配置切到 model（强制 model），按 provider 通道重启当前节点；
//   · 强制 Agent 或任务仍未结束 → 保持原通道重启当前节点，由新执行器重新生成任务等待接管。
export function recoverOrphanWaiting() {
  const rows = q("SELECT * FROM runs WHERE status='waiting_agent'");
  let n = 0, toModel = 0; const pendingEnqueue = [];
  if (rows.length) {
    tx(() => { // 批量事务（R8-P2-16）：每个孤儿运行原先 5 次 autocommit
      for (const r of rows) {
        if (live.has(r.id) || inflight.has(r.id) || dinflight.has(r.id) || scheduled.has(r.id)) continue;
        const cfg = J(r.config, {}) || {};
        const task = q1('SELECT status FROM agent_tasks WHERE run_id=? AND node_key=? ORDER BY created_at DESC LIMIT 1', r.id, r.current);
        if (task?.status === 'handed_over' && cfg.forced !== 'agent') { cfg.mode = 'model'; cfg.forced = 'model'; toModel++; }
        run('UPDATE runs SET config=?, generation=? WHERE id=?', S(cfg), (r.generation || 0) + 1, r.id);
        abortRunCalls(r.id);
        run("UPDATE nodes SET status='idle', progress=NULL, error=NULL WHERE run_id=? AND status IN ('running','waiting_agent')", r.id);
        run("UPDATE agent_tasks SET status='cancelled' WHERE run_id=? AND status='pending'", r.id);
        setRun(r.id, { status: 'queued', finished_at: null });
        pendingEnqueue.push([r.id, runIsDirect(r)]);
        n++;
      }
    });
  }
  for (const [id, direct] of pendingEnqueue) { parked.delete(id); enqueue(id, direct); }
  if (n) { console.log(`[engine] 回收孤儿等待运行 ${n} 个（其中转 provider ${toModel} 个）`); emit('agent', 'task', { recovered: n, toModel }); }
  return { recovered: n, toModel };
}

// 清理超时未认领的 pending 任务（R5-3）：解决「每天更新都积压大量待 Agent 认领任务」。
//   · 无 run 的独立任务（digest / judge / qa / event 核查）→ cancelled（后续 digest/judge 可重新产出）；
//   · 绑定运行的任务默认不自动交还 provider（默认 Agent 路由下 provider 只处理手动导入/手动激活），
//     仅在显式 handoverBound:true（手动清理 API 的 handover:true）时 handed_over 并由 recoverOrphanWaiting 推进。
export function cleanupPendingAgentTasks({ olderThanHours, all = false, handoverBound = false } = {}) {
  const ttl = olderThanHours != null && Number.isFinite(+olderThanHours) && +olderThanHours > 0 ? +olderThanHours : Math.max(1, +getSetting('agent.taskTtlHours', 24) || 24);
  const cut = new Date(Date.now() - ttl * 3600e3).toISOString();
  const rows = all ? q("SELECT id, run_id FROM agent_tasks WHERE status='pending'") : q("SELECT id, run_id FROM agent_tasks WHERE status='pending' AND created_at < ?", cut);
  let cancelled = 0, handedOver = 0, boundKept = 0;
  const freeIds = [], boundIds = [];
  for (const t of rows) {
    if (t.run_id) { if (!handoverBound) { boundKept++; continue; } boundIds.push(t.id); }
    else freeIds.push(t.id);
  }
  // 批量 UPDATE + 单事务（R8-P2-16）：逐条 autocommit 在积压数百时每条 10–50ms
  const bulkSet = (ids, status) => {
    if (!ids.length) return 0; let c = 0;
    tx(() => { for (let i = 0; i < ids.length; i += 400) { const ch = ids.slice(i, i + 400); c += Number(run(`UPDATE agent_tasks SET status=? WHERE status='pending' AND id IN (${ch.map(() => '?').join(',')})`, status, ...ch).changes || 0); } });
    return c;
  };
  cancelled = bulkSet(freeIds, 'cancelled');
  handedOver = bulkSet(boundIds, 'handed_over');
  const rec = recoverOrphanWaiting();
  return { ok: true, ttlHours: ttl, cancelled, handedOver, ...(boundKept ? { boundKept } : {}), ...rec };
}

// 跳过节点（台账 F-03）：先把 generation +1 停掉旧执行器（其等待/在途调用一律失效、不得再回写），
// 节点保持 skipped；运行在 waiting_agent / running / failed 时重新入队，由新执行器从下一个未完成节点继续。
export function skipNode(runId, key) {
  const r = q1('SELECT * FROM runs WHERE id=?', runId); if (!r) throw Object.assign(new Error('运行不存在'), { status: 404 });
  run('UPDATE runs SET generation=? WHERE id=?', (r.generation || 0) + 1, runId);
  abortRunCalls(runId);
  run("UPDATE nodes SET status='skipped', progress=NULL WHERE run_id=? AND key=?", runId, key);
  run("UPDATE agent_tasks SET status='cancelled' WHERE run_id=? AND node_key=? AND status='pending'", runId, key);
  if (['waiting_agent', 'running', 'failed'].includes(r.status)) {
    setRun(runId, { status: 'queued', finished_at: null });
    inflight.delete(runId); dinflight.delete(runId); parked.delete(runId); scheduled.delete(runId);
    enqueue(runId, runIsDirect(r));
  }
  return runSummary(q1('SELECT * FROM runs WHERE id=?', runId));
}

// 服务重启后：恢复未完成的运行（已 done 的节点直接跳过）
export function resumeInterrupted() {
  const rows = q(`SELECT * FROM runs WHERE status IN ('running','waiting_agent')`);
  if (rows.length) tx(() => { // 单事务批量收敛（R8-P2-16）
    for (const r of rows) {
      abortRunCalls(r.id);
      run("UPDATE nodes SET status='idle', progress=NULL WHERE run_id=? AND status IN ('running','waiting_agent')", r.id);
      // 节点会从头重跑（多批次调用无断点），旧的 pending 任务与新批次可能错配，统一作废并由节点重新生成
      run("UPDATE agent_tasks SET status='cancelled' WHERE run_id=? AND status='pending'", r.id);
      setRun(r.id, { status: 'queued' });
    }
  });
  // 直连通道按最新优先入队：手工导入的论文里最新的一批先跑
  // 普通通道：先按论文的前沿优先级（papers.meta.frontier，2 前沿 / 1 支撑 / 0 微条目，缺省 1）降序，
  // 同档内再按创建时间先进先出。此前是纯 FIFO，导致「引理级微条目」与「新反例」抢同一批槽位。
  const queued = q("SELECT r.*, COALESCE(json_extract(p.meta,'$.frontier'),1) AS frontier FROM runs r LEFT JOIN papers p ON p.id=r.paper_id WHERE r.status='queued'").map(r => ({ r, frontier: r.frontier ?? 1, direct: runIsDirect(r) }));
  for (const { r } of queued.filter(x => x.direct).sort((a, b) => (b.r.created_at || '').localeCompare(a.r.created_at || ''))) enqueue(r.id, true);
  for (const { r } of queued.filter(x => !x.direct).sort((a, b) => (b.frontier - a.frontier) || (a.r.created_at || '').localeCompare(b.r.created_at || ''))) enqueue(r.id, false);
  return rows.length;
}
export function activeRuns() { return q(`SELECT * FROM runs WHERE status IN ${ACTIVE} ORDER BY created_at`).map(runSummary); }
// 轻量版：只取侧栏要用的字段，不做 runSummary（每篇 2 次查询 + 全量 nodes）。
// 队列积到上千时 activeRuns() 会让 /api/bootstrap 涨到 5.7MB / 2.8 秒，前端每次操作都卡住 —— 2026-12-13 修。
export function activeRunsLite(limit = 24) {
  return q(`SELECT r.id, r.paper_id, r.kind, r.status, r.progress, r.current, p.title AS paper_title
            FROM runs r LEFT JOIN papers p ON p.id=r.paper_id
            WHERE r.status IN ${ACTIVE} ORDER BY r.created_at DESC LIMIT ?`, limit)
    .map(r => ({ id: r.id, paper_id: r.paper_id, kind: r.kind, status: r.status, progress: +(r.progress || 0), current: r.current, paper: r.paper_title ? { title: r.paper_title } : null }));
}
export function activeRunCount() { return q1(`SELECT COUNT(*) c FROM runs WHERE status IN ${ACTIVE}`)?.c || 0; }
export function waitingAgentCount() { return q1("SELECT COUNT(*) c FROM runs WHERE status='waiting_agent'")?.c || 0; }
