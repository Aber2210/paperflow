// Probe R1-A-03: skipNode while waiting_agent; retryRun while waiting_agent (fake provider)
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';

const TEX = String.raw`\documentclass{article}
\title{Probe Paper For Skip Test}
\author{Alice Smith and Bob Jones}
\begin{document}
\maketitle
\begin{abstract}
This is a probe abstract. We study the behaviour of a workflow engine under skip and retry while the run is waiting for an agent task.
\end{abstract}
\section{Introduction}
This section introduces the probe. The method is simple and the results are repeatable.
\section{Method}
We send requests and observe the state machine transitions. Nothing here is real research.
\section{Conclusion}
The probe concludes that testing is useful for finding defects in engines.
\end{document}
`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function uploadTex(s, name) {
  const fd = new FormData();
  fd.append('file', new Blob([TEX], { type: 'text/plain' }), name || 'probe.tex');
  const r = await fetch(s.base + '/api/import/upload', { method: 'POST', body: fd });
  return { status: r.status, json: await r.json() };
}
async function getRun(s, id) { return (await req(s, 'GET', '/api/runs/' + id)).json; }
async function tasksOf(s, runId) {
  const d = (await req(s, 'GET', '/api/agent/tasks?limit=500')).json;
  const m = {};
  for (const t of d.items.filter(x => x.run_id === runId)) { const k = t.node_key + '|' + t.status; m[k] = (m[k] || 0) + 1; }
  return { byNodeStatus: m, total: d.items.filter(x => x.run_id === runId).length };
}
async function waitFor(s, runId, pred, ms = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const r = await getRun(s, runId); if (pred(r)) return r; await sleep(100); }
  return await getRun(s, runId);
}
const out = {};

// ---------- Part 1: skipNode('block01') while waiting_agent at block01 ----------
{
  const s = startServer('skip', 39104); const res = {};
  try {
    await waitUp(s);
    await req(s, 'PUT', '/api/settings', { 'llm.fake': true });
    const pv = (await req(s, 'POST', '/api/providers', { name: 'fake', protocol: 'openai', base_url: 'http://127.0.0.1:9/v1', api_key: 'x', enabled: true })).json;
    await req(s, 'PUT', '/api/models', { providerId: pv.id, id: 'fake-1', label: 'fake', tier: 'high', enabled: true });
    const up = await uploadTex(s, 'skip-probe.tex');
    res.upload = { status: up.status, id: up.json?.paper?.id, existing: up.json?.existing };
    const pid = up.json.paper.id;
    const st = (await req(s, 'POST', `/api/papers/${pid}/analyze`, { force: 'agent' })).json;
    res.start = st;
    const r1 = await waitFor(s, st.id, r => r.status === 'waiting_agent' && r.current === 'block01');
    res.beforeSkip = { status: r1.status, current: r1.current, block01: r1.nodes.find(n => n.key === 'block01')?.status, tasks: await tasksOf(s, st.id) };
    const sk = (await req(s, 'POST', `/api/runs/${st.id}/skip`, { node: 'block01' })).json;
    res.skipResp = { status: sk.status, current: sk.current, block01: sk.nodes?.find(n => n.key === 'block01')?.status };
    await sleep(8000);
    const r2 = await getRun(s, st.id);
    res.afterSkip8s = { status: r2.status, current: r2.current, block01: r2.nodes.find(n => n.key === 'block01')?.status, nodeStatuses: r2.nodes.map(n => n.key + ':' + n.status).join(','), tasks: await tasksOf(s, st.id) };
    const dbr = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
    res.afterSkip_agentTaskRows = dbr.prepare('SELECT id, node_key, status, created_at FROM agent_tasks WHERE run_id=? ORDER BY created_at, id').all(st.id).map(x => x.node_key + ':' + x.status);
    res.events = dbr.prepare('SELECT type, data FROM events WHERE run_id=? ORDER BY id').all(st.id).map(e => e.type + ':' + String(e.data).slice(0, 90));
    res.paperReading = JSON.parse(dbr.prepare('SELECT reading FROM papers WHERE id=?').get(pid)?.reading || 'null');
    res.paperBlocks = res.paperReading ? Object.keys(res.paperReading.blocks || {}).sort() : null;
    dbr.close();
    await req(s, 'POST', `/api/runs/${st.id}/cancel`, {});
  } catch (e) { res.error = e.stack || String(e); }
  await stop(s);
  out.skip = res;
}

// ---------- Part 2: retryRun while waiting_agent at block01 ----------
{
  const s = startServer('retry', 39105); const res = {};
  try {
    await waitUp(s);
    await req(s, 'PUT', '/api/settings', { 'llm.fake': true });
    const pv = (await req(s, 'POST', '/api/providers', { name: 'fake', protocol: 'openai', base_url: 'http://127.0.0.1:9/v1', api_key: 'x', enabled: true })).json;
    await req(s, 'PUT', '/api/models', { providerId: pv.id, id: 'fake-1', label: 'fake', tier: 'high', enabled: true });
    const up = await uploadTex(s, 'retry-probe.tex'); const pid = up.json.paper.id;
    const st = (await req(s, 'POST', `/api/papers/${pid}/analyze`, { force: 'agent' })).json;
    const r1 = await waitFor(s, st.id, r => r.status === 'waiting_agent' && r.current === 'block01');
    res.beforeRetry = { status: r1.status, current: r1.current, tasks: await tasksOf(s, st.id) };
    const rt = (await req(s, 'POST', `/api/runs/${st.id}/retry`, {})).json;
    res.retryResp = { status: rt.status, current: rt.current };
    await sleep(8000);
    const r2 = await getRun(s, st.id);
    res.afterRetry8s = { status: r2.status, current: r2.current, nodeStatuses: r2.nodes.map(n => n.key + ':' + n.status).join(','), tasks: await tasksOf(s, st.id) };
    const dbr = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
    res.afterRetry_agentTaskRows = dbr.prepare('SELECT node_key, status FROM agent_tasks WHERE run_id=? ORDER BY created_at, id').all(st.id).map(x => x.node_key + ':' + x.status);
    dbr.close();
    await req(s, 'POST', `/api/runs/${st.id}/cancel`, {});
  } catch (e) { res.error = e.stack || String(e); }
  await stop(s);
  out.retry = res;
}
fs.writeFileSync(path.join(WORK, 'probes', 'engine-skip.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
