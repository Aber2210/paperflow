// Probe R1-B-07 / R1-B-15 / R1-B-10 (module level) + API queries; R1-B-09 upload dedup via HTTP
import fs from 'node:fs';
import path from 'node:path';
import { WORK, REPO, mod } from './lib.mjs';
process.env.PAPERFLOW_DATA = path.join(WORK, 'data-ingest');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp-ingest');
const imp = await import(mod('server/ingest/import.mjs'));
const { q, q1, run } = await import(mod('server/db.mjs'));
const { createPaper, updatePaper, findExisting, deletePaper } = imp;
const { startServer, waitUp, stop, req } = await import('./lib.mjs');
const out = {};

// R1-B-15 titleCache after rename
{
  const A = 'Alpha Oldtitleword probe 2024', B = 'Beta Newtitleword probe 2025';
  const p = createPaper({ title: A, abstract: 'abs one' });
  const hitA1 = findExisting({ title: A });
  updatePaper(p.id, { title: B });
  const hitA2 = findExisting({ title: A });
  const hitB = findExisting({ title: B });
  const dbTitle = q1('SELECT title FROM papers WHERE id=?', p.id).title;
  out.rename_titleCache = { id: p.id, hitA_before: !!hitA1, db_title: dbTitle, lookup_old_A: hitA2 ? hitA2.id : null, lookup_new_B: hitB ? hitB.id : null };
}

// R1-B-07 hub-style raw UPDATE without ftsSync
let p2;
{
  p2 = createPaper({ title: 'Stale fts originaltitlewordone probe', abstract: 'old abstract text' });
  run('UPDATE papers SET title=?, abstract=? WHERE id=?', 'Fresh heading brandnewtitlewordtwo probe', 'abstract specialkeywordthree text', p2.id);
  const fts = q1('SELECT title, abstract FROM papers_fts WHERE paper_id=?', p2.id);
  out.hub_raw_update = { id: p2.id, papers_title: q1('SELECT title FROM papers WHERE id=?', p2.id).title, papers_abstract: q1('SELECT abstract FROM papers WHERE id=?', p2.id).abstract, fts_title: fts?.title, fts_abstract: fts?.abstract };
}

// R1-B-10 deletePaper leftovers
{
  const p3 = createPaper({ title: 'Delete probe paper with long enough title' });
  const runId = 'run_del_probe';
  run("INSERT INTO runs(id,paper_id,kind,status,created_at) VALUES(?,?,?,?,?)", runId, p3.id, 'manual', 'done', new Date().toISOString());
  run("INSERT INTO nodes(run_id,key,title,phase,idx,status) VALUES(?,?,?,?,?,?)", runId, 'ingest', 't', 'P1', 0, 'done');
  run("INSERT INTO events(run_id,ts,type,data) VALUES(?,?,?,?)", runId, new Date().toISOString(), 'log', '{"msg":"x"}');
  run("INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,status,created_at) VALUES(?,?,?,?,?,?,?,?)", 'at_del_probe', runId, p3.id, 'block01', 't', 'instr', 'pending', new Date().toISOString());
  deletePaper(p3.id);
  const cnt = (sql, ...a) => q1(sql, ...a).c;
  out.deletePaper_residual = {
    paper_gone: cnt('SELECT COUNT(*) c FROM papers WHERE id=?', p3.id) === 0,
    runs: cnt('SELECT COUNT(*) c FROM runs WHERE paper_id=?', p3.id),
    nodes: cnt('SELECT COUNT(*) c FROM nodes WHERE run_id=?', runId),
    events: cnt('SELECT COUNT(*) c FROM events WHERE run_id=?', runId),
    agent_tasks: cnt('SELECT COUNT(*) c FROM agent_tasks WHERE paper_id=? OR run_id=?', p3.id, runId),
  };
}

// API queries for R1-B-07 (server on same data dir)
{
  const s = startServer('ingest', 39109);
  try {
    await waitUp(s);
    const qs = async (term) => { const r = (await req(s, 'GET', '/api/papers?size=50&q=' + encodeURIComponent(term))).json; return { term, total: r.total, ids: r.items.map(x => x.id), titles: r.items.map(x => x.title) }; };
    out.api_q = { originaltitlewordone: await qs('originaltitlewordone'), brandnewtitlewordtwo: await qs('brandnewtitlewordtwo'), specialkeywordthree: await qs('specialkeywordthree') };
  } catch (e) { out.api_error = e.stack || String(e); }
  await stop(s);
}

// R1-B-09 upload same no-DOI PDF twice
{
  const s = startServer('dedup', 39111);
  try {
    await waitUp(s);
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'latin1');
    const upload = async () => { const fd = new FormData(); fd.append('file', new Blob([pdf], { type: 'application/pdf' }), 'nodoi-probe.pdf'); const r = await fetch(s.base + '/api/import/upload', { method: 'POST', body: fd }); return { status: r.status, json: await r.json() }; };
    const u1 = await upload(); const u2 = await upload();
    const list = (await req(s, 'GET', '/api/papers?size=50')).json;
    out.upload_dedup = { first: { status: u1.status, existing: u1.json.existing, id: u1.json.paper?.id }, second: { status: u2.status, existing: u2.json.existing, id: u2.json.paper?.id }, total: list.total, titles: list.items.map(x => x.title) };
  } catch (e) { out.dedup_error = e.stack || String(e); }
  await stop(s);
}
fs.writeFileSync(path.join(WORK, 'probes', 'ingest.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
