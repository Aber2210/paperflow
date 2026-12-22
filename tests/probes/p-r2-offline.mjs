// R2-7（RI-15 可离线验证面）：
//   1) GitHub Token 只发往 api.github.com（静态核对 + mock fetch 验证 URL/Authorization + 真实服务 settings 回显脱敏）
//   2) 48h 复核路径（verifyStale / verifyTask / applyVerify + runScan 接线静态核对）
//   3) 启动恢复路径（resumeInterrupted：节点 reset、pending 任务作废、等待中运行重新入队并按通道优先级排序）
//   4) 浏览器级渲染/帧耗时测量（复用本轮 p-r2-graph-browser.mjs 的无头浏览器实测结果并做阈值断言）
// 隔离：PAPERFLOW_DATA/TMP 指向系统临时目录；不触碰仓库 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const OUT = process.env.PF_OUT_DIR || path.join(REPO, 'tests', 'out');
const WORK = process.env.PF_WORK ? path.join(process.env.PF_WORK, 'offline') : path.join(os.tmpdir(), 'paperflow-probes', 'offline-' + process.pid);
fs.rmSync(WORK, { recursive: true, force: true });
const DATA = path.join(WORK, 'data');
const TMP = path.join(WORK, 'tmp');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.PAPERFLOW_DATA = DATA;
process.env.PAPERFLOW_TMP = TMP;

const mod = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');
const out = { at: new Date().toISOString(), probe: 'p-r2-offline', checks: {}, detail: {}, pass: false };
const setCheck = (name, ok, info) => { out.checks[name] = !!ok; if (info !== undefined) out.detail[name] = info; };

const { q, q1, run, now, getSetting, setSetting } = await mod('server/db.mjs');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const agoH = (h) => new Date(Date.now() - h * 3600e3).toISOString();

try {
  // ================= 1) GitHub Token 范围 =================
  {
    const ghSrc = read('server/tracker/github.mjs');
    const apiSrc = read('server/api.mjs');
    const srcSrc = read('server/tracker/sources.mjs');
    const stripeCmt = (s) => s.replace(/^\s*\/\/.*$/gm, '');
    const staticOk = {
      gh_const: /export const GH = 'https:\/\/api\.github\.com';/.test(ghSrc),
      gh_concat: /fetch\(url\.startsWith\('http'\) \? url : GH \+ url/.test(ghSrc),
      auth_conditional: /\.\.\.\(token\(\) \? \{ Authorization: `Bearer \$\{token\(\)\}` \} : \{\}\)/.test(ghSrc),
      ghfile_contents: /gh\(`\/repos\/\$\{repo\}\/contents\/\$\{enc\}\?ref=/.test(ghSrc),
      gh_tarball_relative: (ghSrc.match(/gh\(`\/repos\/\$\{repo\}\/tarball\//g) || []).length === 2,
      cachejson_relative: /ghCachedJson\([^)]*?`\/repos\/\$\{repo\}/.test(ghSrc),
      sources_relative: /gh\(`\/orgs\/\$\{org\}\/repos\?/.test(srcSrc),
      no_abs_gh_calls: !/gh\(\s*[`'"](?:https?:)?\/\//.test(ghSrc) && !/gh\(\s*[`'"](?:https?:)?\/\//.test(srcSrc),
      token_only_in_github_and_api: (() => {
        const files = ['server/tracker/github.mjs', 'server/tracker/sources.mjs', 'server/api.mjs'];
        const hits = files.map(f => [f, (stripeCmt(read(f)).match(/githubToken/g) || []).length]);
        return hits.every(([f, n]) => f === 'server/api.mjs' ? n > 0 : f === 'server/tracker/github.mjs' ? n > 0 : n === 0);
      })(),
      auth_header_only_github_and_providers: (() => {
        // 仅匹配请求头键/赋值形态（`Authorization: x` / `h.Authorization = x`），排除注释与说明性字符串（如 backup manifest 的 redacted 描述）
        const hits = filesUnder('server').filter(f => /\bAuthorization\s*[:=]/.test(stripeCmt(fs.readFileSync(f, 'utf8')))).map(f => path.relative(REPO, f).replace(/\\/g, '/'));
        return hits.every(f => f === 'server/tracker/github.mjs' || f === 'server/llm/providers.mjs') && hits.length >= 1;
      })(),
      settings_mask_static: /const SECRETS = new Set\(\['tracker\.githubToken', 'tracker\.openalexKey'\]\)/.test(apiSrc)
        && /const MASK = '\*{6}'/.test(apiSrc)
        && /SECRETS\.has\(k\) \? \(getSetting\(k, null\) \? MASK : null\)/.test(apiSrc)
        && /if \(SECRETS\.has\(k\) && v === MASK\) continue;/.test(apiSrc)
        && /if \(k === 'tracker\.githubToken' && v === ''\) continue;/.test(apiSrc),
    };
    setCheck('gh_static', Object.values(staticOk).every(Boolean), staticOk);

    // 真实服务：GET/PUT /api/settings 对 githubToken 只回显 ******，占位符/空串不覆盖原值
    const port = 39300 + Math.floor(Math.random() * 400);
    const child = spawn(process.execPath, ['--no-warnings', path.join(REPO, 'server/index.mjs')], {
      env: { ...process.env, PAPERFLOW_DATA: DATA, PAPERFLOW_TMP: TMP, PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let childErr = '';
    child.stderr.on('data', d => { childErr += String(d); });
    const base = `http://127.0.0.1:${port}`;
    let up = false;
    for (let i = 0; i < 60 && !up; i++) {
      try { const r = await fetch(base + '/api/health'); if (r.ok) up = true; } catch {}
      if (!up) await sleep(150);
    }
    if (!up) throw new Error('隔离服务未启动：' + childErr.slice(0, 300));
    const jget = async (p, opt) => { const r = await fetch(base + p, opt); const t = await r.text(); return { status: r.status, text: t, json: JSON.parse(t) }; };
    const s0 = await jget('/api/settings');
    const put = (body) => jget('/api/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const secret = 'ghp_probe_secret_123';
    const p1 = await put({ 'tracker.githubToken': secret });
    const s1 = await jget('/api/settings');
    const p2 = await put({ 'tracker.githubToken': '******' });
    const p3 = await put({ 'tracker.githubToken': '' });
    const storedAfter = getSetting('tracker.githubToken', null);
    const apiOk = {
      initial_null: s0.status === 200 && s0.json['tracker.githubToken'] === null,
      put_masked: p1.status === 200 && p1.json['tracker.githubToken'] === '******' && !p1.text.includes(secret),
      get_masked: s1.status === 200 && s1.json['tracker.githubToken'] === '******' && !s1.text.includes(secret),
      placeholder_not_overwrite: p2.json['tracker.githubToken'] === '******' && p3.json['tracker.githubToken'] === '******' && storedAfter === secret,
    };
    child.kill();
    await Promise.race([new Promise(r => child.once('exit', r)), sleep(3000)]);
    setCheck('settings_api_mask', Object.values(apiOk).every(Boolean), { ...apiOk, port });

    // mock fetch：验证 gh / ghFile / ghRepo 只发 api.github.com 且按 token 条件带 Authorization
    const github = await mod('server/tracker/github.mjs');
    const calls = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts = {}) => {
      calls.push({ url: String(url), auth: opts.headers?.Authorization || null, accept: opts.headers?.Accept || null });
      return {
        status: 200, ok: true,
        headers: new Headers({ 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999', 'etag': 'W/"probe-etag"' }),
        json: async () => ({}), text: async () => '{}', arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    try {
      setSetting('tracker.githubToken', '  ghp_probe_token_abc  ');
      await github.gh('/repos/openai/math');
      await github.ghFile('openai/math', 'main', 'README.md', { raw: false });
      await github.ghRepo('openai/math');
      setSetting('tracker.githubToken', '');
      await github.gh('/repos/openai/math');
    } finally {
      globalThis.fetch = realFetch;
    }
    const dynOk = {
      token_trimmed: github.token() === '',
      gh_url: calls[0]?.url === 'https://api.github.com/repos/openai/math',
      gh_auth: calls[0]?.auth === 'Bearer ghp_probe_token_abc',
      ghfile_url: calls[1]?.url === 'https://api.github.com/repos/openai/math/contents/README.md?ref=main',
      ghfile_auth: calls[1]?.auth === 'Bearer ghp_probe_token_abc',
      ghfile_accept_raw_json: calls[1]?.accept === 'application/vnd.github.raw+json',
      ghrepo_url: calls[2]?.url === 'https://api.github.com/repos/openai/math',
      ghrepo_auth: calls[2]?.auth === 'Bearer ghp_probe_token_abc',
      no_token_no_auth: calls[3]?.url === 'https://api.github.com/repos/openai/math' && calls[3]?.auth === null,
      all_api_github: calls.length === 4 && calls.every(c => { try { return new URL(c.url).hostname === 'api.github.com'; } catch { return false; } }),
      all_tokened_only_sent_to_api_github: calls.filter(c => c.auth).every(c => new URL(c.url).hostname === 'api.github.com'),
    };
    setCheck('gh_dynamic_fetch', Object.values(dynOk).every(Boolean), { ...dynOk, calls, token_after_reset: github.token() });
  }

  // ================= 2) 48h 复核路径 =================
  {
    const ev = await mod('server/tracker/events.mjs');
    const llm = await mod('server/llm/index.mjs');
    const mkW = (id, stage, checkedAt, extra = {}) => ev.saveEvent({ id, stage, problem: '探针事件 ' + id, checked_at: checkedAt, verification: 'preprint', channel: 'arxiv', ...extra });
    mkW('ev_probe_a', 'verified', agoH(50));
    mkW('ev_probe_b', 'verified', agoH(1));
    mkW('ev_probe_c', 'seed', null);
    mkW('ev_probe_d', 'verified', agoH(55));
    mkW('ev_probe_e', 'verified', agoH(56));
    mkW('ev_probe_f', 'candidate', null);
    mkW('ev_probe_g', 'dismissed', agoH(90));
    mkW('ev_probe_h', 'verified', agoH(47));
    const mkTask = (id, nodeKey, status) => run('INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,status,created_at) VALUES(?,?,?,?,?,?,?,?)', id, null, null, nodeKey, 't', 'x', status, now());
    mkTask('at_probe_d', 'event:ev_probe_d', 'pending');
    mkTask('at_probe_e', 'event:ev_probe_e', 'claimed');

    // 初始（无模型、agentOnly 默认）→ routeFor('tracker') = agent
    const routeDefault = llm.routeFor('tracker');

    // 模型模式分支：有可用模型且 tracker.agentOnly=false → routeFor('tracker')=model，verifyStale 不排队
    run('INSERT INTO providers(id,name,protocol,base_url,api_key,enabled,extra,sort,created_at) VALUES(?,?,?,?,?,?,?,?,?)', 'prov_probe', 'Probe', 'openai', 'https://example.invalid', 'k', 1, '{}', 0, now());
    run('INSERT INTO models(provider_id,id,label,tier,enabled,context_window,max_output) VALUES(?,?,?,?,?,?,?)', 'prov_probe', 'probe-model', 'Probe', 'medium', 1, 128000, 6000);
    setSetting('tracker.agentOnly', false);
    const routeModel = llm.routeFor('tracker');
    const rModel = ev.verifyStale({});
    const tasksInModelMode = q1("SELECT COUNT(*) c FROM agent_tasks WHERE node_key LIKE 'event:%' AND id NOT LIKE 'at_probe_%'")?.c || 0;
    // 手动「核查」按钮：即使模型模式也生成 Agent 任务（verifyTask 返回 mode:'agent'）
    const vtB = ev.verifyTask('ev_probe_b');
    const taskB = q1("SELECT * FROM agent_tasks WHERE id=?", vtB.taskId);
    run('DELETE FROM agent_tasks WHERE id=?', vtB.taskId);
    run("DELETE FROM models WHERE provider_id='prov_probe'");
    run("DELETE FROM providers WHERE id='prov_probe'");
    setSetting('tracker.agentOnly', true);
    const routeBack = llm.routeFor('tracker');
    setCheck('verify_model_branch', routeModel === 'model' && rModel.mode === 'model' && rModel.queued === 0 && !!rModel.reason && tasksInModelMode === 0 && routeBack === 'agent',
      { routeDefault, routeModel, rModel, tasksInModelMode, routeBack });

    // Agent 模式：limit 生效 + 去重（已有 pending/claimed 任务跳过）
    const r1 = ev.verifyStale({ maxAgeH: 48, limit: 1 });
    const taskC = q("SELECT * FROM agent_tasks WHERE node_key='event:ev_probe_c'");
    const r2 = ev.verifyStale({ maxAgeH: 48, limit: 10 });
    const taskA = q("SELECT * FROM agent_tasks WHERE node_key='event:ev_probe_a'");
    const taskC2 = q("SELECT * FROM agent_tasks WHERE node_key='event:ev_probe_c'");
    const r3 = ev.verifyStale({ maxAgeH: 48, limit: 10 });   // 幂等：已排队的不重复
    const taskB48 = q("SELECT id FROM agent_tasks WHERE node_key='event:ev_probe_b'").length;
    const taskH48 = q("SELECT id FROM agent_tasks WHERE node_key='event:ev_probe_h'").length;
    const r4 = ev.verifyStale({ maxAgeH: 0.5, limit: 10 });  // 自定义阈值：最近 1h 的 B 与 47h 的 H 到期
    const taskB2 = q("SELECT * FROM agent_tasks WHERE node_key='event:ev_probe_b'");
    const taskH = q("SELECT * FROM agent_tasks WHERE node_key='event:ev_probe_h'");
    const taskD = q("SELECT * FROM agent_tasks WHERE id='at_probe_d'");
    const taskE = q("SELECT * FROM agent_tasks WHERE id='at_probe_e'");
    const tasksNow = q("SELECT * FROM agent_tasks WHERE node_key LIKE 'event:%' ORDER BY node_key");
    const taskF0 = q("SELECT id FROM agent_tasks WHERE node_key='event:ev_probe_f'").length;
    const taskG0 = q("SELECT id FROM agent_tasks WHERE node_key='event:ev_probe_g'").length;
    const verifyOk = {
      limit1_queues_c_only: r1.queued === 1 && r1.mode === 'agent' && taskC.length === 1 && taskC[0].status === 'pending',
      second_call_queues_a: r2.queued === 1 && taskA.length === 1 && taskA[0].status === 'pending' && taskC2.length === 1,
      dedupe_idempotent: r3.queued === 0,
      boundary_48h_skips_recent: r1.skipped.length === 0 && r2.skipped.length === 0 && taskB48 === 0 && taskH48 === 0,
      custom_max_age: r4.queued === 2 && taskB2.length === 1 && taskH.length === 1,
      existing_tasks_untouched: taskD.length === 1 && taskD[0].status === 'pending' && taskE.length === 1 && taskE[0].status === 'claimed',
      candidate_and_dismissed_ignored: taskA.length === 1 && taskC.length === 1 && taskH.length === 1 && taskB2.length === 1 && taskF0 === 0 && taskG0 === 0 && tasksNow.length === 6,
      task_is_agent_package: taskA[0].run_id === null && taskA[0].paper_id === null && /联网检索/.test(taskA[0].instruction) && /"verification"/.test(taskA[0].instruction) && /"sources"/.test(taskA[0].instruction),
      task_schema_required: (() => { try { const s = JSON.parse(taskA[0].schema); return ['problem', 'status', 'gap', 'verification', 'sources'].every(k => (s.required || []).includes(k)); } catch { return false; } })(),
    };
    setCheck('verify_stale_agent', Object.values(verifyOk).every(Boolean),
      { routeDefault, r1, r2, r3, r4, verifyOk, eventTasks: tasksNow.length, taskA_schema: taskA[0]?.schema });

    // verifyTask：candidate 自动转 seed 并生成任务
    const vtF = ev.verifyTask('ev_probe_f');
    const evF = ev.getEvent('ev_probe_f');
    setCheck('verify_task_candidate', vtF.mode === 'agent' && !!vtF.taskId && evF.stage === 'seed', { vtF, stage: evF.stage });

    // applyVerify：写回 verified + checked_at；sources 过滤仅 http/https；非法枚举忽略
    const t0 = Date.now();
    const v1 = ev.applyVerify('ev_probe_a', {
      problem: '探针事件 A（已核查）', lead: 'Lead', ai: 'AI', date: '2026-12-01', status: '已核查状态', gap: '缺口',
      verification: 'lean', channel: 'arxiv', notes: '备注',
      sources: [{ label: '好来源', url: 'https://example.org/a', kind: 'primary' }, { label: '坏来源', url: 'javascript:alert(1)', kind: 'secondary' }],
    });
    const checkedAt1 = Date.parse(v1.checked_at || '');
    const v2 = ev.applyVerify('ev_probe_a', { verification: 'bogus', channel: 'bogus', status: '二次核查状态' });
    const applyOk = {
      stage_verified: v1.stage === 'verified',
      checked_at_recent: Number.isFinite(checkedAt1) && checkedAt1 >= t0 - 2000 && checkedAt1 <= Date.now() + 2000,
      fields_applied: v1.verification === 'lean' && v1.channel === 'arxiv' && v1.status === '已核查状态' && v1.lead === 'Lead',
      bad_source_filtered: Array.isArray(v1.sources) && v1.sources.length === 1 && v1.sources[0].url === 'https://example.org/a',
      invalid_enum_ignored: v2.verification === 'lean' && v2.channel === 'arxiv' && v2.status === '二次核查状态' && v2.stage === 'verified',
    };
    setCheck('apply_verify', Object.values(applyOk).every(Boolean), { ...applyOk, checked_at: v1.checked_at, sources: v1.sources });

    // 静态接线：runScan 在 arXiv 发现后按 48h/10 条调用 verifyStale，eventAutoVerify 默认开；启动时恢复运行
    const trackerIdx = read('server/tracker/index.mjs');
    const skillsSrc = read('server/skills.mjs');
    const schedBlock = (skillsSrc.match(/'tracker\.schedule': \{[\s\S]{0,400}?\}/) || [''])[0];
    const wireOk = {
      auto_verify_default_on: /if \(s\.eventAutoVerify !== false\)/.test(trackerIdx),
      defaults_48h_10: /verifyStale\(\{ maxAgeH: s\.eventVerifyAgeH \?\? 48, limit: s\.eventVerifyLimit \?\? 10 \}\)/.test(trackerIdx),
      after_arxiv_ai_mention: trackerIdx.indexOf('scanArxivAiMention') >= 0 && trackerIdx.indexOf('verifyStale') > trackerIdx.indexOf('scanArxivAiMention'),
      seed_has_no_eventAutoVerify: schedBlock.length > 0 && !/eventAutoVerify/.test(schedBlock) && !/eventVerifyAgeH/.test(schedBlock),
      seed_keeps_daily_scan: /'tracker\.schedule': \{ enabled: true, time: '09:00'/.test(schedBlock),
      startup_calls_resume: /const resumed = resumeInterrupted\(\);/.test(read('server/index.mjs')),
    };
    setCheck('verify_wiring_static', Object.values(wireOk).every(Boolean), wireOk);
  }

  // ================= 3) 启动恢复 resumeInterrupted =================
  // 必须在导入 engine 之前写并发设置（MAX_CONCURRENT 在模块求值时读取）
  setSetting('tracker.normalConcurrency', 1);
  setSetting('tracker.directConcurrency', 1);
  {
    const eng = await mod('server/pipeline/engine.mjs');
    const mkPaper = (id, frontier) => run('INSERT INTO papers(id,source,kind,title,meta,status,collections) VALUES(?,?,?,?,?,?,?)', id, 'tracker', 'paper', 'P ' + id, JSON.stringify({ frontier }), 'queued', '[]');
    const mkRun = (id, paperId, status, created, cfg) => run('INSERT INTO runs(id,paper_id,kind,skill_id,status,progress,created_at,config,stats,trigger) VALUES(?,?,?,?,?,?,?,?,?,?)', id, paperId, 'tracker', null, status, 0, created, JSON.stringify(cfg), '{}', 'probe');
    const mkNode = (runId, key, idx, status) => run('INSERT INTO nodes(run_id,key,title,phase,idx,status,tier,deps) VALUES(?,?,?,?,?,?,?,?)', runId, key, key, 'p', idx, status, 'medium', '[]');
    const mkTask2 = (id, runId, nodeKey, status, created) => run('INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,status,created_at) VALUES(?,?,?,?,?,?,?,?)', id, runId, null, nodeKey, 't', 'x', status, created);

    // 直连通道：3 条 queued，created 01:00 / 03:00 / 02:00 → 期望入队顺序 d2, d3, d1；并发 1 → 仅 d2 同步启动
    mkPaper('pp_d1', 1); mkPaper('pp_d2', 1); mkPaper('pp_d3', 1);
    mkRun('run_d1', 'pp_d1', 'queued', '2026-12-21T01:00:00.000Z', { lane: 'direct' });
    mkRun('run_d2', 'pp_d2', 'queued', '2026-12-21T03:00:00.000Z', { lane: 'direct' });
    mkRun('run_d3', 'pp_d3', 'queued', '2026-12-21T02:00:00.000Z', { lane: 'direct' });
    // 普通通道：n1(f0,01:00) n2(f2,04:00) n3(f2,02:00) n4(f1,03:00)；w1(waiting_agent,f2,00:30)；w2(running,f0,00:40)
    mkPaper('pp_n1', 0); mkPaper('pp_n2', 2); mkPaper('pp_n3', 2); mkPaper('pp_n4', 1); mkPaper('pp_w1', 2); mkPaper('pp_w2', 0);
    mkRun('run_n1', 'pp_n1', 'queued', '2026-12-21T01:00:00.000Z', { lane: 'normal' });
    mkRun('run_n2', 'pp_n2', 'queued', '2026-12-21T04:00:00.000Z', { lane: 'normal' });
    mkRun('run_n3', 'pp_n3', 'queued', '2026-12-21T02:00:00.000Z', { lane: 'normal' });
    mkRun('run_n4', 'pp_n4', 'queued', '2026-12-21T03:00:00.000Z', { lane: 'normal' });
    mkRun('run_w1', 'pp_w1', 'waiting_agent', '2026-12-21T00:30:00.000Z', { lane: 'normal' });
    mkRun('run_w2', 'pp_w2', 'running', '2026-12-21T00:40:00.000Z', { lane: 'normal' });
    // 每个 run 至少一个未完成节点：executeRun 在 await ctx.acq() 处同步挂起，状态停在 running（便于断言入队顺序）
    for (const id of ['run_d1', 'run_d2', 'run_d3', 'run_n1', 'run_n2', 'run_n3', 'run_n4']) mkNode(id, 'nx', 0, 'idle');
    mkNode('run_w1', 'nd', 0, 'done'); mkNode('run_w1', 'nw', 1, 'waiting_agent');
    mkNode('run_w2', 'nr', 0, 'running');
    mkTask2('at_w1_nw', 'run_w1', 'nw', 'pending', '2026-12-21T00:31:00.000Z');
    mkTask2('at_w1_old', 'run_w1', 'nw', 'cancelled', '2026-12-21T00:10:00.000Z');
    mkTask2('at_w2_nr', 'run_w2', 'nr', 'pending', '2026-12-21T00:41:00.000Z');
    mkTask2('at_w2_done', 'run_w2', 'nr', 'done', '2026-12-21T00:20:00.000Z');

    // 期望普通通道入队顺序（frontier 降序，同档 created_at 升序）：w1, n3, n2, n4, w2, n1
    const expectedNormalOrder = ['run_w1', 'run_n3', 'run_n2', 'run_n4', 'run_w2', 'run_n1'];
    const expectedDirectOrder = ['run_d2', 'run_d3', 'run_d1'];

    const resumedCount = eng.resumeInterrupted();   // 返回被恢复的 running/waiting_agent 运行数 = 2

    // 同步读取（executeRun 同步只把状态置 running，节点改写与任务生成在微任务之后）
    const statusOf = Object.fromEntries(q("SELECT id,status FROM runs WHERE id LIKE 'run_%'").map(r => [r.id, r.status]));
    const nodesOf = (runId) => Object.fromEntries(q('SELECT key,status FROM nodes WHERE run_id=?', runId).map(n => [n.key, n.status]));
    const tasksOf = (id) => q1('SELECT status FROM agent_tasks WHERE id=?', id)?.status;
    const pickedNormal = expectedNormalOrder.slice(0, 5);
    const pickedDirect = expectedDirectOrder.slice(0, 1);
    const resumeOk = {
      returns_interrupted_count: resumedCount === 2,
      w1_nodes_reset: JSON.stringify(nodesOf('run_w1')) === JSON.stringify({ nd: 'done', nw: 'idle' }),
      w2_node_reset: JSON.stringify(nodesOf('run_w2')) === JSON.stringify({ nr: 'idle' }),
      pending_tasks_cancelled: tasksOf('at_w1_nw') === 'cancelled' && tasksOf('at_w2_nr') === 'cancelled',
      other_tasks_untouched: tasksOf('at_w1_old') === 'cancelled' && tasksOf('at_w2_done') === 'done',
      direct_order_latest_first: pickedDirect.every(id => statusOf[id] === 'running') && expectedDirectOrder.slice(1).every(id => statusOf[id] === 'queued'),
      normal_order_frontier_then_fifo: pickedNormal.every(id => statusOf[id] === 'running') && ['run_n1'].every(id => statusOf[id] === 'queued'),
      no_waiting_left: !Object.values(statusOf).some(s => s === 'waiting_agent'),
    };
    setCheck('resume_interrupted', Object.values(resumeOk).every(Boolean), {
      ...resumeOk, resumedCount, expectedDirectOrder, expectedNormalOrder, statusOf, nodesW1: nodesOf('run_w1'), nodesW2: nodesOf('run_w2'),
    });
  }

  // ================= 4) 浏览器级渲染/帧耗时（复用本轮无头 Edge 实测） =================
  {
    const p = path.join(OUT, 'r2-graph-browser.json');
    const br = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null;
    const b = br ? {
      firstPaintedMs: br.first?.firstPainted, mainClears: br.first?.mainClears, offClears: br.first?.offClears,
      longtasks: br.first?.longtasks, idleMainDelta: br.idle?.mainDelta, idleOffDelta: br.idle?.offDelta,
      hoverMainDelta: br.hover?.mainDelta, hoverOffDelta: br.hover?.offDelta,
      zoomMainDelta: br.zoom?.mainDelta, zoomOffDelta: br.zoom?.offDelta,
      reloadFirstPaintedMs: br.second?.firstPainted, reloadLongtasks: br.second?.longtasks,
      cacheKeys: br.second?.cacheKeys, api: (br.api || []).map(a => ({ query: a.query, ms: a.ms, bytes: a.bytes, nodes: a.nodes, edges: a.edges, edgesTotal: a.edgesTotal, topk: a.topk, cache: a.cache })),
      lazy: br.lazy, pageErrors: br.pageErrors,
    } : null;
    const ok = !!br && br.pass === true && br.errors?.length === 0 && br.pageErrors?.length === 0
      && br.first?.mainClears <= 10 && br.first?.offClears <= 3 && br.idle?.mainDelta === 0 && br.idle?.offDelta === 0
      && br.hover?.mainDelta === 1 && br.hover?.offDelta === 0 && br.zoom?.mainDelta === 1 && br.zoom?.offDelta === 1
      && br.second?.firstPainted > 0 && br.second?.firstPainted < br.first?.firstPainted && (br.second?.longtasks?.length || 0) <= (br.first?.longtasks?.length || 0)
      && Array.isArray(br.second?.cacheKeys) && br.second.cacheKeys.length >= 1
      && br.lazy?.mainHasD3 === false && br.lazy?.graphHasD3 === true && br.lazy?.htmlMentionsGraphChunk === false
      && br.api?.[0]?.cache === 'miss' && br.api?.[1]?.cache === 'hit' && br.api?.[1]?.bytes < br.api?.[3]?.bytes;
    setCheck('browser_render_metrics', ok, { source: 'tests/out/r2-graph-browser.json', generated_at: br?.generated_at, note: '无头 Edge --disable-gpu（软件渲染，最差情况）；本轮实测数据，web/dist 自 c04c91c 未再变动', metrics: b });
  }

  setCheck('scope_note', true, {
    covered_offline: ['GitHub Token 仅发 api.github.com（mock fetch + 静态调用面 + settings 脱敏）', '48h 复核（verifyStale 默认/自定义阈值/去重/模型模式分支 + verifyTask + applyVerify）', '启动恢复 resumeInterrupted（节点/任务/队列顺序）', '浏览器渲染与帧耗时（无头 Edge 合成库 380 节点 8648 边）'],
    still_deferred_external: ['真实外部 API 联调：arXiv / OpenAlex / GitHub 真实请求（需联网与凭据，RI-15 原 disposition 保留）', '真实 LLM provider 链路', '真实浏览器 GPU 渲染性能（无头 Edge 软件渲染仅代表最差情况）'],
  });
} catch (e) {
  out.error = String(e && e.stack || e);
  setCheck('probe_no_exception', false, out.error);
}

// 注意：本探针在 resumeInterrupted 后立即同步收尾并退出，不等待引擎异步执行/定时器
out.pass = Object.values(out.checks).every(Boolean);
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'r2-offline.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ pass: out.pass, checks: out.checks, error: out.error || null }, null, 1));
process.exit(out.pass ? 0 : 1);

// ---------- 辅助 ----------
function filesUnder(dir) {
  const res = [];
  for (const e of fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
    const rel = dir + '/' + e.name;
    if (e.isDirectory()) res.push(...filesUnder(rel));
    else if (/\.(m?js)$/.test(e.name)) res.push(path.join(REPO, rel));
  }
  return res;
}
