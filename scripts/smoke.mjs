#!/usr/bin/env node
// 冒烟测试：健康检查 → 导入 arXiv 链接 → 启动精读 → 轮询到 waiting_agent / failed / done → 打印任务
//   node scripts/smoke.mjs https://arxiv.org/abs/1706.03762
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const BASE = process.env.PAPERFLOW_URL || 'http://127.0.0.1:3000';
const url = process.argv[2] || 'https://arxiv.org/abs/1706.03762';
const OUT = process.env.PAPERFLOW_TMP || path.join(os.tmpdir(), 'paperflow'); fs.mkdirSync(OUT, { recursive: true });
const api = async (method, p, body) => { const r = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); const t = await r.text(); let d; try { d = JSON.parse(t); } catch { d = { raw: t }; } if (!r.ok) throw new Error(`${method} ${p} → ${r.status} ${JSON.stringify(d).slice(0, 300)}`); return d; };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

console.log('health', JSON.stringify(await api('GET', '/api/health')));
const imp = await api('POST', '/api/import/link', { url });
console.log('import', imp.existing ? '(已存在)' : '(新导入)', imp.paper.id, '|', imp.paper.title, '|', imp.paper.authors.length, 'authors');
fs.writeFileSync(OUT + '/pid.txt', imp.paper.id);
const st = await api('POST', `/api/papers/${imp.paper.id}/analyze`, {});
console.log('run', JSON.stringify(st));
const rid = st.id;
let run;
for (let i = 0; i < 60; i++) {
  await sleep(3000);
  run = await api('GET', '/api/runs/' + rid);
  if (['waiting_agent', 'failed', 'done', 'cancelled'].includes(run.status)) break;
}
console.log('run status', run.status, 'progress', run.progress, 'current', run.current);
console.log(run.nodes.map(n => `${n.key}:${n.status}`).join(' '));
const failed = run.nodes.filter(n => n.status === 'failed');
if (failed.length) { const full = await api('GET', '/api/runs/' + rid); console.log('FAILED', JSON.stringify(failed.map(n => ({ key: n.key, error: n.error })))); console.log(full.events.filter(e => ['log', 'error'].includes(e.type)).map(e => e.type + ': ' + (e.data.msg || JSON.stringify(e.data))).join('\n')); }
const tasks = await api('GET', '/api/agent/tasks?limit=5');
console.log('agent tasks pending', tasks.pending);
for (const t of tasks.items.slice(0, 2)) { console.log('--- TASK', t.id, t.node_key, '|', t.title, '| est', t.est_tokens, 'tok | chars', t.instruction.length); fs.writeFileSync(`${OUT}/tasks/${t.id}.md`, t.instruction); console.log(t.instruction.slice(0, 1500)); }
process.exit(0);
