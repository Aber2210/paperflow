// Probe R1-A-02 / R1-B-02 / R1-C-01: backup zip completeness, attachment naming, restore
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { unzipSync, strFromU8 } from 'fflate';
import { WORK, REPO, mod } from './lib.mjs';
process.env.PAPERFLOW_DATA = path.join(WORK, 'data-backup');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp-backup');
const dbm = await import(mod('server/db.mjs'));
const { q, q1, run, DATA_DIR } = dbm;
const { createPaper } = await import(mod('server/ingest/import.mjs'));
const { seedEvents } = await import(mod('server/tracker/events.mjs'));
const { backupZip } = await import(mod('server/export/index.mjs'));
const out = {};
const now = new Date().toISOString();
seedEvents();
const pPdf = createPaper({ title: 'Backup PDF probe paper', pdfBuffer: Buffer.from('%PDF-1.4 probe body'), meta: { openalex: 'W2741809807' } });
const pTex = createPaper({ title: 'Backup TeX probe paper', srcBuffer: Buffer.from('\\documentclass{article}\\begin{document}probe\\end{document}'), meta: { openalex: 'W2741809808' } });
run("INSERT INTO briefs(paper_id,one_line,points,why,caveats,tags,data,via,reviewer,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", pPdf.id, 'probe one line', '[]', 'why', '[]', '[]', '{}', 'agent', 'probe', now, now);
const tables = q("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").map(r => r.name).filter(n => !n.startsWith('papers_fts') && !n.startsWith('sqlite_'));
const dbCounts = Object.fromEntries(tables.map(t => [t, q1(`SELECT COUNT(*) c FROM "${t}"`).c]));
const buf = backupZip();
const zip = unzipSync(new Uint8Array(buf));
const manifest = JSON.parse(strFromU8(zip['manifest.json']));
const zipTableCounts = {}; for (const k of Object.keys(zip)) if (k.startsWith('tables/')) zipTableCounts[k.slice(7, -5)] = JSON.parse(strFromU8(zip[k])).length;
const missing = tables.filter(t => !manifest.tables.includes(t));
out.completeness = {
  db_business_tables: tables, db_counts_required: { tracker_events: dbCounts.tracker_events, briefs: dbCounts.briefs, paper_identifiers: dbCounts.paper_identifiers },
  manifest_tables: manifest.tables, missing_in_zip: missing, in_zip_required: { tracker_events: 'tracker_events' in zipTableCounts, briefs: 'briefs' in zipTableCounts, paper_identifiers: 'paper_identifiers' in zipTableCounts },
  row_counts_equal_for_present: manifest.tables.every(t => zipTableCounts[t] === dbCounts[t]),
  zip_all_entries: Object.keys(zip),
};
out.attachments = {
  manifest_files: manifest.files, manifest_restore: manifest.restore,
  zip_has_sqlite: Object.keys(zip).some(k => /\.sqlite|\.db$/i.test(k)),
  zip_has_import_script: Object.keys(zip).some(k => /\.(sh|mjs|js|py|sql)$/i.test(k)),
  zip_has_backups_dir: Object.keys(zip).some(k => k.startsWith('backups/')),
  actual_pdf_path_stored: q1('SELECT pdf_path FROM papers WHERE id=?', pPdf.id).pdf_path,
  actual_tex_path_stored: q1('SELECT tex_path FROM papers WHERE id=?', pTex.id).tex_path,
};
// restore: extract zip into fresh dir and start server
const restored = path.join(WORK, 'data-restored'); fs.rmSync(restored, { recursive: true, force: true }); fs.mkdirSync(restored, { recursive: true });
for (const [k, v] of Object.entries(zip)) { const f = path.join(restored, k); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, Buffer.from(v)); }
out.restored_dir_entries = fs.readdirSync(restored);
const child = spawn(process.execPath, ['server/index.mjs'], { cwd: REPO, env: { ...process.env, PAPERFLOW_DATA: restored, PAPERFLOW_TMP: path.join(WORK, 'tmp-restore'), PORT: '39112' }, stdio: ['ignore', 'pipe', 'pipe'] });
try {
  let up = false; for (let i = 0; i < 100; i++) { try { const r = await fetch('http://127.0.0.1:39112/api/health'); if (r.ok) { out.restored_health = await r.json(); up = true; break; } } catch {} await new Promise(r => setTimeout(r, 200)); }
  if (!up) out.restored_error = 'server not up';
  else {
    const papers = (await (await fetch('http://127.0.0.1:39112/api/papers?size=50')).json());
    const ledger = await (await fetch('http://127.0.0.1:39112/api/tracker/event-ledger')).json();
    const ov = await (await fetch('http://127.0.0.1:39112/api/tracker/overview')).json();
    out.restored_reads = { papers_total: papers.total, ledger_items: ledger.items?.length, briefed: ov.digest?.briefed, papers_dir: fs.readdirSync(path.join(restored, 'pdfs')) };
  }
} catch (e) { out.restored_error = e.stack || String(e); }
try { child.kill(); } catch {}
await new Promise(r => setTimeout(r, 500));
fs.writeFileSync(path.join(WORK, 'probes', 'backup.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
