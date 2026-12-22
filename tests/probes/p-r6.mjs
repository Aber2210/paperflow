// R6/R7 探针：默认 Agent 路由 + 采集阶段速读端到端（隔离服务 + llm.fake + 显式模型模式）
// 验证：默认路由为 Agent（手动导入/手动激活走 provider）、POST /api/tracker/digest 模型模式真实落 briefs、单飞/幂等、遗留 pending digest 任务取消、overview 计数与今日待速读。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { REPO, OUT, startServer, waitUp, stop, req } from './lib.mjs';

const checks = {};
const errors = [];
const out = {};
const check = (name, fn) => { try { checks[name] = !!fn(); if (!checks[name]) errors.push(name + ': false'); } catch (e) { checks[name] = false; errors.push(name + ': ' + String(e.message || e).slice(0, 240)); } };
const hadRepoData = fs.existsSync(path.join(REPO, 'data'));

const s = startServer('r6', 39133);
try {
  await waitUp(s);
  await req(s, 'PUT', '/api/settings', { 'mathuniverse.dir': path.join(s.tmp, 'math'), 'mathuniverse.autoSync': false, 'llm.fake': true, 'tracker.schedule': { enabled: false, autoDigest: true, digestPerRound: 5, dailyDigestBudget: 200, maxDigestPending: 24 } });
  const nowIso = new Date().toISOString();
  const db = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  db.prepare("INSERT INTO providers(id,name,protocol,base_url,api_key,enabled,extra,sort,created_at) VALUES(?,?,?,?,?,?,?,?,?)").run('pv_r6', 'r6', 'openai', 'http://127.0.0.1:1/v1', '', 1, '{}', 0, nowIso);
  db.prepare("INSERT INTO models(provider_id,id,label,tier,enabled,context_window,max_output) VALUES(?,?,?,?,?,?,?)").run('pv_r6', 'm-r6', 'm-r6', 'low', 1, 128000, 6000);
  const addPaper = db.prepare("INSERT INTO papers(id,source,kind,title,status,collections,abstract,tracker_status,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)");
  addPaper.run('p_r6_a', 'tracker', 'paper', 'R6 probe tracker paper A', 'new', '["inbox"]', 'Abstract A: transformer retrieval probe.', 'confirmed', '[]', '["tracker"]', '{}', nowIso, nowIso);
  addPaper.run('p_r6_b', 'manual', 'paper', 'R6 probe event material B', 'new', '["inbox","event-materials"]', 'Abstract B: event material probe.', null, '[]', '["event"]', '{}', nowIso, nowIso);
  addPaper.run('p_r6_c', 'tracker', 'paper', 'R6 probe tracker paper C', 'new', '["inbox"]', 'Abstract C: pending handover probe.', 'confirmed', '[]', '["tracker"]', '{}', nowIso, nowIso);
  addPaper.run('p_r6_nr', 'tracker', 'paper', 'R6 probe needs_review paper', 'new', '["inbox"]', 'Abstract NR: should not digest.', 'needs_review', '[]', '["tracker"]', '{}', nowIso, nowIso);
  addPaper.run('p_r6_man', 'manual', 'paper', 'R6 probe manual import paper', 'new', '["inbox"]', 'Abstract manual import: should route to provider direct lane.', null, '[]', '["manual"]', '{}', nowIso, nowIso);
  addPaper.run('p_r6_act', 'tracker', 'paper', 'R6 probe manually activated tracker paper', 'new', '["inbox"]', 'Abstract manual activation: should route to provider direct lane.', 'needs_review', '[]', '["tracker"]', '{}', nowIso, nowIso);
  db.prepare("INSERT INTO agent_tasks(id,paper_id,node_key,title,instruction,status,est_tokens,created_at) VALUES(?,?,?,?,?,?,?,?)").run('at_r6_stale', 'p_r6_c', 'digest', 'stale', 'stale', 'pending', 10, nowIso);
  db.close();

  // R7 默认路由：即便有可用模型，默认仍为 Agent；手动导入论文与手动激活（默认 trigger=manual）走 provider 直连
  const h0 = await req(s, 'GET', '/api/health');
  const b0 = await req(s, 'GET', '/api/bootstrap');
  const manSt = await req(s, 'POST', '/api/papers/p_r6_man/analyze', {});
  const actSt = await req(s, 'POST', '/api/papers/p_r6_act/analyze', {});
  const db3 = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  const runOf = (id) => { const r = db3.prepare('SELECT trigger, config FROM runs WHERE id=?').get(id); if (!r) return null; let c = {}; try { c = JSON.parse(r.config || '{}'); } catch { /* 探针只读 */ } return { trigger: r.trigger, mode: c.mode, lane: c.lane, forced: c.forced ?? null }; };
  const manRun = runOf(manSt.json?.id), actRun = runOf(actSt.json?.id);
  db3.close();
  if (manSt.json?.id) await req(s, 'POST', `/api/runs/${manSt.json.id}/cancel`, {});
  if (actSt.json?.id) await req(s, 'POST', `/api/runs/${actSt.json.id}/cancel`, {});
  out.default_route = {
    health: h0.json?.mode, bootMode: b0.json?.router?.mode, bootManualRoute: b0.json?.router?.manualRoute,
    manual: { status: manSt.status, lane: manSt.json?.lane, route: manSt.json?.route, run: manRun },
    activation: { status: actSt.status, lane: actSt.json?.lane, route: actSt.json?.route, run: actRun },
  };
  check('default_agent_route', () => h0.status === 200 && h0.json?.mode === 'agent' && b0.json?.router?.mode === 'agent' && b0.json?.router?.manualRoute === 'model');
  check('manual_import_route_provider', () => manSt.status === 200 && manSt.json?.route === 'model' && manSt.json?.lane === 'direct' && manRun?.mode === 'model' && manRun?.lane === 'direct' && manRun?.trigger === 'manual' && manRun?.forced === null);
  check('manual_activation_route_provider', () => actSt.status === 200 && actSt.json?.route === 'model' && actSt.json?.lane === 'direct' && actRun?.mode === 'model' && actRun?.lane === 'direct' && actRun?.trigger === 'manual' && actRun?.forced === null);

  // 显式开启模型模式（tracker.agentOnly=false）后才由 provider 直接消化速读
  await req(s, 'PUT', '/api/settings', { 'tracker.agentOnly': false });
  const r1 = await req(s, 'POST', '/api/tracker/digest', {});
  const db2 = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  const briefs = db2.prepare("SELECT paper_id, via, reviewer, one_line, points FROM briefs WHERE paper_id LIKE 'p_r6_%' ORDER BY paper_id").all();
  const pending = db2.prepare("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'").get().c;
  const staleStatus = db2.prepare("SELECT status FROM agent_tasks WHERE id='at_r6_stale'").get()?.status || null;
  db2.close();
  const ov = (await req(s, 'GET', '/api/tracker/overview')).json;
  const r2 = await req(s, 'POST', '/api/tracker/digest', {});
  out.digest = {
    r1: { status: r1.status, mode: r1.json?.mode, created: r1.json?.created, clearedPending: r1.json?.clearedPending, scanned: r1.json?.scanned },
    briefs: briefs.map(b => ({ id: b.paper_id, via: b.via, reviewer: b.reviewer, one_line: b.one_line, points: (() => { try { return JSON.parse(b.points || '[]').length; } catch { return -1; } })() })),
    pending, staleStatus,
    overview: ov?.digest && { briefed: ov.digest.briefed, today: ov.digest.today, remainingToday: ov.digest.remainingToday, pending: ov.digest.pending, dailyBudget: ov.digest.dailyBudget, running: ov.digest.running, lastCreated: ov.digest.last?.created },
    r2: { status: r2.status, created: r2.json?.created, scanned: r2.json?.scanned },
  };
  check('digest_http_ok', () => r1.status === 200 && r1.json?.mode === 'model' && r1.json?.created === 3 && r1.json?.clearedPending === 1);
  check('digest_briefs_saved', () => briefs.length === 3 && briefs.every(b => b.via === 'model' && b.reviewer === 'model' && String(b.one_line).length > 0 && JSON.parse(b.points || '[]').length >= 3));
  check('digest_needs_review_skipped', () => !briefs.some(b => b.paper_id === 'p_r6_nr'));
  check('digest_pending_cleared', () => pending === 0 && staleStatus === 'cancelled');
  check('digest_overview_counts', () => ov?.digest?.briefed === 3 && ov?.digest?.today === 3 && ov?.digest?.remainingToday === 0 && ov?.digest?.pending === 0 && ov?.digest?.dailyBudget === 200 && ov?.digest?.running === false && ov?.digest?.last?.created === 3);
  check('digest_idempotent', () => r2.status === 200 && r2.json?.created === 0 && r2.json?.scanned === 0);
} catch (e) {
  errors.push('run: ' + String(e.stack || e).slice(0, 400));
} finally {
  await stop(s);
}
const hadRepoDataAfter = fs.existsSync(path.join(REPO, 'data'));
check('no_repo_data_created', () => hadRepoData === hadRepoDataAfter);
const pass = Object.values(checks).every(Boolean);
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'r6.json'), JSON.stringify({ at: new Date().toISOString(), pass, checks, errors, out }, null, 2));
console.log(JSON.stringify({ pass, checks, errors }, null, 1));
process.exit(pass ? 0 : 1);
