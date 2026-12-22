// 通用工具：HTTP 路由、请求体解析（JSON / multipart）、SSE、fetch 封装
import { randomUUID } from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { TMP_DIR } from './db.mjs';

export class Router {
  constructor() { this.routes = []; }
  add(method, pattern, handler) {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/\/:([a-zA-Z_]+)/g, (_, k) => { keys.push(k); return '/([^/]+)'; }) + '$');
    this.routes.push({ method, re, keys, handler });
  }
  get(p, h) { this.add('GET', p, h); } post(p, h) { this.add('POST', p, h); } put(p, h) { this.add('PUT', p, h); } delete(p, h) { this.add('DELETE', p, h); }
  match(method, pathname) {
    // 静态路由优先于含参数路由（避免 /api/papers/export 被 /api/papers/:id 遮蔽）
    let best = null;
    for (const r of this.routes) if (r.method === method) { const m = r.re.exec(pathname); if (m) { const hit = { handler: r.handler, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])), n: r.keys.length }; if (!best || hit.n < best.n) best = hit; if (hit.n === 0) break; } }
    return best;
  }
}

// 请求体上限（R8-P2-11）：JSON 端点 8MB（此前 120MB），multipart 上传单独限额 256MB。
// 超限返回 413；此前抛普通 Error 会被包装成 500。
export const JSON_LIMIT = 8 * 1024 * 1024;
export const MULTIPART_LIMIT = 256 * 1024 * 1024;
export function readBody(req, limit = JSON_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0; let done = false;
    const fail = (e) => { if (done) return; done = true; reject(e); try { req.destroy(); } catch {} };
    req.on('data', (c) => { if (done) return; size += c.length; if (size > limit) { fail(new HttpError(413, '请求体过大')); return; } chunks.push(c); });
    req.on('end', () => { if (done) return; done = true; resolve(Buffer.concat(chunks)); });
    req.on('error', (e) => { if (done) return; done = true; reject(e); });
  });
}

export function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
export function sendFile(res, filePath, name, mime) {
  const st = fs.statSync(filePath);
  res.writeHead(200, { 'Content-Type': mime || 'application/octet-stream', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}` });
  // 流错误必须处理：文件被删除/权限不足时 rs 触发 error，未监听会让进程抛出未捕获异常
  const rs = fs.createReadStream(filePath);
  rs.on('error', () => { if (!res.headersSent) json(res, 500, { error: '文件读取失败' }); else res.destroy(); });
  res.on('close', () => rs.destroy());
  rs.pipe(res);
}
// 直接从内存返回导出内容（R8-P2-10）：单篇导出不再落 data/backups 留下永久临时文件，也避免同名并发覆盖。
export function sendBuffer(res, buf, mime, name, inline = false) {
  const headers = { 'Content-Type': mime || 'application/octet-stream', 'Content-Length': buf.length };
  if (!inline && name) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
  res.writeHead(200, headers);
  res.end(buf);
}

// 极简 multipart 解析：返回 { fields, files:[{name,filename,data}] }（整块 Buffer 版本，保留兼容/探针）
export function parseMultipart(buf, boundary) {
  const del = Buffer.from('--' + boundary);
  const parts = []; let start = buf.indexOf(del) + del.length;
  while (start < buf.length) {
    if (buf[start] === 0x2d && buf[start + 1] === 0x2d) break; // 结束标记 "--"
    if (buf[start] === 0x0d && buf[start + 1] === 0x0a) start += 2;
    const next = buf.indexOf(del, start); if (next < 0) break;
    parts.push(buf.subarray(start, next - 2)); start = next + del.length;
  }
  const out = { fields: {}, files: [] };
  for (const p of parts) {
    const sep = p.indexOf('\r\n\r\n'); if (sep < 0) continue;
    const head = p.subarray(0, sep).toString('utf8'); const data = p.subarray(sep + 4);
    const name = /name="([^"]*)"/.exec(head)?.[1]; const fn = /filename="([^"]*)"/.exec(head);
    if (fn) out.files.push({ name, filename: fn[1], data }); else if (name) out.fields[name] = data.toString('utf8');
  }
  return out;
}

// 流式 multipart 解析（R8-P2-11）：边读边按 boundary 切分，各 part 单独累积（不再整包双份 concat），
// 仍返回与 parseMultipart 相同的 { fields, files:[{name,filename,data}] } 形状供现有路由使用。
function classifyPart(out, head, data) {
  const name = /name="([^"]*)"/.exec(head)?.[1]; const fn = /filename="([^"]*)"/.exec(head);
  if (fn) out.files.push({ name, filename: fn[1], data }); else if (name) out.fields[name] = data.toString('utf8');
}
export async function parseMultipartStream(req, boundary, limit = MULTIPART_LIMIT) {
  const del = Buffer.from('--' + boundary);
  const sep = Buffer.from('\r\n--' + boundary);
  const out = { fields: {}, files: [] };
  let buf = Buffer.alloc(0); let total = 0; let stage = 'boundary'; let cur = null; let failed = null;
  for await (const raw of req) {
    if (failed) continue; // 已超限/结束：读完剩余数据（不缓存），避免半关闭 socket / 提前销毁连接导致无法返回 413
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    total += chunk.length;
    if (total > limit) { failed = new HttpError(413, '请求体过大'); buf = Buffer.alloc(0); cur = null; continue; }
    if (stage === 'done') continue;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (true) {
      if (stage === 'boundary') {
        const i = buf.indexOf(del); if (i < 0) { if (buf.length > del.length) buf = buf.subarray(buf.length - del.length); break; }
        buf = buf.subarray(i + del.length); stage = 'after'; continue;
      }
      if (stage === 'after') {
        if (buf.length < 2) break;
        if (buf[0] === 0x2d && buf[1] === 0x2d) { stage = 'done'; buf = Buffer.alloc(0); cur = null; break; }
        if (buf[0] === 0x0d && buf[1] === 0x0a) { buf = buf.subarray(2); cur = { head: null, chunks: [], len: 0 }; stage = 'headers'; continue; }
        stage = 'boundary'; continue;
      }
      if (stage === 'headers') {
        const p = buf.indexOf('\r\n\r\n'); if (p < 0) break;
        cur.head = buf.subarray(0, p).toString('utf8'); buf = buf.subarray(p + 4); stage = 'data'; continue;
      }
      if (stage === 'data') {
        const p = buf.indexOf(sep);
        if (p < 0) {
          const keep = sep.length;
          if (buf.length > keep) { const take = buf.length - keep; cur.chunks.push(buf.subarray(0, take)); cur.len += take; buf = buf.subarray(take); }
          break;
        }
        if (p > 0) { cur.chunks.push(buf.subarray(0, p)); cur.len += p; }
        const data = cur.len ? (cur.chunks.length === 1 ? cur.chunks[0] : Buffer.concat(cur.chunks, cur.len)) : Buffer.alloc(0);
        classifyPart(out, cur.head, data); cur = null;
        buf = buf.subarray(p + sep.length); stage = 'after'; continue;
      }
      break;
    }
  }
  if (failed) throw failed;
  if (stage === 'data' && cur) throw new HttpError(400, 'multipart 请求体不完整');
  return out;
}

export async function parseRequest(req) {
  const ct = (req.headers['content-type'] || '').toLowerCase();
  if (ct.startsWith('multipart/form-data')) {
    const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ct);
    if (!m) throw new HttpError(400, 'multipart 请求缺少 boundary');
    return { ...(await parseMultipartStream(req, (m[1] || m[2]).trim())), _type: 'multipart' };
  }
  // 只接受 application/json。此前对「任意 <5MB 的请求体」都尝试 JSON.parse，
  // 于是 text/plain 的表单式跨站请求也能驱动全部写接口（CSRF，见问题台账 S-02）。
  // 非 JSON 类型：把请求体读掉（限 1MB，避免连接挂住）再拒，不读会留下半关闭的 socket。
  if (!ct.includes('application/json')) {
    const raw = await readBody(req, 1 << 20).catch(() => Buffer.alloc(0));
    if (!raw.length) return {};
    throw new HttpError(415, '请求体必须是 application/json 或 multipart/form-data');
  }
  const raw = await readBody(req, JSON_LIMIT);
  if (!raw.length) return {};   // 空体（DELETE / 无参 POST 仍带 JSON 头）
  try { return JSON.parse(raw.toString('utf8')); }
  catch { throw new HttpError(400, '请求体不是合法 JSON'); }
}

// ---- SSE 广播 ----
// R8-P3：无订阅者直接短路（不构造消息/不 JSON.stringify）；空 Set 立即清理；慢客户端积压超阈值切断，避免内存无界增长。
const sse = new Map();
const SSE_MAX_BUFFER = 4 * 1024 * 1024;
export function hasSse(key) { const set = sse.get(key); return !!(set && set.size); }
export function sseInit(res, key) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  if (!sse.has(key)) sse.set(key, new Set());
  sse.get(key).add(res);
  const hb = setInterval(() => res.write(': hb\n\n'), 25000);
  reqCleanup(res, () => { clearInterval(hb); const set = sse.get(key); if (set) { set.delete(res); if (!set.size) sse.delete(key); } });
  return res;
}
function reqCleanup(res, fn) { res.on('close', fn); }
export function emit(key, type, data) {
  const set = sse.get(key); if (!set || !set.size) return;
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const r of [...set]) {
    if (r.writableLength > SSE_MAX_BUFFER) { try { r.destroy(); } catch {} set.delete(r); continue; }
    try { r.write(msg); } catch { set.delete(r); try { r.destroy(); } catch {} }
  }
  if (!set.size) sse.delete(key);
}

export function tmpFile(ext) { return path.join(TMP_DIR, randomUUID() + (ext ? '.' + ext.replace(/^\./, '') : '')); }

export function safeName(s) { return String(s || 'file').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 80) || 'file'; }
export function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

export async function fetchJson(url, opts = {}, timeout = 40000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try {
    const r = await fetch(url, { ...opts, signal: ctl.signal });
    const text = await r.text();
    let data; try { data = JSON.parse(text); } catch { data = null; }
    if (!r.ok) { const e = new Error((data && (data.error?.message || data.message || data.message_detail)) || `HTTP ${r.status}: ${text.slice(0, 200)}`); e.status = r.status; e.data = data; throw e; }
    return data;
  } finally { clearTimeout(t); }
}
// ---- SSRF 防护（台账 F-04）----
// 链接导入等取自用户输入的地址只能访问公网 http(s)：拒绝本机回环、内网、链路本地、保留/组播地址；
// 同时重定向改为手动逐跳校验，避免「公网 URL → 302 → 127.0.0.1」绕过首跳检查。
export function ipIsPrivate(ip) {
  const s = String(ip || '').trim().toLowerCase();
  if (net.isIPv4(s)) {
    const [a, b] = s.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
  }
  if (net.isIPv6(s)) {
    if (s === '::' || s === '::1') return true;
    const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (v4) return ipIsPrivate(v4[1]);
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
    if (hex) return ipIsPrivate([parseInt(hex[1], 16) >> 8, parseInt(hex[1], 16) & 255, parseInt(hex[2], 16) >> 8, parseInt(hex[2], 16) & 255].join('.'));
    return /^f[cd][0-9a-f]{2}:/.test(s) || /^fe[89ab][0-9a-f]:/.test(s) || /^ff[0-9a-f]{2}:/.test(s);
  }
  return false;
}
export async function assertPublicUrl(raw) {
  let u; try { u = new URL(raw); } catch { throw new HttpError(400, `无效链接：${raw}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, '只支持 http/https 链接');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) throw new HttpError(400, '禁止访问本机或内网地址');
  if (net.isIP(host)) { if (ipIsPrivate(host)) throw new HttpError(400, '禁止访问本机或内网地址'); return u; }
  let addrs;
  try { addrs = await dns.lookup(host, { all: true, verbatim: true }); } catch { throw new HttpError(400, `无法解析链接主机：${host}`); }
  if (!addrs.length || addrs.some(a => ipIsPrivate(a.address))) throw new HttpError(400, '禁止访问本机或内网地址');
  return u;
}

export async function fetchBuffer(url, opts = {}, timeout = 90000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try {
    let cur = String(url);
    for (let hop = 0; hop <= 5; hop++) {
      await assertPublicUrl(cur);
      const r = await fetch(cur, { ...opts, signal: ctl.signal, redirect: 'manual' });
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        if (!loc) throw new HttpError(502, `重定向缺少 Location：${cur}`);
        cur = new URL(loc, cur).toString();
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status} for ${cur}`);
      return { buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') || '' };
    }
    throw new HttpError(400, '重定向次数过多');
  } finally { clearTimeout(t); }
}
export const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36 PaperFlow/1.0';
