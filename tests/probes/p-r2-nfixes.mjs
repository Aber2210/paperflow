// R2-9（确认席 F-14 reopened / N-04..N-07 收口）：
//   N-04 备份脱敏递归覆盖 providers.extra 嵌套键与敏感请求头（JSON 与 sqlite 快照）
//   N-05 备份 manifest / tables JSON / sqlite 快照来自同一时间点（并发写入时不漂移）
//   N-06 被 409/404 拒绝的 Agent 提交不续租（不改变路由模式）
//   N-07 PUT /api/models 新建分支尊重 enabled:false
// 隔离：PAPERFLOW_DATA/TMP 指向系统临时目录；不触碰仓库 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const OUT = process.env.PF_OUT_DIR || path.join(REPO, 'tests', 'out');
const WORK = process.env.PF_WORK ? path.join(process.env.PF_WORK, 'nfixes') : path.join(os.tmpdir(), 'paperflow-probes', 'nfixes-' + process.pid);
fs.rmSync(WORK, { recursive: true, force: true });
const DATA = path.join(WORK, 'data');
const TMP = path.join(WORK, 'tmp');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });
process.env.PAPERFLOW_DATA = DATA;
process.env.PAPERFLOW_TMP = TMP;
const require = createRequire(path.join(REPO, 'package.json'));
const { unzipSync, strFromU8 } = require('fflate');
const mod = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const out = { at: new Date().toISOString(), probe: 'p-r2-nfixes', checks: {}, detail: {}, pass: false };
const setCheck = (name, ok, info) => { out.checks[name] = !!ok; if (info !== undefined) out.detail[name] = info; };

let srv = null;
try {
  const { q, q1, run, now, setSetting } = await mod('server/db.mjs');

  // ---------- 种子数据（N-04 脱敏 + N-06/N-07 用） ----------
  const SECRETS = {
    top: 'sk-top-secret-n4', l1token: 'tok-l1-n4', l1pw: 'pw-l1-n4',
    nested: 'sk-nested-secret-n4', deepTok: 'tok-deep-n4', arrSecret: 'sec-arr-n4',
    hdrAuth: 'Bearer sk-header-secret-n4', hdrXApi: 'xk-header-secret-n4', hdrCookie: 'sid=cookie-secret-n4',
    setCustom: 'sk-custom-setting-n4', ghToken: 'ghp_plain_token_n4',
  };
  const extraSeed = {
    token: SECRETS.l1token, password: SECRETS.l1pw,
    nested: { api_key: SECRETS.nested, keep_nested: 'nested-keep', deep: { access_token: SECRETS.deepTok, list: [{ secret: SECRETS.arrSecret, keep: 'arr-keep' }] } },
    headers: { Authorization: SECRETS.hdrAuth, 'X-Api-Key': SECRETS.hdrXApi, Cookie: SECRETS.hdrCookie, 'X-Custom-Header': 'keep-header' },
    visible: 'keep-v',
  };
  run('INSERT INTO providers(id,name,protocol,base_url,api_key,enabled,extra,sort,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    'prov_n4', 'n4prov', 'openai', 'http://127.0.0.1:9/v1', SECRETS.top, 1, JSON.stringify(extraSeed), 0, now());
  setSetting('custom.vendorApiKey', SECRETS.setCustom);
  setSetting('tracker.githubToken', SECRETS.ghToken);
  setSetting('agent.budgetTokens', 60000);
  // N-07 用 provider（无模型）
  run('INSERT INTO providers(id,name,protocol,base_url,api_key,enabled,extra,sort,created_at) VALUES(?,?,?,?,?,?,?,?,?)',
    'prov_n7', 'n7prov', 'openai', 'http://127.0.0.1:9/v1', '', 1, '{}', 0, now());
  // N-06 用任务（已被 agent-a 领取）
  run('INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,context,schema,est_tokens,status,claimed_at,claimed_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
    'at_n6', null, null, 'block01', 'n6 task', 'do it', '{}', JSON.stringify({ type: 'json', fields: { markdown: 'md' }, required: ['markdown'] }), 10, 'pending', now(), 'agent-a', now());

  // ---------- N-04：模块级 backupZip 脱敏（JSON + sqlite 字节） ----------
  {
    const { backupZip } = await mod('server/export/backup.mjs');
    const buf = backupZip();
    const zip = unzipSync(new Uint8Array(buf));
    const provJson = JSON.parse(strFromU8(zip['tables/providers.json']));
    const row = provJson.find(x => x.id === 'prov_n4');
    let ex = null; try { ex = JSON.parse(row?.extra || '{}'); } catch {}
    const setg = strFromU8(zip['tables/settings.json']);
    const settingsJson = JSON.parse(setg);
    const budget = settingsJson.find(x => x.key === 'agent.budgetTokens')?.value;
    const setRow = (k) => settingsJson.find(x => x.key === k);
    const sql = Buffer.from(zip['paperflow.sqlite'] || []);
    const needles = Object.values(SECRETS);
    const inText = (t) => needles.filter(x => t.includes(x));
    const inBuf = (b) => needles.filter(x => b.includes(Buffer.from(x)));
    const snapFile = path.join(WORK, 'snap-check.sqlite'); fs.writeFileSync(snapFile, sql);
    const sdb = new DatabaseSync(snapFile);
    const sp = sdb.prepare('SELECT api_key, extra FROM providers WHERE id=?').get('prov_n4');
    let sex = null; try { sex = JSON.parse(sp?.extra || '{}'); } catch {}
    const sKeys = sdb.prepare('SELECT key FROM settings').all().map(x => x.key);
    sdb.close();
    const ok = {
      json_api_key: row?.api_key === '__REDACTED__',
      json_l1: ex?.token === '__REDACTED__' && ex?.password === '__REDACTED__',
      json_nested: ex?.nested?.api_key === '__REDACTED__' && ex?.nested?.deep?.access_token === '__REDACTED__' && ex?.nested?.deep?.list?.[0]?.secret === '__REDACTED__',
      json_headers: ex?.headers?.Authorization === '__REDACTED__' && ex?.headers?.['X-Api-Key'] === '__REDACTED__' && ex?.headers?.Cookie === '__REDACTED__',
      json_visible_kept: ex?.visible === 'keep-v' && ex?.nested?.keep_nested === 'nested-keep' && ex?.nested?.deep?.list?.[0]?.keep === 'arr-keep' && ex?.headers?.['X-Custom-Header'] === 'keep-header',
      json_settings_redacted: setRow('custom.vendorApiKey')?.value === '__REDACTED__' && setRow('tracker.githubToken')?.value === '__REDACTED__' && String(budget) === '60000',
      json_no_plaintext: inText(strFromU8(zip['tables/providers.json'])).length === 0 && inText(setg).length === 0,
      sqlite_no_plaintext: inBuf(sql).length === 0,
      sqlite_provider_scrubbed: sp?.api_key === '' && sex?.token === '__REDACTED__' && sex?.nested?.api_key === '__REDACTED__' && sex?.nested?.deep?.list?.[0]?.secret === '__REDACTED__' && sex?.headers?.Authorization === '__REDACTED__' && sex?.headers?.Cookie === '__REDACTED__' && sex?.visible === 'keep-v' && sex?.headers?.['X-Custom-Header'] === 'keep-header',
      sqlite_settings_secret_keys_removed: !sKeys.includes('custom.vendorApiKey') && !sKeys.includes('tracker.githubToken') && sKeys.includes('agent.budgetTokens'),
      backups_count_consistent_quiescent: (() => { try { const m = JSON.parse(strFromU8(zip['manifest.json'])); const jc = {}; for (const k of Object.keys(zip)) if (k.startsWith('tables/')) jc[k.slice(7, -5)] = JSON.parse(strFromU8(zip[k])).length; return m.tables.every(t => jc[t] === m.table_counts[t]); } catch { return false; } })(),
    };
    setCheck('n04_redaction', Object.values(ok).every(Boolean), { ...ok, extraRedacted: ex, extraSnapshot: sex });
  }

  // ---------- 启动真实隔离服务（N-06 / N-07 / N-05 并发） ----------
  // 种子：较多行让备份足以与写入重叠
  {
    const ins = 'INSERT INTO papers(id,source,kind,title,abstract,status,collections,tags,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)';
    run('BEGIN');
    for (let i = 0; i < 600; i++) run(ins, 'p_seed_' + i, 'manual', 'paper', 'Seed ' + i, 'x'.repeat(1500), 'new', '[]', '[]', '{}', now(), now());
    run('COMMIT');
    for (let i = 0; i < 4; i++) run('INSERT INTO docs(paper_id,doc) VALUES(?,?)', 'p_seed_' + i, 'd'.repeat(1024 * 1024));
  }
  const port = 38900 + Math.floor(Math.random() * 90);
  srv = spawn(process.execPath, ['--no-warnings', path.join(REPO, 'server/index.mjs')], {
    env: { ...process.env, PAPERFLOW_DATA: DATA, PAPERFLOW_TMP: TMP, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvErr = ''; srv.stderr.on('data', d => { srvErr += String(d); });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 80 && !up; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) up = true; } catch {} if (!up) await sleep(150); }
  if (!up) throw new Error('隔离服务未启动：' + srvErr.slice(0, 300));
  const jreq = async (method, p, body, headers = {}) => {
    const r = await fetch(base + p, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j = null; try { j = JSON.parse(t); } catch {}
    return { status: r.status, json: j, text: t };
  };
  // 立即关闭调度器，避免后台扫描（N-08 环境观察）
  await jreq('PUT', '/api/settings', { 'tracker.schedule': { enabled: false, time: '09:00' } });

  // ---------- N-07：PUT /api/models 新建分支尊重 enabled ----------
  {
    const p1 = await jreq('PUT', '/api/models', { providerId: 'prov_n7', id: 'm-off', label: 'Off', tier: 'medium', enabled: false });
    const db1 = q1("SELECT enabled FROM models WHERE provider_id='prov_n7' AND id='m-off'")?.enabled;
    const api1 = await jreq('GET', '/api/models');
    const inChain1 = (api1.json?.items || []).some(x => x.id === 'm-off');
    const p2 = await jreq('PUT', '/api/models', { providerId: 'prov_n7', id: 'm-on', label: 'On', tier: 'medium' });
    const db2 = q1("SELECT enabled FROM models WHERE provider_id='prov_n7' AND id='m-on'")?.enabled;
    const p3 = await jreq('PUT', '/api/models', { providerId: 'prov_n7', id: 'm-off', enabled: true });
    const db3 = q1("SELECT enabled FROM models WHERE provider_id='prov_n7' AND id='m-off'")?.enabled;
    const api3 = await jreq('GET', '/api/models');
    const inChain3 = (api3.json?.items || []).some(x => x.id === 'm-off' && x.enabled === 1);
    const ok = {
      create_disabled_honored: p1.status === 200 && db1 === 0 && inChain1 === false,
      create_default_enabled: p2.status === 200 && db2 === 1,
      update_enable_still_works: p3.status === 200 && db3 === 1 && inChain3 === true,
    };
    setCheck('n07_model_enabled', Object.values(ok).every(Boolean), { ...ok, db1, db2, db3, inChain1, inChain3 });
  }

  // ---------- N-06：被拒绝的提交不续租 ----------
  {
    await jreq('DELETE', '/api/agent/presence');
    const pre0 = (await jreq('GET', '/api/agent/presence')).json;
    const bad = await jreq('POST', '/api/agent/tasks/at_n6/submit', { result: JSON.stringify({ markdown: 'bad' }), agent: 'agent-b' });
    const pre1 = (await jreq('GET', '/api/agent/presence')).json;
    const nf = await jreq('POST', '/api/agent/tasks/at_nope/submit', { result: JSON.stringify({ markdown: 'x' }), agent: 'agent-a' });
    const pre2 = (await jreq('GET', '/api/agent/presence')).json;
    const good = await jreq('POST', '/api/agent/tasks/at_n6/submit', { result: JSON.stringify({ markdown: '# ok' }), agent: 'agent-a' });
    const pre3 = (await jreq('GET', '/api/agent/presence')).json;
    const st = q1("SELECT status FROM agent_tasks WHERE id='at_n6'")?.status;
    const ok = {
      wrong_agent_409: bad.status === 409,
      wrong_agent_no_lease: pre0.active === false && pre1.active === false,
      not_found_404: nf.status === 404,
      not_found_no_lease: pre2.active === false,
      valid_submit_200: good.status === 200 && st === 'done',
      valid_submit_refreshes_lease: pre3.active === true,
    };
    setCheck('n06_submit_presence', Object.values(ok).every(Boolean), { ...ok, statuses: { bad: bad.status, nf: nf.status, good: good.status }, pre: [pre0.active, pre1.active, pre2.active, pre3.active] });
  }

  // ---------- N-05：并发写入期间备份三份数据同一时间点 ----------
  {
    const writer = path.join(WORK, 'writer.mjs');
    fs.writeFileSync(writer, `import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
const [file, stopFile, maxMs] = process.argv.slice(2);
const db = new DatabaseSync(file);
db.exec('PRAGMA busy_timeout=15000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;');
const ins = db.prepare('INSERT OR REPLACE INTO papers(id,source,kind,title,abstract,status,collections,tags,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
let n = 0; const t0 = Date.now();
while (!fs.existsSync(stopFile) && Date.now() - t0 < +maxMs) {
  const t = new Date().toISOString();
  try { ins.run('p_race_' + n, 'manual', 'paper', 'Race ' + n, 'abstract race ' + n, 'new', '[]', '[]', '{}', t, t); n++; if (n % 3 === 0) console.log('inserted=' + n); } catch (e) { console.error('wrr ' + e.message); }
  await new Promise(r => setTimeout(r, 1));
}
console.log('done=' + n);
db.close();
`);
    const baseline = q1('SELECT COUNT(*) c FROM papers')?.c || 0;
    let attempt = null;
    for (let tries = 0; tries < 3 && !attempt?.ok; tries++) {
      const stopFile = path.join(WORK, 'writer.stop');
      fs.rmSync(stopFile, { force: true });
      const w = spawn(process.execPath, [writer, path.join(DATA, 'paperflow.sqlite'), stopFile, '6000'], { stdio: ['ignore', 'pipe', 'pipe'] });
      let wout = ''; w.on('data', d => { wout += String(d); }); w.stderr.on('data', d => { wout += String(d); });
      // 等写入至少 2 行
      for (let i = 0; i < 100 && !/inserted=[2-9]|inserted=\d\d/.test(wout); i++) await sleep(20);
      const r = await fetch(base + '/api/backup');
      const buf = Buffer.from(await r.arrayBuffer());
      await sleep(250);
      fs.writeFileSync(stopFile, '1');
      await Promise.race([new Promise(res => w.once('exit', res)), sleep(4000)]);
      try { w.kill(); } catch { /* exited */ }
      const finalized = q1('SELECT COUNT(*) c FROM papers')?.c || 0;
      const zip = unzipSync(new Uint8Array(buf));
      const manifest = JSON.parse(strFromU8(zip['manifest.json'] || '{}'));
      const jsonCounts = {}; for (const k of Object.keys(zip)) if (k.startsWith('tables/')) jsonCounts[k.slice(7, -5)] = JSON.parse(strFromU8(zip[k])).length;
      const snapF = path.join(WORK, `race-snap-${tries}.sqlite`); fs.writeFileSync(snapF, Buffer.from(zip['paperflow.sqlite'] || []));
      const sdb = new DatabaseSync(snapF);
      const snapPapers = sdb.prepare('SELECT COUNT(*) c FROM papers').get().c;
      const snapSettings = sdb.prepare('SELECT COUNT(*) c FROM settings').get().c;
      sdb.close();
      const tbls = manifest.tables || [];
      const mism = tbls.filter(t => jsonCounts[t] !== manifest.table_counts?.[t]);
      const ok = r.status === 200 && manifest.version === 2 && tbls.length === 21 && mism.length === 0
        && snapPapers === manifest.table_counts?.papers && jsonCounts.papers === snapPapers
        && snapSettings <= manifest.table_counts?.settings
        && manifest.table_counts?.papers > baseline && finalized > manifest.table_counts?.papers;
      attempt = { ok, tries, status: r.status, baseline, manifestPapers: manifest.table_counts?.papers, jsonPapers: jsonCounts.papers, snapPapers, finalLive: finalized, manifestSettings: manifest.table_counts?.settings, snapSettings, mism, bytes: buf.length, writerTail: wout.trim().split('\n').slice(-2) };
      if (!ok) await sleep(200);
    }
    setCheck('n05_snapshot_consistency', !!attempt?.ok, attempt);
  }

  srv.kill();
  await Promise.race([new Promise(r => srv.once('exit', r)), sleep(3000)]);
  srv = null;
} catch (e) {
  out.error = String(e && e.stack || e);
  setCheck('probe_no_exception', false, out.error);
  if (srv) { try { srv.kill(); } catch {} }
}

out.pass = Object.values(out.checks).every(Boolean);
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'r2-nfixes.json'), JSON.stringify(out, null, 1));
console.log(JSON.stringify({ pass: out.pass, checks: out.checks, error: out.error || null }, null, 1));
process.exit(out.pass ? 0 : 1);
