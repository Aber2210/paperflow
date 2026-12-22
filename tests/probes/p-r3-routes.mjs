// R3-3：HTTP 路由冒烟契约（真实服务 + 隔离数据目录）
// 从 server/api.mjs 解析全部路由声明，逐条发真实 HTTP 请求，确认：
//   1) 没有任何已声明路由落到「未找到接口」；2) 没有 5xx；3) 安全 GET 返回业务响应（200 或业务 404/400）；
//   4) 未知路径返回路由 404；5) 有网络/重 IO/跨进程副作用的少数路由显式列入 skip 清单（清单必须与声明一致）。
// 不触碰仓库 data/；不访问外网（危险路由全部跳过）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const OUT = process.env.PF_OUT_DIR || path.join(REPO, 'tests', 'out');
const WORK = process.env.PF_WORK ? path.join(process.env.PF_WORK, 'r3-routes') : path.join(os.tmpdir(), 'paperflow-probes', 'r3-routes-' + process.pid);
const DATA = path.join(WORK, 'data');
const TMP = path.join(WORK, 'tmp');
const PORT = 39261;
const BASE = `http://127.0.0.1:${PORT}`;
fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });
const hadRepoData = fs.existsSync(path.join(REPO, 'data'));

const src = fs.readFileSync(path.join(REPO, 'server', 'api.mjs'), 'utf8');
const decls = [...src.matchAll(/router\.(get|post|put|delete|patch)\('([^']+)'/g)].map((m) => ({ method: m[1].toUpperCase(), pattern: m[2] }));
const concrete = (pattern) => pattern.replace(/:([a-zA-Z_]+)/g, (_, k) => (k === 'id' ? 'probe-id' : k === 'key' ? 'probe-key' : `probe-${k}`));

// 显式跳过的路由（会出网 / 触发 LLM 或 Agent / 重 IO 打包）
const SKIP = new Set([
  'GET /api/backup',
  'GET /api/papers/:id/doc',
  'GET /api/papers/:id/pdf',
  'GET /api/papers/:id/tex',
  'GET /api/papers/:id/export',
  'POST /api/papers/:id/analyze',
  'POST /api/import/link',
  'POST /api/providers/:id/test',
  'POST /api/providers/:id/fetch-models',
  'POST /api/tracker/scan',
  'POST /api/tracker/backfill',
  'POST /api/tracker/deep-read',
  'POST /api/tracker/digest',
  'POST /api/tracker/hubs/scan',
  'POST /api/tracker/events/scan',
  'POST /api/tracker/rescore',
  'POST /api/tracker/judge',
  'POST /api/tracker/items/:id/verify',
  'POST /api/tracker/events/:id/verify',
]);
// 期望 200 的安全读接口（冒烟基线）
const EXPECT_200 = [
  '/api/health', '/api/bootstrap', '/api/papers', '/api/stats', '/api/usage', '/api/settings',
  '/api/providers', '/api/models', '/api/skills', '/api/prompts', '/api/collections', '/api/runs',
  '/api/agent/tasks', '/api/agent/presence', '/api/agent/export', '/api/graph',
  '/api/tracker/overview', '/api/tracker/items', '/api/tracker/event-ledger',
  '/api/tracker/hubs', '/api/tracker/repos', '/api/tracker/audit',
  '/api/search', '/api/search?q=probe', '/api/mathuniverse/status',
];
// SSE 长连接路由：只验证响应头（200 + text/event-stream）后立即取消响应体
const SSE = [
  ['/api/runs/probe-id/events', 'GET /api/runs/:id/events'],
  ['/api/tracker/events', 'GET /api/tracker/events'],
];

const srv = spawn(process.execPath, ['--no-warnings', 'server/index.mjs'], {
  cwd: REPO,
  env: { ...process.env, PAPERFLOW_DATA: DATA, PAPERFLOW_TMP: TMP, PORT: String(PORT) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let srvOut = '';
srv.stdout.on('data', (d) => { srvOut += d; });
srv.stderr.on('data', (d) => { srvOut += d; });

async function req(method, p, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text: text.slice(0, 300) };
}

const out = { generated_at: new Date().toISOString(), pass: false, checks: {}, detail: {} };
try {
  let up = false;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!up) throw new Error('server not up: ' + srvOut.slice(0, 400));
  // 关闭每日调度，避免 15s 后后台任务干扰
  await req('PUT', '/api/settings', { 'tracker.schedule': { enabled: false, time: '09:00' } });

  const declIds = new Set(decls.map((d) => `${d.method} ${d.pattern}`));
  const skipInvalid = [...SKIP].filter((s) => !declIds.has(s));

  const routeMiss = [];
  const serverErrors = [];
  const badOk = [];
  const details = [];
  const sseSet = new Map(SSE);
  let called = 0;
  for (const d of decls) {
    const key = `${d.method} ${d.pattern}`;
    if (SKIP.has(key)) { details.push({ key, skipped: true }); continue; }
    if (sseSet.has(concrete(d.pattern)) && d.method === 'GET') {
      // SSE 路由单独走响应头校验（不能 await 响应体，否则永不结束）
      details.push({ key, sse: true });
      called++;
      continue;
    }
    const p = concrete(d.pattern);
    let r;
    try {
      r = d.method === 'GET' ? await req('GET', p) : await req(d.method, p, {});
    } catch (e) {
      serverErrors.push({ key, error: String(e).slice(0, 120) });
      details.push({ key, networkError: true });
      continue;
    }
    called++;
    const routeMissing = r.status === 404 && typeof r.json?.error === 'string' && r.json.error.startsWith('未找到接口');
    if (routeMissing) routeMiss.push({ key, p });
    if (r.status >= 500) serverErrors.push({ key, p, status: r.status, error: r.json?.error || r.text });
    details.push({ key, p, status: r.status });
  }

  // 安全 GET 期望 200
  const gets = {};
  for (const p of EXPECT_200) {
    const r = await req('GET', p);
    gets[p] = r.status;
    if (r.status !== 200) badOk.push({ p, status: r.status });
  }
  // 带参数的业务 GET：假 id 应为业务 404（不是路由 404），且不 5xx
  const paramGets = {};
  for (const p of ['/api/papers/probe-id', '/api/runs/probe-id', '/api/agent/tasks/probe-id', '/api/skills/probe-id']) {
    const r = await req('GET', p);
    const miss = r.status === 404 && typeof r.json?.error === 'string' && r.json.error.startsWith('未找到接口');
    paramGets[p] = { status: r.status, miss, error: r.json?.error || null };
    if (miss || r.status >= 500) badOk.push({ p, status: r.status, miss });
  }
  // SSE 长连接路由：200 + text/event-stream，读取响应头后取消 body
  const sse = [];
  for (const [p] of SSE) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 4000);
    try {
      const r = await fetch(BASE + p, { signal: ctl.signal });
      const ct = r.headers.get('content-type') || '';
      sse.push({ p, status: r.status, ct });
      try { await r.body?.cancel?.(); } catch {}
    } catch (e) {
      sse.push({ p, error: String(e).slice(0, 120) });
    } finally { clearTimeout(t); }
  }
  // 未知路径必须返回路由 404（「未找到接口」）
  const unknown = await req('GET', '/api/__no_such_route__');

  out.checks = {
    route_count_91: decls.length === 91,
    skip_list_valid: skipInvalid.length === 0,
    all_routes_accounted: called + SKIP.size === decls.length,
    no_route_miss: routeMiss.length === 0,
    no_5xx: serverErrors.length === 0,
    safe_get_200: badOk.length === 0,
    param_get_business_404: Object.values(paramGets).every((x) => !x.miss && x.status < 500 && (x.status === 404 ? x.error && !String(x.error).startsWith('未找到接口') : true)),
    sse_headers_ok: sse.length === SSE.length && sse.every((x) => x.status === 200 && /text\/event-stream/.test(x.ct || '')),
    unknown_route_404: unknown.status === 404 && String(unknown.json?.error || '').startsWith('未找到接口'),
    no_repo_data_created: hadRepoData || !fs.existsSync(path.join(REPO, 'data')),
  };
  out.detail = { total_declared: decls.length, called, skipped: SKIP.size, skip_invalid: skipInvalid, route_miss: routeMiss, server_errors: serverErrors, bad_ok: badOk, param_gets: paramGets, sse, unknown: { status: unknown.status, error: unknown.json?.error }, skipped_routes: [...SKIP], routes: details };
  out.pass = Object.values(out.checks).every(Boolean);
} catch (e) {
  out.error = String(e.stack || e);
  out.server_log = srvOut.slice(-2500);
  out.pass = false;
} finally {
  try { srv.kill(); } catch {}
  await new Promise((r) => setTimeout(r, 300));
}
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'r3-routes.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ pass: out.pass, checks: out.checks, total: out.detail?.total_declared, called: out.detail?.called, skipped: out.detail?.skipped, error: out.error, route_miss: out.detail?.route_miss, server_errors: out.detail?.server_errors, bad_ok: out.detail?.bad_ok }, null, 2));
process.exit(out.pass ? 0 : 1);
