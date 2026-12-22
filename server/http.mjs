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

export function readBody(req, limit = 120 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('请求体过大')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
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

// 极简 multipart 解析：返回 { fields, files:[{name,filename,data}] }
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

export async function parseRequest(req) {
  const ct = (req.headers['content-type'] || '').toLowerCase();
  if (ct.startsWith('multipart/form-data')) {
    const m = /boundary=(?:"([^"]+)"|([^;]+))/.exec(ct);
    if (!m) throw new HttpError(400, 'multipart 请求缺少 boundary');
    return { ...parseMultipart(await readBody(req), (m[1] || m[2]).trim()), _type: 'multipart' };
  }
  // 只接受 application/json。此前对「任意 <5MB 的请求体」都尝试 JSON.parse，
  // 于是 text/plain 的表单式跨站请求也能驱动全部写接口（CSRF，见问题台账 S-02）。
  // 非 JSON 类型：把请求体读掉（限 1MB，避免连接挂住）再拒，不读会留下半关闭的 socket。
  if (!ct.includes('application/json')) {
    const raw = await readBody(req, 1 << 20).catch(() => Buffer.alloc(0));
    if (!raw.length) return {};
    throw new HttpError(415, '请求体必须是 application/json 或 multipart/form-data');
  }
  const raw = await readBody(req);
  if (!raw.length) return {};   // 空体（DELETE / 无参 POST 仍带 JSON 头）
  try { return JSON.parse(raw.toString('utf8')); }
  catch { throw new HttpError(400, '请求体不是合法 JSON'); }
}

// ---- SSE 广播 ----
const sse = new Map();
export function sseInit(res, key) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  if (!sse.has(key)) sse.set(key, new Set());
  sse.get(key).add(res);
  const hb = setInterval(() => res.write(': hb\n\n'), 25000);
  reqCleanup(res, () => { clearInterval(hb); sse.get(key)?.delete(res); });
  return res;
}
function reqCleanup(res, fn) { res.on('close', fn); }
export function emit(key, type, data) {
  const set = sse.get(key); if (!set) return;
  const msg = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const r of set) { try { r.write(msg); } catch { set.delete(r); } }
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
