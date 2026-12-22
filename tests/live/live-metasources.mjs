// 真实外网五源元数据联调：Crossref / Semantic Scholar / PubMed / DBLP / OpenReview（R5-2）
// 凭据只从环境变量读取，不写盘、不打印；输出中不含密钥。各源失败只记入检查项详情，用于如实区分「源不可达」与「查无此文」。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const OUT = process.env.PF_OUT_DIR ? path.resolve(process.env.PF_OUT_DIR) : path.join(REPO, 'tests', 'out');
const WORK = process.env.PF_WORK ? path.join(process.env.PF_WORK, 'live-metasources') : path.join(os.tmpdir(), 'paperflow-live', 'metasources-' + process.pid);
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(path.join(WORK, 'data'), { recursive: true });
fs.mkdirSync(path.join(WORK, 'tmp'), { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
process.env.PAPERFLOW_DATA = path.join(WORK, 'data');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp');
const mod = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);

const out = { at: new Date().toISOString(), probe: 'live-metasources', checks: {}, detail: {}, pass: false };
const setCheck = (name, ok, info) => { out.checks[name] = !!ok; if (info !== undefined) out.detail[name] = info; };
const errText = (e) => String(e?.message || e).slice(0, 300);
const DOI = '10.1038/nature14539';   // LeCun, Bengio & Hinton, "Deep learning", Nature 2015

try {
  const meta = await mod('server/tracker/metasources.mjs');

  // ---------- 单源：Crossref（DOI 精确） ----------
  try {
    const r = await meta.crossrefByDoi(DOI);
    const info = { title: (r?.title || '').slice(0, 100), year: r?.year, venue: r?.venue, doi: r?.doi, authors: r?.authors?.length || 0 };
    setCheck('crossref_doi', /deep learning/i.test(r?.title || '') && String(r?.doi || '').toLowerCase() === DOI && (r?.authors?.length || 0) >= 1, info);
  } catch (e) { setCheck('crossref_doi', false, { error: errText(e) }); }

  // ---------- 单源：PubMed（DOI 精确） ----------
  try {
    const list = await meta.pubmedByDoi(DOI);
    const r = (list || [])[0] || {};
    const info = { count: list?.length || 0, pmid: r.pmid || null, title: (r.title || '').slice(0, 100), year: r.year, url: r.url };
    setCheck('pubmed_doi', Array.isArray(list) && list.length >= 1 && !!r.pmid && !!r.title, info);
  } catch (e) { setCheck('pubmed_doi', false, { error: errText(e) }); }

  // ---------- 单源：Semantic Scholar（无 key 常 429，按「限流」如实记录不判失败） ----------
  // S2 对未收录 DOI 会明确返回 404「Paper with id DOI:... not found」（源可达、查无此文），不算接入故障；
  // 依次尝试候选 DOI（先 arXiv DOI，次 Nature DOI），其它错误才算失败。
  try {
    const candidates = ['10.48550/arXiv.1706.03762', DOI];
    const tried = [];
    let ok = false;
    for (const c of candidates) {
      try {
        const r = await meta.semanticByDoi(c);
        const item = { doi: c, title: (r?.title || '').slice(0, 100), year: r?.year, citations: r?.citationCount ?? null };
        tried.push(item);
        if (item.title) { ok = true; break; }
      } catch (e) {
        const msg = errText(e);
        const limited = /429|too many|rate.?limit|quota/i.test(msg);
        const notFound = /HTTP 404\b/i.test(msg) && /not found/i.test(msg);
        tried.push({ doi: c, rate_limited: limited, not_found: notFound, error: msg });
        if (limited) { ok = true; break; }
        if (!notFound) break;
      }
    }
    setCheck('semscholar_doi', ok, { tried });
  } catch (e) { setCheck('semscholar_doi', false, { error: errText(e) }); }

  // ---------- 单源：OpenReview（检索） ----------
  try {
    let list = null; let err = null;
    try { list = await meta.lookupMetadata({ q: 'Attention Is All You Need', sources: ['openreview'], limit: 3 }); } catch (e) { err = errText(e); }
    if (list) setCheck('openreview_search', list.results.length >= 1 && list.errors.length === 0, { results: list.results.length, sample: (list.results[0]?.title || '').slice(0, 90), errors: list.errors });
    else setCheck('openreview_search', false, { error: err });
  } catch (e) { setCheck('openreview_search', false, { error: errText(e) }); }

  // ---------- 单源：DBLP（上游反爬/非 JSON 时必须显式报错，而不是静默当作空结果） ----------
  try {
    const r = await meta.lookupMetadata({ q: 'Attention Is All You Need', sources: ['dblp'], limit: 3 });
    const explicit = r.results.length > 0 || r.errors.some((x) => x.source === 'dblp');
    setCheck('dblp_explicit_result_or_error', explicit && r.results.length + r.errors.length > 0, {
      results: r.results.length, first_title: (r.results[0]?.title || '').slice(0, 90), errors: r.errors,
      mode: r.results.length ? 'results' : 'upstream_error_reported',
    });
  } catch (e) { setCheck('dblp_explicit_result_or_error', false, { error: errText(e) }); }

  // ---------- 多源聚合 + 非法源 400 ----------
  try {
    const r = await meta.lookupMetadata({ q: 'Attention Is All You Need', sources: ['crossref', 'pubmed', 'openreview'], limit: 2 });
    const shaped = r.results.every((x) => typeof x.source === 'string' && typeof x.sourceLabel === 'string' && typeof x.title === 'string');
    setCheck('lookup_multi_source', r.results.length >= 1 && shaped && Array.isArray(r.errors), {
      results: r.results.length, by_source: Object.fromEntries(r.sources.map((id) => [id, r.results.filter((x) => x.source === id).length])), errors: r.errors,
    });
  } catch (e) { setCheck('lookup_multi_source', false, { error: errText(e) }); }
  try {
    let status = 0;
    try { await meta.lookupMetadata({ q: 'probe', sources: ['no_such_source'] }); } catch (e) { status = e.status || 0; }
    setCheck('lookup_bad_source_400', status === 400, { status });
  } catch (e) { setCheck('lookup_bad_source_400', false, { error: errText(e) }); }

  // ---------- HTTP 端到端：/api/metadata/lookup（隔离服务 + 真实外网） ----------
  {
    const PORT = 39432;
    const base = `http://127.0.0.1:${PORT}`;
    const srv = spawn(process.execPath, ['--no-warnings', 'server/index.mjs'], {
      cwd: REPO, env: { ...process.env, PAPERFLOW_DATA: path.join(WORK, 'data'), PAPERFLOW_TMP: path.join(WORK, 'tmp'), PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let log = ''; srv.stdout.on('data', (d) => { log += d; }); srv.stderr.on('data', (d) => { log += d; });
    try {
      let up = false;
      for (let i = 0; i < 120; i++) { try { const r = await fetch(base + '/api/health'); if (r.ok) { up = true; break; } } catch {} await new Promise((r) => setTimeout(r, 150)); }
      if (!up) throw new Error('server not up: ' + log.slice(0, 300));
      const r1 = await fetch(base + `/api/metadata/lookup?doi=${encodeURIComponent(DOI)}&sources=crossref,pubmed&limit=2`);
      const j1 = await r1.json();
      const srcs = [...new Set((j1.results || []).map((x) => x.source))];
      setCheck('http_metadata_lookup', r1.status === 200 && Array.isArray(j1.results) && j1.results.length >= 1 && srcs.includes('crossref') && Array.isArray(j1.errors) && j1.query?.doi === DOI, {
        status: r1.status, results: j1.results?.length ?? null, sources: srcs, errors: j1.errors || [],
      });
      const r2 = await fetch(base + '/api/metadata/lookup');
      const j2 = await r2.json();
      setCheck('http_metadata_bad_request', r2.status === 400 && /doi|q/.test(String(j2.error || '')), { status: r2.status, error: j2.error || null });
    } catch (e) {
      setCheck('http_metadata_lookup', false, { error: errText(e) });
      setCheck('http_metadata_bad_request', false, { error: errText(e) });
    } finally {
      try { srv.kill(); } catch {}
      await new Promise((r) => setTimeout(r, 300));
    }
  }
} catch (e) {
  out.error = String(e?.stack || e);
  setCheck('probe_no_exception', false, out.error);
}

out.pass = Object.keys(out.checks).length > 0 && Object.values(out.checks).every(Boolean);
fs.writeFileSync(path.join(OUT, 'live-metasources.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(out.pass ? 0 : 1);
