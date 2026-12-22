// 探针公共工具：仓库根与隔离工作目录（跨平台，路径来自仓库位置或环境变量）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO = process.env.PF_REPO ? path.resolve(process.env.PF_REPO) : path.resolve(HERE, '../..');
export const WORK = process.env.PF_WORK ? path.resolve(process.env.PF_WORK) : path.join(os.tmpdir(), 'paperflow-probes', 'work-' + process.pid);
export const OUT = process.env.PF_OUT_DIR ? path.resolve(process.env.PF_OUT_DIR) : path.join(REPO, 'tests', 'out');
export const mod = (rel) => pathToFileURL(path.join(REPO, rel)).href;

fs.mkdirSync(path.join(WORK, 'probes'), { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

export function startServer(name, port) {
  const data = path.join(WORK, 'data-' + name);
  const tmp = path.join(WORK, 'tmp-' + name);
  fs.mkdirSync(data, { recursive: true }); fs.mkdirSync(tmp, { recursive: true });
  const out = [], err = [];
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: REPO,
    env: { ...process.env, PAPERFLOW_DATA: data, PAPERFLOW_TMP: tmp, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => out.push(d.toString()));
  child.stderr.on('data', d => err.push(d.toString()));
  return { child, port, data, tmp, out, err, base: `http://127.0.0.1:${port}` };
}

export async function waitUp(s, ms = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const r = await fetch(s.base + '/api/health'); if (r.ok) return await r.json(); } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('server not up: ' + s.err.join(''));
}
export async function stop(s) { try { s.child.kill(); } catch {} await new Promise(r => setTimeout(r, 400)); }
export async function req(s, method, p, body, headers = {}) {
  const r = await fetch(s.base + p, { method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
  const buf = Buffer.from(await r.arrayBuffer());
  let json = null; try { json = JSON.parse(buf.toString('utf8')); } catch {}
  return { status: r.status, buf, json, text: () => buf.toString('utf8') };
}
