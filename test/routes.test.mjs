// 路由契约测试（R3-2）：确认 server/api.mjs 声明的每条路由都真正注册进 Router 且可按样例路径匹配。
// 不启动服务、不发网络请求、不产生副作用；首条 import 必须是 env.mjs（隔离 SQLite/临时目录，避免写入仓库 data/）。
import './env.mjs';
import { TEST_TMP_BASE } from './env.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { router } from '../server/api.mjs';
import { db, run, q1, setSetting, getSetting } from '../server/db.mjs';
import { embed, cosine } from '../server/search.mjs';
import { parseCrossref, parseSemanticScholar, parsePubMedSummary, parseDblp, parseOpenReview } from '../server/tracker/metasources.mjs';
import { handleRpc, TOOLS } from '../scripts/mcp-server.mjs';
import { normalizePricing, priceFor, costOf, budgetCheck } from '../server/llm/pricing.mjs';
import { llmCall, budgetStatus, pricingNow, routeFor, routerState, clearAgentPresence } from '../server/llm/index.mjs';
import { setRunRoute, recoverOrphanWaiting, cleanupPendingAgentTasks, fallbackStaleWaiting, routeOfRun } from '../server/pipeline/engine.mjs';
import { syncMathUniverse, injectIntoMainHtml, buildAiProgress } from '../server/mathuniverse.mjs';
import { pumpDigest, digestCounts, digestSystem } from '../server/tracker/digest.mjs';
import { risOne, zoteroJson, exportPaper } from '../server/export/index.mjs';
import { Readable } from 'node:stream';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.join(HERE, '..', 'server', 'api.mjs'), 'utf8');

// 与文件头 regex 解析保持同一口径：router.get('/api/...', handler)
const decls = [...SRC.matchAll(/router\.(get|post|put|delete|patch)\('([^']+)'/g)].map((m) => ({
  method: m[1].toUpperCase(),
  pattern: m[2],
}));

// 与 http.mjs Router.add 相同规则重建正则，用来找“该 pattern 对应的已注册项”
function build(pattern) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/\/:([a-zA-Z_]+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; }) + '$');
  return { keys, re };
}
function concrete(pattern) {
  return pattern.replace(/:([a-zA-Z_]+)/g, (_, k) => (k === 'id' ? 'probe-id' : k === 'key' ? 'probe-key' : `probe-${k}`));
}

after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(TEST_TMP_BASE, { recursive: true, force: true }); } catch {}
});

test('routes: 声明的全部路由均已注册且样例路径可匹配（契约计数 91）', () => {
  assert.ok(decls.length > 0, '未能从 server/api.mjs 解析出路由声明');
  assert.equal(router.routes.length, decls.length, 'Router 注册数量应与 api.mjs 声明一致');
  assert.equal(decls.length, 91, '路由契约计数变化：请更新本断言并确认新路由有测试/文档覆盖');
  const seen = new Set();
  for (const { method, pattern } of decls) {
    const { keys, re } = build(pattern);
    const sample = concrete(pattern);
    const entry = router.routes.find((r) => r.method === method && r.re.source === re.source);
    assert.ok(entry, `路由未注册：${method} ${pattern}`);
    assert.equal(typeof entry.handler, 'function', `路由无处理函数：${method} ${pattern}`);
    const hit = router.match(method, sample);
    assert.ok(hit && typeof hit.handler === 'function', `样例路径无匹配：${method} ${pattern} → ${sample}`);
    assert.equal(hit.handler, entry.handler, `匹配到了错误的路由：${method} ${sample}`);
    assert.deepEqual(Object.keys(hit.params), keys, `参数名不一致：${method} ${pattern}`);
    for (const k of keys) assert.ok(hit.params[k], `参数 ${k} 为空：${method} ${sample}`);
    const id = `${method} ${pattern}`;
    assert.ok(!seen.has(id), `重复声明：${id}`);
    seen.add(id);
  }
});

test('routes: 静态路由优先于同前缀参数路由', () => {
  const cases = [
    ['GET', '/api/papers/export', 0],
    ['POST', '/api/agent/next', 0],
    ['GET', '/api/agent/next', 0],
  ];
  for (const [method, p, nKeys] of cases) {
    const hit = router.match(method, p);
    assert.ok(hit, `${method} ${p} 未匹配`);
    assert.equal(Object.keys(hit.params).length, nKeys, `${method} ${p} 被参数路由遮蔽`);
  }
  // 参数路由在静态不命中时仍可用
  const byId = router.match('GET', '/api/papers/probe-id');
  assert.ok(byId && byId.params.id === 'probe-id');
  const dec = router.match('GET', '/api/papers/a%20b');
  assert.equal(dec?.params.id, 'a b', '路径参数应做 URL 解码');
});

test('routes: 未知路径/未声明方法不匹配，查询串不参与匹配', () => {
  assert.equal(router.match('GET', '/api/__no_such_route__'), null);
  assert.equal(router.match('DELETE', '/api/health'), null);
  // Router.match 只收 pathname；带查询串的原始 URL 不应误匹配
  assert.equal(router.match('GET', '/api/health?x=1'), null);
  assert.ok(router.match('GET', '/api/health'));
});

// 进程内调用 handler（不监听端口、不出网）：伪造最小 req/res，验证响应状态与 JSON
async function call(method, p, body = {}, query = {}) {
  const hit = router.match(method, p);
  assert.ok(hit, `${method} ${p} 未匹配`);
  const raw = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw || '', 'utf8')]);
  req.headers = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw || '')) };
  const res = { headersSent: false, status: 0, body: '', writeHead(s) { this.status = s; this.headersSent = true; }, write(b) { if (b) this.body += b; }, end(b) { if (b) this.body += b; }, on() {}, setHeader() {} };
  await hit.handler(req, res, hit.params, query);
  return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
}

test('routes: 不存在资源的 PUT 返回业务 404；重复提交同一事件按确定 id upsert（R3-3）', async () => {
  // 修复前：前两者返回 undefined → 响应悬挂；providers 的 cleanProvider(undefined) 抛 500
  for (const [p, msg] of [
    ['/api/collections/__no_such__', '分类不存在'],
    ['/api/providers/__no_such__', 'provider 不存在'],
    ['/api/prompts/__no_such__', '提示词不存在'],
  ]) {
    const r = await call('PUT', p, {});
    assert.equal(r.status, 404, `${p} 应返回 404`);
    assert.equal(r.json?.error, msg, `${p} 错误文案`);
  }
  // 空体经 event-ledger 与 events 两个入口先后提交：同一确定 id 应更新而非 UNIQUE 冲突
  const first = await call('POST', '/api/tracker/event-ledger', {});
  assert.equal(first.status, 200);
  const again = await call('POST', '/api/tracker/events', {});
  assert.equal(again.status, 200, '重复提交相同事件应成功更新');
  assert.equal(again.json?.id, first.json?.id);
  assert.equal(again.json?.problem, '(未命名事件)');
  const a = await call('POST', '/api/tracker/events', { problem: 'probe-upsert', date: '2026-12-22', stage: 'seed' });
  const b = await call('POST', '/api/tracker/events', { problem: 'probe-upsert', date: '2026-12-22', notes: '更新' });
  assert.equal(a.status, 200); assert.equal(b.status, 200);
  assert.equal(b.json?.id, a.json?.id, '相同 problem/date 应复用确定 id');
  assert.equal(b.json?.notes, '更新');
  assert.equal(b.json?.problem, 'probe-upsert', '更新不应丢失既有字段');
});

test('search: 本地哈希向量确定性 + 相似度排序（R4-1）', () => {
  const a = embed('transformer attention sparse retrieval');
  assert.deepEqual(embed('transformer attention sparse retrieval'), a);
  assert.ok(cosine(a, embed('transformer attention routing')) > cosine(a, embed('quantum chemistry molecular dynamics')));
  assert.equal(embed('').length, 96);
});

test('routes: 混合检索与 RAG 问答（抽取式回退 + 引用）进程内可用（R4-1）', async () => {
  run("INSERT INTO papers(id,source,kind,title,abstract,status,collections,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    'p_search_probe', 'manual', 'paper', 'Transformer attention mechanisms for long context', 'We study attention routing and sparse retrieval in transformer models.', 'read', '["inbox"]', '["transformer"]', '["manual"]', '{}', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z');
  // 检索向量改为后台增量/显式 reindex（R8-P1-01：GET /api/search 不再同步写库）；建索引后再查
  const reindex0 = await call('POST', '/api/search/reindex', {});
  assert.equal(reindex0.status, 200); assert.ok(reindex0.json.indexed >= 1, 'reindex 后应写入向量');
  const s1 = await call('GET', '/api/search', undefined, { q: 'transformer attention' });
  assert.equal(s1.status, 200);
  assert.ok(s1.json.items.some(x => x.id === 'p_search_probe'), '混合检索应命中测试论文');
  assert.ok(s1.json.items[0].scores.rrf > 0);
  const s2 = await call('GET', '/api/search', undefined, { q: 'transformer attention', mode: 'fts' });
  assert.equal(s2.status, 200);
  assert.ok(s2.json.items.every(x => x.scores.vector == null), 'mode=fts 不应包含向量分');
  const s3 = await call('GET', '/api/search', undefined, { q: 'transformer attention', mode: 'vector' });
  assert.equal(s3.status, 200);
  assert.ok(s3.json.items.some(x => x.id === 'p_search_probe') && s3.json.items.every(x => x.scores.fts == null), 'mode=vector 应走语义且不含 FTS 分');
  const empty = await call('GET', '/api/search', undefined, {});
  assert.equal(empty.status, 200);
  assert.equal(empty.json.total, 0);
  const ask = await call('POST', '/api/rag/ask', { question: 'transformer attention sparse retrieval', useLlm: false });
  assert.equal(ask.status, 200);
  assert.ok(ask.json.answer && ask.json.answer.length > 10);
  assert.equal(ask.json.mode, 'extractive');
  assert.ok(ask.json.citations.some(c => c.paper_id === 'p_search_probe'), 'RAG 应返回引用');
  const bad = await call('POST', '/api/rag/ask', {});
  assert.equal(bad.status, 400);
  const reindex = await call('POST', '/api/search/reindex', {});
  assert.equal(reindex.status, 200);
  assert.ok(reindex.json.indexed >= 1);
});

test('metadata: 五源解析器输出统一形状（R4-2）', () => {
  const cr = parseCrossref({ message: { title: ['A <i>Study</i> of Things'], author: [{ given: 'Ada', family: 'Lovelace' }, { name: 'Org Author' }], 'container-title': ['Nature'], DOI: '10.1000/abc', issued: { 'date-parts': [[2025, 3]] }, abstract: '<jats:p>Hello <b>world</b></jats:p>', URL: 'https://doi.org/10.1000/abc' } });
  assert.equal(cr.title, 'A Study of Things');
  assert.deepEqual(cr.authors, ['Ada Lovelace', 'Org Author']);
  assert.equal(cr.year, 2025); assert.equal(cr.venue, 'Nature'); assert.equal(cr.doi, '10.1000/abc'); assert.ok(cr.abstract.includes('Hello world'));
  const ss = parseSemanticScholar({ title: 'Graph Paper', abstract: 'abs', year: 2024, venue: 'ICML', authors: [{ name: 'A' }, { name: 'B' }], externalIds: { DOI: '10.1/x', ArXiv: '2401.12345' }, citationCount: 7, url: 'https://s2' });
  assert.equal(ss.arxiv_id, '2401.12345'); assert.equal(ss.doi, '10.1/x'); assert.equal(ss.citationCount, 7); assert.deepEqual(ss.authors, ['A', 'B']);
  const pm = parsePubMedSummary({ result: { uids: ['42'], 42: { title: 'Med Title.', authors: [{ name: 'C D' }], pubdate: '2023 Mar', source: 'Lancet', fulljournalname: 'The Lancet', articleids: [{ idtype: 'doi', value: '10.2/y' }] } } });
  assert.equal(pm.title, 'Med Title'); assert.equal(pm.year, 2023); assert.equal(pm.doi, '10.2/y'); assert.equal(pm.pmid, '42'); assert.equal(pm.venue, 'The Lancet');
  const db = parseDblp({ result: { hits: { hit: [{ info: { title: 'DBLP Paper.', authors: { author: ['E', { text: 'F' }] }, year: '2022', venue: 'SIGMOD', doi: '10.3/z', ee: 'https://x' } }] } } });
  assert.equal(db.length, 1); assert.equal(db[0].title, 'DBLP Paper'); assert.deepEqual(db[0].authors, ['E', 'F']); assert.equal(db[0].year, 2022);
  const or = parseOpenReview({ notes: [{ id: 'abc', content: { title: { value: 'OR Paper' }, authors: { value: ['G', 'H'] }, abstract: { value: 'open abstract' }, venue: { value: 'NeurIPS' }, date: { value: 1700000000000 } } }] });
  assert.equal(or[0].title, 'OR Paper'); assert.deepEqual(or[0].authors, ['G', 'H']); assert.equal(or[0].url, 'https://openreview.net/forum?id=abc'); assert.equal(or[0].abstract, 'open abstract');
});

test('routes: 元数据查询缺参 400、补全不存在论文 404（无外网请求）（R4-2）', async () => {
  const bad = await call('GET', '/api/metadata/lookup', undefined, {});
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /doi 或 q/);
  const missing = await call('POST', '/api/papers/__no_such__/enrich', {});
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error, '论文不存在');
});

test('mcp: initialize / tools/list / tools/call 路由映射与错误处理（R4-3）', async () => {
  const init = await handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.serverInfo.name, 'paperflow');
  assert.ok(init.result.capabilities.tools);
  assert.equal(await handleRpc({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map(t => t.name), TOOLS.map(t => t.name));
  assert.ok(list.result.tools.some(t => t.name === 'paperflow_search' && t.inputSchema.required.includes('q')));
  const calls = [];
  const mock = async (method, p, body) => { calls.push({ method, p, body }); return { ok: true, path: p }; };
  const search = await handleRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'paperflow_search', arguments: { q: 'transformer attention', limit: 5 } } }, mock);
  assert.equal(search.result.isError, undefined);
  assert.ok(calls[0].p.startsWith('/api/search?q=transformer+attention'));
  assert.ok(calls[0].p.includes('limit=5'));
  assert.ok(search.result.content[0].text.includes('/api/search'));
  const ask = await handleRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'paperflow_rag_ask', arguments: { question: 'what?' } } }, mock);
  assert.equal(calls[1].method, 'POST');
  assert.equal(calls[1].p, '/api/rag/ask');
  assert.equal(calls[1].body.question, 'what?');
  assert.ok(ask.result.content[0].text.includes('/api/rag/ask'));
  await handleRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'paperflow_get_paper', arguments: { id: 'p_a b' } } }, mock);
  assert.equal(calls[2].p, '/api/papers/p_a%20b');
  await handleRpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'paperflow_export', arguments: { format: 'ris', ids: ['p1', 'p2'] } } }, mock);
  assert.equal(calls[3].p, '/api/papers/export?format=ris&ids=p1%2Cp2');
  const badTool = await handleRpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope', arguments: {} } }, mock);
  assert.equal(badTool.result.isError, true);
  assert.match(badTool.result.content[0].text, /未知工具/);
  const badMethod = await handleRpc({ jsonrpc: '2.0', id: 8, method: 'no/such' }, mock);
  assert.equal(badMethod.error.code, -32601);
  const missingArg = await handleRpc({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'paperflow_search', arguments: {} } }, mock);
  assert.equal(missingArg.result.isError, true);
  assert.match(missingArg.result.content[0].text, /缺少参数 q/);
});

test('export: RIS 与 Zotero CSL-JSON 导出 + 批量路由（R4-4）', async () => {
  const p = { id: 'p_ris', title: 'RIS Paper: Test', title_zh: '中文标题', authors: ['Ada Lovelace', 'Alan Turing'], year: 2025, venue: 'Nature', doi: '10.1000/ris', arxiv_id: '2501.00001', abstract: 'Line1\nLine2', tags: ['tagA', 'tagB'], notes: 'my note', reading: { one_line: '一句话要点' } };
  const ris = risOne(p);
  assert.ok(ris.includes('TY  - JOUR'));
  assert.ok(ris.includes('TI  - RIS Paper: Test'));
  assert.ok(ris.includes('AU  - Ada Lovelace'));
  assert.ok(ris.includes('PY  - 2025'));
  assert.ok(ris.includes('DO  - 10.1000/ris'));
  assert.ok(ris.includes('AN  - arXiv:2501.00001'));
  assert.ok(ris.includes('AB  - Line1 Line2'), 'RIS 字段内换行应折叠为空格');
  assert.ok(ris.includes('KW  - tagA') && ris.includes('KW  - tagB'));
  assert.ok(ris.trimEnd().endsWith('ER  -'));
  assert.ok(!ris.includes('\nLine2'));
  const z = zoteroJson([p]);
  assert.equal(z.length, 1);
  assert.equal(z[0].type, 'article-journal');
  assert.equal(z[0].title, 'RIS Paper: Test');
  assert.deepEqual(z[0].author[1], { family: 'Turing', given: 'Alan' });
  assert.deepEqual(z[0].issued, { 'date-parts': [[2025]] });
  assert.equal(z[0].DOI, '10.1000/ris');
  assert.equal(z[0].URL, 'https://arxiv.org/abs/2501.00001');
  assert.equal(z[0].keyword, 'tagA, tagB');
  assert.ok(z[0].note.includes('中文标题'));
  const single = exportPaper(p, 'ris');
  assert.ok(single.name.endsWith('.ris'));
  assert.ok(single.buf.toString('utf8').includes('TY  - JOUR'));
  assert.equal(JSON.parse(exportPaper(p, 'zotero').buf.toString('utf8'))[0].id, 'p_ris');
  // 批量导出路由（进程内，含查询过滤 ids）
  const r = await call('GET', '/api/papers/export', undefined, { format: 'zotero', ids: 'p_search_probe' });
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.json));
  assert.equal(r.json[0]?.id, 'p_search_probe');
});

test('pricing: 计价归一化/价格匹配/费用/预算判定纯函数（R4-6）', () => {
  const np = normalizePricing('{"prov/m1":{"in":2,"out":4},"m2":{"input":1,"output":3},"bad":5,"neg":{"in":-1,"out":"2"}}');
  assert.deepEqual(np['prov/m1'], { in: 2, out: 4 });
  assert.deepEqual(np.m2, { in: 1, out: 3 });
  assert.deepEqual(np.neg, { in: 0, out: 2 });
  assert.deepEqual(np.default, { in: 0, out: 0 });
  assert.equal(np.bad, undefined);
  assert.equal(normalizePricing(null).default.in, 0);
  assert.equal(normalizePricing('not json').default.out, 0);
  assert.equal(priceFor(np, 'prov', 'm1').in, 2);
  assert.equal(priceFor(np, 'other', 'm1').in, 0, 'provider/model 键仅匹配对应 provider，无匹配回退 default');
  assert.equal(priceFor(np, 'any', 'm2').out, 3);
  assert.equal(costOf(np, 'prov', 'm1', 1e6, 500000), 4);
  assert.equal(costOf(np, 'any', 'm2', 1000000, 0), 1);
  assert.equal(costOf(null, 'x', 'y', 1e6, 1e6), 0);
  assert.deepEqual(budgetCheck({ dailyCost: 1, monthlyCost: 1, dailyLimit: 0, monthlyLimit: 0 }), { blocked: false, reason: null });
  const day = budgetCheck({ dailyCost: 1.5, monthlyCost: 1.5, dailyLimit: 1, monthlyLimit: 5 });
  assert.equal(day.blocked, true); assert.match(day.reason, /日预算已用尽/);
  const mon = budgetCheck({ dailyCost: 0.5, monthlyCost: 5, dailyLimit: 10, monthlyLimit: 5 });
  assert.equal(mon.blocked, true); assert.match(mon.reason, /月预算已用尽/);
  assert.equal(budgetCheck({ dailyCost: 0.99, monthlyCost: 4.99, dailyLimit: 1, monthlyLimit: 5 }).blocked, false);
});

test('routes: 成本预算熔断（llmCall 拒绝调用）/ 设置可写 / 用量含费用与预算（R4-6）', async () => {
  const saved = await call('PUT', '/api/settings', { 'llm.pricing': { 'prov/m1': { in: 2, out: 4 } }, 'llm.dailyBudgetUsd': 0.5, 'llm.monthlyBudgetUsd': 0 });
  assert.equal(saved.status, 200);
  assert.equal(pricingNow()['prov/m1'].in, 2);
  assert.equal(pricingNow().default.in, 0, '未配置 default 时补 0');
  assert.equal(budgetStatus().blocked, false);
  run('INSERT INTO llm_calls(ts,provider,model,tier,tokens_in,tokens_out,ms,ok,error,cost) VALUES(?,?,?,?,?,?,?,?,?,?)',
    new Date().toISOString(), 'prov', 'm1', 'low', 1000000, 0, 12, 1, null, 0.6);
  const bs = budgetStatus();
  assert.equal(bs.blocked, true);
  assert.ok(bs.dailyCostUsd >= 0.6);
  assert.match(bs.reason, /日预算已用尽/);
  await assert.rejects(
    () => llmCall({ nodeKey: 'cost_test', tier: 'low', system: 's', userTpl: '{{INPUT}}', items: [], json: false }),
    (e) => /^预算熔断/.test(e.message) && e.budget?.blocked === true,
  );
  // 解除上限后不再被预算拦截（无可用模型 → 走正常链路失败）
  await call('PUT', '/api/settings', { 'llm.dailyBudgetUsd': 0 });
  assert.equal(budgetStatus().blocked, false);
  await assert.rejects(
    () => llmCall({ nodeKey: 'cost_test', tier: 'low', system: 's', userTpl: '{{INPUT}}', items: [], json: false }),
    (e) => /全部模型调用失败/.test(e.message) && !/^预算熔断/.test(e.message),
  );
  const u = await call('GET', '/api/usage');
  assert.equal(u.status, 200);
  assert.ok(u.json.calls.cost >= 0.6, 'usage.calls.cost 应汇总 llm_calls.cost');
  assert.ok(Array.isArray(u.json.byDay));
  assert.ok(u.json.byDay[0] && 'cost' in u.json.byDay[0]);
  assert.ok(u.json.byModel.every((x) => 'cost' in x));
  assert.equal(u.json.budget.blocked, false);
  assert.equal(u.json.budget.dailyLimitUsd, 0);
  assert.equal(u.json.pricing.default.in, 0);
});

test('routes: 默认 Agent 路由（手动导入/手动激活走 provider）+ 运行中切通道 + 孤儿/过期任务回收（R5-3/R7）', async () => {
  clearAgentPresence(); run("DELETE FROM settings WHERE key='tracker.agentOnly'");
  assert.equal(routeFor('tracker'), 'agent', '无模型时回落 Agent');
  assert.equal(routeOfRun({ kind: 'tracker', trigger: 'tracker-auto' }), 'agent');
  assert.equal(fallbackStaleWaiting().skipped, 'disabled', '默认不自动把等待 Agent 的运行交还 provider');
  run("INSERT INTO providers(id,name,protocol,base_url,api_key,enabled,extra,sort,created_at) VALUES(?,?,?,?,?,?,?,?,?)", 'pv_r5', 'r5', 'openai', 'http://127.0.0.1:1/v1', '', 1, '{}', 0, new Date().toISOString());
  run("INSERT INTO models(provider_id,id,label,tier,enabled,context_window,max_output) VALUES(?,?,?,?,?,?,?)", 'pv_r5', 'm-r5', 'm-r5', 'low', 1, 128000, 6000);
  try {
    // 新默认（R7）：有模型时后台自动任务仍交给 Agent；provider 只处理手动导入论文与手动激活
    assert.equal(routeFor('tracker'), 'agent', '有模型但默认仍交给 Agent（后台自动任务）');
    assert.equal(routeFor('manual'), 'model', '手动导入的论文走 provider');
    assert.equal(routeFor('tracker', { manual: true }), 'model', '手动激活的运行/队列走 provider');
    const rs = routerState();
    assert.equal(rs.mode, 'agent', '默认路由模式为 agent'); assert.equal(rs.manualRoute, 'model', '有模型时手动路由为 model');
    assert.equal(routeOfRun({ kind: 'manual', trigger: 'manual' }), 'model', '手动导入论文走 provider');
    assert.equal(routeOfRun({ kind: 'tracker', trigger: 'manual' }), 'model', '手动点精读/手动解读走 provider');
    assert.equal(routeOfRun({ kind: 'tracker', trigger: 'tracker-manual' }), 'model', '追踪器手动激活走 provider');
    assert.equal(routeOfRun({ kind: 'tracker', trigger: 'tracker-auto' }), 'agent', '后台自动任务走 Agent');
    assert.equal(routeOfRun({ kind: 'manual', trigger: 'manual', force: 'agent' }), 'agent', '显式 force 优先');
    assert.equal(routeOfRun({ kind: 'tracker', trigger: 'tracker-auto', force: 'model' }), 'model', '显式 force 优先');
    setSetting('tracker.agentOnly', false);
    assert.equal(routeFor('tracker'), 'model', '显式 tracker.agentOnly=false 时后台自动任务才走 provider');
    assert.equal(routerState().mode, 'model');
    setSetting('tracker.agentOnly', true);
    assert.equal(routeFor('tracker'), 'agent', '显式强制 Agent 时仍走 Agent');
  } finally {
    run('DELETE FROM models WHERE provider_id=?', 'pv_r5'); run('DELETE FROM providers WHERE id=?', 'pv_r5'); run("DELETE FROM settings WHERE key='tracker.agentOnly'");
  }
  const nowIso = new Date().toISOString();
  run("INSERT INTO papers(id,source,kind,title,status,collections,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)", 'p_r5', 'manual', 'paper', 'R5 probe paper', 'new', '["inbox"]', '[]', '["manual"]', '{}', nowIso, nowIso);
  // 切通道：非法值 400 / 不存在 404 / 已完成运行只更新配置
  run("INSERT INTO runs(id,paper_id,kind,status,progress,current,trigger,config,stats,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)", 'run_r5_done', 'p_r5', 'manual', 'done', 1, null, 'manual', JSON.stringify({ lane: 'direct', mode: 'model' }), '{}', nowIso);
  const bad = await call('POST', '/api/runs/run_r5_done/route', { route: 'nope' });
  assert.equal(bad.status, 400); assert.match(bad.json.error, /通道只能是/);
  const miss = await call('POST', '/api/runs/__no_such_run__/route', { route: 'agent' });
  assert.equal(miss.status, 404);
  const okr = await call('POST', '/api/runs/run_r5_done/route', { route: 'agent' });
  assert.equal(okr.status, 200);
  const doneCfg = JSON.parse(q1('SELECT config FROM runs WHERE id=?', 'run_r5_done').config);
  assert.equal(doneCfg.mode, 'agent'); assert.equal(doneCfg.forced, 'agent');
  // waiting_agent 运行切回 model：pending 任务交还、运行退出等待态
  run("INSERT INTO runs(id,paper_id,kind,status,progress,current,trigger,config,stats,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)", 'run_r5_wait', 'p_r5', 'manual', 'waiting_agent', 0.2, 'block01', 'manual', JSON.stringify({ lane: 'direct', mode: 'agent' }), '{}', nowIso);
  run("INSERT INTO nodes(run_id,key,title,idx,status) VALUES(?,?,?,?,?)", 'run_r5_wait', 'block01', 'Block 01', 0, 'waiting_agent');
  run("INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,status,est_tokens,created_at) VALUES(?,?,?,?,?,?,?,?,?)", 'at_r5_wait', 'run_r5_wait', 'p_r5', 'block01', 'block01', 'do it', 'pending', 10, nowIso);
  const rt = await call('POST', '/api/runs/run_r5_wait/route', { route: 'model' });
  assert.equal(rt.status, 200);
  assert.equal(q1("SELECT status FROM agent_tasks WHERE id='at_r5_wait'").status, 'handed_over');
  const wcfg = JSON.parse(q1('SELECT config FROM runs WHERE id=?', 'run_r5_wait').config);
  assert.equal(wcfg.mode, 'model'); assert.equal(wcfg.forced, 'model');
  for (let i = 0; i < 60; i++) { const st = q1('SELECT status FROM runs WHERE id=?', 'run_r5_wait').status; if (st !== 'queued' && st !== 'running' && st !== 'waiting_agent') break; await new Promise(r => setTimeout(r, 50)); }
  assert.notEqual(q1('SELECT status FROM runs WHERE id=?', 'run_r5_wait').status, 'waiting_agent', '切回模型后不应永远停在 waiting_agent');
  // 孤儿等待运行（无 live 执行器 + handed_over 最新任务）回收为 model；过期 pending 清理
  run("INSERT INTO runs(id,paper_id,kind,status,progress,current,trigger,config,stats,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)", 'run_r5_orphan', 'p_r5', 'manual', 'waiting_agent', 0.1, 'block01', 'manual', JSON.stringify({ lane: 'direct', mode: 'agent' }), '{}', nowIso);
  run("INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,status,est_tokens,created_at) VALUES(?,?,?,?,?,?,?,?,?)", 'at_r5_orphan', 'run_r5_orphan', 'p_r5', 'block01', 'block01', 'do it', 'handed_over', 10, '2026-01-01T00:00:00.000Z');
  run("INSERT INTO agent_tasks(id,paper_id,node_key,title,instruction,status,est_tokens,created_at) VALUES(?,?,?,?,?,?,?,?)", 'at_r5_old_free', 'p_r5', 'digest', 'digest', 'old', 'pending', 10, '2026-01-01T00:00:00.000Z');
  run("INSERT INTO agent_tasks(id,paper_id,node_key,title,instruction,status,est_tokens,created_at) VALUES(?,?,?,?,?,?,?,?)", 'at_r5_fresh', 'p_r5', 'digest', 'digest', 'new', 'pending', 10, nowIso);
  const rec = recoverOrphanWaiting();
  assert.ok(rec.recovered >= 1, '应回收到孤儿等待运行');
  const ocfg = JSON.parse(q1('SELECT config FROM runs WHERE id=?', 'run_r5_orphan').config);
  assert.equal(ocfg.mode, 'model'); assert.equal(ocfg.forced, 'model');
  const cl = cleanupPendingAgentTasks({ olderThanHours: 24 });
  assert.ok(cl.cancelled >= 1);
  assert.equal(q1("SELECT status FROM agent_tasks WHERE id='at_r5_old_free'").status, 'cancelled');
  assert.equal(q1("SELECT status FROM agent_tasks WHERE id='at_r5_fresh'").status, 'pending');
  // 绑定运行的任务：默认清理不自动交还 provider（保留 pending）；仅显式 handoverBound 才 handed_over
  run("INSERT INTO runs(id,paper_id,kind,status,progress,current,trigger,config,stats,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)", 'run_r5_bound', 'p_r5', 'tracker', 'running', 0.3, 'block02', 'tracker-auto', JSON.stringify({ mode: 'agent' }), '{}', nowIso);
  run("INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,status,est_tokens,created_at) VALUES(?,?,?,?,?,?,?,?,?)", 'at_r5_bound_old', 'run_r5_bound', 'p_r5', 'block02', 'block02', 'do it', 'pending', 10, '2026-01-01T00:00:00.000Z');
  const clBound = cleanupPendingAgentTasks({ olderThanHours: 24 });
  assert.equal(q1("SELECT status FROM agent_tasks WHERE id='at_r5_bound_old'").status, 'pending', '默认清理保留绑定运行的 pending 任务');
  assert.equal(clBound.handedOver, 0);
  const clHand = cleanupPendingAgentTasks({ olderThanHours: 24, handoverBound: true });
  assert.equal(q1("SELECT status FROM agent_tasks WHERE id='at_r5_bound_old'").status, 'handed_over', '显式 handoverBound 才交还 provider');
  assert.equal(clHand.handedOver, 1);
  for (let i = 0; i < 60; i++) { const st = q1('SELECT status FROM runs WHERE id=?', 'run_r5_orphan').status; if (st !== 'queued' && st !== 'running' && st !== 'waiting_agent') break; await new Promise(r => setTimeout(r, 50)); }
  assert.notEqual(q1('SELECT status FROM runs WHERE id=?', 'run_r5_orphan').status, 'waiting_agent', '孤儿运行应被重新入队并离开等待态');
  run("UPDATE agent_tasks SET status='cancelled' WHERE status='pending'");
  // 直接调用 setRunRoute 的返回值也应带运行摘要
  const direct = setRunRoute('run_r5_done', 'model');
  assert.equal(direct.id, 'run_r5_done'); assert.equal(direct.mode, 'model');
});

test('routes: MathUniverse 单源同步（DB → main.html db-data + materials，清理残留，设置触发同步）（R5-4）', async () => {
  const dir = path.join(TEST_TMP_BASE, 'mathu');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'materials'), { recursive: true });
  const baseHtml = '<!doctype html><html><head><script type="application/json" id="db-data">' + JSON.stringify({ branches: [{ id: 'b1' }], millennium: [{ id: 'm1' }], verifyLinks: [{ id: 'v1' }], meta: { statusDate: 'old', generatedAt: 'old', counts: {} } }) + '</script></head><body><script>console.log("inline")</script></body></html>';
  fs.writeFileSync(path.join(dir, 'main.html'), baseHtml);
  fs.writeFileSync(path.join(dir, 'overrides.json'), JSON.stringify({ featured: ['ev_r5_a'], fields: { ev_r5_a: { name: 'R5 测试前沿', status: 'verified' } } }));
  fs.writeFileSync(path.join(dir, 'materials', 'stale.html'), 'old');
  fs.writeFileSync(path.join(dir, 'ai-progress.json'), '{}');
  const nowIso = new Date().toISOString();
  run("INSERT INTO papers(id,source,title,title_zh,authors,year,venue,abstract,status,reading,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
    'p_r5_mat', 'tracker', 'Formal proof of R5 probe theorem', 'R5 测试定理形式化证明', JSON.stringify(['A. Author']), 2026, 'arXiv', 'We formalize a probe theorem.', 'read', JSON.stringify({ markdown: '# 精读\n\n正文 **加粗**', one_line: '形式化了 R5 探针定理' }), nowIso, nowIso);
  run("INSERT INTO briefs(paper_id,one_line,points,why,caveats,tags,data,via,reviewer,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
    'p_r5_mat', '速读一句话', JSON.stringify(['要点一']), '值得关注', '', JSON.stringify(['测试']), '{}', 'agent', 'model', nowIso, nowIso);
  run("INSERT INTO tracker_events(id,stage,sort,problem,lead,ai,date,status,gap,verification,channel,sources,paper_ids,milestones,checked_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    'ev_r5_a', 'verified', 1, 'R5 测试问题（探针）', '实验室甲', '甲 × 乙', '2026-12-20', '已形式化', '缺正文', 'certified', 'arXiv', JSON.stringify([{ label: 'arXiv', url: 'https://arxiv.org/abs/2612.00001', kind: 'primary' }]), JSON.stringify(['p_r5_mat']), JSON.stringify([{ date: '2026-12-20', kind: 'claim', label: '公布形式化结果：R5 探针定理' }, { date: '2026-12-21', kind: 'verify', label: 'Lean 核验通过' }]), '2026-12-21T08:00:00.000Z', nowIso, nowIso);
  const first = syncMathUniverse({ dir, manual: true });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.pages, 1);
  assert.equal(first.pruned, 1);
  assert.equal(first.removedJson, true);
  assert.equal(fs.existsSync(path.join(dir, 'ai-progress.json')), false);
  assert.equal(fs.existsSync(path.join(dir, 'materials', 'stale.html')), false);
  assert.equal(fs.existsSync(path.join(dir, 'materials', 'p_r5_mat.html')), true);
  const pageHtml = fs.readFileSync(path.join(dir, 'materials', 'p_r5_mat.html'), 'utf8');
  assert.ok(pageHtml.includes('R5 测试定理形式化证明') && pageHtml.includes('速读一句话') && pageHtml.includes('<strong>加粗</strong>'));
  const db2 = JSON.parse(/<script type="application\/json" id="db-data">([\s\S]*?)<\/script>/.exec(fs.readFileSync(path.join(dir, 'main.html'), 'utf8'))[1]);
  assert.equal(db2.aiFrontier.length, 1); assert.equal(db2.aiFrontier[0].name, 'R5 测试前沿');
  assert.equal(db2.materials.length, 1); assert.equal(db2.materials[0].href, 'materials/p_r5_mat.html');
  assert.ok(db2.aiTimeline.length >= 2 && db2.claimLog.length >= 2);
  assert.equal(db2.branches.length, 1, '原有键应保留');
  const second = syncMathUniverse({ dir, manual: true });
  assert.equal(second.changed, false); assert.equal(second.pages, 0); assert.equal(second.pruned, 0); assert.equal(second.removedJson, false);
  // 凭据防线：导出数据含疑似 token 时拒绝注入
  assert.throws(() => injectIntoMainHtml(baseHtml, { ...buildAiProgress({ dir }).payload, frontier: [{ x: 'gho_abcdefghijklmnop' }] }), /疑似包含密钥/);
  // 接口：设置目录触发同步；状态 / 手动强制同步
  const saved = await call('PUT', '/api/settings', { 'mathuniverse.dir': dir });
  assert.equal(saved.status, 200);
  assert.equal(saved.json._sync?.ok, true); assert.equal(saved.json._sync?.dir, dir);
  assert.equal(getSetting('mathuniverse.dir', ''), dir);
  const st = await call('GET', '/api/mathuniverse/status');
  assert.equal(st.status, 200); assert.equal(st.json.main, true); assert.equal(st.json.url, '/math-universe/main.html'); assert.equal(st.json.overrides, 'overrides.json');
  const sy = await call('POST', '/api/mathuniverse/sync', { force: true });
  assert.equal(sy.status, 200); assert.equal(sy.json.ok, true); assert.equal(sy.json.pages, 1);
  setSetting('mathuniverse.dir', '');
});

test('routes: 采集阶段速读（模型提示含输出约束、真实落 briefs、单飞并发去重、配额按实际产出、取消遗留 pending；Agent 任务含输出要求）（R6-1）', async () => {
  const nowIso = new Date().toISOString();
  const oldSched = getSetting('tracker.schedule', {});
  const addPaper = (id, src, ts, col) => run("INSERT INTO papers(id,source,kind,title,status,collections,abstract,tracker_status,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
    id, src, 'paper', 'Digest probe ' + id, 'new', col, 'Probe abstract for ' + id, ts, '[]', '["probe"]', '{}', nowIso, nowIso);
  clearAgentPresence(); setSetting('tracker.agentOnly', false); setSetting('llm.fake', true);
  run("INSERT INTO providers(id,name,protocol,base_url,api_key,enabled,extra,sort,created_at) VALUES(?,?,?,?,?,?,?,?,?)", 'pv_dg', 'dg', 'openai', 'http://127.0.0.1:1/v1', '', 1, '{}', 0, nowIso);
  run("INSERT INTO models(provider_id,id,label,tier,enabled,context_window,max_output) VALUES(?,?,?,?,?,?,?)", 'pv_dg', 'm-dg', 'm-dg', 'low', 1, 128000, 6000);
  setSetting('tracker.schedule', { autoDigest: true, digestPerRound: 10, dailyDigestBudget: 200, maxDigestPending: 24 });
  try {
    assert.equal(routeFor('tracker'), 'model');
    const sys = digestSystem();
    assert.ok(sys.includes('## 输出要求') && sys.includes('one_line') && sys.includes('points') && sys.includes('why'), '模型模式 prompt 必须携带输出字段约束');
    assert.ok(sys.includes('必填字段：one_line, points, why'));
    // 今日新增：已确认 tracker、事件材料、needs_review（不应速读）、带遗留 pending digest 任务（模型接手）
    addPaper('p_dg1', 'tracker', 'confirmed', '["inbox"]');
    addPaper('p_dg2', 'tracker', 'needs_review', '["inbox"]');
    addPaper('p_dg3', 'manual', null, '["inbox","event-materials"]');
    addPaper('p_dg4', 'tracker', 'confirmed', '["inbox"]');
    run("INSERT INTO agent_tasks(id,paper_id,node_key,title,instruction,status,est_tokens,created_at) VALUES(?,?,?,?,?,?,?,?)", 'at_dg_pending', 'p_dg4', 'digest', 'old', 'old', 'pending', 10, nowIso);
    const [r1, r2] = await Promise.all([pumpDigest(), pumpDigest()]);
    const okRun = r1.skipped ? r2 : r1; const skipRun = r1.skipped ? r1 : r2;
    assert.equal(okRun.mode, 'model');
    assert.equal(okRun.created, 3, '应速读 3 篇（排除 needs_review，并取消遗留 pending 后接手）');
    assert.equal(okRun.clearedPending, 1);
    assert.equal(skipRun.skipped, true, '并发第二路应被单飞锁跳过');
    assert.equal(q1("SELECT status FROM agent_tasks WHERE id='at_dg_pending'").status, 'cancelled');
    assert.equal(q1("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'").c, 0, '模型模式不留下待认领 digest 任务');
    for (const id of ['p_dg1', 'p_dg3', 'p_dg4']) {
      const b = q1('SELECT via, reviewer, one_line, points FROM briefs WHERE paper_id=?', id);
      assert.ok(b, '应写入 brief：' + id);
      assert.equal(b.via, 'model'); assert.equal(b.reviewer, 'model');
      assert.ok(b.one_line.includes('假模型') && JSON.parse(b.points).length >= 3);
    }
    assert.equal(q1('SELECT COUNT(*) c FROM briefs WHERE paper_id=?', 'p_dg2').c, 0, 'needs_review 不自动速读');
    const dc = digestCounts();
    assert.ok(dc.today >= 3 && dc.briefed >= 3 && dc.remainingToday === 0 && dc.running === false);
    assert.equal(dc.last?.created, 3);
    const r3 = await pumpDigest();
    assert.equal(r3.created, 0); assert.equal(r3.scanned, 0);
    // 配额按「今日实际写入 briefs」计（含既有今日 brief）：当前 used=4（3 篇 + 既有 p_r5_mat）
    setSetting('tracker.schedule', { autoDigest: true, digestPerRound: 10, dailyDigestBudget: 3, maxDigestPending: 24 });
    addPaper('p_dg5', 'tracker', 'confirmed', '["inbox"]');
    const r4 = await pumpDigest();
    assert.equal(r4.created, 0); assert.match(String(r4.reason), /今日速读配额已满/);
    setSetting('tracker.schedule', { autoDigest: true, digestPerRound: 10, dailyDigestBudget: 5, maxDigestPending: 24 });
    const r5 = await pumpDigest();
    assert.equal(r5.created, 1, '配额有余量时应消化 p_dg5');
    // 默认 Agent 路由（R7：模型仍启用、tracker.agentOnly 未显式关闭）：生成含输出要求的 digest 任务
    run("DELETE FROM settings WHERE key='tracker.agentOnly'");
    assert.equal(routeFor('tracker'), 'agent', '有模型但默认仍走 Agent');
    addPaper('p_dg6', 'tracker', 'confirmed', '["inbox"]');
    setSetting('tracker.schedule', { autoDigest: true, digestPerRound: 10, dailyDigestBudget: 200, maxDigestPending: 24 });
    const r6 = await pumpDigest();
    assert.equal(r6.mode, 'agent'); assert.ok(r6.created >= 1);
    const tk = q1("SELECT instruction, instruction LIKE '%输出要求%' AS hasreq, instruction LIKE '%one_line%' AS hasone FROM agent_tasks WHERE node_key='digest' AND status='pending' AND paper_id='p_dg6'");
    assert.ok(tk && tk.hasreq && tk.hasone, 'Agent 任务指令应含输出字段要求');
    setSetting('tracker.schedule', { autoDigest: false });
    const off = await pumpDigest();
    assert.equal(off.reason, '已关闭自动速读');
  } finally {
    clearAgentPresence(); run("DELETE FROM settings WHERE key='tracker.agentOnly'"); setSetting('llm.fake', false);
    setSetting('tracker.schedule', oldSched && Object.keys(oldSched).length ? oldSched : { enabled: false });
    run("DELETE FROM briefs WHERE paper_id LIKE 'p_dg%'");
    run("DELETE FROM agent_tasks WHERE paper_id LIKE 'p_dg%' OR id='at_dg_pending'");
    run("DELETE FROM papers WHERE id LIKE 'p_dg%'");
    run("DELETE FROM models WHERE provider_id='pv_dg'"); run("DELETE FROM providers WHERE id='pv_dg'");
  }
});
