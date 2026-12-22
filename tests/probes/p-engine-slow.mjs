// Probe R1-A-07: cancel while block01 running with slow (4s) local mock provider
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';

const TEX = String.raw`\documentclass{article}
\title{Probe Paper For Cancel Test}
\author{Alice Smith}
\begin{document}
\maketitle
\begin{abstract}
Cancel probe abstract with enough words to be stable in the document parser output of this test.
\end{abstract}
\section{Introduction}
Cancel probe introduction text for testing the cancellation behaviour of the engine.
\end{document}
`;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const mockHits = [];
const mock = http.createServer((rq, rs) => {
  let b = ''; rq.on('data', c => b += c); rq.on('end', () => {
    mockHits.push(Date.now());
    setTimeout(() => {
      try {
        const content = JSON.stringify({ markdown: '# 板块（慢 mock）\n\n- slow ok\n', missing: [] });
        rs.writeHead(200, { 'Content-Type': 'application/json' });
        rs.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }));
      } catch {}
    }, 4000);
  });
});
await new Promise(r => mock.listen(39107, '127.0.0.1', r));
const s = startServer('slow', 39106); const res = {};
try {
  await waitUp(s);
  const pv = (await req(s, 'POST', '/api/providers', { name: 'slow', protocol: 'openai', base_url: 'http://127.0.0.1:39107/v1', api_key: 'x', enabled: true })).json;
  await req(s, 'PUT', '/api/models', { providerId: pv.id, id: 'slow-1', label: 'slow', tier: 'high', enabled: true });
  const fd = new FormData(); fd.append('file', new Blob([TEX], { type: 'text/plain' }), 'slow.tex');
  const up = await (await fetch(s.base + '/api/import/upload', { method: 'POST', body: fd })).json();
  const pid = up.paper.id;
  const st = (await req(s, 'POST', `/api/papers/${pid}/analyze`, {})).json;
  res.start = st;
  let r1 = null; const t0 = Date.now();
  while (Date.now() - t0 < 15000) { r1 = (await req(s, 'GET', '/api/runs/' + st.id)).json; if (r1.current === 'block01' && r1.nodes.find(n => n.key === 'block01')?.status === 'running') break; await sleep(50); }
  res.atCancel = { status: r1.status, current: r1.current, block01: r1.nodes.find(n => n.key === 'block01')?.status, lane: r1.lane, mode: r1.mode, mockHits: mockHits.length };
  const cancelAt = Date.now();
  const c = (await req(s, 'POST', `/api/runs/${st.id}/cancel`, {})).json;
  res.cancelResp = { status: c.status, current: c.current };
  await sleep(5000);
  const dbr = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  const r2 = (await req(s, 'GET', '/api/runs/' + st.id)).json;
  res.after5s = {
    status: r2.status, current: r2.current, block01: r2.nodes.find(n => n.key === 'block01')?.status,
    llm_calls: dbr.prepare('SELECT ts,node_key,provider,model,ok,tokens_in,tokens_out,error FROM llm_calls WHERE run_id=?').all(st.id),
    ts_after_cancel_ms: dbr.prepare('SELECT ts FROM llm_calls WHERE run_id=?').all(st.id).map(x => Date.parse(x.ts) - cancelAt),
    events: dbr.prepare('SELECT ts,type,data FROM events WHERE run_id=? ORDER BY id').all(st.id).map(e => ({ dt: Date.parse(e.ts) - cancelAt, type: e.type, data: String(e.data).slice(0, 100) })),
  };
  dbr.close();
} catch (e) { res.error = e.stack || String(e); }
await stop(s);
await new Promise(r => mock.close(r));
fs.writeFileSync(path.join(WORK, 'probes', 'engine-slow.json'), JSON.stringify(res, null, 2));
console.log(JSON.stringify(res, null, 2));
