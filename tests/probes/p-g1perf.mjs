// G1 复验：备份期间主服务健康检查延迟（不受探针自身 execFileSync 干扰）
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { startServer, waitUp, stop, WORK } from './lib.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const s = startServer('g1perf', 39122);
const out = {};
try {
  await waitUp(s);
  const db = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  const big = randomBytes(15 * 1024 * 1024);
  const t = new Date().toISOString();
  for (let i = 1; i <= 3; i++) {
    const id = 'p_g1perf_' + i; const p = path.join(s.data, 'pdfs', id + '.pdf'); fs.writeFileSync(p, big);
    db.prepare("INSERT INTO papers(id,source,kind,title,status,collections,tags,sources,meta,pdf_path,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(id, 'manual', 'paper', 'G1 perf ' + i, 'new', '["inbox"]', '[]', '["manual"]', '{}', p, t, t);
  }
  db.close();
  await sleep(500);
  const rss = () => { try { if (process.platform === 'win32') return Number(execFileSync('powershell', ['-NoProfile', '-Command', `(Get-Process -Id ${s.child.pid}).WorkingSet64`], { encoding: 'utf8' }).trim()) || 0; if (process.platform === 'linux') return Number(execFileSync('ps', ['-o', 'rss=', '-p', String(s.child.pid)], { encoding: 'utf8' }).trim()) * 1024 || 0; return 0; } catch { return 0; } };
  const rss0 = rss();
  // 只轮询 health（不阻塞事件循环）
  let polling = true, maxGap = 0, pings = 0;
  const lat = [];
  const poll = (async () => {
    while (polling) {
      const a = Date.now();
      try { await fetch(s.base + '/api/health'); } catch {}
      const g = Date.now() - a; pings++; lat.push(g); if (g > maxGap) maxGap = g;
      await sleep(25);
    }
  })();
  await sleep(200);
  const t0 = Date.now();
  const resp = await fetch(s.base + '/api/backup'); const ab = await resp.arrayBuffer(); const dur = Date.now() - t0;
  polling = false; await poll;
  const rss1 = rss();
  lat.sort((a, b) => a - b);
  out.result = { status: resp.status, zip_bytes: ab.byteLength, duration_ms: dur, pings, max_health_latency_ms: maxGap, p50_ms: lat[Math.floor(lat.length * 0.5)], p95_ms: lat[Math.floor(lat.length * 0.95)], rss_before_mb: +(rss0 / 1048576).toFixed(1), rss_after_mb: +(rss1 / 1048576).toFixed(1), rss_delta_mb: +((rss1 - rss0) / 1048576).toFixed(1) };
} catch (e) { out.error = e.stack || String(e); }
await stop(s);
fs.writeFileSync(path.join(WORK, 'probes', 'g1perf.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
