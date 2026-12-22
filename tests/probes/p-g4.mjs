// G4 复验（整改新增探针）：F-11 修复后的合并逻辑、F-24 未回填 tick、F-28 OpenAlex+TeX（mock fetch）、F-04 IP 判定、F-26 筛选
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WORK, REPO, mod } from './lib.mjs';


const out = {};

// ---------- F-04 / F-28 纯函数 ----------
process.env.PAPERFLOW_DATA = path.join(WORK, 'data-g4tick');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp-g4tick');
for (const d of ['data-g4tick', 'tmp-g4tick', 'data-g4', 'tmp-g4', 'data-g4oa', 'tmp-g4oa']) fs.rmSync(path.join(WORK, d), { recursive: true, force: true });
const httpm = await import(mod('server/http.mjs'));
const imp = await import(mod('server/ingest/import.mjs'));
out.ip_private = Object.fromEntries(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.1.1', '0.0.0.0', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1', '8.8.8.8', '1.1.1.1', '2606:4700:4700::1111'].map(ip => [ip, httpm.ipIsPrivate(ip)]));
out.parseOpenAlex = ['https://openalex.org/W2741809807', 'https://api.openalex.org/works/https://doi.org/10.1234/abc', 'https://api.openalex.org/works/W123'].map(u => [u, imp.parseOpenAlex(u)]);

// ---------- F-24 未回填时 tick 仍执行每日扫描 ----------
{
  const dbm = await import(mod('server/db.mjs'));
  const trk = await import(mod('server/tracker/index.mjs'));
  dbm.setSetting('tracker.backfilled', null);
  dbm.setSetting('tracker.cursor', null);
  dbm.setSetting('tracker.lastScanAt', null);
  dbm.setSetting('tracker.lastScan', null);
  dbm.setSetting('tracker.schedule', { enabled: true, time: '00:30', lookbackDays: 21, progressFeed: false, github: false, hubs: false, eventDiscovery: false });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('stub-offline'); };
  // tick 的到期判定依赖本地时刻：把“现在”固定在当天 08:00，而调度时间设为 00:30——
  // 既消除 CI 在 09:00 前运行导致漏扫的时刻依赖，也回归 BL-46（旧实现 hh || 9 会把 00:30 改写成 09:30，08:00 时不应到期）
  const realDate = globalThis.Date;
  const fixedNow = new realDate(); fixedNow.setHours(8, 0, 0, 0);
  class FixedDate extends realDate {
    constructor(...a) { if (a.length === 0) super(fixedNow.getTime()); else super(...a); }
    static now() { return fixedNow.getTime(); }
  }
  const t0 = realDate.now();
  globalThis.Date = FixedDate;
  try { await trk.tick(); } finally { globalThis.Date = realDate; }
  const lastAt = dbm.getSetting('tracker.lastScanAt', null);
  const last = dbm.getSetting('tracker.lastScan', null);
  dbm.setSetting('tracker.schedule', { enabled: false, time: '00:00' });
  dbm.setSetting('tracker.lastScanAt', null); dbm.setSetting('tracker.lastScan', null);
  await trk.tick();
  const lastAtDisabled = dbm.getSetting('tracker.lastScanAt', null);
  globalThis.fetch = realFetch;
  out.tick_no_backfill = { backfilled: dbm.getSetting('tracker.backfilled', null), enabled_ran_scan: !!lastAt, lastScanAt: lastAt, hasLastScan: !!last, errors: last?.errors, ms: realDate.now() - t0, disabled_ran_scan: !!lastAtDisabled };
}

// ---------- F-28 OpenAlex 链接 + arXiv e-print（mock fetch，不联网） ----------
{
  delete process.env.PAPERFLOW_DATA; delete process.env.PAPERFLOW_TMP;
  const oaData = path.join(WORK, 'data-g4oa');
  // 独立进程导入以保证 db.mjs 用新的 DATA_DIR
  const env = { ...process.env, PAPERFLOW_DATA: oaData, PAPERFLOW_TMP: path.join(WORK, 'tmp-g4oa') };
  const { spawnSync } = await import('node:child_process');
  const code = `
    const h = await import('${mod('server/http.mjs')}');
    const imp = await import('${mod('server/ingest/import.mjs')}');
    const fs = await import('node:fs'); const path = await import('node:path');
    const pdf = Buffer.from('%PDF-1.4\\nmock\\n%%EOF\\n', 'latin1');
    const tex = Buffer.from('1f8b0800mock-tex-archive', 'latin1');
    globalThis.fetch = async (u) => {
      u = String(u);
      if (u.startsWith('https://api.openalex.org/works/')) {
        const body = { id: 'https://openalex.org/W2741809807', doi: 'https://doi.org/10.1234/abc', title: 'OpenAlex Mock Paper', publication_date: '2024-05-01', authorships: [{ author: { display_name: 'Alice' } }], best_oa_location: { pdf_url: 'https://example.org/paper.pdf' }, primary_location: { source: { display_name: 'Mock Venue' } }, open_access: {}, topics: [], referenced_works: [], cited_by_count: 1, locations: [{ landing_page_url: 'https://arxiv.org/abs/2401.12345', pdf_url: null }], abstract_inverted_index: { hello: [0], world: [1] } };
        return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (u === 'https://example.org/paper.pdf') return new Response(pdf, { status: 200, headers: { 'content-type': 'application/pdf' } });
      if (u.startsWith('https://arxiv.org/e-print/2401.12345')) return new Response(tex, { status: 200, headers: { 'content-type': 'application/gzip' } });
      throw new Error('unexpected fetch ' + u);
    };
    const r1 = await imp.importLink('https://api.openalex.org/works/https://doi.org/10.1234/abc');
    const pid = r1.paper.id;
    const pdfExists = fs.existsSync(path.join(process.env.PAPERFLOW_DATA, 'pdfs', pid + '.pdf'));
    const srcExists = fs.existsSync(path.join(process.env.PAPERFLOW_DATA, 'pdfs', pid + '.src'));
    const r2 = await imp.importLink('https://api.openalex.org/works/https://doi.org/10.1234/abc');
    const r3 = await imp.importLink('https://openalex.org/W2741809807');
    console.log(JSON.stringify({ first: { existing: r1.existing, title: r1.paper?.title, arxiv_id: r1.paper?.arxiv_id, doi: r1.paper?.doi, import_type: r1.paper?.import_type, pdfExists, srcExists, meta_tex: r1.paper?.meta?.tex, noTex: r1.noTex }, second_existing: r2.existing, same_id: r2.paper?.id === pid, work_r: { existing: r3.existing, title: r3.paper?.title, doi: r3.paper?.doi, arxiv_id: r3.paper?.arxiv_id, import_type: r3.paper?.import_type } }));
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8' });
  let parsed = null; try { parsed = JSON.parse(r.stdout.trim().split('\n').pop()); } catch {}
  out.openalex_mock = parsed || { stdout: r.stdout.slice(-800), stderr: r.stderr.slice(-800), status: r.status };
}

// ---------- F-11 修复后的 addTo（按 id GET 合并）+ F-26 筛选 ----------
{
  const { startServer, waitUp, stop, req } = await import('./lib.mjs');
  const s = startServer('g4', 39121);
  try {
    await waitUp(s);
    const db = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
    const t0 = new Date(); const ts = (i) => new Date(t0.getTime() - i * 1000).toISOString();
    const ins = db.prepare('INSERT INTO papers(id,source,kind,title,status,collections,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)');
    ins.run('p_page1', 'manual', 'paper', 'PageOne selected paper', 'read', '["inbox","tracker-ai"]', '[]', '["manual"]', '{}', ts(0), ts(0));
    for (let i = 1; i <= 30; i++) ins.run('p_bulk_' + i, 'manual', 'paper', 'Bulk paper ' + i, i % 2 ? 'new' : 'read', '["inbox"]', '[]', '["manual"]', '{}', ts(i), ts(i));
    db.close();
    const cid = (await req(s, 'POST', '/api/collections', { name: 'Target Collection' })).json.id;
    const page1 = (await req(s, 'GET', '/api/papers?page=1&size=30')).json;
    const page2 = (await req(s, 'GET', '/api/papers?page=2&size=30')).json;
    // 模拟：第 1 页勾选 p_page1，翻到第 2 页后点「加入分类」；修复后的 Library.addTo 对每个 id 先 GET /api/papers/:id 再合并 PUT
    const sel = page1.items.filter(x => x.id === 'p_page1').map(x => x.id);
    const inPage2 = page2.items.some(x => x.id === 'p_page1');
    let putBody = null;
    for (const id of sel) {
      const d = (await req(s, 'GET', '/api/papers/' + id)).json; const p = d?.paper || d;
      putBody = { collections: [...new Set([...(p?.collections || []), cid])] };
      await req(s, 'PUT', '/api/papers/' + id, putBody);
    }
    const after = (await req(s, 'GET', '/api/papers/p_page1')).json.paper.collections;
    out.addTo_fixed = { in_page2: inPage2, put_body: putBody, after, keeps_original: after.includes('inbox') && after.includes('tracker-ai') && after.includes(cid) };
    // F-26 筛选：status=read 只导出 read（且 <=2000）
    const csvRead = await req(s, 'GET', '/api/papers/export?format=csv&status=read');
    const lines = csvRead.text().trim().split('\n');
    const allNew = lines.slice(1).every(l => l.includes(',read,'));
    out.export_filter = { status: csvRead.status, rows: lines.length - 1, all_read: allNew };
  } catch (e) { out.g4_error = e.stack || String(e); }
  await stop(s);
}

fs.writeFileSync(path.join(WORK, 'probes', 'g4.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
