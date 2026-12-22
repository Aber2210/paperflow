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
import { db } from '../server/db.mjs';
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

test('routes: 声明的全部路由均已注册且样例路径可匹配（契约计数 82）', () => {
  assert.ok(decls.length > 0, '未能从 server/api.mjs 解析出路由声明');
  assert.equal(router.routes.length, decls.length, 'Router 注册数量应与 api.mjs 声明一致');
  assert.equal(decls.length, 82, '路由契约计数变化：请更新本断言并确认新路由有测试/文档覆盖');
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
async function call(method, p, body = {}) {
  const hit = router.match(method, p);
  assert.ok(hit, `${method} ${p} 未匹配`);
  const raw = JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw, 'utf8')]);
  req.headers = { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) };
  const res = { headersSent: false, status: 0, body: '', writeHead(s) { this.status = s; this.headersSent = true; }, end(b) { if (b) this.body += b; }, on() {}, setHeader() {} };
  await hit.handler(req, res, hit.params, {});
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
