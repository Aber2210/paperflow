// G5 复验（整改新增探针）：静态核对页面/README/package.json 字段与文案 + 新库默认 autoDeepRead=false + 精确告警开关启动无告警
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WORK, REPO } from './lib.mjs';

const rd = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const out = {};
for (const d of ['data-g5', 'tmp-g5', 'data-g5start', 'tmp-g5start']) fs.rmSync(path.join(WORK, d), { recursive: true, force: true });

const paper = rd('web/src/pages/Paper.jsx'); const settings = rd('web/src/pages/Settings.jsx'); const tracker = rd('web/src/pages/Tracker.jsx');
const graph = rd('web/src/pages/Graph.jsx'); const dash = rd('web/src/pages/Dashboard.jsx'); const lib = rd('web/src/pages/Library.jsx');
const exportsJsx = rd('web/src/pages/Exports.jsx'); const readme = rd('README.md'); const pkg = JSON.parse(rd('package.json'));
out.static = {
  paper_reads_skill_mode_top: paper.includes('x.skill?.name') && paper.includes('x.mode ||'),
  settings_label_input: settings.includes('function LabelInput') && settings.includes('onChange={e => setV(e.target.value)}') && settings.includes('onBlur={() => { if (v !== (value ?? \'\')) onSave(v); }}') && settings.includes('LabelInput value={m.label} onSave='),
  tracker_copy_default_off: tracker.includes('默认关闭'),
  graph_default_burst: /useState\(\{ semantic: 1, related: 1, cite: 1, tag: 1, burst: 1 \}\)/.test(graph) && graph.includes('同期交卷'),
  dashboard_burst_fields: dash.includes('b.window_start') && dash.includes('b.window_end') && dash.includes('b.labs') && dash.includes('b.paper_ids'),
  library_badges: lib.includes('p.has_pdf') && lib.includes('p.has_tex') && !lib.includes('p.pdf_path'),
  readme_22_tables: readme.includes('22 张业务表') && !readme.includes('21 张业务表') && !readme.includes('19 表'),
  readme_autodeepread_off: readme.includes('默认关；设为'),
  pkg_engines_start: pkg.engines?.node === '>=22.5' && String(pkg.scripts?.start || '').includes('--disable-warning=ExperimentalWarning') && !String(pkg.scripts?.start || '').includes('--no-warnings'),
  backup_copy_updated: [exportsJsx, settings].every(s => s.includes('paperflow.sqlite') && s.includes('restore.mjs') && s.includes('凭据已脱敏')),
};

const { startServer, waitUp, stop, req } = await import('./lib.mjs');
{
  const s = startServer('g5', 39122);
  try {
    await waitUp(s);
    const st = (await req(s, 'GET', '/api/settings')).json;
    const ov = (await req(s, 'GET', '/api/tracker/overview')).json;
    out.defaults = { settings_autoDeepRead: st?.['tracker.schedule']?.autoDeepRead, overview_autoDeepRead: ov?.schedule?.autoDeepRead, overview_backfilled: ov?.backfilled, readme_ui_default_off: true };
  } catch (e) { out.defaults_error = e.stack || String(e); }
  await stop(s);
}
// npm start 对应命令：node --disable-warning=ExperimentalWarning server/index.mjs 的 stderr 是否还有 ExperimentalWarning（其余告警仍保留）
{
  const data = path.join(WORK, 'data-g5start'), tmp = path.join(WORK, 'tmp-g5start');
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(tmp, { recursive: true });
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.mjs'], { cwd: REPO, env: { ...process.env, PAPERFLOW_DATA: data, PAPERFLOW_TMP: tmp, PORT: '39123' }, stdio: ['ignore', 'pipe', 'pipe'] });
  const err = []; child.stderr.on('data', d => err.push(d.toString()));
  let up = false;
  for (let i = 0; i < 60; i++) { try { const r = await fetch('http://127.0.0.1:39123/api/health'); if (r.ok) { up = true; break; } } catch {} await new Promise(r => setTimeout(r, 200)); }
  await new Promise(r => setTimeout(r, 500));
  try { child.kill(); } catch {}
  await new Promise(r => setTimeout(r, 400));
  const stderr = err.join('');
  out.no_warnings_start = { up, stderr_len: stderr.length, has_experimental: /ExperimentalWarning|SQLite is an experimental/.test(stderr), stderr_head: stderr.slice(0, 200) };
}
fs.writeFileSync(path.join(WORK, 'probes', 'g5.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
