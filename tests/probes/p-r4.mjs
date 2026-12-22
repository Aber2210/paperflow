// R4 复验（拓展批次）：本地混合检索/RAG 问答、多源元数据解析、MCP server、RIS/Zotero 导出、
// 容器/桌面打包文件、成本预算熔断与用量看板。全部离线（真实 HTTP 走隔离本地服务，不访问外网）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { WORK, REPO, OUT } from './lib.mjs';

// 先隔离 P-LF 数据目录再动态导入 server 模块，避免在仓库内建 data/
const DATA_M = path.join(WORK, 'data-r4mod');
const TMP_M = path.join(WORK, 'tmp-r4mod');
fs.rmSync(DATA_M, { recursive: true, force: true });
fs.rmSync(TMP_M, { recursive: true, force: true });
fs.mkdirSync(DATA_M, { recursive: true });
fs.mkdirSync(TMP_M, { recursive: true });
process.env.PAPERFLOW_DATA = DATA_M;
process.env.PAPERFLOW_TMP = TMP_M;

const mod = (rel) => import(pathToFileURL(path.join(REPO, rel)).href);
const rd = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const checks = {};
const errors = [];
const out = {};
const check = (name, fn) => { try { checks[name] = !!fn(); } catch (e) { checks[name] = false; errors.push(name + ': ' + String(e.message || e).slice(0, 200)); } };

const hadRepoData = fs.existsSync(path.join(REPO, 'data'));

// ---------- 静态：文件与 README 口径 ----------
check('files_present', () => ['server/search.mjs', 'server/tracker/metasources.mjs', 'server/llm/pricing.mjs', 'scripts/mcp-server.mjs', 'scripts/desktop.mjs', 'scripts/package-desktop.mjs', 'Dockerfile', 'docker-compose.yml', '.dockerignore', 'web/src/pages/Search.jsx'].every(f => fs.existsSync(path.join(REPO, f))));
check('readme_r4_terms', () => { const r = rd('README.md'); return ['检索与 RAG 问答', '成本预算与熔断', 'MCP server', 'Docker', '22 张业务表', 'RIS', 'Zotero'].every(x => r.includes(x)); });
check('pkg_scripts_r4', () => { const pkg = JSON.parse(rd('package.json')); return !!pkg.scripts?.mcp && !!pkg.scripts?.desktop && !!pkg.scripts?.['package:desktop']; });
check('dist_has_search', () => {
  const dir = path.join(REPO, 'web/dist/assets');
  const js = fs.readdirSync(dir).filter(f => /^index-.*\.js$/.test(f)).map(f => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  return js.includes('检索与问答') || js.includes('检索问答') || js.includes('rag/ask');
});

// ---------- 纯函数：向量/检索、定价、导出、解析、MCP ----------
try {
  const search = await mod('server/search.mjs');
  const va = search.embed('graph neural network attention'), vb = search.embed('graph neural network attention'), vc = search.embed('蛋白质折叠与分子动力学模拟');
  out.embed = { dim: va.length, self: search.cosine(va, vb), other: search.cosine(va, vc) };
  check('embed_deterministic', () => va.length === 96 && Math.abs(search.cosine(va, vb) - 1) < 1e-9);
  check('embed_discriminative', () => search.cosine(va, vc) < 0.5);
} catch (e) { errors.push('search import: ' + String(e.message || e).slice(0, 200)); checks.embed_deterministic = false; checks.embed_discriminative = false; }

try {
  const { normalizePricing, costOf, budgetCheck } = await mod('server/llm/pricing.mjs');
  const np = normalizePricing({ 'p/m': { in: 2, out: 4 }, m2: { input: 1, output: 3 }, bad: 5 });
  checks.pricing_pure = np['p/m'].in === 2 && np.m2.out === 3 && np.bad === undefined && np.default.in === 0 && costOf(np, 'p', 'm', 1e6, 500000) === 4 && costOf(np, 'x', 'm2', 1e6, 0) === 1 && budgetCheck({ dailyCost: 1, monthlyCost: 0, dailyLimit: 1, monthlyLimit: 0 }).blocked === true && budgetCheck({ dailyCost: 1, monthlyCost: 0, dailyLimit: 0, monthlyLimit: 0 }).blocked === false;
} catch (e) { checks.pricing_pure = false; errors.push('pricing: ' + String(e.message || e).slice(0, 200)); }

try {
  const { risOne, zoteroJson } = await mod('server/export/index.mjs');
  const ris = risOne({ id: 'p_r4', title: 'R4 Probe Paper', authors: ['Ada Lovelace', 'Alan Turing'], year: 2024, venue: 'R4Conf', doi: '10.1234/r4', abstract: 'line1\nline2', tags: ['k1', 'k2'] });
  const z = zoteroJson([{ id: 'p_r4', title: 'R4 Probe Paper', authors: ['Ada Lovelace'], year: 2024, venue: 'R4Conf', doi: '10.1234/r4' }]);
  checks.ris_export = ris.includes('TY  - JOUR') && ris.includes('TI  - R4 Probe Paper') && ris.includes('AU  - Ada Lovelace') && ris.includes('PY  - 2024') && ris.includes('DO  - 10.1234/r4') && ris.includes('AB  - line1 line2') && ris.includes('\r\n') && ris.trimEnd().endsWith('ER  -');
  checks.zotero_export = z.length === 1 && z[0].type === 'article-journal' && z[0].author[0].family === 'Lovelace' && z[0].DOI === '10.1234/r4' && z[0].issued['date-parts'][0][0] === 2024;
} catch (e) { checks.ris_export = false; checks.zotero_export = false; errors.push('export: ' + String(e.message || e).slice(0, 200)); }

try {
  const ms = await mod('server/tracker/metasources.mjs');
  const cr = ms.parseCrossref({ message: { title: ['Crossref Paper'], author: [{ given: 'A', family: 'B' }], DOI: '10.1/c', issued: { 'date-parts': [[2023]] } } });
  const s2 = ms.parseSemanticScholar({ title: 'S2 Paper', authors: [{ name: 'C' }], year: 2022, externalIds: { DOI: '10.1/s', ArXiv: '2201.1' } });
  const pm = ms.parsePubMedSummary({ result: { uids: ['7'], 7: { title: 'PM Title.', authors: [{ name: 'D' }], pubdate: '2021 Jan', articleids: [{ idtype: 'doi', value: '10.1/p' }] } } });
  const db = ms.parseDblp({ result: { hits: { hit: [{ info: { title: 'D Paper.', authors: { author: ['E'] }, year: '2020', venue: 'SIGMOD' } }] } } });
  const or = ms.parseOpenReview({ notes: [{ id: 'abc', content: { title: { value: 'OR Paper' }, authors: { value: ['F'] }, date: { value: 1700000000000 } } }] });
  checks.metasources_parse = ms.SOURCES.length === 5 && cr.title === 'Crossref Paper' && s2.arxiv_id === '2201.1' && s2.doi === '10.1/s' && pm.title === 'PM Title' && pm.doi === '10.1/p' && db.length === 1 && db[0].title === 'D Paper' && db[0].year === 2020 && or.length === 1 && or[0].title === 'OR Paper' && or[0].url === 'https://openreview.net/forum?id=abc';
} catch (e) { checks.metasources_parse = false; errors.push('metasources: ' + String(e.message || e).slice(0, 200)); }

try {
  const mcp = await mod('scripts/mcp-server.mjs');
  const init = await mcp.handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const list = await mcp.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const calls = [];
  const mock = async (method, p, body) => { calls.push({ method, p, body }); return { ok: true }; };
  const tr = await mcp.handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'paperflow_search', arguments: { q: 'sparse vector' } } }, mock);
  await mcp.handleRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'paperflow_export', arguments: { format: 'ris', ids: ['p1'] } } }, mock);
  const bad = await mcp.handleRpc({ jsonrpc: '2.0', id: 5, method: 'no/such' });
  checks.mcp_protocol = !!init.result && init.result.serverInfo.name === 'paperflow' && list.result.tools.length === 8 && tr.result.content[0].type === 'text' && calls[0].p.startsWith('/api/search?q=sparse+vector') && calls[1].p === '/api/papers/export?format=ris&ids=p1' && bad.error.code === -32601;
} catch (e) { checks.mcp_protocol = false; errors.push('mcp: ' + String(e.message || e).slice(0, 200)); }

// ---------- 隔离 HTTP：检索/RAG/元数据/成本预算 ----------
{
  const { startServer, waitUp, stop, req } = await import('./lib.mjs');
  const s = startServer('r4', 39131);
  try {
    await waitUp(s);
    const dbp = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
    const nowIso = new Date().toISOString();
    dbp.prepare('INSERT INTO papers(id,source,kind,title,title_zh,abstract,authors,year,venue,doi,status,collections,tags,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('p_r4_a', 'manual', 'paper', 'Hybrid Retrieval over Sparse Vectors', '稀疏向量混合检索', 'We study graph neural retrieval with attention and sparse vectors.', 'Ada Lovelace', 2024, 'R4Conf', '10.1234/r4probe', 'new', '[]', '["r4tag"]', nowIso, nowIso);
    dbp.close();

    const re = await req(s, 'POST', '/api/search/reindex', {});
    out.reindex = { status: re.status, body: re.json };
    check('search_reindex', () => re.status === 200 && re.json?.ok === true && re.json.indexed >= 1 && re.json.dim === 96);

    const sr = await req(s, 'GET', '/api/search?q=retrieval%20sparse%20vectors');
    out.search = { status: sr.status, total: sr.json?.total, first: sr.json?.items?.[0]?.id, scores: sr.json?.items?.[0]?.scores };
    check('search_hybrid_hit', () => sr.status === 200 && sr.json.total >= 1 && sr.json.items[0].id === 'p_r4_a');
    const sv = await req(s, 'GET', '/api/search?q=' + encodeURIComponent('graph neural retrieval sparse vectors') + '&mode=vector');
    check('search_vector_mode', () => sv.status === 200 && sv.json.total >= 1);
    const empty = await req(s, 'GET', '/api/search');
    check('search_empty_200', () => empty.status === 200 && empty.json.total === 0);

    const askEmpty = await req(s, 'POST', '/api/rag/ask', {});
    check('rag_empty_400', () => askEmpty.status === 400);
    const ask = await req(s, 'POST', '/api/rag/ask', { question: 'What do the papers study about graph neural retrieval?' });
    out.rag = { status: ask.status, mode: ask.json?.mode, answer: String(ask.json?.answer || '').slice(0, 120), citations: ask.json?.citations?.length, llm_error: String(ask.json?.llm_error || '').slice(0, 120) };
    check('rag_extractive_fallback', () => ask.status === 200 && ask.json.mode === 'extractive' && ask.json.citations.length >= 1 && ask.json.citations.some(c => c.paper_id === 'p_r4_a') && ask.json.answer.length > 0);

    const lookupBad = await req(s, 'GET', '/api/metadata/lookup');
    check('metadata_lookup_400', () => lookupBad.status === 400);
    const enrMissing = await req(s, 'POST', '/api/papers/__no_such__/enrich', {});
    check('enrich_missing_404', () => enrMissing.status === 404);
    const enrBadSrc = await req(s, 'POST', '/api/papers/p_r4_a/enrich', { sources: ['nope'] });
    check('enrich_bad_source_400', () => enrBadSrc.status === 400);

    // 成本预算熔断：写入今日费用记录 + 日上限 0.5 USD → RAG 的 llmCall 被拒绝（预算熔断）并回落抽取式
    const putCost = await req(s, 'PUT', '/api/settings', { 'llm.pricing': { default: { in: 1, out: 1 } }, 'llm.dailyBudgetUsd': 0.5, 'llm.monthlyBudgetUsd': 0 });
    check('settings_cost_keys', () => putCost.status === 200 && putCost.json['llm.dailyBudgetUsd'] === 0.5 && putCost.json['llm.pricing']?.default?.in === 1);
    const db2 = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
    db2.prepare('INSERT INTO llm_calls(ts,provider,model,tier,tokens_in,tokens_out,ms,ok,error,cost) VALUES(?,?,?,?,?,?,?,?,?,?)').run(new Date().toISOString(), 'prov', 'm1', 'low', 1000000, 0, 10, 1, null, 1.0);
    db2.close();
    const askBudget = await req(s, 'POST', '/api/rag/ask', { question: 'What do the papers study about graph neural retrieval?' });
    out.rag_budget = { status: askBudget.status, mode: askBudget.json?.mode, llm_error: String(askBudget.json?.llm_error || '').slice(0, 160) };
    check('budget_block_rag', () => askBudget.status === 200 && askBudget.json.mode === 'extractive' && /预算熔断/.test(String(askBudget.json.llm_error || '')));
    const usage = await req(s, 'GET', '/api/usage');
    out.usage = { status: usage.status, cost: usage.json?.calls?.cost, budget: usage.json?.budget, pricing: usage.json?.pricing };
    check('usage_cost_budget', () => usage.status === 200 && usage.json.calls.cost >= 1 && usage.json.budget.blocked === true && usage.json.budget.dailyLimitUsd === 0.5 && usage.json.pricing.default.in === 1 && Array.isArray(usage.json.byDay) && 'cost' in (usage.json.byDay[0] || {}));
    // 还原预算上限，避免残留
    await req(s, 'PUT', '/api/settings', { 'llm.dailyBudgetUsd': 0 });
  } catch (e) {
    errors.push('http: ' + String(e.stack || e).slice(0, 400));
  }
  await stop(s);
}

check('no_repo_data_created', () => hadRepoData || !fs.existsSync(path.join(REPO, 'data')));
check('no_errors', () => errors.length === 0);

out.generated_at = new Date().toISOString();
out.checks = checks;
out.errors = errors;
out.pass = Object.values(checks).every(Boolean);
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'r4.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ pass: out.pass, checks, errors }, null, 2));
process.exit(out.pass ? 0 : 1);
