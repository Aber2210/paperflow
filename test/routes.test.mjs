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
import { db, run } from '../server/db.mjs';
import { embed, cosine } from '../server/search.mjs';
import { parseCrossref, parseSemanticScholar, parsePubMedSummary, parseDblp, parseOpenReview } from '../server/tracker/metasources.mjs';
import { handleRpc, TOOLS } from '../scripts/mcp-server.mjs';
import { normalizePricing, priceFor, costOf, budgetCheck } from '../server/llm/pricing.mjs';
import { llmCall, budgetStatus, pricingNow } from '../server/llm/index.mjs';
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

test('routes: 声明的全部路由均已注册且样例路径可匹配（契约计数 87）', () => {
  assert.ok(decls.length > 0, '未能从 server/api.mjs 解析出路由声明');
  assert.equal(router.routes.length, decls.length, 'Router 注册数量应与 api.mjs 声明一致');
  assert.equal(decls.length, 87, '路由契约计数变化：请更新本断言并确认新路由有测试/文档覆盖');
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
