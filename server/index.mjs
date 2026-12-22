// PaperFlow 服务入口：静态前端 + API + SSE + 启动恢复 + 调度器
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { ROOT, DATA_DIR } from './db.mjs';
import { mathDir } from './mathuniverse.mjs';
import { seedEvents } from './tracker/events.mjs';
import { router } from './api.mjs';
import { json } from './http.mjs';
import { seed } from './skills.mjs';
import { resumeInterrupted } from './pipeline/engine.mjs';
import { startScheduler } from './tracker/index.mjs';
import { mode as llmMode } from './llm/index.mjs';
import { scheduleVectorSync } from './search.mjs';

// 静态资源 gzip 内存缓存（R8-P1-09）：首次按 mtime/size 压一次，之后直接回传；
// hashed 资产长缓存 immutable + ETag/304，HTML 保持 no-store。
const gzipCache = new Map();
const COMPRESS_EXT = /\.(?:js|css|html|json|svg)$/i;

seed();
// 慢请求观测（R3-5）：耗时 ≥ PAPERFLOW_SLOW_MS（默认 1000ms）的 API 请求向 stderr 打一行，便于定位阻塞事件循环的聚合/IO 请求
const SLOW_ENV = process.env.PAPERFLOW_SLOW_MS;
const SLOW_MS = SLOW_ENV !== undefined && Number.isFinite(+SLOW_ENV) && +SLOW_ENV >= 0 ? +SLOW_ENV : 1000;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json' };
const dist = path.join(ROOT, 'web', 'dist');

// CSP：本机的唯一执行面是前端，而前端渲染的外部内容（arXiv/OpenAlex 标题摘要、GitHub README、模型输出）
// 全部不可信。前端已核实：无内联 <script>、无 eval、唯一 worker 是同源的 pdf.worker。
// 因此 script-src 'self' 不会破坏功能，却能拦住注入的内联事件处理器（onerror 等）——XSS 从「可接管本机」降为「排版错乱」。
// 见问题台账 S-01：这是 DOMPurify 落地前的第一道封堵。
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
// MathUniverse 展示页（R5-4）是自包含的静态单页：内嵌 <script>/<style>（db-data + 渲染逻辑）、外链 KaTeX CSS 与字体；
// 仅在 /math-universe/* 生效，不放松 PaperFlow 自身前端的 CSP（那里仍 script-src 'self'）。
const MATH_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net; img-src 'self' data: blob: https:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
// 本机服务无鉴权，浏览器侧的跨站请求是唯一可达的攻击面。Sec-Fetch-Site 由浏览器强制写入、脚本改不了；
// curl / agent-bridge 不带该头，因此不受影响。
const CROSS_SITE = (sf) => sf === 'cross-site' || sf === 'same-site';
// Host 白名单（台账 F-01）：DNS rebinding 会把 evil.example 解析到 127.0.0.1，此时 Sec-Fetch-Site 仍是 same-origin、
// 也没有 Origin，只有 Host 头是不可伪造的防线——非回环主机名一律 403。
const LOCAL_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

async function handler(req, res) {
  const url = new URL(req.url, 'http://localhost');
  let pathname; try { pathname = decodeURIComponent(url.pathname); } catch { pathname = url.pathname; }
  if (!LOCAL_HOST.test(String(req.headers.host || '').trim())) return json(res, 403, { error: '禁止非本机 Host 访问' });
  res.setHeader('X-Powered-By', 'PaperFlow');
  res.setHeader('Content-Security-Policy', CSP);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (pathname.startsWith('/api/')) {
    // SSE 长连接（GET /api/runs/:id/events、GET /api/tracker/events）在连接存活期间才 finish，不计入慢请求
    const isSse = req.method === 'GET' && (pathname === '/api/tracker/events' || /^\/api\/runs\/[^/]+\/events$/.test(pathname));
    if (!isSse) {
      const t0 = process.hrtime.bigint();
      res.on('finish', () => {
        const ms = Number(process.hrtime.bigint() - t0) / 1e6;
        if (ms >= SLOW_MS) console.error(`[slow] ${req.method} ${pathname} ${res.statusCode} ${Math.round(ms)}ms`);
      });
    }
    if (CROSS_SITE(req.headers['sec-fetch-site'])) return json(res, 403, { error: '禁止跨站请求' });
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(origin)) return json(res, 403, { error: '禁止跨站来源' });
    const m = router.match(req.method, pathname);
    if (!m) return json(res, 404, { error: `未找到接口 ${req.method} ${pathname}` });
    return m.handler(req, res, m.params, Object.fromEntries(url.searchParams));
  }
  if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' });
  // MathUniverse 展示目录（R5-4）：由 syncMathUniverse 从数据库单源生成的 main.html + materials/<paper_id>.html
  if (pathname === '/math-universe' || pathname === '/math-universe/') { res.writeHead(302, { Location: '/math-universe/main.html' }); return res.end(); }
  if (pathname.startsWith('/math-universe/')) {
    res.setHeader('Content-Security-Policy', MATH_CSP);
    const base = mathDir();
    const file = path.resolve(base, pathname.slice('/math-universe/'.length));
    const rel = path.relative(base, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return json(res, 404, { error: '展示文件不存在：请先在设置 → MathUniverse 展示中执行一次同步' });
    const ext = path.extname(file);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    const rs2 = fs.createReadStream(file);
    rs2.on('error', () => { if (!res.headersSent) json(res, 500, { error: '文件读取失败' }); else res.destroy(); });
    res.on('close', () => rs2.destroy());
    return rs2.pipe(res);
  }
  if (!fs.existsSync(path.join(dist, 'index.html'))) { res.writeHead(200, { 'Content-Type': MIME['.html'] }); return res.end('<!doctype html><meta charset="utf-8"><title>PaperFlow</title><body style="font-family:sans-serif;padding:40px"><h1>PaperFlow</h1><p>前端尚未构建。请在项目目录运行 <code>npm run build</code>（开发模式：<code>npm run dev</code>）。</p></body>'); }
  let file = path.join(dist, pathname === '/' ? 'index.html' : pathname);
  // 路径越界：此前只判断 file.startsWith(dist) 无分隔符，dist 同级前缀目录（dist-x/…）可绕过（台账 BL-24）。
  const rel = path.relative(dist, file);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dist, 'index.html');
  const ext = path.extname(file);
  const st = fs.statSync(file);
  const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
  const hashed = pathname.startsWith('/assets/') && /-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/.test(pathname);
  const cacheControl = ext === '.html' ? 'no-store' : hashed ? 'public, max-age=31536000, immutable' : 'public, max-age=3600';
  if (req.headers['if-none-match'] === etag) { res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl }); return res.end(); }
  const mime = MIME[ext] || 'application/octet-stream';
  const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  if (acceptsGzip && COMPRESS_EXT.test(ext)) {
    let ent = gzipCache.get(file);
    if (!ent || ent.mtimeMs !== st.mtimeMs || ent.size !== st.size) {
      try {
        ent = { mtimeMs: st.mtimeMs, size: st.size, buf: gzipSync(fs.readFileSync(file), { level: 6 }) };
        if (gzipCache.size >= 64) gzipCache.delete(gzipCache.keys().next().value);
        gzipCache.set(file, ent);
      } catch { ent = null; }
    }
    if (ent) {
      res.writeHead(200, { 'Content-Type': mime, 'Content-Encoding': 'gzip', 'Content-Length': ent.buf.length, 'Cache-Control': cacheControl, ETag: etag, Vary: 'Accept-Encoding' });
      return res.end(ent.buf);
    }
  }
  res.writeHead(200, { 'Content-Type': mime, 'Content-Length': st.size, 'Cache-Control': cacheControl, ETag: etag, Vary: 'Accept-Encoding' });
  // 静态文件流错误兜底（文件在 stat 之后、读取之前消失等），避免未监听的 error 事件打挂进程
  const rs = fs.createReadStream(file);
  rs.on('error', () => { if (!res.headersSent) json(res, 500, { error: '文件读取失败' }); else res.destroy(); });
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}

const server = http.createServer((req, res) => handler(req, res).catch(e => { try { json(res, 500, { error: e.message }); } catch {} }));
process.on('uncaughtException', e => console.error('[uncaught]', e));
process.on('unhandledRejection', e => console.error('[unhandled]', e));

const start = (port, tries = 0) => new Promise((resolve) => {
  // 默认只监听回环；容器（R4-5）等显式场景可用 HOST / PAPERFLOW_HOST 覆盖绑定地址（Host 白名单仍只接受本机主机名）
  const HOST = process.env.HOST || process.env.PAPERFLOW_HOST || '127.0.0.1';
  const onError = (e) => { if (e.code === 'EADDRINUSE' && tries < 20) { server.close(); resolve(start(port + 1, tries + 1)); } else { console.error('启动失败', e.message); process.exit(1); } };
  server.once('error', onError);
  server.listen(port, HOST, () => {
    server.off('error', onError);
    const resumed = resumeInterrupted();
    startScheduler();
    // 启动日志按默认路由口径（默认 Agent；tracker.agentOnly=false 且模型可用时才显示 model）
    const mode = llmMode();
    try { const r = seedEvents(); if (r.seeded) console.log(`  事件台账：新增 ${r.seeded} 个事件`); } catch (e) { console.error('[events] seed', e.message); }
    // 后台补齐检索向量（不阻塞首屏；GET /api/search 本身只读不写库）
    try { scheduleVectorSync(3000); } catch {}
  console.log(`\n  PaperFlow 已启动  →  http://127.0.0.1:${port}${HOST !== '127.0.0.1' && HOST !== 'localhost' ? `（监听 ${HOST}，请只通过本机端口映射访问）` : ''}\n  数据目录 ${DATA_DIR} · 恢复未完成运行 ${resumed} 个 · LLM 模式 ${mode}\n`);
    resolve(port);
  });
});
await start(+(process.env.PORT || 3000));
