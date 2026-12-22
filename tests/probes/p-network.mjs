// Probe R1-A-04: POST /api/import/link with loopback URL -> is it rejected, does the listener get hit?
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';

let hits = 0; const seen = [];
const listener = http.createServer((rq, rs) => { hits++; seen.push(rq.method + ' ' + rq.url); rs.writeHead(200, { 'Content-Type': 'text/plain' }); rs.end('probe-not-pdf'); });
await new Promise(r => listener.listen(39102, '127.0.0.1', r));
const s = startServer('ssrf', 39103);
const res = {};
try {
  await waitUp(s);
  const t0 = Date.now();
  const r = await req(s, 'POST', '/api/import/link', { url: 'http://127.0.0.1:39102/probe' });
  res.status = r.status; res.body = r.json; res.ms = Date.now() - t0;
  res.listener_hits = hits; res.listener_seen = seen;
} catch (e) { res.error = e.stack || String(e); }
await stop(s);
await new Promise(r => listener.close(r));
fs.writeFileSync(path.join(WORK, 'probes', 'network.json'), JSON.stringify(res, null, 2));
console.log(JSON.stringify(res, null, 2));
