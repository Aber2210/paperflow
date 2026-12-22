// Probe R1-B-06 / R1-C-03: all models fail (base_url=http://127.0.0.1:9/v1) -> run terminal state & pending agent tasks
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';

const TEX = String.raw`\documentclass{article}
\title{Probe Paper For Fail Test}
\author{Alice Smith}
\begin{document}
\maketitle
\begin{abstract}
Failure probe abstract with enough words to be stable in the document parser output of this test.
\end{abstract}
\section{Introduction}
Failure probe introduction text for testing the model chain failure behaviour.
\end{document}
`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function uploadTex(s) { const fd = new FormData(); fd.append('file', new Blob([TEX], { type: 'text/plain' }), 'fail.tex'); return await (await fetch(s.base + '/api/import/upload', { method: 'POST', body: fd })).json(); }
async function waitTerminal(s, id, ms = 20000) { const t0 = Date.now(); let r; while (Date.now() - t0 < ms) { r = (await req(s, 'GET', '/api/runs/' + id)).json; if (['failed', 'done', 'cancelled', 'waiting_agent'].includes(r.status)) break; await sleep(150); } return r; }
const s = startServer('fail', 39108); const res = {};
try {
  await waitUp(s);
  const pv = (await req(s, 'POST', '/api/providers', { name: 'dead', protocol: 'openai', base_url: 'http://127.0.0.1:9/v1', api_key: 'x', enabled: true })).json;
  await req(s, 'PUT', '/api/models', { providerId: pv.id, id: 'dead-1', label: 'dead', tier: 'high', enabled: true });
  // Scenario 1: manual paper, default analyze -> lane direct
  const up = await uploadTex(s); const pid = up.paper.id;
  const st = (await req(s, 'POST', `/api/papers/${pid}/analyze`, {})).json;
  const r1 = await waitTerminal(s, st.id);
  const dbr = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  res.manual_run = { start: st, status: r1.status, current: r1.current, lane: r1.lane, mode: r1.mode, block01: r1.nodes.find(n => n.key === 'block01')?.status, block01_error: r1.nodes.find(n => n.key === 'block01')?.error };
  res.manual_tasks_pending = dbr.prepare("SELECT COUNT(*) c FROM agent_tasks WHERE run_id=? AND status='pending'").get(st.id).c;
  res.manual_events_err = dbr.prepare("SELECT type, data FROM events WHERE run_id=? AND type='error'").all(st.id).map(e => String(e.data).slice(0, 220));
  res.manual_llm_calls = dbr.prepare('SELECT node_key, ok, error FROM llm_calls WHERE run_id=?').all(st.id).map(x => x.node_key + '|ok=' + x.ok + '|' + String(x.error).slice(0, 80));
  // Scenario 2: tracker-origin paper with tracker.agentOnly=false -> route model, check lane
  dbr.prepare("INSERT INTO settings(key,value) VALUES('tracker.agentOnly','false') ON CONFLICT(key) DO UPDATE SET value='false'").run();
  const up2 = await uploadTex(s); const pid2 = up2.paper.id;
  dbr.prepare("UPDATE papers SET source='tracker', tracker_status='confirmed' WHERE id=?").run(pid2);
  const st2 = (await req(s, 'POST', `/api/papers/${pid2}/analyze`, {})).json;
  const r2 = await waitTerminal(s, st2.id);
  res.tracker_run = { start: st2, status: r2.status, current: r2.current, lane: r2.lane, mode: r2.mode };
  res.tracker_tasks_pending = dbr.prepare("SELECT COUNT(*) c FROM agent_tasks WHERE run_id=? AND status='pending'").get(st2.id).c;
  res.total_pending_agent_tasks = dbr.prepare("SELECT COUNT(*) c FROM agent_tasks WHERE status='pending'").get().c;
  dbr.close();
} catch (e) { res.error = e.stack || String(e); }
await stop(s);
fs.writeFileSync(path.join(WORK, 'probes', 'engine-fail.json'), JSON.stringify(res, null, 2));
console.log(JSON.stringify(res, null, 2));
