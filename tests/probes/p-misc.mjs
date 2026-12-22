// Probe R1-C-10 inferTier, R1-C-11 parseDoi, R1-C-04 pumpDeepRead default, R1-B-17/C-16 bursts fields
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WORK, REPO, mod } from './lib.mjs';
process.env.PAPERFLOW_DATA = path.join(WORK, 'data-misc');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp-misc');
const dbm = await import(mod('server/db.mjs'));
const { q, q1, run, setSetting } = dbm;
const llm = await import(mod('server/llm/index.mjs'));
const imp = await import(mod('server/ingest/import.mjs'));
const trk = await import(mod('server/tracker/index.mjs'));
const { startServer, waitUp, stop, req } = await import('./lib.mjs');
const out = {};
// R1-C-10
const names = ['claude-opus-4', 'o3', 'o1', 'gpt-4o', 'claude-sonnet-4', 'deepseek-v3', 'gemini-pro', 'gpt-4o-mini'];
out.inferTier = Object.fromEntries(names.map(n => [`${n}@200k`, llm.inferTier(n, 200000)]).concat(names.map(n => [`${n}@1M`, llm.inferTier(n, 1000000)])));
// R1-C-11
out.parseDoi = Object.fromEntries(['https://openalex.org/W2741809807', 'https://api.openalex.org/works/https://doi.org/10.1234/abc', 'https://doi.org/10.1234/abc', '10.1234/abc'].map(u => [u, imp.parseDoi(u)]));
out.parseArxiv_openalex = imp.parseArxivId('https://openalex.org/W2741809807');
// R1-C-04 pumpDeepRead default semantics
out.pumpDeepRead_emptySettings = trk.pumpDeepRead();
setSetting('tracker.schedule', { autoDeepRead: false });
out.pumpDeepRead_explicitFalse = trk.pumpDeepRead();
// R1-B-17 / R1-C-16 bursts
const now = new Date().toISOString();
const ins = (id, lab, date) => { run("INSERT INTO papers(id,source,title,status,collections,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)", id, 'tracker', 'Burst probe ' + id, 'new', '["tracker-ai"]', '[]', '["manual"]', '{}', now, now); run("INSERT INTO tracker_items(id,paper_id,kind,lab,field,event_date,payload,breakthrough_level,is_solved,status,reason,late,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)", 'ti_' + id, id, 'paper', lab, 'cs', date, '{}', 2, 0, 'confirmed', 'probe', 0, now); };
ins('pb1', 'openai', '2026-12-01'); ins('pb2', 'openai', '2026-12-02'); ins('pb3', 'google', '2026-12-02');
out.computeBursts_n = trk.computeBursts();
const b = q1('SELECT * FROM bursts LIMIT 1');
out.burst_row = b;
out.dashboard_expr = b ? { lab: b.lab || b.key, date: b.date || b.window, count: b.count || b.n } : null;
{
  const s = startServer('misc', 39117);
  try {
    await waitUp(s);
    const st = (await req(s, 'GET', '/api/stats')).json;
    out.api_stats_bursts = st?.tracker?.bursts;
    const bb = st?.tracker?.bursts?.[0];
    out.api_dashboard_expr = bb ? { lab: bb.lab || bb.key, date: bb.date || bb.window, count: bb.count || bb.n, pill: `${bb.lab || bb.key} · ${bb.date || bb.window} · ${bb.count || bb.n} 篇` } : null;
  } catch (e) { out.stats_error = e.stack || String(e); }
  await stop(s);
}
fs.writeFileSync(path.join(WORK, 'probes', 'misc.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
