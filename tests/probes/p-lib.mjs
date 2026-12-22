// Probe R1-B-08 (addTo across pages), R1-B-11 (paper runs structure), R1-B-16 (list has_pdf vs pdf_path), R1-C-09 (export all / no 2000 limit)
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, waitUp, stop, req, WORK } from './lib.mjs';
const out = {};
const s = startServer('lib', 39116);
try {
  await waitUp(s);
  const db = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  const t0 = new Date();
  const ts = (i) => new Date(t0.getTime() - i * 1000).toISOString();
  const ins = db.prepare("INSERT INTO papers(id,source,kind,title,status,collections,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  // 31 papers: p_page1 (newest, page1), bulk 30 older so page2 has the 31st
  ins.run('p_page1', 'manual', 'paper', 'PageOne selected paper', 'new', '["inbox","tracker-ai"]', '[]', '["manual"]', '{}', ts(0), ts(0));
  for (let i = 1; i <= 30; i++) ins.run('p_bulk_' + i, 'manual', 'paper', 'Bulk paper ' + i, 'new', '["inbox"]', '[]', '["manual"]', '{}', ts(i), ts(i));
  const p1pdf = path.join(s.data, 'pdfs', 'p_page1.pdf'); fs.writeFileSync(p1pdf, '%PDF-1.4 probe');
  db.prepare('UPDATE papers SET pdf_path=? WHERE id=?').run(p1pdf, 'p_page1');
  // run row for R1-B-11 with config like engine writes
  db.prepare("INSERT INTO runs(id,paper_id,kind,skill_id,status,progress,created_at,config,stats,trigger) VALUES(?,?,?,?,?,?,?,?,?,?)").run('run_probe_1', 'p_page1', 'manual', 'literature-deep-reading', 'done', 1, ts(0), JSON.stringify({ workflow: { nodes: [] }, mode: 'model', lane: 'direct', forced: null, skill: { id: 'literature-deep-reading', name: 'SCI文献结构化精读', version: '1.1.0' } }), '{}', 'manual');
  db.close();
  // R1-B-08: page1 items include p_page1; page2 items do not; simulate Library.addTo(cid) using page2 items
  const cid = (await req(s, 'POST', '/api/collections', { name: 'Target Collection' })).json.id;
  const page1 = (await req(s, 'GET', '/api/papers?page=1&size=30')).json;
  const page2 = (await req(s, 'GET', '/api/papers?page=2&size=30')).json;
  const before = (await req(s, 'GET', '/api/papers/p_page1')).json.paper.collections;
  const p = page2.items.find(x => x.id === 'p_page1'); // Library.addTo: items.find(x => x.id === id) where items = current page
  const body = { collections: [...new Set([...(p?.collections || []), cid])] };
  const put = await req(s, 'PUT', '/api/papers/p_page1', body);
  const after = (await req(s, 'GET', '/api/papers/p_page1')).json.paper.collections;
  out.addTo = { page1_has_ppage1: page1.items.some(x => x.id === 'p_page1'), page2_has_ppage1: page2.items.some(x => x.id === 'p_page1'), cid, before, p_undefined: p === undefined, put_body: body, put_status: put.status, after };
  // R1-B-11: GET /api/papers/:id runs structure
  const full = (await req(s, 'GET', '/api/papers/p_page1')).json;
  const r0 = full.runs[0];
  out.paper_runs = { keys: Object.keys(r0).sort(), has_config: 'config' in r0, skill: r0.skill, mode: r0.mode, page_reads_config_skill_name: r0.config?.skill?.name, page_reads_config_mode: r0.config?.mode };
  // R1-B-16: list item fields
  const item = page1.items.find(x => x.id === 'p_page1');
  out.list_item = { keys_pdf: Object.keys(item).filter(k => /pdf|tex/i.test(k)), pdf_path: item.pdf_path, tex_path: item.tex_path, has_pdf: item.has_pdf, has_tex: item.has_tex };
  // R1-C-09: insert 2005 more papers and export with no filter params
  const db2 = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  db2.exec('BEGIN');
  const ins2 = db2.prepare("INSERT INTO papers(id,source,kind,title,status,collections,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 2005; i++) ins2.run('p_x_' + i, 'tracker', 'paper', 'Export bulk ' + i, 'new', '["tracker-ai"]', '[]', '["manual"]', '{}', ts(100 + i), ts(100 + i));
  db2.exec('COMMIT'); db2.close();
  const csv = await req(s, 'GET', '/api/papers/export?format=csv');
  const lines = csv.text().trim().split('\n');
  const csvF = await req(s, 'GET', '/api/papers/export?format=csv&status=new');
  const bib = await req(s, 'GET', '/api/papers/export?format=bibtex');
  out.export_all = { csv_status: csv.status, csv_data_rows: lines.length - 1, filtered_status_new_rows: csvF.text().trim().split('\n').length - 1, bibtex_entries: (bib.text().match(/^@/gm) || []).length, source_note: 'Settings.jsx:212 buttons call /api/papers/export?format=bibtex|csv|json with no filter params; exportPapers has no LIMIT' };
} catch (e) { out.error = e.stack || String(e); }
await stop(s);
fs.writeFileSync(path.join(WORK, 'probes', 'lib.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
