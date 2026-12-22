// 探针总调度：按固定顺序串行运行（避免固定端口冲突），逐项断言输出，汇总写入 tests/out/probe-summary.json
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validators } from './assertions.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');
const OUT = process.env.PF_OUT_DIR ? path.resolve(process.env.PF_OUT_DIR) : path.join(REPO, 'tests', 'out');
const WORK = path.join(OUT, 'work');
const PROBES = path.join(HERE, 'probes');

const ORDER = [
  ['p-agent', 'agent.json'], ['p-backup', 'backup.json'], ['p-core', 'core.json'],
  ['p-engine-fail', 'engine-fail.json'], ['p-engine-skip', 'engine-skip.json'], ['p-engine-slow', 'engine-slow.json'],
  ['p-export', 'exports.json'], ['p-g1', 'g1.json'], ['p-g1perf', 'g1perf.json'], ['p-g3', 'g3.json'], ['p-g4', 'g4.json'],
  ['p-g5', 'g5.json'], ['p-g6', 'g6.json'], ['p-g7', 'g7.json'], ['p-ingest', 'ingest.json'], ['p-lib', 'lib.json'],
  ['p-misc', 'misc.json'], ['p-network', 'network.json'],
  ['p-r2-claims', 'r2-claims.json'], ['p-r2-copy', 'r2-copy.json'], ['p-r2-graph-browser', 'r2-graph-browser.json'],
  ['p-r2-nfixes', 'r2-nfixes.json'], ['p-r2-offline', 'r2-offline.json'],
  ['p-r3-routes', 'r3-routes.json'],
  ['p-r4', 'r4.json'],
  ['p-r5', 'r5.json'],
  ['p-r6', 'r6.json'],
];

function argList(name) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1].split(',').map(s => s.trim()).filter(Boolean);
  const eq = process.argv.find(a => a.startsWith('--' + name + '='));
  if (eq) return eq.split('=')[1].split(',').map(s => s.trim()).filter(Boolean);
  return null;
}
const only = argList('only');
const skip = new Set(argList('skip') || []);
const list = ORDER.filter(([name]) => (!only || only.includes(name)) && !skip.has(name));

fs.mkdirSync(OUT, { recursive: true });
if (!process.argv.includes('--keep')) fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });

const deepEq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function makeT() {
  const failures = []; let checks = 0;
  const rec = (name, okFlag, detail) => { checks++; if (!okFlag) failures.push({ check: name, detail: typeof detail === 'string' ? detail.slice(0, 300) : detail }); };
  return {
    failures, get checks() { return checks; },
    eq(name, actual, expected) { rec(name, deepEq(actual, expected), { actual, expected }); },
    ok(name, cond) { rec(name, !!cond, { cond: !!cond }); },
  };
}

const results = [];
for (const [name, jsonName] of list) {
  const file = path.join(PROBES, name + '.mjs');
  const t0 = Date.now();
  const env = { ...process.env, PF_REPO: REPO, PF_WORK: WORK, PF_OUT_DIR: OUT };
  delete env.PAPERFLOW_DATA; delete env.PAPERFLOW_TMP;
  const r = spawnSync(process.execPath, ['--no-warnings', file], { cwd: REPO, env, encoding: 'utf8', timeout: 240000 });
  const ms = Date.now() - t0;
  const stdout = r.stdout || '', stderr = r.stderr || '';
  const entry = { name, jsonName, exit: r.status, ms, pass: false, checks: 0, failures: [], error: null };

  if (name.startsWith('p-r2-') || name.startsWith('p-r3-') || name.startsWith('p-r4') || name.startsWith('p-r5') || name.startsWith('p-r6')) {
    // R2/R3 探针自身输出 pass 字段并返回退出码
    const jf = path.join(OUT, jsonName);
    let j = null; try { j = JSON.parse(fs.readFileSync(jf, 'utf8')); } catch { /* 输出缺失由下面报错 */ }
    const checks = j?.checks || {};
    entry.checks = Object.keys(checks).length;
    entry.failures = Object.entries(checks).filter(([, v]) => !v).map(([k]) => ({ check: k }));
    entry.pass = r.status === 0 && !!j && j.pass === true && entry.failures.length === 0;
    if (!j) entry.error = 'no output json: ' + (stderr || stdout).slice(-500);
    else if (r.status !== 0) {
      const detail = [];
      if (j.errors?.length) detail.push('errors=' + JSON.stringify(j.errors).slice(0, 600));
      if (j.assert) detail.push('assert=' + JSON.stringify(j.assert));
      if (!detail.length) detail.push((stderr || stdout).slice(-400).replace(/\s+/g, ' '));
      entry.error = 'exit=' + r.status + ' ' + detail.join(' ');
    }
  } else {
    const jf = path.join(WORK, 'probes', jsonName);
    let j = null; try { j = JSON.parse(fs.readFileSync(jf, 'utf8')); } catch { /* 下面记录 */ }
    const v = validators[name + '.mjs'] || validators[name];
    if (!j) { entry.error = 'no output json; ' + (stderr || stdout).slice(-800); }
    else if (!v) { entry.error = 'no validator'; }
    else {
      const T = makeT();
      try { v(j, T); } catch (e) { T.failures.push({ check: 'validator_threw', detail: String(e.stack || e).slice(0, 400) }); }
      entry.checks = T.checks; entry.failures = T.failures;
      entry.pass = T.failures.length === 0 && r.status === 0;
      if (r.status !== 0) entry.error = 'exit=' + r.status;
      // 超时/崩溃时保留现场
      if (r.error) entry.error = String(r.error.message || r.error);
    }
  }
  if (!entry.pass) entry.stderr_tail = (stderr || stdout).slice(-1200);
  results.push(entry);
  console.log((entry.pass ? 'PASS' : 'FAIL') + ' ' + name.padEnd(22) + ' ' + String(entry.checks).padStart(3) + ' checks ' + String(ms).padStart(6) + 'ms' + (entry.failures.length ? '  failed: ' + entry.failures.map(f => f.check).join(',') : '') + (entry.error ? '  [' + entry.error.slice(0, 160).replace(/\s+/g, ' ') + ']' : ''));
}

const passed = results.filter(r => r.pass).length;
const summary = { at: new Date().toISOString(), total: results.length, passed, failed: results.length - passed, results };
fs.writeFileSync(path.join(OUT, 'probe-summary.json'), JSON.stringify(summary, null, 2));
console.log('\n' + passed + '/' + results.length + ' probes passed; summary: ' + path.join(OUT, 'probe-summary.json'));
if (passed !== results.length) {
  for (const r of results.filter(x => !x.pass)) {
    console.log('\n--- ' + r.name + ' failures ---');
    console.log(JSON.stringify(r.failures.slice(0, 12), null, 1));
    if (r.error) console.log('error: ' + r.error.slice(0, 500));
  }
  process.exit(1);
}
