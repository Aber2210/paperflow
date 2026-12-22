// 真实外部 API 联调：GitHub（GITHUB_TOKEN）/ OpenAlex / arXiv
// 凭据只从环境变量读取，不写盘、不打印；未提供可选凭据时按匿名/默认路径执行并如实记录。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const OUT = process.env.PF_OUT_DIR ? path.resolve(process.env.PF_OUT_DIR) : path.join(REPO, 'tests', 'out');
const WORK = process.env.PF_WORK ? path.join(process.env.PF_WORK, 'live-apis') : path.join(os.tmpdir(), 'paperflow-live', 'apis-' + process.pid);
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(path.join(WORK, 'data'), { recursive: true });
fs.mkdirSync(path.join(WORK, 'tmp'), { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
process.env.PAPERFLOW_DATA = path.join(WORK, 'data');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp');
const mod = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);

const out = { at: new Date().toISOString(), probe: 'live-apis', checks: {}, detail: {}, pass: false };
const setCheck = (name, ok, info) => { out.checks[name] = !!ok; if (info !== undefined) out.detail[name] = info; };

try {
  const db = await mod('server/db.mjs');

  // ---------- GitHub ----------
  {
    const ghToken = String(process.env.PF_GITHUB_TOKEN || process.env.GITHUB_TOKEN || '').trim();
    const repoFull = String(process.env.PF_GH_REPO || process.env.GITHUB_REPOSITORY || '').trim();
    if (ghToken) db.setSetting('tracker.githubToken', ghToken);
    const github = await mod('server/tracker/github.mjs');
    const info = { token_present: !!ghToken, repo: repoFull || null };
    try {
      const r = await github.gh('/rate_limit');
      const j = await r.json();
      info.rate_status = r.status;
      info.token_present = !!ghToken;
      info.authed = github.rate.authed;
      info.rate_limit = github.rate.limit;
      info.core_remaining = j?.resources?.core?.remaining ?? null;
      setCheck('github_rate_limit', r.status === 200 && (!ghToken || github.rate.authed === true), { ...info, rate_limit: github.rate.limit, authed: github.rate.authed });
      if (repoFull) {
        const meta = await github.ghRepo(repoFull);
        info.repo_full_name = meta?.full_name;
        info.default_branch = meta?.default_branch;
        const f = await github.ghFile(repoFull, meta.default_branch, 'package.json', { raw: false, maxAgeMs: 0 });
        const pkg = f.json();
        info.package_name = pkg?.name;
        info.package_keys = Object.keys(pkg || {}).length;
        setCheck('github_repo_and_file', meta?.full_name === repoFull && typeof meta.default_branch === 'string' && pkg?.name === 'paperflow', info);
      }
    } catch (e) {
      info.error = String(e.message || e).slice(0, 240);
      setCheck('github_rate_limit', false, info);
    }
  }

  // ---------- OpenAlex ----------
  {
    const oaKey = String(process.env.PF_OPENALEX_KEY || '').trim();
    const oaMailto = String(process.env.PF_OPENALEX_MAILTO || '').trim();
    if (oaKey) db.setSetting('tracker.openalexKey', oaKey);
    if (oaMailto) db.setSetting('tracker.mailto', oaMailto);
    const oa = await mod('server/tracker/openalex.mjs');
    try {
      const d = await oa.oaGet('/works?search=' + encodeURIComponent('Attention Is All You Need') + '&per_page=3&select=id,title,doi,publication_year');
      const st = oa.oaStats();
      const hits = (d?.results || []).filter(r => /attention is all you need/i.test(String(r.title || '')));
      const info = { with_key: !!oaKey, with_mailto: !!oaMailto, results: d?.results?.length || 0, hits: hits.length, first_title: hits[0]?.title || d?.results?.[0]?.title || null, stats_requests: st?.stats?.requests, last_error: st?.stats?.lastError || null };
      setCheck('openalex_work', hits.length >= 1 && (st?.stats?.requests || 0) >= 1, info);
    } catch (e) {
      setCheck('openalex_work', false, { with_key: !!oaKey, error: String(e.message || e).slice(0, 300) });
    }
  }

  // ---------- arXiv ----------
  {
    const src = await mod('server/tracker/sources.mjs');
    try {
      // arXiv 公共 API 偶发 429/5xx（本次 CI ubuntu 实测遇到 429）：瞬时错误重试最多 3 次，其余错误直接如实报告
      let entries = null; let lastErr = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        try { entries = await src.arxivQuery('ti:"Attention Is All You Need"', 3); lastErr = null; break; }
        catch (e) { lastErr = e; if (!/HTTP (429|50[0-9]|503)/.test(String(e.message || e)) || attempt === 2) throw e; await new Promise(r => setTimeout(r, 3000 * (attempt + 1))); }
      }
      if (lastErr) throw lastErr;
      const first = (entries || [])[0] || {};
      const info = { count: entries?.length || 0, first_id: first.arxiv_id || null, first_title: (first.title || '').slice(0, 90), first_published: first.published || null };
      setCheck('arxiv_query', Array.isArray(entries) && entries.length >= 1 && entries.some(e => /attention is all you need/i.test(String(e.title || ''))) && !!first.arxiv_id, info);
    } catch (e) {
      setCheck('arxiv_query', false, { error: String(e.message || e).slice(0, 300) });
    }
  }
} catch (e) {
  out.error = String(e && e.stack || e);
  setCheck('probe_no_exception', false, out.error);
}

out.pass = Object.keys(out.checks).length > 0 && Object.values(out.checks).every(Boolean);
fs.writeFileSync(path.join(OUT, 'live-apis.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(out.pass ? 0 : 1);
